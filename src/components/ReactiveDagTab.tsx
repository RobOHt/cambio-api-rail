import { useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  GitBranch,
  Layers,
  Radio,
  ShieldAlert,
  Zap,
} from 'lucide-react';
import { INITIAL_DAG_PORTFOLIO, INITIAL_SUPPLIER_FACTORS } from '../data/samplePortfolio';
import {
  resolveMutationDag,
  simulateConcurrentSyncDrift,
  type MutationEvent,
  type SyncMutation,
  type SyncRow,
} from '../engine/reactiveDag';

interface ScenarioDef {
  id: string;
  label: string;
  badge: string;
  description: string;
  mutation: MutationEvent;
}

const MUTATION_SCENARIOS: ScenarioDef[] = [
  {
    id: 'bill_upload',
    label: 'Upload Missing Oct Bill (733 Third Ave)',
    badge: 'Instant Alert Auto-Resolve',
    description:
      'Commits real ConEd bill, invalidates overlapping 5P estimates, and auto-resolves Meter Data Gap + New Data Missing in 18 ms instead of nightly/weekly cron.',
    mutation: {
      type: 'BILL_UPLOADED',
      property_token: 'p_733third',
      meter_number: 'CONED-E-101',
      added_actual_consumption: 125000,
    },
  },
  {
    id: 'supplier_factor_material',
    label: 'Save Dec 2026 Fund Supplier Factor (0.145 kg/kWh)',
    badge: '>5% Restatement Notice',
    description:
      'Propagates Con Edison supplier-specific factor ONLY to Fund North properties with ConEd meters, updates market-based Scope 2 while keeping location-based untouched, and blocks RECs on estimated kWh.',
    mutation: {
      type: 'SUPPLIER_FACTOR_SAVED',
      sub_portfolio_token: 'sub_fund_north',
      utility_provider: 'Con Edison',
      factor_kg_co2e_per_kwh: 0.145,
      source_name: 'ConEd 2026 Clean Tariff',
    },
  },
  {
    id: 'supplier_factor_minor',
    label: 'Save Minor Supplier Factor (0.285 kg/kWh)',
    badge: '<5% Below Materiality',
    description:
      'Updates Fund North market-based Scope 2 cleanly without triggering a historical restatement notice (Help Center 16157180 5% materiality rule).',
    mutation: {
      type: 'SUPPLIER_FACTOR_SAVED',
      sub_portfolio_token: 'sub_fund_north',
      utility_provider: 'Con Edison',
      factor_kg_co2e_per_kwh: 0.285,
      source_name: 'ConEd Minor Revision',
    },
  },
  {
    id: 'sma_fix',
    label: 'Fix Space Meter Assignment (CONED-E-102 -> Tenant)',
    badge: 'Scope 2 -> Scope 3 Cat 13',
    description:
      'Reclassifies mis-tagged Net Lease meter on Leased tenant space, shifts emissions to Scope 3 Cat 13, and auto-resolves Meter Assignment alert immediately.',
    mutation: {
      type: 'SMA_UPDATED',
      property_token: 'p_733third',
      meter_number: 'CONED-E-102',
      new_access_type: 'TENANT',
    },
  },
  {
    id: 'lifecycle_promote',
    label: 'Promote 181 Bay St -> Standing Asset',
    badge: 'Denominator Cache Invalidation',
    description:
      'Transitions Lifecycle Period from New Development to Standing Asset and invalidates ONLY Fund Canada asset-status, certifications, and energy-ratings caches.',
    mutation: {
      type: 'LIFECYCLE_PERIOD_UPDATED',
      property_token: 'p_181bay',
      new_lifecycle_status: 'STANDING_ASSET',
    },
  },
];

