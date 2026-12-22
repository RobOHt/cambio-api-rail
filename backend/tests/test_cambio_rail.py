"""End-to-end pytest suite for Cambio API Rail (Django 5 + Django Ninja v2 + 52 parity vectors)."""
from __future__ import annotations

import datetime as dt
import json
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
BACKEND = ROOT / "backend"
sys.path.insert(0, str(BACKEND))
os.environ.setdefault("DJANGO_SETTINGS_MODULE", "cambio_rail.settings")

import django

django.setup()

import pytest
from django.conf import settings
from django.core.management import call_command
from django.db import connection
from ninja.testing import TestClient

from core.api import api
from core.ingestion import calendarize_bill, process_ingestion_batch, reading_fingerprint
from core.models import Meter, MeterReading, Organization, Partner, Property, SubPortfolio
from core.openapi_linter import canonical_sha256, lint_openapi_spec
from core.pagination import decode_keyset_cursor, encode_keyset_cursor, simulate_concurrent_sync_drift
from core.reactive_dag import compute_property_emissions, evaluate_property_alerts, resolve_mutation_dag


@pytest.fixture(scope="module")
def ninja_client():
    db_file = BACKEND / "test_pytest.sqlite3"
    if db_file.exists():
        db_file.unlink()
    settings.DATABASES["default"]["NAME"] = str(db_file)
    connection.close()
    call_command("migrate", "--run-syncdb", verbosity=0)

    org = Organization.objects.create(token="org_test", name="Test CRE", api_key_hash="hash")
    fund = SubPortfolio.objects.create(organization=org, token="sub_north", name="North Fund", fund_code="NF")
    partner = Partner.objects.create(organization=org, partner_token="prt_lp1", company_name="Pension LP", partner_type="LP_INVESTOR")
    now = dt.datetime(2026, 12, 1, 12, 0, 0, tzinfo=dt.timezone.utc)
    p1 = Property.objects.create(
        organization=org,
        sub_portfolio=fund,
        property_token="p_733third",
        legacy_space_token="s_733third",
        property_name="733 Third Avenue",
        address_line_1="733 Third Ave",
        address_line_2=None,
        city="New York",
        state="NY",
        postal_code="10017",
        country="US",
        area_value=410000.0,
        area_unit="sf",
        asset_class="Office",
        lifecycle_status="STANDING_ASSET",
        is_certified=True,
        is_energy_rated=True,
        modified=now,
    )
    p1.partners.add(partner)
    m1 = Meter.objects.create(
        prop=p1,
        meter_number="CONED-E-101",
        meter_type="ELECTRIC",
        meter_subtype="GRID",
        utility_provider="Con Edison",
        access_type="LANDLORD",
        unit_types_assigned_to=["Common Area"],
        total_serviced_area_value=410000.0,
        total_serviced_area_unit="sf",
        consumption_unit="kwh",
        billing_currency="USD",
        modified=now,
    )
    MeterReading.objects.create(
        meter=m1,
        from_date=dt.date(2026, 8, 1),
        to_date=dt.date(2026, 8, 31),
        consumption_value=92000.0,
        consumption_unit="kwh",
        billing_amount=18400.0,
        billing_currency="USD",
        is_estimated=False,
        fingerprint=reading_fingerprint("CONED-E-101", "2026-08-01", "2026-08-31", 92000.0),
        modified=now,
    )
    MeterReading.objects.create(
        meter=m1,
        from_date=dt.date(2026, 9, 1),
        to_date=dt.date(2026, 9, 30),
        consumption_value=89500.0,
        consumption_unit="kwh",
        billing_amount=None,
        billing_currency="USD",
        is_estimated=True,
        estimation_pathway="SELF_MODEL",
        fingerprint=reading_fingerprint("CONED-E-101", "2026-09-01", "2026-09-30", 89500.0),
        modified=now + dt.timedelta(minutes=1),
    )

    yield TestClient(api)
    connection.close()
    if db_file.exists():
        db_file.unlink()


def test_live_v1_schema_audit_finds_all_12_issues():
    v1_yaml = (BACKEND / "core" / "fixtures" / "cambio_openapi_schema.yaml").read_text(encoding="utf-8")
    report = lint_openapi_spec(v1_yaml)
    assert report["endpoint_count"] == 15
    assert report["finding_count"] == 12
    assert report["error_count"] == 5
    assert report["warning_count"] == 7
    assert report["health_score"] == 22


