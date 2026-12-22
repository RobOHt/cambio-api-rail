import { round2, round4 } from './ingestion';

export const GRID_LOCATION_KG_PER_KWH: Record<string, number> = {
  NYCW: 0.2889,
  NEWE: 0.2422,
  RMPA: 0.5125,
  ONTARIO: 0.03,
  CAMX: 0.2254,
};

export const GRID_RESIDUAL_KG_PER_KWH: Record<string, number> = {
  NYCW: 0.341,
  NEWE: 0.318,
  RMPA: 0.564,
  ONTARIO: 0.03,
  CAMX: 0.278,
};

export const FUEL_THERM_KG_CO2E = 5.311;

export interface DagMeter {
  meter_number: string;
  meter_type: string;
  access_type: string;
  utility_provider?: string;
  unit_types_assigned_to?: string[];
  total_serviced_area_value?: number;
  actual_consumption?: number;
  estimated_consumption?: number;
  rec_covered_kwh?: number;
  max_gap_days?: number;
  days_since_last_reading?: number;
  is_estimated_meter?: boolean;
}

export interface DagProperty {
  property_token: string;
  property_name: string;
  sub_portfolio_token: string;
  grid_subregion?: string;
  area_value?: number;
  landlord_area_share?: number;
  lease_type?: string;
  lifecycle_status: string;
  meters: DagMeter[];
}

export interface SupplierFactor {
  sub_portfolio_token: string;
  utility_provider: string;
  meter_type?: string;
  factor_kg_co2e_per_kwh: number;
  source_name?: string;
}

export interface PropertyEmissionsResult {
  property_token: string;
  location_based: { scope_1: number; scope_2: number; scope_3: number; total: number };
  market_based: { scope_1: number; scope_2: number; scope_3: number; total: number };
  applied_supplier_factors: string[];
  rec_blocked_estimated_kwh: number;
}

export interface PropertyAlert {
  alert_code: string;
  property_token: string;
  meter_number: string;
  status: string;
  detail: string;
  resolution_latency_ms?: number;
}

export interface MutationEvent {
  type: 'BILL_UPLOADED' | 'SUPPLIER_FACTOR_SAVED' | 'SMA_UPDATED' | 'LIFECYCLE_PERIOD_UPDATED';
  property_token?: string;
  meter_number?: string;
  added_actual_consumption?: number;
  sub_portfolio_token?: string;
  utility_provider?: string;
  factor_kg_co2e_per_kwh?: number;
  source_name?: string;
  new_access_type?: string;
  new_unit_types?: string[];
  new_lifecycle_status?: string;
}

export interface DagResolutionResult {
  mutation_type: string;
  total_portfolio_properties: number;
  dirty_property_count: number;
  skipped_property_count: number;
  dirty_properties: string[];
  dirty_stages: string[];
  invalidated_caches: string[];
  property_deltas: Array<{
    property_token: string;
    property_name: string;
    before_location_total: number;
    after_location_total: number;
    location_unchanged: boolean;
    before_market_total: number;
    after_market_total: number;
    market_shift_pct: number;
    triggers_5pct_restatement_notice: boolean;
    rec_blocked_estimated_kwh: number;
    lifecycle_status: string;
  }>;
  auto_resolved_alerts: PropertyAlert[];
  new_active_alerts: PropertyAlert[];
  outbox_events: Array<{
    event_type: string;
    aggregate_token: string;
    invalidated_caches: string[];
    sync_lag_ms: number;
    legacy_sync_lag_ms: number;
    triggers_5pct_restatement_notice: boolean;
  }>;
}