const INITIAL_SYNC_ROWS: SyncRow[] = [
  { id: 101, modified: '2026-12-20T10:00:00Z' },
  { id: 102, modified: '2026-12-20T10:01:00Z' },
  { id: 103, modified: '2026-12-20T10:02:00Z' },
  { id: 104, modified: '2026-12-20T10:03:00Z' },
  { id: 105, modified: '2026-12-20T10:04:00Z' },
  { id: 106, modified: '2026-12-20T10:05:00Z' },
];

const DRIFT_SCENARIOS: Record<
  string,
  { label: string; orderDesc: boolean; mutations: SyncMutation[]; summary: string }
> = {
  insert_desc: {
    label: 'Mid-Sync INSERT (DESC)',
    orderDesc: true,
    mutations: [{ action: 'insert', row: { id: 107, modified: '2026-12-20T10:06:00Z' } }],
    summary: 'A new bill arrives between Page 1 and Page 2. OFFSET shifts row 104 onto Page 2 (DUPLICATED) and misses row 107.',
  },
  delete_desc: {
    label: 'Mid-Sync DELETE (DESC)',
    orderDesc: true,
    mutations: [{ action: 'delete', id: 106 }],
    summary: 'Row 106 is deleted between pages. OFFSET shifts row 103 above offset=3 and SILENTLY SKIPS row 103.',
  },
  update_asc: {
    label: 'Live modified_at Bump (ASC)',
    orderDesc: false,
    mutations: [{ action: 'update_modified', id: 101, new_modified: '2026-12-20T10:09:00Z' }],
    summary: 'Row 101 is updated during incremental modified_after polling. OFFSET silently skips row 104; Keyset captures every row cleanly.',
  },
  burst_inserts: {
    label: 'Burst 2 Inserts (Page Size 2)',
    orderDesc: true,
    mutations: [
      { action: 'insert', row: { id: 107, modified: '2026-12-20T10:06:00Z' } },
      { action: 'insert', row: { id: 108, modified: '2026-12-20T10:07:00Z' } },
    ],
    summary: 'Two rapid Celery worker writes land mid-sync. OFFSET duplicates 2 rows and misses both new writes.',
  },
};

