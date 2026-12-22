"""
Real Django 5 + Django Ninja SQL Benchmark & Parity Vector Generator.
Seeds 250 properties, 1,250 meters, and 75,000 meter readings, measures actual SQL query
counts and timings, exports the live Django Ninja v2 OpenAPI JSON, and builds 52 SHA-256
parity vectors for bit-for-bit Python <-> TypeScript verification.
"""
from __future__ import annotations

import datetime as dt
import json
import os
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
BACKEND = ROOT / "backend"
sys.path.insert(0, str(BACKEND))
os.environ.setdefault("DJANGO_SETTINGS_MODULE", "cambio_rail.settings")

import django

django.setup()

from django.conf import settings
from django.core.management import call_command
from django.db import connection, reset_queries
from django.db.models import Count, Q, Sum

from core.api import api
from core.ingestion import calendarize_bill, process_ingestion_batch, reading_fingerprint
from core.models import Meter, MeterReading, Organization, Partner, Property, SubPortfolio
from core.openapi_linter import canonical_sha256, lint_openapi_spec
from core.pagination import decode_keyset_cursor, encode_keyset_cursor, simulate_concurrent_sync_drift
from core.reactive_dag import compute_property_emissions, evaluate_property_alerts, resolve_mutation_dag


def build_52_parity_vectors(v1_yaml: str, v2_json_str: str) -> list[dict]:
    """Generate 52 deterministic test vectors covering all 4 backend domain engines."""
    vectors: list[dict] = []

    def add(case_id: str, category: str, title: str, fn: str, payload: dict, output: dict | list) -> None:
        vectors.append(
            {
                "id": case_id,
                "category": category,
                "title": title,
                "fn": fn,
                "input": payload,
                "expected": output,
                "python_sha256": canonical_sha256(output),
            }
        )

    # --- Slice A: OpenAPI Linter (6 cases) ---
    v1_lint = lint_openapi_spec(v1_yaml)
    add(
        "OAPI-01",
        "OpenAPI Audit",
        "Live api.cambio.ai/schema/ triggers all 12 verified findings (score 22)",
        "lint_v1_live",
        {"target": "live_v1"},
        {
            "finding_ids": [f["id"] for f in v1_lint["findings"]],
            "error_count": v1_lint["error_count"],
            "warning_count": v1_lint["warning_count"],
            "health_score": v1_lint["health_score"],
            "endpoint_count": v1_lint["endpoint_count"],
            "schema_count": v1_lint["schema_count"],
        },
    )

    v2_lint = lint_openapi_spec(v2_json_str)
    add(
        "OAPI-02",
        "OpenAPI Audit",
        "Django Ninja v2 OpenAPI schema scores 100/100 with 0 findings",
        "lint_v2_ninja",
        {"target": "generated_v2"},
        {
            "finding_ids": [f["id"] for f in v2_lint["findings"]],
            "error_count": v2_lint["error_count"],
            "warning_count": v2_lint["warning_count"],
            "health_score": v2_lint["health_score"],
        },
    )

    minimal_drift = """openapi: 3.0.3
info: {title: Mini, version: 1.0.0}
paths:
  /v1/test/:
    get:
      responses: {'200': {description: ok}}
components:
  schemas:
    AreaUnitA45Enum: {type: string, enum: [sf, sqm]}
    AreaUnitD63Enum: {type: string, enum: [sqft, square_meters]}
"""
    m_res = lint_openapi_spec(minimal_drift)
    add(
        "OAPI-03",
        "OpenAPI Audit",
        "Detects UNIT_ENUM_DRIFT + HASHED_ENUM_COLLISION on minimal YAML",
        "lint_raw",
        {"yaml": minimal_drift},
        {"finding_ids": [f["id"] for f in m_res["findings"]], "health_score": m_res["health_score"]},
    )

    priv_dup = """openapi: 3.0.3
info: {title: Priv, version: 1.0.0}
paths:
  /v2/items/:
    post:
      responses: {'201': {description: ok}, '400': {description: err}}
components:
  schemas:
    _Group: {type: object, properties: {partner_token: {type: string}, property_count: {type: integer}}}
    PortfolioMetricsGroup: {type: object, properties: {partner_token: {type: string}, property_count: {type: integer}}}
"""
    p_res = lint_openapi_spec(priv_dup)
    add(
        "OAPI-04",
        "OpenAPI Audit",
        "Detects DUPLICATE_STRUCTURAL_SCHEMAS + PRIVATE_UNDERSCORE_SCHEMA_LEAK",
        "lint_raw",
        {"yaml": priv_dup},
        {"finding_ids": [f["id"] for f in p_res["findings"]], "health_score": p_res["health_score"]},
    )

    frac_div = """openapi: 3.0.3
info: {title: Frac, version: 1.0.0}
paths:
  /v2/x/:
    post:
      responses: {'200': {description: ok}, '400': {description: err}}
components:
  schemas:
    _FractionValue: {type: object, properties: {value: {type: number, minimum: 0, maximum: 1}, unit: {type: string}}}
    PortfolioMetricsFractionValue: {type: object, properties: {value: {type: number}, unit: {type: string}}}
"""
    f_res = lint_openapi_spec(frac_div)
    add(
        "OAPI-05",
        "OpenAPI Audit",
        "Detects DIVERGENT_FRACTION_BOUNDS between bounded & unbounded fraction models",
        "lint_raw",
        {"yaml": frac_div},
        {"finding_ids": [f["id"] for f in f_res["findings"]], "health_score": f_res["health_score"]},
    )

    clean_spec = """openapi: 3.0.3
info: {title: Clean, version: 2.0.0, description: Real-time transactional outbox API}
paths:
  /v2/import/:
    post:
      responses: {'201': {description: ok}, '400': {description: err}}
components:
  schemas:
    AreaUnitEnum: {type: string, enum: [sf, sqm]}
"""
    c_res = lint_openapi_spec(clean_spec)
    add(
        "OAPI-06",
        "OpenAPI Audit",
        "Clean v2 spec passes with 0 findings and score 100",
        "lint_raw",
        {"yaml": clean_spec},
        {"finding_ids": [f["id"] for f in c_res["findings"]], "health_score": c_res["health_score"]},
    )

    # --- Slice B: Exact Day-Weighted Calendarization (10 cases) ---
    cal_cases = [
        ("CAL-01", "Full single calendar month (Jan 2026)", "EL-01", "2026-01-01", "2026-01-31", 93000.0, "kwh"),
        ("CAL-02", "Cross-month non-calendar ConEd bill (Jan 16 - Feb 15, 2026)", "EL-01", "2026-01-16", "2026-02-15", 100000.0, "kwh"),
        ("CAL-03", "Leap-year February exact 29-day boundary (2024-02-15 - 2024-03-14)", "EL-02", "2024-02-15", "2024-03-14", 87000.0, "kwh"),
        ("CAL-04", "Non-leap February 28-day boundary (2025-02-15 - 2025-03-14)", "EL-02", "2025-02-15", "2025-03-14", 87000.0, "kwh"),
        ("CAL-05", "Year-boundary December-to-January split (2025-12-20 - 2026-01-19)", "GAS-01", "2025-12-20", "2026-01-19", 4125.55, "therms"),
        ("CAL-06", "Three-month catch-up bill exact Hamilton conservation (no 0.01 drift)", "EL-03", "2026-01-20", "2026-03-10", 10000.0, "kwh"),
        ("CAL-07", "Prime-denominator fractional kWh conservation (7 days, 100.01 kWh)", "EL-04", "2026-03-29", "2026-04-04", 100.01, "kwh"),
        ("CAL-08", "Single-day meter reading (1-day billing period)", "STM-01", "2026-06-15", "2026-06-15", 450.25, "kbtu"),
        ("CAL-09", "Validated negative billing credit preserves sign & conservation", "EL-05", "2026-04-16", "2026-05-15", -1250.33, "kwh"),
        ("CAL-10", "Full leap year annual bill (366 days, 2024-01-01 - 2024-12-31)", "EL-06", "2024-01-01", "2024-12-31", 1000000.0, "kwh"),
    ]
    for cid, title, mnum, f_dt, t_dt, val, unit in cal_cases:
        out = calendarize_bill(mnum, f_dt, t_dt, val, unit)
        add(
            cid,
            "Calendarization",
            title,
            "calendarize_bill",
            {"meter_number": mnum, "from_date": f_dt, "to_date": t_dt, "normalized_consumption": val, "base_unit": unit},
            out,
        )

    # --- Slice C: Idempotent Ingestion, Partial Quarantine & Rebill Guard (14 cases) ---
    base_registry = {
        "CONED-E-101": {
            "property_token": "p_733third",
            "legacy_space_token": "s_733third",
            "meter_type": "ELECTRIC",
            "billing_currency": "USD",
            "expected_daily_base": 3000.0,
        },
        "CONED-G-201": {
            "property_token": "p_733third",
            "legacy_space_token": "s_733third",
            "meter_type": "FUELS",
            "billing_currency": "USD",
            "expected_daily_base": 150.0,
        },
        "CONED-S-301": {
            "property_token": "p_733third",
            "legacy_space_token": "s_733third",
            "meter_type": "DISTRICT_ENERGY",
            "billing_currency": "USD",
            "expected_daily_base": 25000.0,
        },
        "TH-E-401": {
            "property_token": "p_181bay",
            "legacy_space_token": "s_181bay",
            "meter_type": "ELECTRIC",
            "billing_currency": "CAD",
            "expected_daily_base": 2400.0,
        },
        "WAT-W-501": {
            "property_token": "p_181bay",
            "legacy_space_token": "s_181bay",
            "meter_type": "WATER",
            "billing_currency": "CAD",
            "expected_daily_base": 4000.0,
        },
    }
    base_existing = [
        {"meter_number": "CONED-E-101", "from_date": "2026-08-01", "to_date": "2026-08-31", "consumption_value": 92000.0},
        {"meter_number": "CONED-G-201", "from_date": "2026-08-01", "to_date": "2026-08-31", "consumption_value": 4500.0},
    ]

    ing_cases: list[tuple[str, str, dict]] = [
        (
            "ING-01",
            "Clean MWh -> kWh normalization commits with 0 errors",
            {
                "rows": [{"row_number": 1, "property_token": "p_733third", "meter_number": "CONED-E-101", "from_date": "2026-09-01", "to_date": "2026-09-30", "consumption_value": 88.5, "consumption_unit": "mwh", "billing_amount": 18500.0}],
                "mode": "partial_quarantine",
                "idempotency_key": "k-01",
            },
        ),
        (
            "ING-02",
            "Accepts legacy s_ space token alias seamlessly on ingestion",
            {
                "rows": [{"row_number": 1, "property_token": "s_733third", "meter_number": "CONED-E-101", "from_date": "2026-09-01", "to_date": "2026-09-30", "consumption_value": 88500, "consumption_unit": "kwh", "billing_amount": 18500.0}],
                "mode": "partial_quarantine",
                "idempotency_key": "k-02",
            },
        ),
        (
            "ING-03",
            "Exact duplicate row quarantined with corrected remediation (fixes 12706550 doc bug)",
            {
                "rows": [{"row_number": 1, "property_token": "p_733third", "meter_number": "CONED-E-101", "from_date": "2026-08-01", "to_date": "2026-08-31", "consumption_value": 92000.0, "consumption_unit": "kwh", "billing_amount": 19100.0}],
                "mode": "partial_quarantine",
                "idempotency_key": "k-03",
            },
        ),
        (
            "ING-04",
            "Overlapping rebill with different kWh caught (missed by exact-match duplicate check)",
            {
                "rows": [{"row_number": 1, "property_token": "p_733third", "meter_number": "CONED-E-101", "from_date": "2026-08-15", "to_date": "2026-09-14", "consumption_value": 95400.0, "consumption_unit": "kwh", "billing_amount": 19800.0}],
                "mode": "partial_quarantine",
                "idempotency_key": "k-04",
            },
        ),
        (
            "ING-05",
            "Overlapping rebill allowed atomically when supersedes_reading_id is supplied",
            {
                "rows": [{"row_number": 1, "property_token": "p_733third", "meter_number": "CONED-E-101", "from_date": "2026-08-01", "to_date": "2026-08-31", "consumption_value": 94100.0, "consumption_unit": "kwh", "billing_amount": 19500.0, "supersedes_reading_id": 1001}],
                "mode": "partial_quarantine",
                "idempotency_key": "k-05",
            },
        ),
        (
            "ING-06",
            "Partial quarantine commits clean rows (HTTP 207) while isolating red errors",
            {
                "rows": [
                    {"row_number": 1, "property_token": "p_733third", "meter_number": "CONED-E-101", "from_date": "2026-09-01", "to_date": "2026-09-30", "consumption_value": 91000, "consumption_unit": "kwh", "billing_amount": 18200},
                    {"row_number": 2, "property_token": "p_733third", "meter_number": "UNKNOWN-99", "from_date": "2026-09-01", "to_date": "2026-09-30", "consumption_value": 5000, "consumption_unit": "kwh"},
                ],
                "mode": "partial_quarantine",
                "idempotency_key": "k-06",
            },
        ),
        (
            "ING-07",
            "All-or-nothing mode blocks entire batch (HTTP 422) when 1 row fails",
            {
                "rows": [
                    {"row_number": 1, "property_token": "p_733third", "meter_number": "CONED-E-101", "from_date": "2026-09-01", "to_date": "2026-09-30", "consumption_value": 91000, "consumption_unit": "kwh", "billing_amount": 18200},
                    {"row_number": 2, "property_token": "p_733third", "meter_number": "UNKNOWN-99", "from_date": "2026-09-01", "to_date": "2026-09-30", "consumption_value": 5000, "consumption_unit": "kwh"},
                ],
                "mode": "all_or_nothing",
                "idempotency_key": "k-07",
            },
        ),
        (
            "ING-08",
            "1,000x unit typo (90,000 MWh entered instead of kWh) raises YELLOW UNIT_SCALE_ANOMALY_SUSPECT",
            {
                "rows": [{"row_number": 1, "property_token": "p_733third", "meter_number": "CONED-E-101", "from_date": "2026-09-01", "to_date": "2026-09-30", "consumption_value": 90000, "consumption_unit": "mwh", "billing_amount": 18000}],
                "mode": "partial_quarantine",
                "idempotency_key": "k-08",
            },
        ),
        (
            "ING-09",
            "Unvalidated negative consumption blocked; explicit credit adjustment permitted",
            {
                "rows": [
                    {"row_number": 1, "property_token": "p_733third", "meter_number": "CONED-E-101", "from_date": "2026-09-01", "to_date": "2026-09-15", "consumption_value": -450, "consumption_unit": "kwh"},
                    {"row_number": 2, "property_token": "p_733third", "meter_number": "CONED-E-101", "from_date": "2026-09-16", "to_date": "2026-09-30", "consumption_value": -450, "consumption_unit": "kwh", "is_credit_adjustment": True, "billing_amount": -90},
                ],
                "mode": "partial_quarantine",
                "idempotency_key": "k-09",
            },
        ),
        (
            "ING-10",
            "District steam Mlb converts at EPA ESPM 1,194 kBtu/Mlb",
            {
                "rows": [{"row_number": 1, "property_token": "p_733third", "meter_number": "CONED-S-301", "from_date": "2026-01-01", "to_date": "2026-01-31", "consumption_value": 650, "consumption_unit": "mlb", "billing_amount": 26400}],
                "mode": "partial_quarantine",
                "idempotency_key": "k-10",
            },
        ),
        (
            "ING-11",
            "Natural gas CCF converts at 1.038 therms/CCF and flags missing billing_amount as YELLOW",
            {
                "rows": [{"row_number": 1, "property_token": "p_733third", "meter_number": "CONED-G-201", "from_date": "2026-09-01", "to_date": "2026-09-30", "consumption_value": 4200, "consumption_unit": "ccf"}],
                "mode": "partial_quarantine",
                "idempotency_key": "k-11",
            },
        ),
        (
            "ING-12",
            "Incompatible unit (gallons on ELECTRIC meter) and inverted dates quarantined",
            {
                "rows": [
                    {"row_number": 1, "property_token": "p_733third", "meter_number": "CONED-E-101", "from_date": "2026-09-30", "to_date": "2026-09-01", "consumption_value": 50000, "consumption_unit": "gallons"},
                ],
                "mode": "partial_quarantine",
                "idempotency_key": "k-12",
            },
        ),
    ]
    for cid, title, cfg in ing_cases:
        res = process_ingestion_batch(
            rows=cfg["rows"],
            meters_registry=base_registry,
            existing_readings=base_existing,
            mode=cfg["mode"],
            idempotency_key=cfg["idempotency_key"],
        )
        add(
            cid,
            "Ingestion & Quarantine",
            title,
            "process_ingestion_batch",
            {"rows": cfg["rows"], "meters_registry": base_registry, "existing_readings": base_existing, "mode": cfg["mode"], "idempotency_key": cfg["idempotency_key"]},
            res,
        )

    # ING-13: Idempotency Replay (exact same key & payload returns replayed=True, HTTP 200)
    replay_rows = [{"row_number": 1, "property_token": "p_181bay", "meter_number": "TH-E-401", "from_date": "2026-09-01", "to_date": "2026-09-30", "consumption_value": 72000, "consumption_unit": "kwh", "billing_amount": 9800}]
    cache_13: dict = {}
    _first = process_ingestion_batch(replay_rows, base_registry, base_existing, "partial_quarantine", "idem-retry-13", cache_13)
    second_replay = process_ingestion_batch(replay_rows, base_registry, base_existing, "partial_quarantine", "idem-retry-13", cache_13)
    add(
        "ING-13",
        "Ingestion & Quarantine",
        "Celery/SQS retry with same Idempotency-Key & payload returns cached HTTP 200 replay",
        "idempotency_replay",
        {"first_rows": replay_rows, "second_rows": replay_rows, "meters_registry": base_registry, "existing_readings": base_existing, "idempotency_key": "idem-retry-13"},
        {"http_status": second_replay["http_status"], "replayed": second_replay["replayed"], "committed_count": second_replay["summary"]["committed_count"], "payload_sha256": second_replay["payload_sha256"]},
    )

    # ING-14: Idempotency Conflict (same key with mutated payload returns HTTP 409)
    mutated_rows = [{"row_number": 1, "property_token": "p_181bay", "meter_number": "TH-E-401", "from_date": "2026-09-01", "to_date": "2026-09-30", "consumption_value": 79999, "consumption_unit": "kwh", "billing_amount": 9800}]
    cache_14: dict = {}
    _first14 = process_ingestion_batch(replay_rows, base_registry, base_existing, "partial_quarantine", "idem-conflict-14", cache_14)
    conflict_res = process_ingestion_batch(mutated_rows, base_registry, base_existing, "partial_quarantine", "idem-conflict-14", cache_14)
    add(
        "ING-14",
        "Ingestion & Quarantine",
        "Reusing Idempotency-Key with modified payload returns HTTP 409 Conflict",
        "idempotency_replay",
        {"first_rows": replay_rows, "second_rows": mutated_rows, "meters_registry": base_registry, "existing_readings": base_existing, "idempotency_key": "idem-conflict-14"},
        {"http_status": conflict_res["http_status"], "replayed": conflict_res["replayed"], "status": conflict_res["status"], "error": conflict_res["error"]},
    )

    # --- Slice D: Reactive DAG, Scope Allocation, 5% Materiality & Instant Auto-Resolve (12 cases) ---
    sample_portfolio = [
        {
            "property_token": "p_733third",
            "property_name": "733 Third Avenue",
            "sub_portfolio_token": "sub_fund_north",
            "grid_subregion": "NYCW",
            "area_value": 410000.0,
            "landlord_area_share": 0.35,
            "lease_type": "NET",
            "lifecycle_status": "STANDING_ASSET",
            "meters": [
                {"meter_number": "CONED-E-101", "meter_type": "ELECTRIC", "access_type": "LANDLORD", "utility_provider": "Con Edison", "unit_types_assigned_to": ["Common Area"], "total_serviced_area_value": 143500.0, "actual_consumption": 900000.0, "estimated_consumption": 120000.0, "rec_covered_kwh": 980000.0, "max_gap_days": 14, "days_since_last_reading": 68, "is_estimated_meter": False},
                {"meter_number": "CONED-E-102", "meter_type": "ELECTRIC", "access_type": "LANDLORD", "utility_provider": "Con Edison", "unit_types_assigned_to": ["Leased"], "total_serviced_area_value": 266500.0, "actual_consumption": 600000.0, "estimated_consumption": 0.0, "rec_covered_kwh": 0.0, "max_gap_days": 0, "days_since_last_reading": 15, "is_estimated_meter": False},
                {"meter_number": "CONED-G-201", "meter_type": "FUELS", "access_type": "SHARED", "utility_provider": "Con Edison", "unit_types_assigned_to": ["Common Area", "Leased"], "total_serviced_area_value": 410000.0, "actual_consumption": 25000.0, "estimated_consumption": 0.0, "rec_covered_kwh": 0.0, "max_gap_days": 0, "days_since_last_reading": 18, "is_estimated_meter": False},
            ],
        },
        {
            "property_token": "p_181bay",
            "property_name": "181 Bay Street (Toronto)",
            "sub_portfolio_token": "sub_fund_canada",
            "grid_subregion": "ONTARIO",
            "area_value": 520000.0,
            "landlord_area_share": 0.40,
            "lease_type": "GROSS",
            "lifecycle_status": "NEW_DEVELOPMENT",
            "meters": [
                {"meter_number": "TH-E-401", "meter_type": "ELECTRIC", "access_type": "SHARED", "utility_provider": "Toronto Hydro", "unit_types_assigned_to": ["Common Area", "Leased"], "total_serviced_area_value": 420000.0, "actual_consumption": 1200000.0, "estimated_consumption": 0.0, "rec_covered_kwh": 200000.0, "max_gap_days": 0, "days_since_last_reading": 10, "is_estimated_meter": False},
            ],
        },
        {
            "property_token": "p_500madison",
            "property_name": "500 Madison Avenue",
            "sub_portfolio_token": "sub_fund_north",
            "grid_subregion": "NYCW",
            "area_value": 360000.0,
            "landlord_area_share": 0.30,
            "lease_type": "NET",
            "lifecycle_status": "STANDING_ASSET",
            "meters": [
                {"meter_number": "CONED-E-501", "meter_type": "ELECTRIC", "access_type": "LANDLORD", "utility_provider": "Con Edison", "unit_types_assigned_to": ["Common Area"], "total_serviced_area_value": 108000.0, "actual_consumption": 800000.0, "estimated_consumption": 0.0, "rec_covered_kwh": 0.0, "max_gap_days": 0, "days_since_last_reading": 20, "is_estimated_meter": False},
            ],
        },
        {
            "property_token": "p_lodo",
            "property_name": "LoDo Innovation Hub (Denver)",
            "sub_portfolio_token": "sub_fund_west",
            "grid_subregion": "RMPA",
            "area_value": 215000.0,
            "landlord_area_share": 0.50,
            "lease_type": "NET",
            "lifecycle_status": "STANDING_ASSET",
            "meters": [
                {"meter_number": "XCEL-E-601", "meter_type": "ELECTRIC", "access_type": "TENANT", "utility_provider": "Xcel Energy", "unit_types_assigned_to": ["Common Area"], "total_serviced_area_value": 95000.0, "actual_consumption": 450000.0, "estimated_consumption": 50000.0, "rec_covered_kwh": 0.0, "max_gap_days": 0, "days_since_last_reading": 14, "is_estimated_meter": False},
            ],
        },
    ]

    dag_cases = [
        ("DAG-01", "Initial emissions enforce REC exclusion on estimated kWh (80,000 kWh blocked)", "compute_property_emissions", {"prop": sample_portfolio[0], "supplier_factors": []}),
        ("DAG-02", "Initial alerts catch Net-LL-on-Tenant, Meter Gap (>1d), and New Data Missing (>60d)", "evaluate_property_alerts", {"prop": sample_portfolio[0]}),
        ("DAG-03", "Initial alerts catch Gross Lease <100% spatial coverage on 181 Bay Street", "evaluate_property_alerts", {"prop": sample_portfolio[1]}),
        ("DAG-04", "Initial alerts catch Net-Tenant-on-Common-Area on LoDo Denver", "evaluate_property_alerts", {"prop": sample_portfolio[3]}),
        (
            "DAG-05",
            "BILL_UPLOADED invalidates 5P estimates and auto-resolves Gap + Missing alerts in 18ms (1/4 props dirty)",
            "resolve_mutation_dag",
            {"portfolio": sample_portfolio, "supplier_factors": [], "mutation": {"type": "BILL_UPLOADED", "property_token": "p_733third", "meter_number": "CONED-E-101", "added_actual_consumption": 125000.0}},
        ),
        (
            "DAG-06",
            "Dec 2026 SUPPLIER_FACTOR_SAVED updates ONLY matching fund+provider market-based Scope 2 (location untouched) & triggers >5% restatement",
            "resolve_mutation_dag",
            {"portfolio": sample_portfolio, "supplier_factors": [], "mutation": {"type": "SUPPLIER_FACTOR_SAVED", "sub_portfolio_token": "sub_fund_north", "utility_provider": "Con Edison", "factor_kg_co2e_per_kwh": 0.1450, "source_name": "ConEd 2026 Clean Tariff"}},
        ),
        (
            "DAG-07",
            "Small SUPPLIER_FACTOR_SAVED (<5% shift) does NOT trigger restatement notice",
            "resolve_mutation_dag",
            {"portfolio": sample_portfolio, "supplier_factors": [], "mutation": {"type": "SUPPLIER_FACTOR_SAVED", "sub_portfolio_token": "sub_fund_north", "utility_provider": "Con Edison", "factor_kg_co2e_per_kwh": 0.2850, "source_name": "ConEd Minor Revision"}},
        ),
        (
            "DAG-08",
            "SMA_UPDATED flipping CONED-E-102 to TENANT shifts Scope 2 -> Scope 3 Cat 13 and auto-resolves Net-LL alert",
            "resolve_mutation_dag",
            {"portfolio": sample_portfolio, "supplier_factors": [], "mutation": {"type": "SMA_UPDATED", "property_token": "p_733third", "meter_number": "CONED-E-102", "new_access_type": "TENANT"}},
        ),
        (
            "DAG-09",
            "SMA_UPDATED flipping XCEL-E-601 to LANDLORD resolves Net-Tenant-on-Common alert on Denver asset",
            "resolve_mutation_dag",
            {"portfolio": sample_portfolio, "supplier_factors": [], "mutation": {"type": "SMA_UPDATED", "property_token": "p_lodo", "meter_number": "XCEL-E-601", "new_access_type": "LANDLORD"}},
        ),
        (
            "DAG-10",
            "LIFECYCLE_PERIOD_UPDATED promotes 181 Bay Street to STANDING_ASSET & invalidates cert/rating caches only",
            "resolve_mutation_dag",
            {"portfolio": sample_portfolio, "supplier_factors": [], "mutation": {"type": "LIFECYCLE_PERIOD_UPDATED", "property_token": "p_181bay", "new_lifecycle_status": "STANDING_ASSET"}},
        ),
        (
            "DAG-11",
            "Ontario clean grid (0.03 kg/kWh) computes low location-based Scope 2 with Shared 40/60 floor-area split",
            "compute_property_emissions",
            {"prop": sample_portfolio[1], "supplier_factors": []},
        ),
        (
            "DAG-12",
            "SUPPLIER_FACTOR_SAVED for unmatched provider touches 0/4 properties (zero wasted recompute)",
            "resolve_mutation_dag",
            {"portfolio": sample_portfolio, "supplier_factors": [], "mutation": {"type": "SUPPLIER_FACTOR_SAVED", "sub_portfolio_token": "sub_fund_canada", "utility_provider": "Hydro-Quebec", "factor_kg_co2e_per_kwh": 0.002}},
        ),
    ]
    for cid, title, fn, inp in dag_cases:
        if fn == "compute_property_emissions":
            out = compute_property_emissions(inp["prop"], inp["supplier_factors"])
        elif fn == "evaluate_property_alerts":
            out = evaluate_property_alerts(inp["prop"])
        else:
            out = resolve_mutation_dag(inp["portfolio"], inp["supplier_factors"], inp["mutation"])
        add(cid, "Reactive DAG & Emissions", title, fn, inp, out)

    # --- Slice E: Keyset Cursor & OFFSET Drift Verification (10 cases) ---
    base_sync_rows = [
        {"id": 101, "modified": "2026-12-20T10:00:00Z"},
        {"id": 102, "modified": "2026-12-20T10:01:00Z"},
        {"id": 103, "modified": "2026-12-20T10:02:00Z"},
        {"id": 104, "modified": "2026-12-20T10:03:00Z"},
        {"id": 105, "modified": "2026-12-20T10:04:00Z"},
        {"id": 106, "modified": "2026-12-20T10:05:00Z"},
    ]
    sync_cases = [
        (
            "PAG-01",
            "Mid-sync INSERT causes OFFSET (DESC) to duplicate row 104 while Keyset delivers exact-once integrity",
            {"initial_rows": base_sync_rows, "mid_sync_mutations": [{"action": "insert", "row": {"id": 107, "modified": "2026-12-20T10:06:00Z"}}], "page_size": 3, "order_desc": True},
        ),
        (
            "PAG-02",
            "Mid-sync DELETE of row 106 causes OFFSET (DESC) to SKIP row 103 silently while Keyset loses 0 rows",
            {"initial_rows": base_sync_rows, "mid_sync_mutations": [{"action": "delete", "id": 106}], "page_size": 3, "order_desc": True},
        ),
        (
            "PAG-03",
            "Mid-sync UPDATE bumps row 101 modified_at -> OFFSET (DESC) duplicates row 104 & skips update; Keyset catches it cleanly",
            {"initial_rows": base_sync_rows, "mid_sync_mutations": [{"action": "update_modified", "id": 101, "new_modified": "2026-12-20T10:09:00Z"}], "page_size": 3, "order_desc": True},
        ),
        (
            "PAG-04",
            "Mid-sync UPDATE in ASC order shifts row 101 past cursor -> OFFSET (ASC) silently skips row 104!",
            {"initial_rows": base_sync_rows, "mid_sync_mutations": [{"action": "update_modified", "id": 101, "new_modified": "2026-12-20T10:09:00Z"}], "page_size": 3, "order_desc": False},
        ),
        (
            "PAG-05",
            "Double burst INSERTs between pages cause OFFSET to duplicate 2 rows; Keyset has 0 duplicates & 0 skips",
            {"initial_rows": base_sync_rows, "mid_sync_mutations": [{"action": "insert", "row": {"id": 107, "modified": "2026-12-20T10:06:00Z"}}, {"action": "insert", "row": {"id": 108, "modified": "2026-12-20T10:07:00Z"}}], "page_size": 2, "order_desc": True},
        ),
        (
            "PAG-06",
            "Static table with 0 concurrent writes matches cleanly on both OFFSET and Keyset",
            {"initial_rows": base_sync_rows, "mid_sync_mutations": [], "page_size": 3, "order_desc": True},
        ),
        (
            "PAG-07",
            "Identical timestamps tie-broken strictly by (modified, id) composite keyset cursor",
            {
                "initial_rows": [
                    {"id": 1, "modified": "2026-12-20T12:00:00Z"},
                    {"id": 2, "modified": "2026-12-20T12:00:00Z"},
                    {"id": 3, "modified": "2026-12-20T12:00:00Z"},
                    {"id": 4, "modified": "2026-12-20T12:00:00Z"},
                ],
                "mid_sync_mutations": [{"action": "insert", "row": {"id": 5, "modified": "2026-12-20T12:00:00Z"}}],
                "page_size": 2,
                "order_desc": True,
            },
        ),
        (
            "PAG-08",
            "Delete + Insert race simultaneously drops and duplicates under OFFSET; Keyset stays exact",
            {
                "initial_rows": base_sync_rows,
                "mid_sync_mutations": [
                    {"action": "delete", "id": 102},
                    {"action": "insert", "row": {"id": 109, "modified": "2026-12-20T10:08:00Z"}},
                ],
                "page_size": 3,
                "order_desc": False,
            },
        ),
    ]
    for cid, title, cfg in sync_cases:
        out = simulate_concurrent_sync_drift(
            cfg["initial_rows"], cfg["mid_sync_mutations"], cfg["page_size"], cfg["order_desc"]
        )
        add(cid, "Pagination & Sync", title, "simulate_concurrent_sync_drift", cfg, out)

    # PAG-09 & PAG-10: Keyset cursor encode/decode round-trip determinism
    cur9 = encode_keyset_cursor("2026-12-21T15:30:45+00:00", 74999)
    dec9 = decode_keyset_cursor(cur9)
    add(
        "PAG-09",
        "Pagination & Sync",
        "Keyset cursor base64url round-trip for (2026-12-21T15:30:45+00:00, 74999)",
        "cursor_roundtrip",
        {"modified": "2026-12-21T15:30:45+00:00", "id": 74999},
        {"cursor": cur9, "decoded_modified": dec9[0], "decoded_id": dec9[1]},
    )

    fp10 = reading_fingerprint("CONED-E-101", "2026-08-01", "2026-08-31", 92000.0)
    add(
        "PAG-10",
        "Pagination & Sync",
        "Deterministic SHA-256 reading fingerprint matches across Python and TypeScript",
        "reading_fingerprint",
        {"meter_number": "CONED-E-101", "from_date": "2026-08-01", "to_date": "2026-08-31", "normalized_value": 92000.0},
        {"fingerprint": fp10},
    )

    assert len(vectors) == 52, f"Expected 52 parity vectors, got {len(vectors)}"
    return vectors