export function computePropertyEmissions(
  prop: DagProperty,
  supplierFactors: SupplierFactor[],
): PropertyEmissionsResult {
  const subregion = prop.grid_subregion || 'NYCW';
  const locEf = GRID_LOCATION_KG_PER_KWH[subregion] ?? 0.2889;
  const resEf = GRID_RESIDUAL_KG_PER_KWH[subregion] ?? 0.341;
  const fundToken = prop.sub_portfolio_token || '';
  const landlordShare = Number(prop.landlord_area_share ?? 0.35);

  let scope1 = 0.0;
  let scope2Loc = 0.0;
  let scope2Mkt = 0.0;
  let scope3Loc = 0.0;
  let scope3Mkt = 0.0;
  const appliedFactors = new Set<string>();
  let recBlockedEstimatedKwh = 0.0;

  for (const meter of prop.meters || []) {
    const mtype = meter.meter_type;
    const access = meter.access_type;
    const actual = Number(meter.actual_consumption ?? 0.0);
    const estimated = Number(meter.estimated_consumption ?? 0.0);
    const recKwh = Number(meter.rec_covered_kwh ?? 0.0);
    const provider = String(meter.utility_provider || '');

    let llFrac = landlordShare;
    let tnFrac = round4(1.0 - landlordShare);
    if (access === 'LANDLORD') {
      llFrac = 1.0;
      tnFrac = 0.0;
    } else if (access === 'TENANT') {
      llFrac = 0.0;
      tnFrac = 1.0;
    }

    if (mtype === 'FUELS') {
      const tTotal = ((actual + estimated) * FUEL_THERM_KG_CO2E) / 1000.0;
      scope1 += tTotal * llFrac;
      scope3Loc += tTotal * tnFrac;
      scope3Mkt += tTotal * tnFrac;
    } else if (mtype === 'ELECTRIC') {
      const tLoc = ((actual + estimated) * locEf) / 1000.0;
      scope2Loc += tLoc * llFrac;
      scope3Loc += tLoc * tnFrac;

      const matchedSf = supplierFactors.find(
        (sf) =>
          sf.sub_portfolio_token === fundToken &&
          sf.utility_provider === provider &&
          (sf.meter_type || 'ELECTRIC') === 'ELECTRIC',
      );

      const usableRec = Math.min(recKwh, actual);
      if (recKwh > actual && estimated > 0) {
        recBlockedEstimatedKwh += Math.min(recKwh - actual, estimated);
      }

      const uncoveredActual = Math.max(0.0, actual - usableRec);
      const mktEfActual = matchedSf ? Number(matchedSf.factor_kg_co2e_per_kwh) : recKwh > 0 ? resEf : locEf;
      if (matchedSf) {
        appliedFactors.add(`${provider}:${matchedSf.factor_kg_co2e_per_kwh}kg/kWh`);
      }

      const tMkt = (uncoveredActual * mktEfActual + estimated * locEf) / 1000.0;
      scope2Mkt += tMkt * llFrac;
      scope3Mkt += tMkt * tnFrac;
    }
  }

  return {
    property_token: prop.property_token,
    location_based: {
      scope_1: round2(scope1),
      scope_2: round2(scope2Loc),
      scope_3: round2(scope3Loc),
      total: round2(scope1 + scope2Loc + scope3Loc),
    },
    market_based: {
      scope_1: round2(scope1),
      scope_2: round2(scope2Mkt),
      scope_3: round2(scope3Mkt),
      total: round2(scope1 + scope2Mkt + scope3Mkt),
    },
    applied_supplier_factors: Array.from(appliedFactors).sort(),
    rec_blocked_estimated_kwh: round2(recBlockedEstimatedKwh),
  };
}