def test_django_ninja_v2_openapi_scores_100():
    v2_json = json.dumps(api.get_openapi_schema(), sort_keys=True)
    report = lint_openapi_spec(v2_json)
    assert report["finding_count"] == 0
    assert report["health_score"] == 100


def test_unified_property_token_and_legacy_space_alias(ninja_client):
    r_p = ninja_client.get("/properties/p_733third/")
    r_s = ninja_client.get("/properties/s_733third/")
    assert r_p.status_code == 200
    assert r_s.status_code == 200
    assert r_p.json()["property_token"] == "p_733third"
    assert r_s.json()["property_token"] == "p_733third"
    assert r_p.json()["address"]["line_2"] is None


def test_certification_area_unit_unified_to_sf(ninja_client):
    r = ninja_client.get("/properties/p_733third/certifications/")
    assert r.status_code == 200
    assert r.json()[0]["floor_area_covered_unit"] == "sf"


def test_meter_readings_keyset_and_estimation_filter(ninja_client):
    r_all = ninja_client.get("/properties/p_733third/meters/CONED-E-101/readings/?limit=1")
    assert r_all.status_code == 200
    body1 = r_all.json()
    assert len(body1["results"]) == 1
    assert body1["has_more"] is True
    assert body1["next_cursor"] is not None

    r_page2 = ninja_client.get(
        f"/properties/p_733third/meters/CONED-E-101/readings/?limit=1&cursor={body1['next_cursor']}"
    )
    assert r_page2.status_code == 200
    body2 = r_page2.json()
    assert len(body2["results"]) == 1
    assert body2["results"][0]["is_estimated"] is True
    assert body2["results"][0]["estimation_pathway"] == "SELF_MODEL"
    assert body2["results"][0]["billing_amount"] is None

    r_obs = ninja_client.get("/properties/p_733third/meters/CONED-E-101/readings/?include_estimated=false")
    assert len(r_obs.json()["results"]) == 1


def test_idempotent_partial_quarantine_import_and_outbox(ninja_client):
    payload = {
        "mode": "partial_quarantine",
        "rows": [
            {
                "row_number": 1,
                "property_token": "p_733third",
                "meter_number": "CONED-E-101",
                "from_date": "2026-10-01",
                "to_date": "2026-10-31",
                "consumption_value": 87.5,
                "consumption_unit": "mwh",
                "billing_amount": 17900.0,
            },
            {
                "row_number": 2,
                "property_token": "p_733third",
                "meter_number": "CONED-E-101",
                "from_date": "2026-08-15",
                "to_date": "2026-09-10",
                "consumption_value": 91000.0,
                "consumption_unit": "kwh",
            },
        ],
    }
    r1 = ninja_client.post(
        "/properties/p_733third/meters/import/",
        json=payload,
        headers={"Idempotency-Key": "pytest-import-01"},
    )
    assert r1.status_code == 207
    j1 = r1.json()
    assert j1["summary"]["committed_count"] == 1
    assert j1["summary"]["quarantined_count"] == 1
    assert j1["summary"]["overlapping_rebills"] == 1
    assert j1["replayed"] is False

    # Replay same Idempotency-Key -> HTTP 200 cached replay, zero duplicate inserts
    r2 = ninja_client.post(
        "/properties/p_733third/meters/import/",
        json=payload,
        headers={"Idempotency-Key": "pytest-import-01"},
    )
    assert r2.status_code == 200
    assert r2.json()["replayed"] is True

    # Reuse same Idempotency-Key with different payload -> HTTP 409 Conflict
    mutated = json.loads(json.dumps(payload))
    mutated["rows"][0]["consumption_value"] = 99.9
    r3 = ninja_client.post(
        "/properties/p_733third/meters/import/",
        json=mutated,
        headers={"Idempotency-Key": "pytest-import-01"},
    )
    assert r3.status_code == 409

    # Transactional outbox recorded the import immediately
    r_out = ninja_client.get("/sync/outbox/")
    assert r_out.status_code == 200
    assert len(r_out.json()["results"]) >= 1
    assert r_out.json()["results"][-1]["event_type"] == "cambio.meter_readings.imported"


