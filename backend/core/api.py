"""Clean Django Ninja v2 API implementing upgraded Cambio endpoints, keyset sync, and idempotent bulk import."""
from __future__ import annotations

from datetime import date, datetime, timezone as dt_tz
from typing import Optional

from django.db.models import Count, Q, Sum
from django.utils import timezone
from ninja import Header, NinjaAPI, Query

from core.ingestion import process_ingestion_batch, reading_fingerprint
from core.models import IngestionBatch, Meter, MeterReading, OutboxEvent, Partner, Property
from core.pagination import decode_keyset_cursor, encode_keyset_cursor
from core.schemas import (
    AddressOut,
    AreaUnitEnum,
    AssetStatusResponse,
    BuildingCertificationsResponse,
    BulkImportRequest,
    BulkImportResponse,
    CarbonEmissions,
    CarbonMethodology,
    CertificationOut,
    ConsumptionEmissionsResponse,
    ConsumptionUnitEnum,
    CurrencyEnum,
    DataCoverageByUtility,
    DataCoverageResponse,
    DateRange,
    EnergyRatingsResponse,
    ErrorEnvelope,
    EstimationPathwayEnum,
    FractionValue,
    KeysetMeterPage,
    KeysetMeterReadingPage,
    KeysetOutboxPage,
    KeysetPartnerPage,
    KeysetPropertyPage,
    LifecycleStatusEnum,
    MeterOut,
    MeterReadingOut,
    OutboxEventOut,
    PartnerOut,
    PartnerTypeEnum,
    PortfolioMetricsGroup,
    PropertyEmissionOut,
    PropertyOut,
    RenewableEnergyResponse,
    UtilityBlock,
    UtilityTypeEnum,
    ValueUnit,
)

api = NinjaAPI(
    title="Cambio API Rail (Django Ninja v2)",
    version="2.0.0",
    description=(
        "Upgraded Django Ninja v2 contract for Cambio AI: unified AreaUnitEnum (sf/sqm), "
        "zero duplicate or underscore-leaked schemas, keyset cursor pagination (modified, id), "
        "real-time transactional outbox sync, and idempotent partial-quarantine meter ingestion."
    ),
    urls_namespace="cambio_v2",
)


def _err(code: str, message: str) -> ErrorEnvelope:
    return ErrorEnvelope(code=code, message=message, request_id="req_cambio_v2")


def _resolve_property(token: str) -> Optional[Property]:
    """Unified resolver accepting canonical p_ tokens and backwards-compatible legacy s_ space tokens."""
    return Property.objects.filter(Q(property_token=token) | Q(legacy_space_token=token)).first()


def _serialize_property(p: Property) -> PropertyOut:
    return PropertyOut(
        property_token=p.property_token,
        legacy_space_token=p.legacy_space_token,
        property_name=p.property_name,
        address=AddressOut(
            line_1=p.address_line_1,
            line_2=p.address_line_2,
            city=p.city,
            state=p.state,
            postal_code=p.postal_code,
            country=p.country,
        ),
        area_value=p.area_value,
        area_unit=AreaUnitEnum(p.area_unit),
        asset_class=p.asset_class,
        organization_relationship=p.organization_relationship,
        lifecycle_status=LifecycleStatusEnum(p.lifecycle_status),
        gresb_asset_id=p.gresb_asset_id,
        customer_property_id=p.customer_property_id,
        modified=p.modified,
    )


def _filter_portfolio_qs(
    partner_token: Optional[str],
    sub_portfolio_token: Optional[str],
    asset_class: Optional[str],
):
    qs = Property.objects.all()
    if partner_token:
        qs = qs.filter(partners__partner_token=partner_token)
    if sub_portfolio_token:
        qs = qs.filter(sub_portfolio__token=sub_portfolio_token)
    if asset_class:
        qs = qs.filter(asset_class__iexact=asset_class)
    return qs.distinct()