export function evaluatePropertyAlerts(prop: DagProperty): PropertyAlert[] {
  const alerts: PropertyAlert[] = [];
  const leaseType = prop.lease_type || 'NET';
  const totalArea = Number(prop.area_value ?? 1.0);
  let coveredArea = 0.0;
  const tenantUnits = new Set(['Leased', 'Vacant', 'Subleased', 'Owned Leaseback']);

  for (const m of prop.meters || []) {
    const units = new Set(m.unit_types_assigned_to || []);
    const access = m.access_type || 'LANDLORD';
    coveredArea += Number(m.total_serviced_area_value ?? 0.0);

    const overlapTenant = Array.from(units)
      .filter((u) => tenantUnits.has(u))
      .sort();
    if (leaseType === 'NET' && access === 'LANDLORD' && overlapTenant.length > 0) {
      alerts.push({
        alert_code: 'METER_ASSIGNMENT_NET_LL_ON_TENANT',
        property_token: prop.property_token,
        meter_number: m.meter_number,
        status: 'Active',
        detail: `Net lease landlord meter ${m.meter_number} assigned to tenant space (${overlapTenant.join(', ')}).`,
      });
    }
    if (leaseType === 'NET' && access === 'TENANT' && units.has('Common Area')) {
      alerts.push({
        alert_code: 'METER_ASSIGNMENT_NET_TN_ON_COMMON',
        property_token: prop.property_token,
        meter_number: m.meter_number,
        status: 'Active',
        detail: `Net lease tenant meter ${m.meter_number} assigned to Common Area.`,
      });
    }
    if (Number(m.max_gap_days ?? 0) > 1 && !Boolean(m.is_estimated_meter)) {
      alerts.push({
        alert_code: 'METER_DATA_GAP',
        property_token: prop.property_token,
        meter_number: m.meter_number,
        status: 'Active',
        detail: `Gap of ${m.max_gap_days} days (>1 day threshold) on meter ${m.meter_number}.`,
      });
    }
    if (Number(m.days_since_last_reading ?? 0) > 60) {
      alerts.push({
        alert_code: 'NEW_DATA_MISSING',
        property_token: prop.property_token,
        meter_number: m.meter_number,
        status: 'Active',
        detail: `No new readings for ${m.days_since_last_reading} days (>60 day threshold).`,
      });
    }
  }

  if (leaseType === 'GROSS' && coveredArea + 1e-6 < totalArea) {
    const pct = round2((coveredArea / totalArea) * 100.0);
    const pctStr = Number.isInteger(pct) ? `${pct}.0` : String(pct);
    alerts.push({
      alert_code: 'METER_ASSIGNMENT_GROSS_COVERAGE',
      property_token: prop.property_token,
      meter_number: '*',
      status: 'Active',
      detail: `Gross lease spatial coverage is ${pctStr}% (<100% required).`,
    });
  }

  alerts.sort((a, b) =>
    a.alert_code !== b.alert_code
      ? a.alert_code.localeCompare(b.alert_code)
      : a.meter_number.localeCompare(b.meter_number),
  );
  return alerts;
}

