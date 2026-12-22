import type { ExistingReading, MeterRegistryEntry } from '../engine/ingestion';
import type { DagProperty, SupplierFactor } from '../engine/reactiveDag';

export const SAMPLE_METERS_REGISTRY: Record<string, MeterRegistryEntry> = {
  'CONED-E-101': {
    property_token: 'p_733third',
    legacy_space_token: 's_733third',
    meter_type: 'ELECTRIC',
    billing_currency: 'USD',
    expected_daily_base: 3000.0,
  },
  'CONED-G-201': {
    property_token: 'p_733third',
    legacy_space_token: 's_733third',
    meter_type: 'FUELS',
    billing_currency: 'USD',
    expected_daily_base: 150.0,
  },
  'CONED-S-301': {
    property_token: 'p_733third',
    legacy_space_token: 's_733third',
    meter_type: 'DISTRICT_ENERGY',
    billing_currency: 'USD',
    expected_daily_base: 25000.0,
  },
  'TH-E-401': {
    property_token: 'p_181bay',
    legacy_space_token: 's_181bay',
    meter_type: 'ELECTRIC',
    billing_currency: 'CAD',
    expected_daily_base: 2400.0,
  },
  'WAT-W-501': {
    property_token: 'p_181bay',
    legacy_space_token: 's_181bay',
    meter_type: 'WATER',
    billing_currency: 'CAD',
    expected_daily_base: 4000.0,
  },
};

export const SAMPLE_EXISTING_READINGS: ExistingReading[] = [
  { meter_number: 'CONED-E-101', from_date: '2026-08-01', to_date: '2026-08-31', consumption_value: 92000.0 },
  { meter_number: 'CONED-G-201', from_date: '2026-08-01', to_date: '2026-08-31', consumption_value: 4500.0 },
  { meter_number: 'TH-E-401', from_date: '2026-08-01', to_date: '2026-08-31', consumption_value: 74200.0 },
];

export const CSV_PRESETS: Record<string, { label: string; description: string; csv: string }> = {
  mixed_real_world: {
    label: 'Mixed CRE Utility Batch (7 rows)',
    description:
      'ConEd non-calendar bill, leap-year Toronto Hydro bill, steam Mlb, exact duplicate, overlapping rebill (missed by exact-match), 1000x MWh typo warning, and unknown meter.',
    csv: [
      'property_token,meter_number,from_date,to_date,consumption_value,consumption_unit,billing_amount,billing_currency',
      'p_733third,CONED-E-101,2026-09-16,2026-10-15,91.4,mwh,19194,USD',
      's_181bay,TH-E-401,2024-02-15,2024-03-14,71400,kwh,10210,CAD',
      'p_733third,CONED-S-301,2026-09-01,2026-09-30,620,mlb,,USD',
      'p_733third,CONED-E-101,2026-08-01,2026-08-31,92000,kwh,19100,USD',
      'p_733third,CONED-E-101,2026-08-15,2026-09-14,95400,kwh,19800,USD',
      'p_733third,CONED-G-201,2026-09-01,2026-09-30,45000,mcf,6200,USD',
      'p_733third,UNKNOWN-METER-99,2026-09-01,2026-09-30,12000,kwh,2400,USD',
    ].join('\n'),
  },
  leap_year_conservation: {
    label: 'Leap-Year & Multi-Month Calendarization',
    description:
      'Verifies exact Hamilton largest-remainder conservation across 2024 leap February (29d), year-end boundary, and 3-month catch-up bill.',
    csv: [
      'property_token,meter_number,from_date,to_date,consumption_value,consumption_unit,billing_amount,billing_currency',
      'p_733third,CONED-E-101,2024-02-15,2024-03-14,87000,kwh,17400,USD',
      'p_733third,CONED-G-201,2025-12-20,2026-01-19,4125.55,therms,5900,USD',
      'p_181bay,TH-E-401,2026-01-20,2026-03-10,118000,kwh,16520,CAD',
    ].join('\n'),
  },
  rebill_conflict_only: {
    label: 'Overlapping Rebill vs Supersede Fix',
    description:
      'Row 1 overlaps Aug 2026 without supersedes_reading_id (quarantined); Row 2 supplies supersedes_reading_id=1001 to replace atomically.',
    csv: [
      'property_token,meter_number,from_date,to_date,consumption_value,consumption_unit,billing_amount,billing_currency,supersedes_reading_id',
      'p_733third,CONED-E-101,2026-08-10,2026-09-09,94800,kwh,19600,USD,',
      'p_733third,CONED-G-201,2026-08-01,2026-08-31,4680,therms,6840,USD,1001',
    ].join('\n'),
  },
};