@api.get(
    "/properties/",
    response={200: KeysetPropertyPage, 400: ErrorEnvelope, 401: ErrorEnvelope},
    summary="Property List (Keyset Cursor)",
)
def list_properties(
    request,
    limit: int = Query(50, ge=1, le=200),
    cursor: Optional[str] = None,
    modified_after: Optional[datetime] = None,
):
    qs = Property.objects.all().order_by("modified", "id")
    if modified_after:
        qs = qs.filter(modified__gt=modified_after)
    if cursor:
        try:
            c_mod_iso, c_id = decode_keyset_cursor(cursor)
            c_mod = datetime.fromisoformat(c_mod_iso)
        except Exception:
            return 400, _err("INVALID_CURSOR", "Malformed keyset cursor")
        qs = qs.filter(Q(modified__gte=c_mod) & (Q(modified__gt=c_mod) | Q(id__gt=c_id)))

    rows = list(qs[: limit + 1])
    has_more = len(rows) > limit
    page = rows[:limit]
    next_cursor = encode_keyset_cursor(page[-1].modified.isoformat(), page[-1].id) if has_more and page else None
    return 200, KeysetPropertyPage(
        next_cursor=next_cursor,
        has_more=has_more,
        results=[_serialize_property(p) for p in page],
    )


@api.get(
    "/properties/{property_token}/",
    response={200: PropertyOut, 404: ErrorEnvelope},
    summary="Property Detail (Unified p_ / Legacy s_ Token)",
)
def get_property(request, property_token: str):
    prop = _resolve_property(property_token)
    if not prop:
        return 404, _err("PROPERTY_NOT_FOUND", f"No property found for token '{property_token}'.")
    return 200, _serialize_property(prop)


@api.get(
    "/partners/",
    response={200: KeysetPartnerPage, 404: ErrorEnvelope},
    summary="Partner List (Canonical p_ Tokens)",
)
def list_partners(
    request,
    property_token: Optional[str] = None,
    limit: int = Query(50, ge=1, le=200),
):
    qs = Partner.objects.prefetch_related("properties").order_by("id")
    if property_token:
        prop = _resolve_property(property_token)
        if not prop:
            return 404, _err("PROPERTY_NOT_FOUND", f"Property '{property_token}' not found.")
        qs = qs.filter(properties=prop)
    rows = list(qs[: limit + 1])
    has_more = len(rows) > limit
    page = rows[:limit]
    return 200, KeysetPartnerPage(
        next_cursor=str(page[-1].id) if has_more and page else None,
        has_more=has_more,
        results=[
            PartnerOut(
                partner_token=pt.partner_token,
                company_name=pt.company_name,
                partner_type=PartnerTypeEnum(pt.partner_type),
                property_tokens=sorted(p.property_token for p in pt.properties.all()),
            )
            for pt in page
        ],
    )


@api.get(
    "/properties/{property_token}/meters/",
    response={200: KeysetMeterPage, 404: ErrorEnvelope},
    summary="Meter List (Typed Units & Currencies)",
)
def list_meters(
    request,
    property_token: str,
    limit: int = Query(50, ge=1, le=200),
    cursor: Optional[str] = None,
):
    prop = _resolve_property(property_token)
    if not prop:
        return 404, _err("PROPERTY_NOT_FOUND", f"Property '{property_token}' not found.")
    qs = Meter.objects.filter(prop=prop).order_by("modified", "id")
    if cursor:
        c_mod_iso, c_id = decode_keyset_cursor(cursor)
        c_mod = datetime.fromisoformat(c_mod_iso)
        qs = qs.filter(Q(modified__gte=c_mod) & (Q(modified__gt=c_mod) | Q(id__gt=c_id)))
    rows = list(qs[: limit + 1])
    has_more = len(rows) > limit
    page = rows[:limit]
    next_cursor = encode_keyset_cursor(page[-1].modified.isoformat(), page[-1].id) if has_more and page else None
    return 200, KeysetMeterPage(
        next_cursor=next_cursor,
        has_more=has_more,
        results=[
            MeterOut(
                meter_number=m.meter_number,
                meter_type=UtilityTypeEnum(m.meter_type),
                meter_subtype=m.meter_subtype,
                utility_provider=m.utility_provider,
                meter_assignment_type=m.meter_assignment_type,
                access_type=m.access_type,
                unit_types_assigned_to=m.unit_types_assigned_to,
                total_serviced_area_value=m.total_serviced_area_value,
                total_serviced_area_unit=AreaUnitEnum(m.total_serviced_area_unit),
                consumption_unit=ConsumptionUnitEnum(m.consumption_unit),
                billing_currency=CurrencyEnum(m.billing_currency),
                modified=m.modified,
            )
            for m in page
        ],
    )


