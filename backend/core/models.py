from django.db import models
from django.utils import timezone


class Organization(models.Model):
    token = models.CharField(max_length=64, unique=True, db_index=True)
    name = models.CharField(max_length=200)
    api_key_hash = models.CharField(max_length=128, db_index=True)
    created_at = models.DateTimeField(default=timezone.now)


class SubPortfolio(models.Model):
    organization = models.ForeignKey(Organization, on_delete=models.CASCADE, related_name="sub_portfolios")
    token = models.CharField(max_length=64, unique=True, db_index=True)
    name = models.CharField(max_length=200)
    fund_code = models.CharField(max_length=64, blank=True, default="")


class Partner(models.Model):
    PARTNER_TYPES = [
        ("LP_INVESTOR", "LP Investor"),
        ("JV_PARTNER", "JV Partner"),
        ("LENDER", "Lender"),
        ("CLIENT", "Client"),
        ("GP", "GP"),
        ("OTHER", "Other"),
    ]
    organization = models.ForeignKey(Organization, on_delete=models.CASCADE, related_name="partners")
    partner_token = models.CharField(max_length=64, unique=True, db_index=True)
    company_name = models.CharField(max_length=100)
    partner_type = models.CharField(max_length=32, choices=PARTNER_TYPES)


class Property(models.Model):
    LIFECYCLE_CHOICES = [
        ("STANDING_ASSET", "Standing Asset"),
        ("MAJOR_RENOVATION", "Major Renovation"),
        ("NEW_DEVELOPMENT", "New Development"),
    ]
    LEASE_TYPES = [
        ("NET", "Net Lease"),
        ("GROSS", "Gross Lease"),
    ]
    organization = models.ForeignKey(Organization, on_delete=models.CASCADE, related_name="properties")
    sub_portfolio = models.ForeignKey(
        SubPortfolio, on_delete=models.SET_NULL, null=True, blank=True, related_name="properties"
    )
    partners = models.ManyToManyField(Partner, blank=True, related_name="properties")
    # Unified canonical p_ token + backwards-compatible legacy s_ space alias
    property_token = models.CharField(max_length=100, unique=True, db_index=True)
    legacy_space_token = models.CharField(max_length=100, unique=True, db_index=True)
    property_name = models.CharField(max_length=300)
    address_line_1 = models.CharField(max_length=200)
    address_line_2 = models.CharField(max_length=200, null=True, blank=True)
    city = models.CharField(max_length=100)
    state = models.CharField(max_length=64)
    postal_code = models.CharField(max_length=32)
    country = models.CharField(max_length=64)
    area_value = models.FloatField()
    area_unit = models.CharField(max_length=8, default="sf")  # canonical sf | sqm
    asset_class = models.CharField(max_length=100, null=True, blank=True, db_index=True)
    organization_relationship = models.CharField(max_length=16, default="LANDLORD")
    lifecycle_status = models.CharField(max_length=32, choices=LIFECYCLE_CHOICES, default="STANDING_ASSET")
    lease_type = models.CharField(max_length=16, choices=LEASE_TYPES, default="NET")
    grid_subregion = models.CharField(max_length=32, default="NYCW")
    gresb_asset_id = models.IntegerField(null=True, blank=True)
    customer_property_id = models.CharField(max_length=100, null=True, blank=True)
    is_certified = models.BooleanField(default=False)
    is_energy_rated = models.BooleanField(default=False)
    modified = models.DateTimeField(default=timezone.now, db_index=True)

    class Meta:
        indexes = [
            models.Index(fields=["organization", "modified", "id"], name="prop_org_mod_id_idx"),
            models.Index(fields=["organization", "asset_class"], name="prop_org_asset_idx"),
        ]


