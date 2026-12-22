"""Clean Django Ninja / Pydantic v2 schemas eliminating all 12 verified issues in api.cambio.ai/schema/."""
from __future__ import annotations

from datetime import date, datetime
from enum import Enum
from typing import Any, Optional

from ninja import Schema
from pydantic import Field


class AreaUnitEnum(str, Enum):
    SF = "sf"
    SQM = "sqm"


class ConsumptionUnitEnum(str, Enum):
    KWH = "kwh"
    THERMS = "therms"
    GALLONS = "gallons"
    KBTU = "kbtu"
    METRIC_TONS = "metric_tons"


class CurrencyEnum(str, Enum):
    USD = "USD"
    CAD = "CAD"
    EUR = "EUR"
    GBP = "GBP"
    AUD = "AUD"
    JPY = "JPY"
    CNY = "CNY"
    SGD = "SGD"
    HKD = "HKD"
    KRW = "KRW"


class UtilityTypeEnum(str, Enum):
    ELECTRIC = "ELECTRIC"
    FUELS = "FUELS"
    DISTRICT_ENERGY = "DISTRICT_ENERGY"
    WATER = "WATER"
    WASTE = "WASTE"


class EstimationPathwayEnum(str, Enum):
    SELF_MODEL = "SELF_MODEL"
    COHORT_MODEL = "COHORT_MODEL"


class PartnerTypeEnum(str, Enum):
    LP_INVESTOR = "LP_INVESTOR"
    JV_PARTNER = "JV_PARTNER"
    LENDER = "LENDER"
    CLIENT = "CLIENT"
    GP = "GP"
    OTHER = "OTHER"


class LifecycleStatusEnum(str, Enum):
    STANDING_ASSET = "STANDING_ASSET"
    MAJOR_RENOVATION = "MAJOR_RENOVATION"
    NEW_DEVELOPMENT = "NEW_DEVELOPMENT"


class ErrorEnvelope(Schema):
    code: str
    message: str
    request_id: str
    details: Optional[dict[str, Any]] = None


class AddressOut(Schema):
    line_1: str
    line_2: Optional[str] = None
    city: str
    state: str
    postal_code: str
    country: str


class PropertyOut(Schema):
    property_token: str
    legacy_space_token: Optional[str] = None
    property_name: str
    address: AddressOut
    area_value: float
    area_unit: AreaUnitEnum
    asset_class: Optional[str] = None
    organization_relationship: str
    lifecycle_status: LifecycleStatusEnum
    gresb_asset_id: Optional[int] = None
    customer_property_id: Optional[str] = None
    modified: datetime


class PartnerOut(Schema):
    partner_token: str
    company_name: str
    partner_type: PartnerTypeEnum
    property_tokens: list[str]


class MeterOut(Schema):
    meter_number: str
    meter_type: UtilityTypeEnum
    meter_subtype: str
    utility_provider: Optional[str] = None
    meter_assignment_type: str
    access_type: str
    unit_types_assigned_to: list[str]
    total_serviced_area_value: float
    total_serviced_area_unit: AreaUnitEnum
    consumption_unit: ConsumptionUnitEnum
    billing_currency: CurrencyEnum
    modified: datetime


class MeterReadingOut(Schema):
    meter_reading_id: int
    from_date: date
    to_date: date
    consumption_value: float
    consumption_unit: ConsumptionUnitEnum
    billing_amount: Optional[float] = None
    billing_currency: Optional[CurrencyEnum] = None
    is_estimated: bool = False
    estimation_pathway: Optional[EstimationPathwayEnum] = None
    modified: datetime


class CertificationOut(Schema):
    certification_id: int
    rating_type: str
    certification_status: Optional[str] = None
    floor_area_covered_value: float
    floor_area_covered_unit: AreaUnitEnum
    modified: datetime


class ValueUnit(Schema):
    value: float
    unit: Optional[str] = None


class FractionValue(Schema):
    value: float = Field(ge=0.0, le=1.0)
    unit: str = "fraction"