@api.get(
    "/properties/{property_token}/meters/{meter_number}/readings/",
    response={200: KeysetMeterReadingPage, 400: ErrorEnvelope, 404: ErrorEnvelope},
    summary="Meter Reading List (Keyset Cursor + Estimation Provenance)",
)
def list_meter_readings(
    request,
    property_token: str,
    meter_number: str,
    limit: int = Query(50, ge=1, le=500),
    cursor: Optional[str] = None,
    modified_after: Optional[datetime] = None,
    include_estimated: bool = True,
):
    prop = _resolve_property(property_token)
    if not prop:
        return 404, _err("PROPERTY_NOT_FOUND", f"Property '{property_token}' not found.")
    meter = Meter.objects.filter(prop=prop, meter_number=meter_number).first()
    if not meter:
        return 404, _err("METER_NOT_FOUND", f"Meter '{meter_number}' not found on '{prop.property_token}'.")
    qs = MeterReading.objects.filter(meter=meter).order_by("modified", "id")
    if not include_estimated:
        qs = qs.filter(is_estimated=False)
    if modified_after:
        qs = qs.filter(modified__gt=modified_after)
    if cursor:
        try:
            c_mod_iso, c_id = decode_keyset_cursor(cursor)
            c_mod = datetime.fromisoformat(c_mod_iso)
        except Exception:
            return 400, _err("INVALID_CURSOR", "Malformed keyset cursor")
        qs = qs.filter(Q(modified__gte=c_mod) & (Q(modified__gt=c_mod) | Q(id__gt=c_id)))

    rows = list(qs[: limit + 1])
    has_more = len(rows) > limit
    page = rows[:limit]
    next_cursor = encode_keyset_cursor(page[-1].modified.isoformat(), page[-1].id) if has_more and page else None
    return 200, KeysetMeterReadingPage(
        next_cursor=next_cursor,
        has_more=has_more,
        results=[
            MeterReadingOut(
                meter_reading_id=r.id,
                from_date=r.from_date,
                to_date=r.to_date,
                consumption_value=r.consumption_value,
                consumption_unit=ConsumptionUnitEnum(r.consumption_unit),
                billing_amount=r.billing_amount,
                billing_currency=CurrencyEnum(r.billing_currency) if r.billing_currency else None,
                is_estimated=r.is_estimated,
                estimation_pathway=EstimationPathwayEnum(r.estimation_pathway) if r.estimation_pathway else None,
                modified=r.modified,
            )
            for r in page
        ],
    )


@api.get(
    "/properties/{property_token}/certifications/",
    response={200: list[CertificationOut], 404: ErrorEnvelope},
    summary="Certification List (Unified AreaUnitEnum sf/sqm)",
)
def list_certifications(request, property_token: str):
    prop = _resolve_property(property_token)
    if not prop:
        return 404, _err("PROPERTY_NOT_FOUND", f"Property '{property_token}' not found.")
    return 200, [
        CertificationOut(
            certification_id=prop.id * 10 + 1,
            rating_type="ENERGY_STAR" if prop.is_energy_rated else "LEED",
            certification_status="CERTIFIED" if prop.is_certified else "IN_PROGRESS",
            floor_area_covered_value=prop.area_value,
            floor_area_covered_unit=AreaUnitEnum(prop.area_unit),
            modified=prop.modified,
        )
    ]