def test_portfolio_metrics_endpoints(ninja_client):
    for path in (
        "/portfolio-metrics/asset-status/",
        "/portfolio-metrics/building-certifications/",
        "/portfolio-metrics/energy-ratings/",
        "/portfolio-metrics/consumption-emissions/",
        "/portfolio-metrics/data-coverage/",
        "/portfolio-metrics/renewable-energy/",
    ):
        r = ninja_client.get(path)
        assert r.status_code == 200, f"{path} failed: {r.content}"


def test_all_52_parity_vectors_reproduce_python_sha256():
    pfile = ROOT / "src" / "data" / "parityVectors.json"
    if not pfile.exists():
        pytest.skip("Run backend/benchmarks/run_benchmarks.py first")
    vectors = json.loads(pfile.read_text(encoding="utf-8"))
    assert len(vectors) == 52
    v1_yaml = (BACKEND / "core" / "fixtures" / "cambio_openapi_schema.yaml").read_text(encoding="utf-8")
    v2_json = (ROOT / "src" / "data" / "generatedOpenApiV2.json").read_text(encoding="utf-8")

    for v in vectors:
        fn = v["fn"]
        inp = v["input"]
        if fn == "lint_v1_live":
            r = lint_openapi_spec(v1_yaml)
            got = {
                "finding_ids": [f["id"] for f in r["findings"]],
                "error_count": r["error_count"],
                "warning_count": r["warning_count"],
                "health_score": r["health_score"],
                "endpoint_count": r["endpoint_count"],
                "schema_count": r["schema_count"],
            }
        elif fn == "lint_v2_ninja":
            r = lint_openapi_spec(v2_json)
            got = {
                "finding_ids": [f["id"] for f in r["findings"]],
                "error_count": r["error_count"],
                "warning_count": r["warning_count"],
                "health_score": r["health_score"],
            }
        elif fn == "lint_raw":
            r = lint_openapi_spec(inp["yaml"])
            got = {"finding_ids": [f["id"] for f in r["findings"]], "health_score": r["health_score"]}
        elif fn == "calendarize_bill":
            got = calendarize_bill(
                inp["meter_number"],
                inp["from_date"],
                inp["to_date"],
                inp["normalized_consumption"],
                inp["base_unit"],
            )
        elif fn == "process_ingestion_batch":
            got = process_ingestion_batch(**inp)
        elif fn == "idempotency_replay":
            cache = {}
            process_ingestion_batch(inp["first_rows"], inp["meters_registry"], inp["existing_readings"], "partial_quarantine", inp["idempotency_key"], cache)
            r2 = process_ingestion_batch(inp["second_rows"], inp["meters_registry"], inp["existing_readings"], "partial_quarantine", inp["idempotency_key"], cache)
            if r2["http_status"] == 200:
                got = {"http_status": r2["http_status"], "replayed": r2["replayed"], "committed_count": r2["summary"]["committed_count"], "payload_sha256": r2["payload_sha256"]}
            else:
                got = {"http_status": r2["http_status"], "replayed": r2["replayed"], "status": r2["status"], "error": r2["error"]}
        elif fn == "compute_property_emissions":
            got = compute_property_emissions(inp["prop"], inp["supplier_factors"])
        elif fn == "evaluate_property_alerts":
            got = evaluate_property_alerts(inp["prop"])
        elif fn == "resolve_mutation_dag":
            got = resolve_mutation_dag(inp["portfolio"], inp["supplier_factors"], inp["mutation"])
        elif fn == "simulate_concurrent_sync_drift":
            got = simulate_concurrent_sync_drift(**inp)
        elif fn == "cursor_roundtrip":
            c = encode_keyset_cursor(inp["modified"], inp["id"])
            dm, di = decode_keyset_cursor(c)
            got = {"cursor": c, "decoded_modified": dm, "decoded_id": di}
        elif fn == "reading_fingerprint":
            got = {"fingerprint": reading_fingerprint(**inp)}
        else:
            raise AssertionError(f"Unknown fn {fn}")

        assert canonical_sha256(got) == v["python_sha256"], f"Parity mismatch on {v['id']}"