class Meter(models.Model):
    ACCESS_TYPES = [
        ("LANDLORD", "Landlord"),
        ("TENANT", "Tenant"),
        ("SHARED", "Shared"),
    ]
    prop = models.ForeignKey(Property, on_delete=models.CASCADE, related_name="meters")
    meter_number = models.CharField(max_length=100, db_index=True)
    meter_type = models.CharField(max_length=32, db_index=True)  # ELECTRIC | FUELS | DISTRICT_ENERGY | WATER | WASTE
    meter_subtype = models.CharField(max_length=64, default="GRID")
    utility_provider = models.CharField(max_length=100, null=True, blank=True)
    meter_assignment_type = models.CharField(max_length=32, default="PROPERTY")
    access_type = models.CharField(max_length=16, choices=ACCESS_TYPES, default="LANDLORD")
    unit_types_assigned_to = models.JSONField(default=list)
    total_serviced_area_value = models.FloatField(default=0.0)
    total_serviced_area_unit = models.CharField(max_length=8, default="sf")
    consumption_unit = models.CharField(max_length=32, default="kwh")
    billing_currency = models.CharField(max_length=8, default="USD")
    is_active = models.BooleanField(default=True)
    modified = models.DateTimeField(default=timezone.now, db_index=True)

    class Meta:
        unique_together = [("prop", "meter_number")]
        indexes = [
            models.Index(fields=["prop", "meter_type"], name="meter_prop_type_idx"),
            models.Index(fields=["prop", "modified", "id"], name="meter_prop_mod_id_idx"),
        ]


class MeterReading(models.Model):
    meter = models.ForeignKey(Meter, on_delete=models.CASCADE, related_name="readings")
    from_date = models.DateField(db_index=True)
    to_date = models.DateField(db_index=True)
    consumption_value = models.FloatField()
    consumption_unit = models.CharField(max_length=32, default="kwh")
    billing_amount = models.FloatField(null=True, blank=True)
    billing_currency = models.CharField(max_length=8, null=True, blank=True)
    is_estimated = models.BooleanField(default=False, db_index=True)
    estimation_pathway = models.CharField(max_length=32, null=True, blank=True)  # SELF_MODEL | COHORT_MODEL | null
    fingerprint = models.CharField(max_length=64, db_index=True)
    modified = models.DateTimeField(default=timezone.now, db_index=True)

    class Meta:
        indexes = [
            models.Index(fields=["meter", "from_date", "to_date"], name="reading_meter_dates_idx"),
            models.Index(fields=["modified", "id"], name="reading_keyset_idx"),
            models.Index(fields=["meter", "modified", "id"], name="reading_meter_keyset_idx"),
        ]


class SupplierEmissionFactor(models.Model):
    sub_portfolio = models.ForeignKey(SubPortfolio, on_delete=models.CASCADE, related_name="supplier_factors")
    utility_provider = models.CharField(max_length=100, db_index=True)
    meter_type = models.CharField(max_length=32, default="ELECTRIC")
    factor_kg_co2e_per_kwh = models.FloatField()
    effective_start = models.DateField()
    effective_end = models.DateField()
    source_name = models.CharField(max_length=200)
    modified = models.DateTimeField(default=timezone.now)


class IngestionBatch(models.Model):
    idempotency_key = models.CharField(max_length=128, unique=True, db_index=True)
    payload_sha256 = models.CharField(max_length=64)
    mode = models.CharField(max_length=32)
    committed_count = models.IntegerField(default=0)
    quarantined_count = models.IntegerField(default=0)
    warning_count = models.IntegerField(default=0)
    response_json = models.JSONField(default=dict)
    created_at = models.DateTimeField(default=timezone.now)


class OutboxEvent(models.Model):
    event_type = models.CharField(max_length=64, db_index=True)
    aggregate_token = models.CharField(max_length=100, db_index=True)
    payload = models.JSONField(default=dict)
    created_at = models.DateTimeField(default=timezone.now, db_index=True)
    dispatched_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        indexes = [
            models.Index(fields=["created_at", "id"], name="outbox_keyset_idx"),
        ]