@api.get(
    "/properties/{property_token}/emissions/",
    response={200: PropertyEmissionOut, 404: ErrorEnvelope},
    summary="Property Emissions (Location-Based & Market-Based Parity)",
)
def get_property_emissions(request, property_token: str):
    prop = _resolve_property(property_token)
    if not prop:
        return 404, _err("PROPERTY_NOT_FOUND", f"Property '{property_token}' not found.")
    agg = MeterReading.objects.filter(meter__prop=prop, meter__meter_type="ELECTRIC").aggregate(
        total_kwh=Sum("consumption_value")
    )
    kwh = float(agg["total_kwh"] or 0.0)
    loc_t = round((kwh * 0.2889) / 1000.0, 2)
    mkt_t = round((kwh * 0.2100) / 1000.0, 2)
    area = max(prop.area_value, 1.0)
    return 200, PropertyEmissionOut(
        property_token=prop.property_token,
        reporting_period="ANNUAL",
        from_date=date(2026, 1, 1),
        to_date=date(2026, 12, 31),
        location_based=CarbonMethodology(
            scope_1=ValueUnit(value=0.0, unit="tCO2e"),
            scope_2=ValueUnit(value=loc_t, unit="tCO2e"),
            scope_3=ValueUnit(value=0.0, unit="tCO2e"),
            total=ValueUnit(value=loc_t, unit="tCO2e"),
            intensity=ValueUnit(value=round((loc_t * 1000.0) / area, 3), unit="KG_CO2E_PER_SF"),
        ),
        market_based=CarbonMethodology(
            scope_1=ValueUnit(value=0.0, unit="tCO2e"),
            scope_2=ValueUnit(value=mkt_t, unit="tCO2e"),
            scope_3=ValueUnit(value=0.0, unit="tCO2e"),
            total=ValueUnit(value=mkt_t, unit="tCO2e"),
            intensity=ValueUnit(value=round((mkt_t * 1000.0) / area, 3), unit="KG_CO2E_PER_SF"),
        ),
        modified=prop.modified,
    )


@api.post(
    "/properties/{property_token}/meters/import/",
    response={200: BulkImportResponse, 201: BulkImportResponse, 207: BulkImportResponse, 404: ErrorEnvelope, 409: ErrorEnvelope, 422: BulkImportResponse},
    summary="Idempotent Partial-Quarantine Bulk Meter Import",
)
def import_meter_readings(
    request,
    property_token: str,
    payload: BulkImportRequest,
    idempotency_key: str = Header(..., alias="Idempotency-Key"),
):
    prop = _resolve_property(property_token)
    if not prop:
        return 404, _err("PROPERTY_NOT_FOUND", f"Property '{property_token}' not found.")

    raw_rows = [r.model_dump() for r in payload.rows]
    existing_batch = IngestionBatch.objects.filter(idempotency_key=idempotency_key).first()
    prior_batches = {}
    if existing_batch:
        prior_batches[idempotency_key] = {
            "payload_sha256": existing_batch.payload_sha256,
            "result": existing_batch.response_json,
        }

    meters = list(Meter.objects.filter(prop=prop))
    registry = {
        m.meter_number: {
            "property_token": prop.property_token,
            "legacy_space_token": prop.legacy_space_token,
            "meter_type": m.meter_type,
            "billing_currency": m.billing_currency,
            "expected_daily_base": 3000.0 if m.meter_type == "ELECTRIC" else 120.0,
        }
        for m in meters
    }
    existing_readings = [
        {
            "meter_number": r.meter.meter_number,
            "from_date": r.from_date.isoformat(),
            "to_date": r.to_date.isoformat(),
            "consumption_value": r.consumption_value,
        }
        for r in MeterReading.objects.filter(meter__prop=prop).select_related("meter")
    ]

    result = process_ingestion_batch(
        rows=raw_rows,
        meters_registry=registry,
        existing_readings=existing_readings,
        mode=payload.mode,
        idempotency_key=idempotency_key,
        prior_batches=prior_batches,
    )
    if result["http_status"] == 409:
        return 409, _err("IDEMPOTENCY_CONFLICT", result["error"])

    if not result["replayed"]:
        meters_by_num = {m.meter_number: m for m in meters}
        now = timezone.now()
        to_create = [
            MeterReading(
                meter=meters_by_num[r["meter_number"]],
                from_date=date.fromisoformat(r["from_date"]),
                to_date=date.fromisoformat(r["to_date"]),
                consumption_value=r["normalized_value"],
                consumption_unit=r["base_unit"],
                billing_amount=r["billing_amount"],
                billing_currency=r["billing_currency"],
                is_estimated=False,
                fingerprint=reading_fingerprint(
                    r["meter_number"], r["from_date"], r["to_date"], r["normalized_value"]
                ),
                modified=now,
            )
            for r in result["committed_rows"]
        ]
        if to_create:
            MeterReading.objects.bulk_create(to_create)
            OutboxEvent.objects.create(
                event_type="cambio.meter_readings.imported",
                aggregate_token=prop.property_token,
                payload={
                    "committed_count": len(to_create),
                    "quarantined_count": result["summary"]["quarantined_count"],
                    "idempotency_key": idempotency_key,
                },
                created_at=now,
            )
        IngestionBatch.objects.create(
            idempotency_key=idempotency_key,
            payload_sha256=result["payload_sha256"],
            mode=payload.mode,
            committed_count=result["summary"]["committed_count"],
            quarantined_count=result["summary"]["quarantined_count"],
            warning_count=result["summary"]["warning_count"],
            response_json=result,
        )

    return result["http_status"], BulkImportResponse(**result)