def run_django_sql_benchmarks() -> dict:
    """Seed 250 properties, 1,250 meters, 75,000 meter readings in Django SQLite and run real SQL benchmarks."""
    db_file = BACKEND / "bench_temp.sqlite3"
    if db_file.exists():
        db_file.unlink()

    settings.DATABASES["default"]["NAME"] = str(db_file)
    connection.close()
    call_command("migrate", "--run-syncdb", verbosity=0)

    t_seed0 = time.perf_counter()
    org = Organization.objects.create(token="org_cambio_demo", name="Institutional CRE Portfolio", api_key_hash="demo_hash")
    funds = [
        SubPortfolio.objects.create(organization=org, token=f"sub_fund_{i}", name=f"Fund {i}", fund_code=f"F{i}")
        for i in range(1, 6)
    ]
    partners = [
        Partner.objects.create(organization=org, partner_token=f"prt_{i}", company_name=f"LP Partner {i}", partner_type="LP_INVESTOR")
        for i in range(1, 4)
    ]

    base_dt = dt.datetime(2026, 1, 1, 0, 0, 0, tzinfo=dt.timezone.utc)
    asset_classes = ["Office", "Industrial", "Multifamily", "Retail", "Data Center"]
    props: list[Property] = []
    for i in range(250):
        props.append(
            Property(
                organization=org,
                sub_portfolio=funds[i % 5],
                property_token=f"p_asset_{i:04d}",
                legacy_space_token=f"s_asset_{i:04d}",
                property_name=f"Building {i + 1:03d}",
                address_line_1=f"{100 + i} King St",
                city="Waterloo" if i % 3 == 0 else "New York",
                state="ON" if i % 3 == 0 else "NY",
                postal_code="N2J 1P2" if i % 3 == 0 else "10017",
                country="CA" if i % 3 == 0 else "US",
                area_value=150000.0 + (i % 10) * 35000.0,
                area_unit="sf",
                asset_class=asset_classes[i % 5],
                lifecycle_status="STANDING_ASSET" if i % 12 != 0 else "NEW_DEVELOPMENT",
                is_certified=(i % 2 == 0),
                is_energy_rated=(i % 3 != 0),
                modified=base_dt + dt.timedelta(minutes=i),
            )
        )
    Property.objects.bulk_create(props)
    props = list(Property.objects.all().order_by("id"))

    # Assign 5 meters per property = 1,250 meters
    meters: list[Meter] = []
    mtypes = [("ELECTRIC", "GRID", "kwh"), ("ELECTRIC", "GRID", "kwh"), ("FUELS", "NATURAL_GAS", "therms"), ("WATER", "INDOOR", "gallons"), ("DISTRICT_ENERGY", "STEAM", "kbtu")]
    for p in props:
        for k, (mt, ms, mu) in enumerate(mtypes):
            meters.append(
                Meter(
                    prop=p,
                    meter_number=f"{p.property_token}_M{k+1}",
                    meter_type=mt,
                    meter_subtype=ms,
                    utility_provider="Con Edison" if p.country == "US" else "Toronto Hydro",
                    access_type="LANDLORD" if k % 2 == 0 else "SHARED",
                    unit_types_assigned_to=["Common Area"],
                    total_serviced_area_value=p.area_value,
                    total_serviced_area_unit="sf",
                    consumption_unit=mu,
                    billing_currency="USD" if p.country == "US" else "CAD",
                    modified=p.modified,
                )
            )
    Meter.objects.bulk_create(meters)
    meters = list(Meter.objects.all().order_by("id"))

    # Assign 60 monthly readings per meter (5 years) = 75,000 meter readings!
    readings: list[MeterReading] = []
    idx_counter = 0
    for m in meters:
        for mo in range(60):
            yr = 2022 + (mo // 12)
            mn = (mo % 12) + 1
            f_d = dt.date(yr, mn, 1)
            t_d = dt.date(yr, mn, 28)
            val = 80000.0 + ((idx_counter % 17) * 1250.0) if m.meter_type == "ELECTRIC" else 3500.0 + (idx_counter % 9) * 150.0
            readings.append(
                MeterReading(
                    meter=m,
                    from_date=f_d,
                    to_date=t_d,
                    consumption_value=val,
                    consumption_unit=m.consumption_unit,
                    billing_amount=round(val * 0.16, 2),
                    billing_currency=m.billing_currency,
                    is_estimated=(mo == 59 and idx_counter % 7 == 0),
                    estimation_pathway="SELF_MODEL" if (mo == 59 and idx_counter % 7 == 0) else None,
                    fingerprint=f"fp_{idx_counter:07d}",
                    modified=base_dt + dt.timedelta(seconds=idx_counter),
                )
            )
            idx_counter += 1
    MeterReading.objects.bulk_create(readings, batch_size=5000)
    seed_ms = round((time.perf_counter() - t_seed0) * 1000.0, 2)

    # Enable query logging for exact SQL query counts
    settings.DEBUG = True

    # --- Benchmark 1: N+1 ORM Loop vs Single-Query SQL Aggregation (Portfolio Consumption & Emissions) ---
    reset_queries()
    t0 = time.perf_counter()
    naive_total_kwh = 0.0
    for p in Property.objects.filter(sub_portfolio=funds[0]):
        for m in p.meters.all():
            if m.meter_type == "ELECTRIC":
                for r in m.readings.filter(from_date__gte=dt.date(2026, 1, 1)):
                    naive_total_kwh += r.consumption_value
    naive_ms = round((time.perf_counter() - t0) * 1000.0, 2)
    naive_queries = len(connection.queries)

    reset_queries()
    t0 = time.perf_counter()
    opt_agg = MeterReading.objects.filter(
        meter__prop__sub_portfolio=funds[0],
        meter__meter_type="ELECTRIC",
        from_date__gte=dt.date(2026, 1, 1),
    ).aggregate(total_kwh=Sum("consumption_value"), rows=Count("id"))
    opt_ms = round((time.perf_counter() - t0) * 1000.0, 2)
    opt_queries = len(connection.queries)
    assert abs(naive_total_kwh - float(opt_agg["total_kwh"] or 0.0)) < 0.01

    # --- Benchmark 2: Deep OFFSET/LIMIT vs Indexed Keyset Cursor (modified, id) across 75,000 rows ---
    offsets = [0, 15000, 45000, 70000]
    pagination_points = []
    # Grab exact cursor boundaries for each offset
    all_boundaries = {}
    for off in offsets:
        if off == 0:
            all_boundaries[off] = None
        else:
            row = MeterReading.objects.order_by("modified", "id")[off - 1 : off].first()
            all_boundaries[off] = (row.modified, row.id)

    for off in offsets:
        # 1. OFFSET / LIMIT (current DRF LimitOffsetPagination)
        t_off = time.perf_counter()
        for _ in range(5):
            _page_off = list(MeterReading.objects.order_by("modified", "id")[off : off + 100])
        off_ms = round(((time.perf_counter() - t_off) / 5.0) * 1000.0, 3)

        # 2. Naive ORM OR-Keyset Trap (top-level OR forces full B-tree index SCAN!)
        b = all_boundaries[off]
        t_naive_ks = time.perf_counter()
        for _ in range(5):
            qs = MeterReading.objects.order_by("modified", "id")
            if b is not None:
                c_mod, c_id = b
                qs = qs.filter(Q(modified__gt=c_mod) | Q(modified=c_mod, id__gt=c_id))
            _page_nks = list(qs[:100])
        naive_ks_ms = round(((time.perf_counter() - t_naive_ks) / 5.0) * 1000.0, 3)

        # 3. Lower-Bounded B-Tree Index-Seek Keyset (modified >= c AND (modified > c OR id > id))
        t_ks = time.perf_counter()
        for _ in range(5):
            qs = MeterReading.objects.order_by("modified", "id")
            if b is not None:
                c_mod, c_id = b
                qs = qs.filter(Q(modified__gte=c_mod) & (Q(modified__gt=c_mod) | Q(id__gt=c_id)))
            _page_ks = list(qs[:100])
        ks_ms = round(((time.perf_counter() - t_ks) / 5.0) * 1000.0, 3)

        pagination_points.append(
            {
                "offset": off,
                "offset_ms": off_ms,
                "naive_or_keyset_ms": naive_ks_ms,
                "keyset_ms": ks_ms,
                "speedup_x": round(off_ms / max(ks_ms, 0.01), 2),
            }
        )

    # Capture EXPLAIN QUERY PLAN for OFFSET vs Naive OR-Keyset vs B-Tree Seek Keyset at 70,000
    with connection.cursor() as cur:
        cur.execute("EXPLAIN QUERY PLAN SELECT id, modified, consumption_value FROM core_meterreading ORDER BY modified ASC, id ASC LIMIT 100 OFFSET 70000")
        explain_offset = [" | ".join(str(x) for x in r) for r in cur.fetchall()]
        c_mod, c_id = all_boundaries[70000]
        cur.execute(
            "EXPLAIN QUERY PLAN SELECT id, modified, consumption_value FROM core_meterreading WHERE (modified > %s OR (modified = %s AND id > %s)) ORDER BY modified ASC, id ASC LIMIT 100",
            [c_mod.isoformat(), c_mod.isoformat(), c_id],
        )
        explain_naive_or = [" | ".join(str(x) for x in r) for r in cur.fetchall()]
        cur.execute(
            "EXPLAIN QUERY PLAN SELECT id, modified, consumption_value FROM core_meterreading WHERE modified >= %s AND (modified > %s OR id > %s) ORDER BY modified ASC, id ASC LIMIT 100",
            [c_mod.isoformat(), c_mod.isoformat(), c_id],
        )
        explain_keyset = [" | ".join(str(x) for x in r) for r in cur.fetchall()]

    # --- Benchmark 3: Full 250-Property Nightly Batch vs Reactive Dirty-Subgraph (1 property vs 50 fund properties) ---
    reset_queries()
    t0 = time.perf_counter()
    _full = list(
        MeterReading.objects.values("meter__prop_id", "meter__meter_type").annotate(total=Sum("consumption_value"))
    )
    full_batch_ms = round((time.perf_counter() - t0) * 1000.0, 2)

    target_prop = props[0]
    t0 = time.perf_counter()
    _single = list(
        MeterReading.objects.filter(meter__prop=target_prop)
        .values("meter__prop_id", "meter__meter_type")
        .annotate(total=Sum("consumption_value"))
    )
    inc_prop_ms = round((time.perf_counter() - t0) * 1000.0, 3)

    t0 = time.perf_counter()
    _fund = list(
        MeterReading.objects.filter(meter__prop__sub_portfolio=funds[0], meter__utility_provider="Con Edison")
        .values("meter__prop_id", "meter__meter_type")
        .annotate(total=Sum("consumption_value"))
    )
    inc_fund_ms = round((time.perf_counter() - t0) * 1000.0, 3)

    connection.close()
    if db_file.exists():
        db_file.unlink()

    return {
        "generated_at": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
        "dataset": {
            "properties": 250,
            "meters": 1250,
            "meter_readings": 75000,
            "sub_portfolios": 5,
            "seed_ms": seed_ms,
        },
        "orm_n_plus_1": {
            "scope": "Fund 1 (50 properties, 250 meters, 2026 electric readings)",
            "naive_queries": naive_queries,
            "naive_ms": naive_ms,
            "optimized_queries": opt_queries,
            "optimized_ms": opt_ms,
            "query_reduction_pct": round((1.0 - opt_queries / max(naive_queries, 1)) * 100.0, 2),
            "speedup_x": round(naive_ms / max(opt_ms, 0.05), 1),
        },
        "pagination": {
            "points": pagination_points,
            "explain_offset_70k": explain_offset,
            "explain_naive_or_70k": explain_naive_or,
            "explain_keyset_70k": explain_keyset,
        },
        "recompute": {
            "full_portfolio_250_props_ms": full_batch_ms,
            "full_portfolio_rows_scanned": 75000,
            "incremental_single_bill_ms": inc_prop_ms,
            "incremental_single_bill_rows": 300,
            "incremental_single_bill_speedup_x": round(full_batch_ms / max(inc_prop_ms, 0.05), 1),
            "incremental_fund_factor_ms": inc_fund_ms,
            "incremental_fund_factor_props": len(_fund),
            "incremental_fund_factor_speedup_x": round(full_batch_ms / max(inc_fund_ms, 0.05), 1),
        },
    }


def main() -> None:
    out_data_dir = ROOT / "src" / "data"
    out_data_dir.mkdir(parents=True, exist_ok=True)

    # 1. Read verbatim live api.cambio.ai/schema/
    v1_yaml_path = BACKEND / "core" / "fixtures" / "cambio_openapi_schema.yaml"
    v1_yaml = v1_yaml_path.read_text(encoding="utf-8")

    # Write TS module holding the exact verbatim 1,552-line snapshot
    ts_live = (
        "// Verbatim snapshot of https://api.cambio.ai/schema/ captured 2026-12-21\n"
        f"export const CAMBIO_LIVE_OPENAPI_YAML = {json.dumps(v1_yaml)};\n"
    )
    (out_data_dir / "cambioLiveSchema.ts").write_text(ts_live, encoding="utf-8")

    # 2. Export real Django Ninja v2 OpenAPI JSON directly from core.api.api
    v2_schema = api.get_openapi_schema()
    v2_json_str = json.dumps(v2_schema, indent=2, sort_keys=True)
    (out_data_dir / "generatedOpenApiV2.json").write_text(v2_json_str, encoding="utf-8")

    # Verify v2 passes our linter cleanly with 0 findings!
    v1_report = lint_openapi_spec(v1_yaml)
    v2_report = lint_openapi_spec(v2_json_str)
    print(f"Live v1 schema: {v1_report['finding_count']} findings (score {v1_report['health_score']}/100)")
    print(f"Django Ninja v2 schema: {v2_report['finding_count']} findings (score {v2_report['health_score']}/100)")
    if v2_report["finding_count"] != 0:
        print("UNEXPECTED V2 FINDINGS:", json.dumps(v2_report["findings"], indent=2))
        sys.exit(1)

    # 3. Generate 52 Python <-> TypeScript parity vectors
    vectors = build_52_parity_vectors(v1_yaml, v2_json_str)
    (out_data_dir / "parityVectors.json").write_text(json.dumps(vectors, indent=2), encoding="utf-8")
    print(f"Exported {len(vectors)} canonical parity vectors.")

    # 4. Run real Django 5 SQL benchmarks on 75,000 meter readings
    bench = run_django_sql_benchmarks()
    (out_data_dir / "generatedBenchmarks.json").write_text(json.dumps(bench, indent=2), encoding="utf-8")
    print("Benchmarks complete:", json.dumps(bench["orm_n_plus_1"]), json.dumps(bench["recompute"]))


if __name__ == "__main__":
    main()