class CarbonMethodology(Schema):
    scope_1: ValueUnit
    scope_2: ValueUnit
    scope_3: ValueUnit
    total: ValueUnit
    intensity: ValueUnit


class PropertyEmissionOut(Schema):
    property_token: str
    reporting_period: str
    from_date: date
    to_date: date
    location_based: CarbonMethodology
    market_based: CarbonMethodology
    modified: datetime


class PortfolioMetricsGroup(Schema):
    partner_token: Optional[str] = None
    sub_portfolio_token: Optional[str] = None
    asset_class: Optional[str] = None
    property_count: int


class DateRange(Schema):
    start_date: date
    end_date: date


class UtilityBlock(Schema):
    total_consumption: ValueUnit
    use_intensity: ValueUnit


class CarbonEmissions(Schema):
    location_based: CarbonMethodology
    market_based: CarbonMethodology


class AssetStatusResponse(Schema):
    group: PortfolioMetricsGroup
    standing_asset_count: int
    major_renovation_project_count: int
    new_development_count: int


class BuildingCertificationsResponse(Schema):
    group: PortfolioMetricsGroup
    pct_certified_by_area: FractionValue
    pct_certified_by_property_count: FractionValue


class EnergyRatingsResponse(Schema):
    group: PortfolioMetricsGroup
    pct_rated_by_area: FractionValue
    pct_rated_by_property_count: FractionValue


class ConsumptionEmissionsResponse(Schema):
    group: PortfolioMetricsGroup
    date_range: DateRange
    portfolio_size: ValueUnit
    energy: UtilityBlock
    water: UtilityBlock
    carbon_emissions: CarbonEmissions


class DataCoverageByUtility(Schema):
    electricity: FractionValue
    fuels: FractionValue
    district: FractionValue


class DataCoverageResponse(Schema):
    group: PortfolioMetricsGroup
    date_range: DateRange
    coverage_by_area: FractionValue
    coverage_by_time: FractionValue
    coverage_by_utility: DataCoverageByUtility


class RenewableEnergyResponse(Schema):
    group: PortfolioMetricsGroup
    date_range: DateRange
    pct_onsite_renewable: FractionValue
    pct_onsite_and_offsite_renewable: FractionValue


class KeysetPropertyPage(Schema):
    next_cursor: Optional[str] = None
    has_more: bool
    results: list[PropertyOut]


class KeysetPartnerPage(Schema):
    next_cursor: Optional[str] = None
    has_more: bool
    results: list[PartnerOut]


class KeysetMeterPage(Schema):
    next_cursor: Optional[str] = None
    has_more: bool
    results: list[MeterOut]


class KeysetMeterReadingPage(Schema):
    next_cursor: Optional[str] = None
    has_more: bool
    results: list[MeterReadingOut]


class BulkImportRowIn(Schema):
    row_number: Optional[int] = None
    property_token: Optional[str] = None
    meter_number: str
    from_date: str
    to_date: str
    consumption_value: Any
    consumption_unit: str
    billing_amount: Optional[Any] = None
    billing_currency: Optional[str] = None
    is_credit_adjustment: bool = False
    supersedes_reading_id: Optional[int] = None


class BulkImportRequest(Schema):
    mode: str = "partial_quarantine"
    rows: list[BulkImportRowIn]


class BulkImportSummary(Schema):
    total_rows: int
    committed_count: int
    quarantined_count: int
    warning_count: int
    exact_duplicates: int
    overlapping_rebills: int
    conservation_delta: float


class BulkImportResponse(Schema):
    status: str
    http_status: int
    idempotency_key: str
    payload_sha256: str
    replayed: bool
    mode: str
    committed_rows: list[dict[str, Any]]
    quarantined_rows: list[dict[str, Any]]
    warnings: list[dict[str, Any]]
    calendarized_months: list[dict[str, Any]]
    summary: BulkImportSummary


class OutboxEventOut(Schema):
    event_id: int
    event_type: str
    aggregate_token: str
    payload: dict[str, Any]
    created_at: datetime


class KeysetOutboxPage(Schema):
    next_cursor: Optional[str] = None
    has_more: bool
    results: list[OutboxEventOut]