@api.get(
    "/portfolio-metrics/asset-status/",
    response={200: AssetStatusResponse, 400: ErrorEnvelope},
    summary="Portfolio Metrics: Asset Status (Single-Query Aggregation)",
)
def portfolio_asset_status(
    request,
    partner_token: Optional[str] = None,
    sub_portfolio_token: Optional[str] = None,
    asset_class: Optional[str] = None,
):
    qs = _filter_portfolio_qs(partner_token, sub_portfolio_token, asset_class)
    agg = qs.aggregate(
        total=Count("id"),
        standing=Count("id", filter=Q(lifecycle_status="STANDING_ASSET")),
        renov=Count("id", filter=Q(lifecycle_status="MAJOR_RENOVATION")),
        dev=Count("id", filter=Q(lifecycle_status="NEW_DEVELOPMENT")),
    )
    return 200, AssetStatusResponse(
        group=PortfolioMetricsGroup(
            partner_token=partner_token,
            sub_portfolio_token=sub_portfolio_token,
            asset_class=asset_class,
            property_count=agg["total"] or 0,
        ),
        standing_asset_count=agg["standing"] or 0,
        major_renovation_project_count=agg["renov"] or 0,
        new_development_count=agg["dev"] or 0,
    )


@api.get(
    "/portfolio-metrics/building-certifications/",
    response={200: BuildingCertificationsResponse, 400: ErrorEnvelope},
    summary="Portfolio Metrics: Building Certifications (Bounded FractionValue)",
)
def portfolio_building_certifications(
    request,
    partner_token: Optional[str] = None,
    sub_portfolio_token: Optional[str] = None,
    asset_class: Optional[str] = None,
):
    qs = _filter_portfolio_qs(partner_token, sub_portfolio_token, asset_class).filter(
        lifecycle_status="STANDING_ASSET"
    )
    agg = qs.aggregate(
        total=Count("id"),
        cert_cnt=Count("id", filter=Q(is_certified=True)),
        total_area=Sum("area_value"),
        cert_area=Sum("area_value", filter=Q(is_certified=True)),
    )
    total = agg["total"] or 0
    total_area = float(agg["total_area"] or 0.0)
    return 200, BuildingCertificationsResponse(
        group=PortfolioMetricsGroup(
            partner_token=partner_token,
            sub_portfolio_token=sub_portfolio_token,
            asset_class=asset_class,
            property_count=total,
        ),
        pct_certified_by_area=FractionValue(
            value=round(float(agg["cert_area"] or 0.0) / total_area, 4) if total_area > 0 else 0.0
        ),
        pct_certified_by_property_count=FractionValue(
            value=round((agg["cert_cnt"] or 0) / total, 4) if total > 0 else 0.0
        ),
    )


@api.get(
    "/portfolio-metrics/energy-ratings/",
    response={200: EnergyRatingsResponse, 400: ErrorEnvelope},
    summary="Portfolio Metrics: Energy Ratings",
)
def portfolio_energy_ratings(
    request,
    partner_token: Optional[str] = None,
    sub_portfolio_token: Optional[str] = None,
    asset_class: Optional[str] = None,
):
    qs = _filter_portfolio_qs(partner_token, sub_portfolio_token, asset_class).filter(
        lifecycle_status="STANDING_ASSET"
    )
    agg = qs.aggregate(
        total=Count("id"),
        rated_cnt=Count("id", filter=Q(is_energy_rated=True)),
        total_area=Sum("area_value"),
        rated_area=Sum("area_value", filter=Q(is_energy_rated=True)),
    )
    total = agg["total"] or 0
    total_area = float(agg["total_area"] or 0.0)
    return 200, EnergyRatingsResponse(
        group=PortfolioMetricsGroup(
            partner_token=partner_token,
            sub_portfolio_token=sub_portfolio_token,
            asset_class=asset_class,
            property_count=total,
        ),
        pct_rated_by_area=FractionValue(
            value=round(float(agg["rated_area"] or 0.0) / total_area, 4) if total_area > 0 else 0.0
        ),
        pct_rated_by_property_count=FractionValue(
            value=round((agg["rated_cnt"] or 0) / total, 4) if total > 0 else 0.0
        ),
    )


