import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Upload,
  XCircle,
} from 'lucide-react';
import {
  CSV_PRESETS,
  SAMPLE_EXISTING_READINGS,
  SAMPLE_METERS_REGISTRY,
} from '../data/samplePortfolio';
import {
  buildQuarantineCsv,
  parseUtilityCsv,
  processIngestionBatch,
  type IngestionBatchResult,
} from '../engine/ingestion';

export default function IngestionTab() {
  const [presetKey, setPresetKey] = useState<string>('mixed_real_world');
  const [csvText, setCsvText] = useState<string>(CSV_PRESETS.mixed_real_world.csv);
  const [mode, setMode] = useState<'partial_quarantine' | 'all_or_nothing'>('partial_quarantine');
  const [idempotencyKey, setIdempotencyKey] = useState<string>('celery-sync-2026-09-batch-01');
  const [retryState, setRetryState] = useState<{ label: string; result: IngestionBatchResult } | null>(null);

  const parsedRows = useMemo(() => parseUtilityCsv(csvText), [csvText]);

  const result = useMemo(
    () =>
      processIngestionBatch(
        parsedRows,
        SAMPLE_METERS_REGISTRY,
        SAMPLE_EXISTING_READINGS,
        mode,
        idempotencyKey,
      ),
    [parsedRows, mode, idempotencyKey],
  );

  const activeResult = retryState?.result || result;

  const handleReplaySameKey = () => {
    const cache: Record<string, { payload_sha256: string; result: IngestionBatchResult }> = {};
    processIngestionBatch(parsedRows, SAMPLE_METERS_REGISTRY, SAMPLE_EXISTING_READINGS, mode, idempotencyKey, cache);
    const replayed = processIngestionBatch(
      parsedRows,
      SAMPLE_METERS_REGISTRY,
      SAMPLE_EXISTING_READINGS,
      mode,
      idempotencyKey,
      cache,
    );
    setRetryState({
      label: 'Simulated Celery/SQS retry with identical Idempotency-Key & payload -> HTTP 200 cached replay (0 duplicate inserts)',
      result: replayed,
    });
  };

  const handleConflictKey = () => {
    const cache: Record<string, { payload_sha256: string; result: IngestionBatchResult }> = {};
    processIngestionBatch(parsedRows, SAMPLE_METERS_REGISTRY, SAMPLE_EXISTING_READINGS, mode, idempotencyKey, cache);
    const mutated = parsedRows.map((r, i) =>
      i === 0 ? { ...r, consumption_value: Number(r.consumption_value || 0) + 1234 } : r,
    );
    const conflict = processIngestionBatch(
      mutated,
      SAMPLE_METERS_REGISTRY,
      SAMPLE_EXISTING_READINGS,
      mode,
      idempotencyKey,
      cache,
    );
    setRetryState({
      label: 'Reused Idempotency-Key with altered consumption payload -> HTTP 409 Conflict guard triggered',
      result: conflict,
    });
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    setCsvText(text);
    setRetryState(null);
  };

  const handleDownloadQuarantine = () => {
    const csv = buildQuarantineCsv(activeResult.quarantined_rows);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `cambio-quarantine-errors-${idempotencyKey}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  // Aggregate calendarized months for visual bar summary
  const monthTotals = useMemo(() => {
    const map = new Map<string, { month: string; unit: string; total: number; segments: number }>();
    for (const seg of activeResult.calendarized_months) {
      const k = `${seg.month}|${seg.unit}`;
      const cur = map.get(k) || { month: seg.month, unit: seg.unit, total: 0, segments: 0 };
      cur.total = Math.round((cur.total + seg.allocated_value) * 100) / 100;
      cur.segments += 1;
      map.set(k, cur);
    }
    return Array.from(map.values()).sort((a, b) => a.month.localeCompare(b.month));
  }, [activeResult.calendarized_months]);

  return (
    <div className="space-y-6">
      {/* Context Callout grounded in live Storybook FileUploadErrorBanner */}
      <div className="rounded-xl border border-teal-200 bg-teal-50/60 p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="text-xs font-semibold uppercase tracking-wider text-[#0D5C5B]">
              Fixing Live Storybook <code className="font-mono-code">FileUploadErrorBanner</code> + Help Center <code className="font-mono-code">12706550</code>
            </div>
            <p className="mt-1 text-xs leading-relaxed text-slate-700">
              Cambio&apos;s live component library shows an all-or-nothing import flow (<em>&ldquo;Your file hasn&apos;t been imported yet due to issues... re-upload the file to continue&rdquo;</em>),
              and Help Center <code className="font-mono-code">12706550</code> only catches exact-match duplicates. Below, toggle{' '}
              <strong>Partial Quarantine + Idempotency-Key</strong> to commit clean &amp; warning rows immediately (HTTP 207), isolate red errors + overlapping rebills into a fix CSV, and calendarize bills with exact Hamilton integer conservation.
            </p>
          </div>
          <div className="inline-flex rounded-lg border border-slate-200 bg-white p-1">
            <button
              onClick={() => {
                setMode('partial_quarantine');
                setRetryState(null);
              }}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition ${
                mode === 'partial_quarantine' ? 'bg-[#0D5C5B] text-white' : 'text-slate-700 hover:bg-slate-100'
              }`}
            >
              Partial Quarantine (v2)
            </button>
            <button
              onClick={() => {
                setMode('all_or_nothing');
                setRetryState(null);
              }}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition ${
                mode === 'all_or_nothing' ? 'bg-rose-700 text-white' : 'text-slate-700 hover:bg-slate-100'
              }`}
            >
              All-or-Nothing (Current)
            </button>
          </div>
        </div>
      </div>

      {/* Controls & CSV Editor */}
      <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap gap-2">
            {Object.entries(CSV_PRESETS).map(([k, p]) => (
              <button
                key={k}
                onClick={() => {
                  setPresetKey(k);
                  setCsvText(p.csv);
                  setRetryState(null);
                }}
                className={`rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                  presetKey === k
                    ? 'bg-slate-900 text-white'
                    : 'border border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100'
                }`}
              >
                {p.label}
              </button>
            ))}
          </div>
          <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50">
            <Upload className="h-3.5 w-3.5" />
            Upload CSV
            <input type="file" accept=".csv,.txt" onChange={handleFileUpload} className="hidden" />
          </label>
        </div>

        <p className="mt-2 text-xs text-slate-500">
          {CSV_PRESETS[presetKey]?.description}
        </p>

        <textarea
          value={csvText}
          onChange={(e) => {
            setCsvText(e.target.value);
            setRetryState(null);
          }}
          rows={8}
          className="mt-3 w-full rounded-lg border border-slate-200 bg-slate-50 p-3 font-mono-code text-xs text-slate-800 focus:border-[#0D5C5B] focus:bg-white focus:outline-none"
        />

        {/* Idempotency & Retry Chaos Controls */}
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium text-slate-600">Idempotency-Key:</span>
            <input
              type="text"
              value={idempotencyKey}
              onChange={(e) => {
                setIdempotencyKey(e.target.value);
                setRetryState(null);
              }}
              className="w-60 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 font-mono-code text-xs text-slate-800 focus:border-[#0D5C5B] focus:bg-white focus:outline-none"
            />
          </div>
          <button
            onClick={handleReplaySameKey}
            className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-300 bg-emerald-50 px-3 py-1.5 text-xs font-medium text-emerald-900 hover:bg-emerald-100"
          >
            <RefreshCw className="h-3.5 w-3.5" /> Replay Celery/SQS Retry (200)
          </button>
          <button
            onClick={handleConflictKey}
            className="inline-flex items-center gap-1.5 rounded-lg border border-rose-300 bg-rose-50 px-3 py-1.5 text-xs font-medium text-rose-900 hover:bg-rose-100"
          >
            <ShieldAlert className="h-3.5 w-3.5" /> Test Mutated Key Conflict (409)
          </button>
          {retryState && (
            <button
              onClick={() => setRetryState(null)}
              className="text-xs font-medium text-slate-500 underline hover:text-slate-800"
            >
              Reset live run
            </button>
          )}
        </div>

        {retryState && (
          <div
            className={`mt-3 rounded-lg border p-3 text-xs font-medium ${
              activeResult.http_status === 409
                ? 'border-rose-300 bg-rose-50 text-rose-900'
                : 'border-emerald-300 bg-emerald-50 text-emerald-900'
            }`}
          >
            {retryState.label}
          </div>
        )}
      </div>

      {/* Summary Metrics Strip */}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-6">
        <div className="rounded-xl border border-slate-200 bg-white p-3.5">
          <div className="text-[11px] font-semibold uppercase text-slate-500">HTTP Status</div>
          <div
            className={`mt-1 font-mono-code text-xl font-bold ${
              activeResult.http_status === 207 || activeResult.http_status === 201 || activeResult.http_status === 200
                ? 'text-emerald-700'
                : 'text-rose-700'
            }`}
          >
            {activeResult.http_status}
          </div>
          <div className="text-[11px] text-slate-500">{activeResult.replayed ? 'replayed=true' : activeResult.status}</div>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-3.5">
          <div className="text-[11px] font-semibold uppercase text-slate-500">Committed</div>
          <div className="mt-1 text-xl font-bold tabular-nums text-emerald-700">
            {activeResult.summary.committed_count} / {activeResult.summary.total_rows}
          </div>
          <div className="text-[11px] text-slate-500">Clean + yellow rows</div>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-3.5">
          <div className="text-[11px] font-semibold uppercase text-slate-500">Quarantined (Red)</div>
          <div className="mt-1 text-xl font-bold tabular-nums text-rose-700">
            {activeResult.summary.quarantined_count}
          </div>
          <div className="text-[11px] text-slate-500">Isolated for fix CSV</div>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-3.5">
          <div className="text-[11px] font-semibold uppercase text-slate-500">Overlapping Rebills</div>
          <div className="mt-1 text-xl font-bold tabular-nums text-amber-700">
            {activeResult.summary.overlapping_rebills}
          </div>
          <div className="text-[11px] text-slate-500">Missed by exact-match</div>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-3.5">
          <div className="text-[11px] font-semibold uppercase text-slate-500">Warnings (Yellow)</div>
          <div className="mt-1 text-xl font-bold tabular-nums text-amber-600">
            {activeResult.summary.warning_count}
          </div>
          <div className="text-[11px] text-slate-500">1000x typo / missing $</div>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-3.5">
          <div className="text-[11px] font-semibold uppercase text-slate-500">Conservation Delta</div>
          <div className="mt-1 font-mono-code text-xl font-bold text-teal-800">
            {activeResult.summary.conservation_delta.toFixed(2)}
          </div>
          <div className="text-[11px] text-slate-500">Exact Hamilton balance</div>
        </div>
      </div>

      {/* Committed vs Quarantined Split */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
        {/* Committed Rows */}
        <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
          <div className="flex items-center justify-between">
            <h3 className="inline-flex items-center gap-1.5 text-sm font-semibold text-slate-900">
              <CheckCircle2 className="h-4 w-4 text-emerald-600" />
              Committed Rows ({activeResult.committed_rows.length})
            </h3>
            <span className="font-mono-code text-[11px] text-slate-500">
              sha256:{activeResult.payload_sha256.slice(0, 12)}
            </span>
          </div>

          {activeResult.committed_rows.length === 0 ? (
            <div className="mt-3 rounded-lg border border-rose-200 bg-rose-50 p-4 text-xs text-rose-900">
              {mode === 'all_or_nothing'
                ? 'Blocked by All-or-Nothing mode (matches current Cambio FileUploadErrorBanner): 0 rows imported because quarantined rows exist.'
                : activeResult.error || 'No rows committed.'}
            </div>
          ) : (
            <div className="mt-3 space-y-2.5">
              {activeResult.committed_rows.map((r) => (
                <div key={r.row_number} className="rounded-lg border border-emerald-200/80 bg-emerald-50/40 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-mono-code text-xs font-semibold text-slate-900">
                      Row {r.row_number} · {r.property_token} / {r.meter_number}
                    </span>
                    <span className="font-mono-code text-[11px] text-emerald-800">
                      {r.raw_value} {r.raw_unit} → <strong>{r.normalized_value.toLocaleString()} {r.base_unit}</strong>
                    </span>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-600">
                    <span>
                      Period: <code className="font-mono-code">{r.from_date}</code> .. <code className="font-mono-code">{r.to_date}</code> · Cost:{' '}
                      {r.billing_amount === null ? <em className="text-amber-700">null (allowed in v2)</em> : `${r.billing_currency} ${r.billing_amount.toLocaleString()}`}
                    </span>
                    <span className="font-mono-code text-[10px] text-slate-400">fp:{r.fingerprint}</span>
                  </div>
                  {r.warning_codes.length > 0 && (
                    <div className="mt-2 space-y-1">
                      {activeResult.warnings
                        .filter((w) => w.row_number === r.row_number)
                        .map((w, idx) => (
                          <div key={idx} className="flex items-start gap-1.5 rounded bg-amber-50 px-2 py-1 text-[11px] text-amber-900">
                            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600" />
                            <span>
                              <strong>{w.code}:</strong> {w.message}
                            </span>
                          </div>
                        ))}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Quarantined Red Rows */}
        <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
          <div className="flex items-center justify-between">
            <h3 className="inline-flex items-center gap-1.5 text-sm font-semibold text-slate-900">
              <XCircle className="h-4 w-4 text-rose-600" />
              Quarantined Rows ({activeResult.quarantined_rows.length})
            </h3>
            {activeResult.quarantined_rows.length > 0 && (
              <button
                onClick={handleDownloadQuarantine}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                <Download className="h-3.5 w-3.5" /> Export Quarantine CSV
              </button>
            )}
          </div>

          {activeResult.quarantined_rows.length === 0 ? (
            <div className="mt-3 rounded-lg border border-emerald-200 bg-emerald-50 p-4 text-xs text-emerald-900">
              <ShieldCheck className="mb-1 inline h-4 w-4" /> Zero blocking row errors.
            </div>
          ) : (
            <div className="mt-3 space-y-2.5">
              {activeResult.quarantined_rows.map((q) => (
                <div key={q.row_number} className="rounded-lg border border-rose-200 bg-rose-50/50 p-3">
                  <div className="flex items-center justify-between font-mono-code text-xs font-semibold text-rose-950">
                    <span>
                      Row {q.row_number} · {q.meter_number || '(blank meter)'}
                    </span>
                    <span className="text-[11px] font-normal text-rose-700">
                      {q.from_date} .. {q.to_date} ({String(q.raw_value)} {q.raw_unit})
                    </span>
                  </div>
                  <div className="mt-2 space-y-1.5">
                    {q.errors.map((err, idx) => (
                      <div key={idx} className="rounded bg-white/80 p-2 text-[11px]">
                        <div className="font-mono-code font-semibold text-rose-700">{err.code}</div>
                        <div className="mt-0.5 text-slate-800">{err.message}</div>
                        <div className="mt-0.5 text-teal-900">
                          <strong>Fix:</strong> {err.remediation}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Exact Day-Weighted Calendarization Table */}
      <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">
              Exact Day-Weighted Calendarization (Hamilton Largest-Remainder Conservation)
            </h3>
            <p className="text-xs text-slate-500">
              Converts non-calendar billing windows into exact <code className="font-mono-code">YYYY-MM</code> series per Help Center <code className="font-mono-code">16157172</code> with zero rounding drift across 29-day leap February and multi-month spans.
            </p>
          </div>
          <span className="rounded-full bg-teal-50 px-3 py-1 font-mono-code text-xs font-semibold text-teal-900">
            {activeResult.calendarized_months.length} monthly slices · Δ = {activeResult.summary.conservation_delta.toFixed(2)}
          </span>
        </div>

        {activeResult.calendarized_months.length > 0 && (
          <>
            <div className="mt-4 flex flex-wrap gap-2">
              {monthTotals.map((m) => (
                <div key={`${m.month}-${m.unit}`} className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2">
                  <div className="font-mono-code text-[11px] font-semibold text-teal-900">{m.month}</div>
                  <div className="mt-0.5 font-mono-code text-xs font-bold tabular-nums text-slate-900">
                    {m.total.toLocaleString()} <span className="font-normal text-slate-500">{m.unit}</span>
                  </div>
                </div>
              ))}
            </div>

            <div className="mt-4 overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200 text-[11px] uppercase text-slate-500">
                  <tr>
                    <th className="py-2 pr-3">Row</th>
                    <th className="py-2 pr-3">Meter</th>
                    <th className="py-2 pr-3">Calendar Month</th>
                    <th className="py-2 pr-3 text-right">Days Covered</th>
                    <th className="py-2 pr-3 text-right">Month Length</th>
                    <th className="py-2 pr-3 text-right">Weight</th>
                    <th className="py-2 text-right">Allocated Value</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 font-mono-code tabular-nums">
                  {activeResult.calendarized_months.map((c, idx) => (
                    <tr key={idx} className="hover:bg-slate-50">
                      <td className="py-2 pr-3 text-slate-500">#{c.row_number}</td>
                      <td className="py-2 pr-3 font-medium text-slate-900">{c.meter_number}</td>
                      <td className="py-2 pr-3 text-teal-800">{c.month}</td>
                      <td className="py-2 pr-3 text-right text-slate-700">
                        {c.days_covered} / {c.bill_total_days}d
                      </td>
                      <td className="py-2 pr-3 text-right text-slate-500">
                        {c.days_in_month}d{c.days_in_month === 29 ? ' (leap)' : ''}
                      </td>
                      <td className="py-2 pr-3 text-right text-slate-700">{(c.weight * 100).toFixed(2)}%</td>
                      <td className="py-2 text-right font-semibold text-slate-900">
                        {c.allocated_value.toLocaleString()} {c.unit}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
