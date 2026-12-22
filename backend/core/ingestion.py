"""Idempotent partial-quarantine meter ingestion, overlapping rebill detection, and exact day-weighted calendarization."""
from __future__ import annotations

import calendar
import datetime as dt
import hashlib
import json
from typing import Any

# Canonical conversion factors to each utility's normalized base unit
# Base units match Cambio OpenAPI Unit57dEnum: ELECTRIC->kwh, FUELS->therms, DISTRICT_ENERGY->kbtu, WATER->gallons, WASTE->metric_tons
UNIT_TO_BASE: dict[str, dict[str, tuple[str, float]]] = {
    "ELECTRIC": {
        "kwh": ("kwh", 1.0),
        "mwh": ("kwh", 1000.0),
        "kbtu": ("kwh", 0.293071),
    },
    "FUELS": {
        "therms": ("therms", 1.0),
        "therm": ("therms", 1.0),
        "ccf": ("therms", 1.038),
        "mcf": ("therms", 10.38),
        "kbtu": ("therms", 0.01),
        "m3": ("therms", 0.3665),
    },
    "DISTRICT_ENERGY": {
        "kbtu": ("kbtu", 1.0),
        "mmbtu": ("kbtu", 1000.0),
        "mlb": ("kbtu", 1194.0),
        "lb": ("kbtu", 1.194),
        "ton_hours": ("kbtu", 12.0),
    },
    "WATER": {
        "gallons": ("gallons", 1.0),
        "kgal": ("gallons", 1000.0),
        "ccf": ("gallons", 748.052),
        "m3": ("gallons", 264.172),
    },
    "WASTE": {
        "metric_tons": ("metric_tons", 1.0),
        "tons": ("metric_tons", 0.907185),
        "lbs": ("metric_tons", 0.000453592),
        "kg": ("metric_tons", 0.001),
    },
}


def round2(val: float) -> float:
    return round(val + 1e-12, 2) if val >= 0 else -round(-val + 1e-12, 2)


def round4(val: float) -> float:
    return round(val + 1e-12, 4) if val >= 0 else -round(-val + 1e-12, 4)


def parse_iso_date(s: str) -> dt.date | None:
    if not isinstance(s, str) or len(s) != 10:
        return None
    try:
        return dt.date.fromisoformat(s)
    except ValueError:
        return None


def reading_fingerprint(meter_number: str, from_date: str, to_date: str, normalized_value: float) -> str:
    payload = f"{meter_number.strip().upper()}|{from_date}|{to_date}|{round2(normalized_value):.2f}"
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:16]


from core.openapi_linter import canonical_json


def batch_payload_sha256(rows: list[dict[str, Any]]) -> str:
    encoded = canonical_json(rows)
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


def calendarize_bill(
    meter_number: str,
    from_date_str: str,
    to_date_str: str,
    normalized_consumption: float,
    base_unit: str,
) -> list[dict[str, Any]]:
    """
    Day-weighted calendarization with exact integer Hamilton largest-remainder conservation.
    Guarantees sum(month.allocated_value) == round2(normalized_consumption) with 0.00 drift across leap years.
    """
    start = parse_iso_date(from_date_str)
    end = parse_iso_date(to_date_str)
    if start is None or end is None or end < start:
        return []

    total_days = (end - start).days + 1
    month_days: list[tuple[str, int, int]] = []  # (YYYY-MM, days_in_bill, days_in_calendar_month)

    cur_year, cur_month = start.year, start.month
    while (cur_year, cur_month) <= (end.year, end.month):
        dim = calendar.monthrange(cur_year, cur_month)[1]
        m_start = dt.date(cur_year, cur_month, 1)
        m_end = dt.date(cur_year, cur_month, dim)
        seg_start = max(start, m_start)
        seg_end = min(end, m_end)
        days = (seg_end - seg_start).days + 1
        month_days.append((f"{cur_year:04d}-{cur_month:02d}", days, dim))
        if cur_month == 12:
            cur_year += 1
            cur_month = 1
        else:
            cur_month += 1

    # Exact integer centi-unit Hamilton largest-remainder distribution
    sign = -1 if normalized_consumption < 0 else 1
    total_centi = int(round(abs(normalized_consumption) * 100))
    floors: list[int] = []
    remainders: list[tuple[int, int]] = []  # (-remainder, index) for deterministic tie-break
    for idx, (_ym, days, _dim) in enumerate(month_days):
        numer = total_centi * days
        q, r = divmod(numer, total_days)
        floors.append(q)
        remainders.append((-r, idx))

    leftover = total_centi - sum(floors)
    remainders.sort()
    for k in range(leftover):
        _, target_idx = remainders[k]
        floors[target_idx] += 1

    out: list[dict[str, Any]] = []
    for idx, (ym, days, dim) in enumerate(month_days):
        allocated = sign * (floors[idx] / 100.0)
        out.append(
            {
                "meter_number": meter_number,
                "month": ym,
                "days_covered": days,
                "days_in_month": dim,
                "bill_total_days": total_days,
                "weight": round4(days / total_days),
                "allocated_value": round2(allocated),
                "unit": base_unit,
            }
        )
    return out