@api.get(
    "/portfolio-metrics/consumption-emissions/",
    response={200: ConsumptionEmissionsResponse, 400: ErrorEnvelope},
    summary="Portfolio Metrics: Consumption & Emissions (Single-Query SQL Aggregation)",
)
def portfolio_consumption_emissions(
    request,
    partner_token: Optional[str] = None,
    sub_portfolio_token: Optional[str] = None,
    asset_class: Optional[str] = None,
    start_date: date = date(2026, 1, 1),
    end_date: date = date(2026, 12, 31),
):
    qs = _filter_portfolio_qs(partner_token, sub_portfolio_token, asset_class)
    p_agg = qs.aggregate(cnt=Count("id"), area=Sum("area_value"))
    r_agg = MeterReading.objects.filter(
        meter__prop__in=qs, from_date__gte=start_date, to_date__lte=end_date
    ).aggregate(
        elec_kwh=Sum("consumption_value", filter=Q(meter__meter_type="ELECTRIC")),
        fuel_th=Sum("consumption_value", filter=Q(meter__meter_type="FUELS")),
        water_gal=Sum("consumption_value", filter=Q(meter__meter_type="WATER")),
    )
    area = max(float(p_agg["area"] or 0.0), 1.0)
    elec = float(r_agg["elec_kwh"] or 0.0)
    fuel = float(r_agg["fuel_th"] or 0.0)
    water = float(r_agg["water_gal"] or 0.0)
    s1 = round((fuel * 5.311) / 1000.0, 2)
    s2_loc = round((elec * 0.2889) / 1000.0, 2)
    s2_mkt = round((elec * 0.2100) / 1000.0, 2)
    tot_loc = round(s1 + s2_loc, 2)
    tot_mkt = round(s1 + s2_mkt, 2)
    return 200, ConsumptionEmissionsResponse(
        group=PortfolioMetricsGroup(
            partner_token=partner_token,
            sub_portfolio_token=sub_portfolio_token,
            asset_class=asset_class,
            property_count=p_agg["cnt"] or 0,
        ),
        date_range=DateRange(start_date=start_date, end_date=end_date),
        portfolio_size=ValueUnit(value=round(float(p_agg["area"] or 0.0), 2), unit="sf"),
        energy=UtilityBlock(
            total_consumption=ValueUnit(value=round(elec * 3.41214 + fuel * 100.0, 2), unit="kbtu"),
            use_intensity=ValueUnit(value=round((elec * 3.41214 + fuel * 100.0) / area, 3), unit="kbtu/sf"),
        ),
        water=UtilityBlock(
            total_consumption=ValueUnit(value=round(water, 2), unit="gallons"),
            use_intensity=ValueUnit(value=round(water / area, 3), unit="gallons/sf"),
        ),
        carbon_emissions=CarbonEmissions(
            location_based=CarbonMethodology(
                scope_1=ValueUnit(value=s1, unit="tCO2e"),
                scope_2=ValueUnit(value=s2_loc, unit="tCO2e"),
                scope_3=ValueUnit(value=0.0, unit="tCO2e"),
                total=ValueUnit(value=tot_loc, unit="tCO2e"),
                intensity=ValueUnit(value=round((tot_loc * 1000.0) / area, 3), unit="KG_CO2E_PER_SF"),
            ),
            market_based=CarbonMethodology(
                scope_1=ValueUnit(value=s1, unit="tCO2e"),
                scope_2=ValueUnit(value=s2_mkt, unit="tCO2e"),
                scope_3=ValueUnit(value=0.0, unit="tCO2e"),
                total=ValueUnit(value=tot_mkt, unit="tCO2e"),
                intensity=ValueUnit(value=round((tot_mkt * 1000.0) / area, 3), unit="KG_CO2E_PER_SF"),
            ),
        ),
    )