export const INITIAL_DAG_PORTFOLIO: DagProperty[] = [
  {
    property_token: 'p_733third',
    property_name: '733 Third Avenue (NYC)',
    sub_portfolio_token: 'sub_fund_north',
    grid_subregion: 'NYCW',
    area_value: 410000.0,
    landlord_area_share: 0.35,
    lease_type: 'NET',
    lifecycle_status: 'STANDING_ASSET',
    meters: [
      {
        meter_number: 'CONED-E-101',
        meter_type: 'ELECTRIC',
        access_type: 'LANDLORD',
        utility_provider: 'Con Edison',
        unit_types_assigned_to: ['Common Area'],
        total_serviced_area_value: 143500.0,
        actual_consumption: 900000.0,
        estimated_consumption: 120000.0,
        rec_covered_kwh: 980000.0,
        max_gap_days: 14,
        days_since_last_reading: 68,
        is_estimated_meter: false,
      },
      {
        meter_number: 'CONED-E-102',
        meter_type: 'ELECTRIC',
        access_type: 'LANDLORD',
        utility_provider: 'Con Edison',
        unit_types_assigned_to: ['Leased'],
        total_serviced_area_value: 266500.0,
        actual_consumption: 600000.0,
        estimated_consumption: 0.0,
        rec_covered_kwh: 0.0,
        max_gap_days: 0,
        days_since_last_reading: 15,
        is_estimated_meter: false,
      },
      {
        meter_number: 'CONED-G-201',
        meter_type: 'FUELS',
        access_type: 'SHARED',
        utility_provider: 'Con Edison',
        unit_types_assigned_to: ['Common Area', 'Leased'],
        total_serviced_area_value: 410000.0,
        actual_consumption: 25000.0,
        estimated_consumption: 0.0,
        rec_covered_kwh: 0.0,
        max_gap_days: 0,
        days_since_last_reading: 18,
        is_estimated_meter: false,
      },
    ],
  },
  {
    property_token: 'p_181bay',
    property_name: '181 Bay Street (Toronto)',
    sub_portfolio_token: 'sub_fund_canada',
    grid_subregion: 'ONTARIO',
    area_value: 520000.0,
    landlord_area_share: 0.4,
    lease_type: 'GROSS',
    lifecycle_status: 'NEW_DEVELOPMENT',
    meters: [
      {
        meter_number: 'TH-E-401',
        meter_type: 'ELECTRIC',
        access_type: 'SHARED',
        utility_provider: 'Toronto Hydro',
        unit_types_assigned_to: ['Common Area', 'Leased'],
        total_serviced_area_value: 420000.0,
        actual_consumption: 1200000.0,
        estimated_consumption: 0.0,
        rec_covered_kwh: 200000.0,
        max_gap_days: 0,
        days_since_last_reading: 10,
        is_estimated_meter: false,
      },
    ],
  },
  {
    property_token: 'p_500madison',
    property_name: '500 Madison Avenue (NYC)',
    sub_portfolio_token: 'sub_fund_north',
    grid_subregion: 'NYCW',
    area_value: 360000.0,
    landlord_area_share: 0.3,
    lease_type: 'NET',
    lifecycle_status: 'STANDING_ASSET',
    meters: [
      {
        meter_number: 'CONED-E-501',
        meter_type: 'ELECTRIC',
        access_type: 'LANDLORD',
        utility_provider: 'Con Edison',
        unit_types_assigned_to: ['Common Area'],
        total_serviced_area_value: 108000.0,
        actual_consumption: 800000.0,
        estimated_consumption: 0.0,
        rec_covered_kwh: 0.0,
        max_gap_days: 0,
        days_since_last_reading: 20,
        is_estimated_meter: false,
      },
    ],
  },
  {
    property_token: 'p_lodo',
    property_name: 'LoDo Innovation Hub (Denver)',
    sub_portfolio_token: 'sub_fund_west',
    grid_subregion: 'RMPA',
    area_value: 215000.0,
    landlord_area_share: 0.5,
    lease_type: 'NET',
    lifecycle_status: 'STANDING_ASSET',
    meters: [
      {
        meter_number: 'XCEL-E-601',
        meter_type: 'ELECTRIC',
        access_type: 'TENANT',
        utility_provider: 'Xcel Energy',
        unit_types_assigned_to: ['Common Area'],
        total_serviced_area_value: 95000.0,
        actual_consumption: 450000.0,
        estimated_consumption: 50000.0,
        rec_covered_kwh: 0.0,
        max_gap_days: 0,
        days_since_last_reading: 14,
        is_estimated_meter: false,
      },
    ],
  },
];

export const INITIAL_SUPPLIER_FACTORS: SupplierFactor[] = [];