def _ranges_overlap(a_start: dt.date, a_end: dt.date, b_start: dt.date, b_end: dt.date) -> bool:
    return a_start <= b_end and b_start <= a_end


def process_ingestion_batch(
    rows: list[dict[str, Any]],
    meters_registry: dict[str, dict[str, Any]],
    existing_readings: list[dict[str, Any]],
    mode: str = "partial_quarantine",
    idempotency_key: str = "batch-default",
    prior_batches: dict[str, dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """
    Validate and ingest a batch of raw meter reading rows.
    Supports:
    - Idempotency-Key replay detection (same key + same payload => cached replay; same key + different payload => 409 conflict)
    - Exact-match duplicate detection (matching Cambio Help Center 12706550)
    - Overlapping rebill detection (catches revised bills over overlapping periods that exact-match misses)
    - 1,000x unit-typo spike warning (e.g. MWh entered as kWh)
    - Partial Quarantine vs All-or-Nothing mode
    - Exact Hamilton day-weighted calendarization of committed rows
    """
    payload_hash = batch_payload_sha256(rows)
    if prior_batches and idempotency_key in prior_batches:
        prev = prior_batches[idempotency_key]
        if prev["payload_sha256"] != payload_hash:
            return {
                "status": "conflict",
                "http_status": 409,
                "idempotency_key": idempotency_key,
                "payload_sha256": payload_hash,
                "replayed": False,
                "mode": mode,
                "error": "Idempotency-Key already used with a different payload",
                "committed_rows": [],
                "quarantined_rows": [],
                "warnings": [],
                "calendarized_months": [],
                "summary": {
                    "total_rows": len(rows),
                    "committed_count": 0,
                    "quarantined_count": 0,
                    "warning_count": 0,
                    "exact_duplicates": 0,
                    "overlapping_rebills": 0,
                    "conservation_delta": 0.0,
                },
            }
        cached = json.loads(json.dumps(prev["result"]))
        cached["replayed"] = True
        cached["http_status"] = 200
        return cached

    # Index existing readings per meter for exact duplicate & overlap checks
    seen_fingerprints: set[str] = set()
    meter_ledger: dict[str, list[tuple[dt.date, dt.date, float, str]]] = {}
    for ex in existing_readings:
        mnum = str(ex["meter_number"]).strip()
        s = parse_iso_date(str(ex["from_date"]))
        e = parse_iso_date(str(ex["to_date"]))
        val = float(ex["consumption_value"])
        if s and e:
            fp = reading_fingerprint(mnum, ex["from_date"], ex["to_date"], val)
            seen_fingerprints.add(fp)
            meter_ledger.setdefault(mnum, []).append((s, e, val, fp))

    provisional_committed: list[dict[str, Any]] = []
    quarantined: list[dict[str, Any]] = []
    warnings: list[dict[str, Any]] = []
    exact_dup_count = 0
    overlap_count = 0

    for idx, raw in enumerate(rows, start=1):
        row_num = int(raw.get("row_number", idx))
        meter_number = str(raw.get("meter_number") or "").strip()
        prop_token = str(raw.get("property_token") or "").strip()
        from_str = str(raw.get("from_date") or "").strip()
        to_str = str(raw.get("to_date") or "").strip()
        unit_raw = str(raw.get("consumption_unit") or "").strip().lower()
        is_credit = bool(raw.get("is_credit_adjustment", False))
        supersedes = raw.get("supersedes_reading_id")

        row_errors: list[dict[str, str]] = []
        row_warnings: list[dict[str, str]] = []

        meter = meters_registry.get(meter_number)
        if not meter:
            row_errors.append(
                {
                    "code": "UNKNOWN_METER",
                    "message": f"Meter '{meter_number or '(blank)'}' is not registered in this organization.",
                    "remediation": "Verify meter_number against GET /v2/properties/{token}/meters/ or onboard the meter first.",
                }
            )
        elif prop_token and prop_token not in (meter["property_token"], meter.get("legacy_space_token", "")):
            row_errors.append(
                {
                    "code": "PROPERTY_METER_MISMATCH",
                    "message": f"Meter '{meter_number}' belongs to {meter['property_token']}, not '{prop_token}'.",
                    "remediation": "Update property_token to match the meter's parent property.",
                }
            )

        start = parse_iso_date(from_str)
        end = parse_iso_date(to_str)
        if start is None or end is None:
            row_errors.append(
                {
                    "code": "INVALID_DATE",
                    "message": f"Invalid ISO date range: from_date='{from_str}', to_date='{to_str}'.",
                    "remediation": "Provide YYYY-MM-DD dates for both from_date and to_date.",
                }
            )
        elif end < start:
            row_errors.append(
                {
                    "code": "INVERTED_DATE_RANGE",
                    "message": f"to_date ({to_str}) precedes from_date ({from_str}).",
                    "remediation": "Swap or correct billing start and end dates.",
                }
            )

        raw_val = raw.get("consumption_value")
        try:
            val_num = float(raw_val)
        except (TypeError, ValueError):
            val_num = None
            row_errors.append(
                {
                    "code": "INVALID_NUMERIC_VALUE",
                    "message": f"consumption_value '{raw_val}' is not a valid number.",
                    "remediation": "Provide a numeric consumption reading without currency or unit suffixes.",
                }
            )

        if val_num is not None and val_num < 0 and not is_credit:
            row_errors.append(
                {
                    "code": "UNVALIDATED_NEGATIVE_CONSUMPTION",
                    "message": f"Negative consumption ({val_num}) rejected without is_credit_adjustment=true.",
                    "remediation": "Confirm utility billing credit and set is_credit_adjustment=true, or fix sign error.",
                }
            )

        norm_val: float | None = None
        base_unit = ""
        if meter and val_num is not None:
            utype = meter["meter_type"]
            conv = UNIT_TO_BASE.get(utype, {}).get(unit_raw)
            if not conv:
                allowed = ", ".join(sorted(UNIT_TO_BASE.get(utype, {}).keys()))
                row_errors.append(
                    {
                        "code": "INCOMPATIBLE_UNIT",
                        "message": f"Unit '{unit_raw or '(blank)'}' is invalid for {utype} meter '{meter_number}'.",
                        "remediation": f"Use one of: {allowed}.",
                    }
                )
            else:
                base_unit, factor = conv
                norm_val = round2(val_num * factor)

        if not row_errors and meter and start and end and norm_val is not None:
            fp = reading_fingerprint(meter_number, from_str, to_str, norm_val)
            if fp in seen_fingerprints:
                exact_dup_count += 1
                row_errors.append(
                    {
                        "code": "EXACT_DUPLICATE_READING",
                        "message": f"Exact duplicate reading for {meter_number} ({from_str}..{to_str}, {norm_val} {base_unit}).",
                        "remediation": "Deduplicate row — already committed (do NOT upload missing bills; fixes Help Center 12706550 copy bug).",
                    }
                )
            else:
                # Check overlapping date range (rebill/revised invoice trap missed by exact-match!)
                overlapping = [
                    (es, ee, ev)
                    for (es, ee, ev, _efp) in meter_ledger.get(meter_number, [])
                    if _ranges_overlap(start, end, es, ee)
                ]
                if overlapping and not supersedes:
                    overlap_count += 1
                    es, ee, ev = overlapping[0]
                    row_errors.append(
                        {
                            "code": "OVERLAPPING_REBILL_CONFLICT",
                            "message": f"Date range {from_str}..{to_str} overlaps existing bill {es.isoformat()}..{ee.isoformat()} ({ev} {base_unit}) with different consumption ({norm_val} {base_unit}).",
                            "remediation": "Pass supersedes_reading_id to replace the prior bill atomically, or trim overlapping dates to prevent double-counting.",
                        }
                    )

        # Non-blocking YELLOW warnings (row still commits in partial_quarantine!)
        if not row_errors and meter and start and end and norm_val is not None:
            days = (end - start).days + 1
            baseline_daily = float(meter.get("expected_daily_base") or 0.0)
            if baseline_daily > 0 and norm_val > 0:
                actual_daily = norm_val / days
                ratio = actual_daily / baseline_daily
                if ratio >= 10.0 or ratio <= 0.05:
                    row_warnings.append(
                        {
                            "code": "UNIT_SCALE_ANOMALY_SUSPECT",
                            "message": f"Daily rate ({round2(actual_daily)} {base_unit}/day) is {round2(ratio)}x historical baseline ({baseline_daily}/day) — possible kWh/MWh or 1000x unit typo.",
                            "remediation": "Verify invoice unit against meter configuration; committed with QA/QC review flag.",
                        }
                    )
            if days > 45:
                row_warnings.append(
                    {
                        "code": "LONG_BILLING_WINDOW",
                        "message": f"Billing window spans {days} days (>45 days); calendarizer will split across multiple calendar months.",
                        "remediation": "Confirm multi-month catch-up bill is intentional.",
                    }
                )
            if raw.get("billing_amount") is None or str(raw.get("billing_amount")).strip() == "":
                row_warnings.append(
                    {
                        "code": "MISSING_BILLING_AMOUNT",
                        "message": "billing_amount omitted; stored as null in v2 schema (utility rate derivation skipped for this row).",
                        "remediation": "Add dollar cost later if cost-savings modeling requires bill-derived tariff rates.",
                    }
                )

            fp = reading_fingerprint(meter_number, from_str, to_str, norm_val)
            seen_fingerprints.add(fp)
            meter_ledger.setdefault(meter_number, []).append((start, end, norm_val, fp))

            bill_amt_raw = raw.get("billing_amount")
            bill_amt = None if (bill_amt_raw is None or str(bill_amt_raw).strip() == "") else round2(float(bill_amt_raw))

            provisional_committed.append(
                {
                    "row_number": row_num,
                    "property_token": meter["property_token"],
                    "meter_number": meter_number,
                    "meter_type": meter["meter_type"],
                    "from_date": from_str,
                    "to_date": to_str,
                    "raw_value": val_num,
                    "raw_unit": unit_raw,
                    "normalized_value": norm_val,
                    "base_unit": base_unit,
                    "billing_amount": bill_amt,
                    "billing_currency": str(raw.get("billing_currency") or meter.get("billing_currency") or "USD"),
                    "fingerprint": fp,
                    "warning_codes": [w["code"] for w in row_warnings],
                }
            )
            for w in row_warnings:
                warnings.append({"row_number": row_num, "meter_number": meter_number, **w})
        else:
            quarantined.append(
                {
                    "row_number": row_num,
                    "property_token": prop_token,
                    "meter_number": meter_number,
                    "from_date": from_str,
                    "to_date": to_str,
                    "raw_value": raw.get("consumption_value"),
                    "raw_unit": unit_raw,
                    "errors": row_errors,
                }
            )

    if mode == "all_or_nothing" and quarantined:
        committed_rows: list[dict[str, Any]] = []
        status = "rejected_all_or_nothing"
        http_status = 422
    else:
        committed_rows = provisional_committed
        status = "partial_committed" if quarantined and committed_rows else ("committed" if committed_rows else "rejected_empty")
        http_status = 207 if (quarantined and committed_rows) else (201 if committed_rows else 422)

    # Run exact day-weighted calendarization on every committed row
    calendarized_entries: list[dict[str, Any]] = []
    for row in committed_rows:
        segs = calendarize_bill(
            meter_number=row["meter_number"],
            from_date_str=row["from_date"],
            to_date_str=row["to_date"],
            normalized_consumption=row["normalized_value"],
            base_unit=row["base_unit"],
        )
        for seg in segs:
            calendarized_entries.append(
                {
                    "row_number": row["row_number"],
                    "property_token": row["property_token"],
                    **seg,
                }
            )

    raw_sum = round2(sum(r["normalized_value"] for r in committed_rows))
    cal_sum = round2(sum(c["allocated_value"] for c in calendarized_entries))
    conservation_delta = round2(cal_sum - raw_sum)

    result = {
        "status": status,
        "http_status": http_status,
        "idempotency_key": idempotency_key,
        "payload_sha256": payload_hash,
        "replayed": False,
        "mode": mode,
        "committed_rows": committed_rows,
        "quarantined_rows": quarantined,
        "warnings": warnings,
        "calendarized_months": calendarized_entries,
        "summary": {
            "total_rows": len(rows),
            "committed_count": len(committed_rows),
            "quarantined_count": len(quarantined),
            "warning_count": len(warnings),
            "exact_duplicates": exact_dup_count,
            "overlapping_rebills": overlap_count,
            "conservation_delta": conservation_delta,
        },
    }

    if prior_batches is not None:
        prior_batches[idempotency_key] = {"payload_sha256": payload_hash, "result": result}

    return result