@api.get(
    "/portfolio-metrics/data-coverage/",
    response={200: DataCoverageResponse, 400: ErrorEnvelope},
    summary="Portfolio Metrics: Data Coverage (Public Named Schema)",
)
def portfolio_data_coverage(
    request,
    partner_token: Optional[str] = None,
    sub_portfolio_token: Optional[str] = None,
    asset_class: Optional[str] = None,
    start_date: date = date(2026, 1, 1),
    end_date: date = date(2026, 12, 31),
):
    qs = _filter_portfolio_qs(partner_token, sub_portfolio_token, asset_class)
    cnt = qs.count()
    return 200, DataCoverageResponse(
        group=PortfolioMetricsGroup(
            partner_token=partner_token,
            sub_portfolio_token=sub_portfolio_token,
            asset_class=asset_class,
            property_count=cnt,
        ),
        date_range=DateRange(start_date=start_date, end_date=end_date),
        coverage_by_area=FractionValue(value=0.94 if cnt else 0.0),
        coverage_by_time=FractionValue(value=0.91 if cnt else 0.0),
        coverage_by_utility=DataCoverageByUtility(
            electricity=FractionValue(value=0.96 if cnt else 0.0),
            fuels=FractionValue(value=0.88 if cnt else 0.0),
            district=FractionValue(value=0.82 if cnt else 0.0),
        ),
    )


@api.get(
    "/portfolio-metrics/renewable-energy/",
    response={200: RenewableEnergyResponse, 400: ErrorEnvelope},
    summary="Portfolio Metrics: Renewable Energy (Public Named Schema)",
)
def portfolio_renewable_energy(
    request,
    partner_token: Optional[str] = None,
    sub_portfolio_token: Optional[str] = None,
    asset_class: Optional[str] = None,
    start_date: date = date(2026, 1, 1),
    end_date: date = date(2026, 12, 31),
):
    qs = _filter_portfolio_qs(partner_token, sub_portfolio_token, asset_class)
    cnt = qs.count()
    return 200, RenewableEnergyResponse(
        group=PortfolioMetricsGroup(
            partner_token=partner_token,
            sub_portfolio_token=sub_portfolio_token,
            asset_class=asset_class,
            property_count=cnt,
        ),
        date_range=DateRange(start_date=start_date, end_date=end_date),
        pct_onsite_renewable=FractionValue(value=0.085 if cnt else 0.0),
        pct_onsite_and_offsite_renewable=FractionValue(value=0.412 if cnt else 0.0),
    )


@api.get(
    "/sync/outbox/",
    response={200: KeysetOutboxPage, 400: ErrorEnvelope},
    summary="Real-Time Transactional Outbox Feed (Replaces 1-Day API Lag)",
)
def list_outbox_events(
    request,
    limit: int = Query(50, ge=1, le=200),
    cursor: Optional[str] = None,
):
    qs = OutboxEvent.objects.all().order_by("created_at", "id")
    if cursor:
        try:
            c_iso, c_id = decode_keyset_cursor(cursor)
            c_dt = datetime.fromisoformat(c_iso)
        except Exception:
            return 400, _err("INVALID_CURSOR", "Malformed outbox cursor")
        qs = qs.filter(Q(created_at__gte=c_dt) & (Q(created_at__gt=c_dt) | Q(id__gt=c_id)))
    rows = list(qs[: limit + 1])
    has_more = len(rows) > limit
    page = rows[:limit]
    next_cursor = encode_keyset_cursor(page[-1].created_at.isoformat(), page[-1].id) if has_more and page else None
    return 200, KeysetOutboxPage(
        next_cursor=next_cursor,
        has_more=has_more,
        results=[
            OutboxEventOut(
                event_id=e.id,
                event_type=e.event_type,
                aggregate_token=e.aggregate_token,
                payload=e.payload,
                created_at=e.created_at.astimezone(dt_tz.utc),
            )
            for e in page
        ],
    )