export default function ReactiveDagTab() {
  const [scenarioId, setScenarioId] = useState<string>('supplier_factor_material');
  const [customFactor, setCustomFactor] = useState<number>(0.145);
  const [driftKey, setDriftKey] = useState<string>('insert_desc');

  const scenario = MUTATION_SCENARIOS.find((s) => s.id === scenarioId) || MUTATION_SCENARIOS[0];

  const activeMutation: MutationEvent = useMemo(() => {
    if (scenario.id === 'supplier_factor_material') {
      return { ...scenario.mutation, factor_kg_co2e_per_kwh: customFactor };
    }
    return scenario.mutation;
  }, [scenario, customFactor]);

  const dagResult = useMemo(
    () => resolveMutationDag(INITIAL_DAG_PORTFOLIO, INITIAL_SUPPLIER_FACTORS, activeMutation),
    [activeMutation],
  );

  const driftCfg = DRIFT_SCENARIOS[driftKey];
  const driftResult = useMemo(
    () =>
      simulateConcurrentSyncDrift(
        INITIAL_SYNC_ROWS,
        driftCfg.mutations,
        driftKey === 'burst_inserts' ? 2 : 3,
        driftCfg.orderDesc,
      ),
    [driftCfg, driftKey],
  );

  return (
    <div className="space-y-6">
      {/* Reactive Dirty-Subgraph DAG Section */}
      <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-[#0D5C5B]">
              <GitBranch className="h-3.5 w-3.5" /> Reactive Dirty-Subgraph Recalculation DAG &amp; Real-Time Outbox
            </div>
            <p className="mt-1 text-xs text-slate-600">
              Eliminates the documented <strong>1-day API sync delay</strong> (<code className="font-mono-code">api.cambio.ai/docs</code>) and{' '}
              <strong>nightly-to-weekly alert auto-resolve lag</strong> (<code className="font-mono-code">help.cambio.ai 12706550</code>) by recomputing only affected properties and emitting transactional PostgreSQL outbox events.
            </p>
          </div>
          <div className="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-xs font-semibold text-emerald-900">
            <Zap className="h-3.5 w-3.5 text-emerald-700" />
            Dirty Subgraph: {dagResult.dirty_property_count} / {dagResult.total_portfolio_properties} properties ({dagResult.skipped_property_count} skipped)
          </div>
        </div>

        {/* Trigger Buttons */}
        <div className="mt-4 grid grid-cols-1 gap-2 md:grid-cols-2 xl:grid-cols-5">
          {MUTATION_SCENARIOS.map((sc) => {
            const active = sc.id === scenarioId;
            return (
              <button
                key={sc.id}
                onClick={() => setScenarioId(sc.id)}
                className={`rounded-xl border p-3 text-left transition ${
                  active
                    ? 'border-[#0D5C5B] bg-teal-50/70 ring-1 ring-[#0D5C5B]/20'
                    : 'border-slate-200 bg-slate-50/50 hover:bg-slate-50'
                }`}
              >
                <div className="inline-block rounded bg-white px-1.5 py-0.5 font-mono-code text-[10px] font-semibold text-teal-800 shadow-2xs">
                  {sc.badge}
                </div>
                <div className="mt-1.5 text-xs font-semibold text-slate-900">{sc.label}</div>
              </button>
            );
          })}
        </div>

        <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-lg bg-slate-50 px-3.5 py-2.5 text-xs text-slate-700">
          <span>{scenario.description}</span>
          {scenario.id === 'supplier_factor_material' && (
            <div className="flex items-center gap-2.5">
              <span className="font-medium text-slate-700">ConEd Factor:</span>
              <input
                type="range"
                min={0.05}
                max={0.34}
                step={0.005}
                value={customFactor}
                onChange={(e) => setCustomFactor(Number(e.target.value))}
                className="w-32 accent-[#0D5C5B]"
              />
              <span className="font-mono-code font-semibold text-teal-900">{customFactor.toFixed(3)} kg/kWh</span>
            </div>
          )}
        </div>

        {/* Pipeline Execution Stages */}
        <div className="mt-4 flex flex-wrap items-center gap-2">
          {dagResult.dirty_stages.map((st, idx) => (
            <div key={st} className="flex items-center gap-2">
              <div className="inline-flex items-center gap-1.5 rounded-lg border border-teal-200 bg-teal-50 px-2.5 py-1 font-mono-code text-[11px] font-medium text-teal-900">
                <span className="flex h-4 w-4 items-center justify-center rounded-full bg-[#0D5C5B] text-[10px] text-white">
                  {idx + 1}
                </span>
                {st}
              </div>
              {idx < dagResult.dirty_stages.length - 1 && <ArrowRight className="h-3.5 w-3.5 text-slate-400" />}
            </div>
          ))}
        </div>

        {/* Portfolio Impact Grid + Outbox */}
        <div className="mt-5 grid grid-cols-1 gap-5 lg:grid-cols-12">
          <div className="space-y-3 lg:col-span-7">
            <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-500">
              Affected Properties &amp; Dual-Ledger Deltas
            </h4>
            {dagResult.property_deltas.map((d) => (
              <div key={d.property_token} className="rounded-xl border border-slate-200 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <span className="font-mono-code text-xs font-semibold text-teal-900">{d.property_token}</span>{' '}
                    <span className="text-sm font-semibold text-slate-900">{d.property_name}</span>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {d.location_unchanged && (
                      <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-semibold text-emerald-800">
                        Location-Based Unchanged
                      </span>
                    )}
                    {d.triggers_5pct_restatement_notice ? (
                      <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-semibold text-amber-900">
                        &gt;5% Materiality Restatement Notice
                      </span>
                    ) : (
                      <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-700">
                        Within 5% Materiality Gate
                      </span>
                    )}
                  </div>
                </div>

                <div className="mt-3 grid grid-cols-2 gap-3 font-mono-code text-xs sm:grid-cols-3">
                  <div className="rounded-lg bg-slate-50 p-2.5">
                    <div className="text-[10px] uppercase text-slate-500">Location-Based Total</div>
                    <div className="mt-0.5 font-semibold text-slate-900">
                      {d.before_location_total} → {d.after_location_total} tCO2e
                    </div>
                  </div>
                  <div className="rounded-lg bg-teal-50/70 p-2.5">
                    <div className="text-[10px] uppercase text-teal-800">Market-Based Total</div>
                    <div className="mt-0.5 font-semibold text-teal-950">
                      {d.before_market_total} → {d.after_market_total} tCO2e ({d.market_shift_pct > 0 ? '+' : ''}
                      {d.market_shift_pct}%)
                    </div>
                  </div>
                  <div className="rounded-lg bg-slate-50 p-2.5">
                    <div className="text-[10px] uppercase text-slate-500">Lifecycle / REC Guard</div>
                    <div className="mt-0.5 font-semibold text-slate-900">
                      {d.lifecycle_status}
                      {d.rec_blocked_estimated_kwh > 0 && (
                        <div className="text-[10px] font-normal text-amber-800">
                          REC blocked on {d.rec_blocked_estimated_kwh.toLocaleString()} est. kWh
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            ))}

            {/* Instant Auto-Resolved Alerts */}
            <div className="rounded-xl border border-slate-200 p-4">
              <div className="flex items-center justify-between">
                <h4 className="inline-flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-slate-600">
                  <Activity className="h-3.5 w-3.5 text-emerald-600" /> Instant QA/QC Alert Transitions
                </h4>
                <span className="font-mono-code text-[11px] text-emerald-700">18 ms vs nightly/weekly batch</span>
              </div>
              {dagResult.auto_resolved_alerts.length === 0 ? (
                <p className="mt-2 text-xs text-slate-500">
                  No alert status transitions triggered by this mutation (existing alerts remain unchanged).
                </p>
              ) : (
                <div className="mt-2.5 space-y-2">
                  {dagResult.auto_resolved_alerts.map((a, idx) => (
                    <div
                      key={idx}
                      className="flex items-start gap-2 rounded-lg border border-emerald-200 bg-emerald-50/70 p-2.5 text-xs"
                    >
                      <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-700" />
                      <div>
                        <span className="font-mono-code font-semibold text-emerald-950">{a.alert_code}</span>{' '}
                        <span className="rounded bg-emerald-700 px-1.5 py-0.5 font-mono-code text-[10px] text-white">
                          Auto-Resolved in {a.resolution_latency_ms}ms
                        </span>
                        <div className="mt-0.5 text-emerald-900/80">{a.detail}</div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* Outbox + Cache Invalidation Panel */}
          <div className="space-y-3 lg:col-span-5">
            <h4 className="inline-flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-slate-500">
              <Radio className="h-3.5 w-3.5 text-[#0D5C5B]" /> Transactional Outbox &amp; Targeted Cache Keys
            </h4>
            <div className="rounded-xl border border-slate-200 bg-slate-50 p-4">
              <div className="text-[11px] font-semibold uppercase text-slate-500">Targeted Cache Keys Invalidated</div>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {dagResult.invalidated_caches.map((k) => (
                  <span
                    key={k}
                    className="rounded border border-teal-200 bg-white px-2 py-0.5 font-mono-code text-[11px] text-teal-900"
                  >
                    {k}
                  </span>
                ))}
              </div>
              <div className="mt-4 text-[11px] font-semibold uppercase text-slate-500">
                Emitted PostgreSQL Outbox Payloads (<code className="font-mono-code">GET /v2/sync/outbox/</code>)
              </div>
              <pre className="mt-2 max-h-64 overflow-auto rounded-lg bg-slate-950 p-3 font-mono-code text-[11px] text-emerald-100">
                {JSON.stringify(dagResult.outbox_events, null, 2)}
              </pre>
            </div>
          </div>
        </div>
      </div>

      {/* OFFSET vs Keyset Concurrent-Write Drift Lab */}
      <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-[#0D5C5B]">
              <Layers className="h-3.5 w-3.5" /> Live Concurrent-Write Pagination Drift Lab: OFFSET/LIMIT vs Keyset Cursor
            </div>
            <p className="mt-1 text-xs text-slate-600">
              Simulates an API integrator polling <code className="font-mono-code">modified_after</code> across pages while live utility bills arrive in Cambio between Page 1 and Page 2.
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            {Object.entries(DRIFT_SCENARIOS).map(([k, cfg]) => (
              <button
                key={k}
                onClick={() => setDriftKey(k)}
                className={`rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                  driftKey === k
                    ? 'bg-[#0D5C5B] text-white'
                    : 'border border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100'
                }`}
              >
                {cfg.label}
              </button>
            ))}
          </div>
        </div>

        <p className="mt-2.5 text-xs text-slate-600">{driftCfg.summary}</p>

        <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-2">
          {/* OFFSET column */}
          <div className="rounded-xl border border-rose-200 bg-rose-50/40 p-4">
            <div className="flex items-center justify-between">
              <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-rose-950">
                <ShieldAlert className="h-4 w-4 text-rose-600" /> Current DRF OFFSET / LIMIT
              </span>
              <span className="rounded-full bg-rose-100 px-2.5 py-0.5 font-mono-code text-[11px] font-semibold text-rose-800">
                {driftResult.offset.data_loss_or_drift ? 'DATA DRIFT DETECTED' : 'CLEAN'}
              </span>
            </div>
            <div className="mt-3 space-y-2 font-mono-code text-xs">
              <div>
                <span className="text-slate-500">Rows received:</span>{' '}
                <span className="font-semibold text-slate-900">[{driftResult.offset.seen_ids.join(', ')}]</span>
              </div>
              <div className="flex items-center gap-2 text-rose-800">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                <span>
                  Duplicated IDs: <strong>{driftResult.offset.duplicate_ids.length ? driftResult.offset.duplicate_ids.join(', ') : 'none'}</strong>
                </span>
              </div>
              <div className="flex items-center gap-2 text-rose-800">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                <span>
                  Silently Skipped IDs: <strong>{driftResult.offset.skipped_ids.length ? driftResult.offset.skipped_ids.join(', ') : 'none'}</strong>
                </span>
              </div>
            </div>
          </div>

          {/* Keyset column */}
          <div className="rounded-xl border border-emerald-200 bg-emerald-50/40 p-4">
            <div className="flex items-center justify-between">
              <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-emerald-950">
                <CheckCircle2 className="h-4 w-4 text-emerald-700" /> Proposed Keyset Cursor (modified, id) ASC
              </span>
              <span className="rounded-full bg-emerald-100 px-2.5 py-0.5 font-mono-code text-[11px] font-semibold text-emerald-900">
                {driftResult.keyset.exact_sync_integrity ? 'EXACT-ONCE INTEGRITY' : 'DRIFT'}
              </span>
            </div>
            <div className="mt-3 space-y-2 font-mono-code text-xs">
              <div>
                <span className="text-slate-500">Rows received:</span>{' '}
                <span className="font-semibold text-slate-900">[{driftResult.keyset.seen_ids.join(', ')}]</span>
              </div>
              <div className="text-emerald-900">
                Unintended Duplicates: <strong>{driftResult.keyset.unintended_duplicate_ids.length}</strong> · Silently Skipped:{' '}
                <strong>{driftResult.keyset.skipped_ids.length}</strong>
              </div>
              <div className="truncate text-[11px] text-slate-600">
                Page 1 Cursor: <code className="rounded bg-white px-1.5 py-0.5 text-teal-900">{driftResult.keyset.cursor_after_page_1}</code>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