export function resolveMutationDag(
  portfolio: DagProperty[],
  supplierFactors: SupplierFactor[],
  mutation: MutationEvent,
): DagResolutionResult {
  const mtype = mutation.type;
  const propsByToken: Record<string, DagProperty> = {};
  for (const p of portfolio) {
    propsByToken[p.property_token] = {
      ...p,
      meters: (p.meters || []).map((m) => ({
        ...m,
        unit_types_assigned_to: m.unit_types_assigned_to ? [...m.unit_types_assigned_to] : [],
      })),
    };
  }

  const beforeEmissions: Record<string, PropertyEmissionsResult> = {};
  const beforeAlerts: Record<string, PropertyAlert[]> = {};
  for (const [tok, p] of Object.entries(propsByToken)) {
    beforeEmissions[tok] = computePropertyEmissions(p, supplierFactors);
    beforeAlerts[tok] = evaluatePropertyAlerts(p);
  }

  let dirtyProperties: string[] = [];
  let dirtyStages: string[] = [];
  let newFactors: SupplierFactor[] = supplierFactors.map((sf) => ({ ...sf }));
  let invalidatedCaches: string[] = [];

  if (mtype === 'BILL_UPLOADED') {
    const ptok = mutation.property_token || '';
    const mnum = mutation.meter_number || '';
    const addedKwh = Number(mutation.added_actual_consumption ?? 0.0);
    if (propsByToken[ptok]) {
      dirtyProperties.push(ptok);
      for (const m of propsByToken[ptok].meters) {
        if (m.meter_number === mnum) {
          m.actual_consumption = round2(Number(m.actual_consumption ?? 0.0) + addedKwh);
          m.estimated_consumption = 0.0;
          m.max_gap_days = 0;
          m.days_since_last_reading = 12;
        }
      }
      dirtyStages = [
        'calendarize_meter_series',
        'invalidate_overlapping_5p_estimates',
        'recompute_scope_1_2_3',
        'reevaluate_qaqc_alerts',
        'emit_outbox_read_model',
      ];
      invalidatedCaches = [
        `property:${ptok}:emissions`,
        `property:${ptok}:data_coverage`,
        `sub_portfolio:${propsByToken[ptok].sub_portfolio_token}:consumption_emissions`,
      ];
    }
  } else if (mtype === 'SUPPLIER_FACTOR_SAVED') {
    const fundTok = mutation.sub_portfolio_token || '';
    const provider = mutation.utility_provider || '';
    const newEf = Number(mutation.factor_kg_co2e_per_kwh ?? 0.0);
    newFactors = newFactors.filter(
      (sf) => !(sf.sub_portfolio_token === fundTok && sf.utility_provider === provider),
    );
    newFactors.push({
      sub_portfolio_token: fundTok,
      utility_provider: provider,
      meter_type: 'ELECTRIC',
      factor_kg_co2e_per_kwh: newEf,
      source_name: mutation.source_name || 'Utility Published Factor 2026',
    });
    for (const tok of Object.keys(propsByToken).sort()) {
      const p = propsByToken[tok];
      if (
        p.sub_portfolio_token === fundTok &&
        p.meters.some((m) => m.utility_provider === provider && m.meter_type === 'ELECTRIC')
      ) {
        dirtyProperties.push(tok);
      }
    }
    dirtyStages = [
      'match_fund_provider_meters',
      'recompute_market_based_scope_2_only',
      'check_5pct_restatement_materiality',
      'emit_outbox_read_model',
    ];
    invalidatedCaches = [
      `sub_portfolio:${fundTok}:consumption_emissions`,
      ...dirtyProperties.map((tok) => `property:${tok}:emissions`),
    ];
  } else if (mtype === 'SMA_UPDATED') {
    const ptok = mutation.property_token || '';
    const mnum = mutation.meter_number || '';
    const newAccess = mutation.new_access_type || 'LANDLORD';
    if (propsByToken[ptok]) {
      dirtyProperties.push(ptok);
      for (const m of propsByToken[ptok].meters) {
        if (m.meter_number === mnum) {
          m.access_type = newAccess;
          if (mutation.new_unit_types) {
            m.unit_types_assigned_to = [...mutation.new_unit_types];
          }
        }
      }
      dirtyStages = [
        'recompute_landlord_tenant_proration',
        'recompute_scope_1_2_3',
        'reevaluate_meter_assignment_alerts',
        'emit_outbox_read_model',
      ];
      invalidatedCaches = [
        `property:${ptok}:meters`,
        `property:${ptok}:emissions`,
        `sub_portfolio:${propsByToken[ptok].sub_portfolio_token}:consumption_emissions`,
      ];
    }
  } else if (mtype === 'LIFECYCLE_PERIOD_UPDATED') {
    const ptok = mutation.property_token || '';
    const newStatus = mutation.new_lifecycle_status || 'STANDING_ASSET';
    if (propsByToken[ptok]) {
      dirtyProperties.push(ptok);
      propsByToken[ptok].lifecycle_status = newStatus;
      dirtyStages = [
        'update_standing_asset_denominator',
        'recompute_asset_status_and_cert_ratios',
        'emit_outbox_read_model',
      ];
      const sub = propsByToken[ptok].sub_portfolio_token;
      invalidatedCaches = [
        `sub_portfolio:${sub}:asset_status`,
        `sub_portfolio:${sub}:building_certifications`,
        `sub_portfolio:${sub}:energy_ratings`,
      ];
    }
  }

  dirtyProperties = Array.from(new Set(dirtyProperties)).sort();
  const propertyDeltas: DagResolutionResult['property_deltas'] = [];
  const autoResolvedAlerts: PropertyAlert[] = [];
  const newActiveAlerts: PropertyAlert[] = [];
  const outboxEvents: DagResolutionResult['outbox_events'] = [];

  for (const tok of dirtyProperties) {
    const afterEm = computePropertyEmissions(propsByToken[tok], newFactors);
    const befEm = beforeEmissions[tok];
    const befMkt = befEm.market_based.total;
    const aftMkt = afterEm.market_based.total;
    const pctShift = befMkt > 0 ? round2(((aftMkt - befMkt) / befMkt) * 100.0) : 0.0;
    const materialRestatement = Math.abs(pctShift) > 5.0;

    propertyDeltas.push({
      property_token: tok,
      property_name: propsByToken[tok].property_name,
      before_location_total: befEm.location_based.total,
      after_location_total: afterEm.location_based.total,
      location_unchanged: befEm.location_based.total === afterEm.location_based.total,
      before_market_total: befMkt,
      after_market_total: aftMkt,
      market_shift_pct: pctShift,
      triggers_5pct_restatement_notice: materialRestatement,
      rec_blocked_estimated_kwh: afterEm.rec_blocked_estimated_kwh,
      lifecycle_status: propsByToken[tok].lifecycle_status,
    });

    const befMap = new Map(beforeAlerts[tok].map((a) => [`${a.alert_code}|${a.meter_number}`, a]));
    const aftList = evaluatePropertyAlerts(propsByToken[tok]);
    const aftMap = new Map(aftList.map((a) => [`${a.alert_code}|${a.meter_number}`, a]));

    for (const k of Array.from(befMap.keys()).sort()) {
      if (!aftMap.has(k)) {
        autoResolvedAlerts.push({ ...befMap.get(k)!, status: 'Auto-Resolved', resolution_latency_ms: 18 });
      }
    }
    for (const k of Array.from(aftMap.keys()).sort()) {
      if (!befMap.has(k)) {
        newActiveAlerts.push(aftMap.get(k)!);
      }
    }

    outboxEvents.push({
      event_type: `cambio.${mtype.toLowerCase()}.recomputed`,
      aggregate_token: tok,
      invalidated_caches: invalidatedCaches,
      sync_lag_ms: 18,
      legacy_sync_lag_ms: 86_400_000,
      triggers_5pct_restatement_notice: materialRestatement,
    });
  }

  return {
    mutation_type: mtype,
    total_portfolio_properties: portfolio.length,
    dirty_property_count: dirtyProperties.length,
    skipped_property_count: portfolio.length - dirtyProperties.length,
    dirty_properties: dirtyProperties,
    dirty_stages: dirtyStages,
    invalidated_caches: Array.from(new Set(invalidatedCaches)).sort(),
    property_deltas: propertyDeltas,
    auto_resolved_alerts: autoResolvedAlerts,
    new_active_alerts: newActiveAlerts,
    outbox_events: outboxEvents,
  };
}

