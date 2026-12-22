"""Deterministic OpenAPI 3.x schema linter grounded in Cambio's live api.cambio.ai/schema/."""
from __future__ import annotations

import hashlib
import json
import re
from typing import Any

import yaml


def _normalize_jcs(obj: Any) -> Any:
    if isinstance(obj, bool) or obj is None or isinstance(obj, (str, int)):
        return obj
    if isinstance(obj, float):
        if obj == 0.0:
            return 0
        return int(obj) if obj.is_integer() else obj
    if isinstance(obj, list):
        return [_normalize_jcs(x) for x in obj]
    if isinstance(obj, dict):
        return {k: _normalize_jcs(v) for k, v in sorted(obj.items())}
    return obj


def canonical_json(obj: Any) -> str:
    return json.dumps(_normalize_jcs(obj), sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def canonical_sha256(obj: Any) -> str:
    return hashlib.sha256(canonical_json(obj).encode("utf-8")).hexdigest()


def _find_line(lines: list[str], needle: str) -> int:
    for idx, line in enumerate(lines, start=1):
        if needle in line:
            return idx
    return 1


def _canonical_shape(schema: dict[str, Any]) -> str:
    props = schema.get("properties")
    if not isinstance(props, dict) or not props:
        return ""
    norm = {}
    for k in sorted(props.keys()):
        v = props[k] if isinstance(props[k], dict) else {}
        items = v.get("items") if isinstance(v.get("items"), dict) else {}
        norm[k] = {
            "type": v.get("type"),
            "nullable": bool(v.get("nullable", False)),
            "ref": v.get("$ref"),
            "items": items.get("$ref") or items.get("type"),
        }
    return canonical_json(norm)


def lint_openapi_spec(raw_text: str) -> dict[str, Any]:
    """Lint an OpenAPI 3.x YAML or JSON string against 12 Cambio backend contract rules."""
    lines = raw_text.splitlines()
    spec = yaml.safe_load(raw_text)
    if not isinstance(spec, dict):
        raise ValueError("OpenAPI document must parse to a mapping")

    paths: dict[str, Any] = spec.get("paths") or {}
    schemas: dict[str, Any] = (spec.get("components") or {}).get("schemas") or {}
    info_desc: str = str((spec.get("info") or {}).get("description") or "")

    findings: list[dict[str, Any]] = []

    # 1. UNIT_ENUM_DRIFT — conflicting area unit vocabularies (sf/sqm vs sqft/square_meters)
    area_enums: dict[str, list[str]] = {}
    for name, sdef in schemas.items():
        if isinstance(sdef, dict) and isinstance(sdef.get("enum"), list):
            vals = sorted(str(v) for v in sdef["enum"])
            if set(vals) in ({"sf", "sqm"}, {"sqft", "square_meters"}):
                area_enums[name] = vals
    distinct_area_sets = {tuple(v) for v in area_enums.values()}
    if len(distinct_area_sets) > 1:
        names = sorted(area_enums.keys())
        findings.append(
            {
                "id": "UNIT_ENUM_DRIFT",
                "severity": "error",
                "category": "Schema Drift",
                "title": "Conflicting area unit enums across sibling property endpoints",
                "evidence": ", ".join(f"{n}=[{','.join(area_enums[n])}]" for n in names),
                "line": _find_line(lines, f"{names[0]}:"),
                "impact": "Clients parsing Property.area_unit ('sf') and Certification.floor_area_covered_unit ('sqft') must maintain divergent parsers for the same physical unit.",
                "fix": "Unify all area unit fields on a single canonical AreaUnitEnum ('sf' | 'sqm') across Django Ninja schemas.",
            }
        )

    # 2. DUPLICATE_STRUCTURAL_SCHEMAS — identical object shapes registered multiple times
    shape_map: dict[str, list[str]] = {}
    for name, sdef in schemas.items():
        if isinstance(sdef, dict) and sdef.get("type") == "object":
            shape = _canonical_shape(sdef)
            if shape:
                shape_map.setdefault(shape, []).append(name)
    dup_groups = [sorted(names) for names in shape_map.values() if len(names) > 1]
    dup_groups.sort()
    if dup_groups:
        primary = dup_groups[0]
        findings.append(
            {
                "id": "DUPLICATE_STRUCTURAL_SCHEMAS",
                "severity": "warning",
                "category": "Serializer Debt",
                "title": "Identical object schemas duplicated by serializer collisions",
                "evidence": "; ".join(" == ".join(g) for g in dup_groups),
                "line": _find_line(lines, f"{primary[0]}:"),
                "impact": "Code generators emit redundant TypeScript/Python types for identical PortfolioMetricsGroup payloads.",
                "fix": "Share one reusable PortfolioMetricsGroup Pydantic Schema across all portfolio-metrics Ninja endpoints.",
            }
        )

    # 3. DIVERGENT_FRACTION_BOUNDS — fraction schemas with inconsistent [0, 1] validation
    frac_schemas = {
        name: sdef
        for name, sdef in schemas.items()
        if "fraction" in name.lower() and isinstance(sdef, dict) and "value" in (sdef.get("properties") or {})
    }
    if len(frac_schemas) >= 2:
        bounded = sorted(
            n for n, s in frac_schemas.items() if "minimum" in (s["properties"]["value"] or {})
        )
        unbounded = sorted(
            n for n, s in frac_schemas.items() if "minimum" not in (s["properties"]["value"] or {})
        )
        if bounded and unbounded:
            findings.append(
                {
                    "id": "DIVERGENT_FRACTION_BOUNDS",
                    "severity": "warning",
                    "category": "Validation Gap",
                    "title": "Equivalent fraction schemas disagree on [0, 1] bounds",
                    "evidence": f"bounded={','.join(bounded)}; unbounded={','.join(unbounded)}",
                    "line": _find_line(lines, f"{unbounded[0]}:"),
                    "impact": "Some endpoints clamp ratios to [0, 1] while sibling certification/rating fraction schemas omit numeric bounds.",
                    "fix": "Use one FractionValue schema with Field(ge=0.0, le=1.0) everywhere.",
                }
            )

    # 4. HASHED_ENUM_COLLISION — drf-spectacular 3-hex-char collision suffix enums
    hashed_enums = sorted(
        name for name in schemas.keys() if re.search(r"[A-Za-z][0-9a-fA-F]{3}Enum$", name)
    )
    if hashed_enums:
        findings.append(
            {
                "id": "HASHED_ENUM_COLLISION",
                "severity": "error",
                "category": "Serializer Debt",
                "title": "Hashed drf-spectacular collision enums leaked into public contract",
                "evidence": ", ".join(hashed_enums),
                "line": _find_line(lines, f"{hashed_enums[0]}:"),
                "impact": "Auto-hashed names like AreaUnitA45Enum and Unit57dEnum silently break generated SDKs whenever field choices change.",
                "fix": "Define explicit StrEnum classes (AreaUnitEnum, ConsumptionUnitEnum) shared across Ninja schemas.",
            }
        )

    # 5. PRIVATE_UNDERSCORE_SCHEMA_LEAK — private `_`-prefixed serializers in OpenAPI components
    private_schemas = sorted(name for name in schemas.keys() if name.startswith("_"))
    if private_schemas:
        findings.append(
            {
                "id": "PRIVATE_UNDERSCORE_SCHEMA_LEAK",
                "severity": "warning",
                "category": "Serializer Debt",
                "title": "Private underscore-prefixed serializers exposed in public OpenAPI schema",
                "evidence": f"{len(private_schemas)} schemas: {', '.join(private_schemas[:5])}{'...' if len(private_schemas) > 5 else ''}",
                "line": _find_line(lines, f"{private_schemas[0]}:"),
                "impact": "Internal DRF helper serializers leak into Redoc navigation and client codegen namespaces.",
                "fix": "Expose named public Pydantic models (CarbonEmissions, DateRange, UtilityBlock, DataCoverageResponse).",
            }
        )

    # 6. UNTYPED_METER_ENUM_FIELDS — Meter schema uses raw string for consumption_unit / billing_currency
    meter_schema = schemas.get("CambioApiMeter") or schemas.get("MeterOut")
    if isinstance(meter_schema, dict):
        mprops = meter_schema.get("properties") or {}
        untyped = []
        for field in ("consumption_unit", "billing_currency"):
            fdef = mprops.get(field)
            if isinstance(fdef, dict) and fdef.get("type") == "string" and "$ref" not in fdef and "allOf" not in fdef and "anyOf" not in fdef:
                untyped.append(field)
        if untyped:
            findings.append(
                {
                    "id": "UNTYPED_METER_ENUM_FIELDS",
                    "severity": "warning",
                    "category": "Schema Drift",
                    "title": "Meter unit and currency fields are untyped strings instead of enums",
                    "evidence": f"CambioApiMeter loose string fields: {', '.join(untyped)}",
                    "line": _find_line(lines, "CambioApiMeter:"),
                    "impact": "Meters return unconstrained strings while MeterReading enforces ConsumptionUnit/DisplayCurrency enums.",
                    "fix": "Reference ConsumptionUnitEnum and CurrencyEnum on MeterOut.",
                }
            )

    # 7. MISSING_ESTIMATION_PROVENANCE — MeterReading omits is_estimated / estimation_pathway
    reading_schema = schemas.get("CambioApiMeterReading") or schemas.get("MeterReadingOut")
    if isinstance(reading_schema, dict):
        rprops = reading_schema.get("properties") or {}
        if "is_estimated" not in rprops:
            findings.append(
                {
                    "id": "MISSING_ESTIMATION_PROVENANCE",
                    "severity": "error",
                    "category": "Data Integrity",
                    "title": "MeterReading omits is_estimated and estimation_pathway provenance",
                    "evidence": "CambioApiMeterReading properties lack is_estimated / estimation_pathway (required by Help Center 16157185)",
                    "line": _find_line(lines, "CambioApiMeterReading:"),
                    "impact": "Downstream warehouse/BI pipelines cannot distinguish observed meter readings from 5P weather-estimated rows, risking illegal REC attribution on estimates.",
                    "fix": "Add is_estimated: bool and estimation_pathway: Optional[EstimationPathwayEnum] to MeterReadingOut.",
                }
            )

    # 8. MISSING_DUAL_EMISSIONS_SPLIT — Property emissions lack location_based vs market_based
    emission_schema = schemas.get("CambioApiEmission") or schemas.get("PropertyEmissionOut")
    if isinstance(emission_schema, dict):
        eprops = emission_schema.get("properties") or {}
        if "location_based" not in eprops or "market_based" not in eprops:
            findings.append(
                {
                    "id": "MISSING_DUAL_EMISSIONS_SPLIT",
                    "severity": "error",
                    "category": "Domain Parity",
                    "title": "Property emissions endpoint omits location-based vs market-based split",
                    "evidence": "CambioApiEmission returns single emissions block without location_based/market_based parity",
                    "line": _find_line(lines, "CambioApiEmission:"),
                    "impact": "Portfolio consumption-emissions separates location_based and market_based, but per-property /emissions/ cannot distinguish supplier-specific market-based Scope 2.",
                    "fix": "Expose both location_based and market_based CarbonMethodology blocks on PropertyEmissionOut.",
                }
            )

    # 9. OVERLY_STRICT_REQUIRED_NULLABILITY — billing_amount and address.line_2 non-nullable
    strict_fields: list[str] = []
    if isinstance(reading_schema, dict):
        ba = (reading_schema.get("properties") or {}).get("billing_amount") or {}
        if "billing_amount" in (reading_schema.get("required") or []) and not ba.get("nullable") and "anyOf" not in ba:
            strict_fields.append("CambioApiMeterReading.billing_amount")
    addr_schema = schemas.get("CambioApiAddress") or schemas.get("AddressOut")
    if isinstance(addr_schema, dict):
        l2 = (addr_schema.get("properties") or {}).get("line_2") or {}
        if "line_2" in (addr_schema.get("required") or []) and not l2.get("nullable") and "anyOf" not in l2:
            strict_fields.append("CambioApiAddress.line_2")
    if strict_fields:
        findings.append(
            {
                "id": "OVERLY_STRICT_REQUIRED_NULLABILITY",
                "severity": "warning",
                "category": "Validation Gap",
                "title": "Optional submeter cost and address line_2 are required non-nullable",
                "evidence": ", ".join(strict_fields),
                "line": _find_line(lines, "billing_amount:"),
                "impact": "Submeters, tenant-paid meters, and estimated rows without dollar bills must either fabricate 0.0 or violate the schema.",
                "fix": "Make billing_amount: Optional[float] and line_2: Optional[str] explicitly nullable.",
            }
        )

    # 10. DUAL_PROPERTY_TOKEN_DEBT — partners endpoint accepts both s_ and p_ tokens
    partners_get = (paths.get("/v1/partners/") or {}).get("get") or {}
    dual_token_hit = False
    for param in partners_get.get("parameters") or []:
        desc = str(param.get("description") or "")
        if "s_" in desc and "p_" in desc:
            dual_token_hit = True
            break
    if dual_token_hit:
        findings.append(
            {
                "id": "DUAL_PROPERTY_TOKEN_DEBT",
                "severity": "warning",
                "category": "Legacy Migration Debt",
                "title": "Dual Space (s_) vs Property (p_) token convention leaked in public API",
                "evidence": "/v1/partners/ property_token accepts both legacy s_ and native p_ tokens",
                "line": _find_line(lines, "native"),
                "impact": "External integrators reconciling property_token across endpoints encounter two identifier prefixes for the same asset.",
                "fix": "Standardize canonical p_ tokens on all v2 responses while transparently resolving legacy s_ aliases via a single middleware resolver.",
            }
        )

    # 11. UNDECLARED_VALIDATED_QUERY_PARAMS — asset-status validates start_date/end_date without declaring them
    asset_status_get = (paths.get("/v1/portfolio-metrics/asset-status/") or {}).get("get") or {}
    as_desc = str(asset_status_get.get("description") or "")
    as_params = {p.get("name") for p in (asset_status_get.get("parameters") or []) if isinstance(p, dict)}
    if "start_date" in as_desc and "start_date" not in as_params:
        findings.append(
            {
                "id": "UNDECLARED_VALIDATED_QUERY_PARAMS",
                "severity": "warning",
                "category": "Contract Accuracy",
                "title": "Snapshot endpoint validates start_date/end_date without declaring them",
                "evidence": "/v1/portfolio-metrics/asset-status/ description warns start_date/end_date must be valid dates, yet neither is declared in parameters",
                "line": _find_line(lines, "/v1/portfolio-metrics/asset-status/:"),
                "impact": "Snapshot endpoints behave inconsistently (some silently ignore dates, asset-status validates undeclared params).",
                "fix": "Explicitly reject unknown query params or document uniform snapshot query schemas across all snapshot endpoints.",
            }
        )

    # 12. OFFSET_SYNC_AND_ERROR_CONTRACT_GAPS — offset+modified_after drift, 1-day sync delay, read-only, missing error schemas
    offset_with_mod = 0
    missing_errors = 0
    total_ops = 0
    has_write_op = False
    for p_path, methods in paths.items():
        if not isinstance(methods, dict):
            continue
        for method, op in methods.items():
            if method.lower() not in ("get", "post", "put", "patch", "delete"):
                continue
            total_ops += 1
            if method.lower() in ("post", "put", "patch", "delete"):
                has_write_op = True
            pnames = {p.get("name") for p in (op.get("parameters") or []) if isinstance(p, dict)}
            if "offset" in pnames and "modified_after" in pnames:
                offset_with_mod += 1
            resps = set((op.get("responses") or {}).keys())
            if not (resps & {"400", "401", "403", "404", "422", "429"}):
                missing_errors += 1

    has_one_day_lag = "one-day delay" in info_desc.lower()
    if offset_with_mod > 0 or has_one_day_lag or (not has_write_op and total_ops > 0) or missing_errors > 0:
        parts = []
        if offset_with_mod:
            parts.append(f"{offset_with_mod} endpoints combine OFFSET with modified_after")
        if has_one_day_lag:
            parts.append("documented 1-day API sync delay")
        if not has_write_op:
            parts.append("0 write/ingestion endpoints")
        if missing_errors:
            parts.append(f"{missing_errors}/{total_ops} operations omit 4xx error schemas")
        findings.append(
            {
                "id": "OFFSET_SYNC_AND_ERROR_CONTRACT_GAPS",
                "severity": "error",
                "category": "Performance & Sync",
                "title": "OFFSET pagination drift, 1-day sync lag, read-only surface, and missing error schemas",
                "evidence": "; ".join(parts),
                "line": _find_line(lines, "one-day delay") if has_one_day_lag else 1,
                "impact": "OFFSET scans degrade linearly on large meter tables and skip/duplicate rows during concurrent incremental syncs; 1-day ETL lag prevents near-real-time BI and webhook integration.",
                "fix": "Adopt keyset cursor pagination (modified_at, id), transactional outbox incremental sync, idempotent POST ingestion, and uniform ErrorEnvelope 400/401/404/429 responses.",
            }
        )

    errors = sum(1 for f in findings if f["severity"] == "error")
    warnings = sum(1 for f in findings if f["severity"] == "warning")
    score = max(0, 100 - errors * 10 - warnings * 4)

    return {
        "title": str((spec.get("info") or {}).get("title") or "Unknown API"),
        "version": str((spec.get("info") or {}).get("version") or "0.0.0"),
        "endpoint_count": len(paths),
        "schema_count": len(schemas),
        "error_count": errors,
        "warning_count": warnings,
        "finding_count": len(findings),
        "health_score": score,
        "findings": findings,
    }