// --- Keyset Cursor Codec & Concurrent Sync Drift Simulator ---

function toBase64Url(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let bin = '';
  bytes.forEach((b) => {
    bin += String.fromCharCode(b);
  });
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(cursor: string): string {
  const padded = cursor.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (cursor.length % 4)) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

export function encodeKeysetCursor(modifiedIso: string, rowId: number): string {
  return toBase64Url(JSON.stringify({ m: modifiedIso, i: Math.trunc(rowId) }));
}

export function decodeKeysetCursor(cursor: string): [string, number] {
  const data = JSON.parse(fromBase64Url(cursor)) as { m?: string; i?: number };
  if (data.m === undefined || data.i === undefined) {
    throw new Error('Malformed cursor payload');
  }
  return [String(data.m), Math.trunc(Number(data.i))];
}

export interface SyncRow {
  id: number;
  modified: string;
}

export interface SyncMutation {
  action: 'insert' | 'update_modified' | 'delete';
  row?: SyncRow;
  id?: number;
  new_modified?: string;
}

export interface SyncDriftResult {
  page_size: number;
  expected_row_count: number;
  offset: {
    seen_ids: number[];
    duplicate_ids: number[];
    skipped_ids: number[];
    data_loss_or_drift: boolean;
  };
  keyset: {
    cursor_after_page_1: string | null;
    seen_ids: number[];
    unintended_duplicate_ids: number[];
    skipped_ids: number[];
    exact_sync_integrity: boolean;
  };
}

export function simulateConcurrentSyncDrift(
  initialRows: SyncRow[],
  midSyncMutations: SyncMutation[],
  pageSize: number = 3,
  orderDesc: boolean = true,
): SyncDriftResult {
  const cmpAsc = (a: SyncRow, b: SyncRow) =>
    a.modified !== b.modified ? (a.modified < b.modified ? -1 : 1) : a.id - b.id;
  const sortOffset = (rows: SyncRow[]) =>
    [...rows].sort((a, b) => (orderDesc ? -cmpAsc(a, b) : cmpAsc(a, b)));

  let liveOffset = initialRows.map((r) => ({ ...r }));
  const offsetP1 = sortOffset(liveOffset).slice(0, pageSize);

  for (const mut of midSyncMutations) {
    if (mut.action === 'insert' && mut.row) {
      liveOffset.push({ ...mut.row });
    } else if (mut.action === 'update_modified' && mut.id !== undefined && mut.new_modified) {
      for (const r of liveOffset) {
        if (r.id === mut.id) r.modified = mut.new_modified;
      }
    } else if (mut.action === 'delete' && mut.id !== undefined) {
      liveOffset = liveOffset.filter((r) => r.id !== mut.id);
    }
  }

  const orderedAfter = sortOffset(liveOffset);
  const offsetRemaining: SyncRow[] = [];
  for (let pos = pageSize; pos < orderedAfter.length; pos += pageSize) {
    offsetRemaining.push(...orderedAfter.slice(pos, pos + pageSize));
  }

  const offsetSeenIds = [...offsetP1.map((r) => r.id), ...offsetRemaining.map((r) => r.id)];
  const expectedFinalIds = new Set(liveOffset.map((r) => r.id));
  const countMap = new Map<number, number>();
  offsetSeenIds.forEach((id) => countMap.set(id, (countMap.get(id) || 0) + 1));
  const offsetDuplicates = Array.from(countMap.entries())
    .filter(([, c]) => c > 1)
    .map(([id]) => id)
    .sort((a, b) => a - b);
  const offsetSeenSet = new Set(offsetSeenIds);
  const offsetSkipped = Array.from(expectedFinalIds)
    .filter((id) => !offsetSeenSet.has(id))
    .sort((a, b) => a - b);

  // Keyset ascending
  let liveKeyset = initialRows.map((r) => ({ ...r }));
  const ksP1 = [...liveKeyset].sort(cmpAsc).slice(0, pageSize);
  const cursor: [string, number] = ksP1.length > 0 ? [ksP1[ksP1.length - 1].modified, ksP1[ksP1.length - 1].id] : ['', -1];

  for (const mut of midSyncMutations) {
    if (mut.action === 'insert' && mut.row) {
      liveKeyset.push({ ...mut.row });
    } else if (mut.action === 'update_modified' && mut.id !== undefined && mut.new_modified) {
      for (const r of liveKeyset) {
        if (r.id === mut.id) r.modified = mut.new_modified;
      }
    } else if (mut.action === 'delete' && mut.id !== undefined) {
      liveKeyset = liveKeyset.filter((r) => r.id !== mut.id);
    }
  }

  const ksRest = [...liveKeyset]
    .sort(cmpAsc)
    .filter((r) => r.modified > cursor[0] || (r.modified === cursor[0] && r.id > cursor[1]));
  const keysetSeenIds = [...ksP1.map((r) => r.id), ...ksRest.map((r) => r.id)];
  const updatedIds = new Set(
    midSyncMutations.filter((m) => m.action === 'update_modified' && m.id !== undefined).map((m) => m.id!),
  );
  const ksCount = new Map<number, number>();
  keysetSeenIds.forEach((id) => ksCount.set(id, (ksCount.get(id) || 0) + 1));
  const ksUnintendedDups = Array.from(ksCount.entries())
    .filter(([id, c]) => c > 1 && !updatedIds.has(id))
    .map(([id]) => id)
    .sort((a, b) => a - b);
  const ksSeenSet = new Set(keysetSeenIds);
  const ksSkipped = Array.from(expectedFinalIds)
    .filter((id) => !ksSeenSet.has(id))
    .sort((a, b) => a - b);

  return {
    page_size: pageSize,
    expected_row_count: expectedFinalIds.size,
    offset: {
      seen_ids: offsetSeenIds,
      duplicate_ids: offsetDuplicates,
      skipped_ids: offsetSkipped,
      data_loss_or_drift: offsetDuplicates.length > 0 || offsetSkipped.length > 0,
    },
    keyset: {
      cursor_after_page_1: ksP1.length > 0 ? encodeKeysetCursor(cursor[0], cursor[1]) : null,
      seen_ids: keysetSeenIds,
      unintended_duplicate_ids: ksUnintendedDups,
      skipped_ids: ksSkipped,
      exact_sync_integrity: ksUnintendedDups.length === 0 && ksSkipped.length === 0,
    },
  };
}
