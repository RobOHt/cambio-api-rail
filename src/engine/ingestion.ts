import { canonicalJson, sha256Hex } from './sha256';

export const UNIT_TO_BASE: Record<string, Record<string, [string, number]>> = {
  ELECTRIC: {
    kwh: ['kwh', 1.0],
    mwh: ['kwh', 1000.0],
    kbtu: ['kwh', 0.293071],
  },
  FUELS: {
    therms: ['therms', 1.0],
    therm: ['therms', 1.0],
    ccf: ['therms', 1.038],
    mcf: ['therms', 10.38],
    kbtu: ['therms', 0.01],
    m3: ['therms', 0.3665],
  },
  DISTRICT_ENERGY: {
    kbtu: ['kbtu', 1.0],
    mmbtu: ['kbtu', 1000.0],
    mlb: ['kbtu', 1194.0],
    lb: ['kbtu', 1.194],
    ton_hours: ['kbtu', 12.0],
  },
  WATER: {
    gallons: ['gallons', 1.0],
    kgal: ['gallons', 1000.0],
    ccf: ['gallons', 748.052],
    m3: ['gallons', 264.172],
  },
  WASTE: {
    metric_tons: ['metric_tons', 1.0],
    tons: ['metric_tons', 0.907185],
    lbs: ['metric_tons', 0.000453592],
    kg: ['metric_tons', 0.001],
  },
};

export interface MeterRegistryEntry {
  property_token: string;
  legacy_space_token?: string;
  meter_type: string;
  billing_currency?: string;
  expected_daily_base?: number;
}

export interface ExistingReading {
  meter_number: string;
  from_date: string;
  to_date: string;
  consumption_value: number;
}

export interface RawIngestionRow {
  row_number?: number;
  property_token?: string;
  meter_number?: string;
  from_date?: string;
  to_date?: string;
  consumption_value?: unknown;
  consumption_unit?: string;
  billing_amount?: unknown;
  billing_currency?: string;
  is_credit_adjustment?: boolean;
  supersedes_reading_id?: number | null;
}

export interface CalendarizedSegment {
  row_number?: number;
  property_token?: string;
  meter_number: string;
  month: string;
  days_covered: number;
  days_in_month: number;
  bill_total_days: number;
  weight: number;
  allocated_value: number;
  unit: string;
}

export interface IngestionErrorItem {
  code: string;
  message: string;
  remediation: string;
}

export interface QuarantinedRow {
  row_number: number;
  property_token: string;
  meter_number: string;
  from_date: string;
  to_date: string;
  raw_value: unknown;
  raw_unit: string;
  errors: IngestionErrorItem[];
}

export interface CommittedRow {
  row_number: number;
  property_token: string;
  meter_number: string;
  meter_type: string;
  from_date: string;
  to_date: string;
  raw_value: number;
  raw_unit: string;
  normalized_value: number;
  base_unit: string;
  billing_amount: number | null;
  billing_currency: string;
  fingerprint: string;
  warning_codes: string[];
}

export interface IngestionWarningItem {
  row_number: number;
  meter_number: string;
  code: string;
  message: string;
  remediation: string;
}

export interface IngestionBatchResult {
  status: string;
  http_status: number;
  idempotency_key: string;
  payload_sha256: string;
  replayed: boolean;
  mode: string;
  error?: string;
  committed_rows: CommittedRow[];
  quarantined_rows: QuarantinedRow[];
  warnings: IngestionWarningItem[];
  calendarized_months: CalendarizedSegment[];
  summary: {
    total_rows: number;
    committed_count: number;
    quarantined_count: number;
    warning_count: number;
    exact_duplicates: number;
    overlapping_rebills: number;
    conservation_delta: number;
  };
}

export function round2(val: number): number {
  return val >= 0 ? Math.round((val + 1e-12) * 100) / 100 : -Math.round((-val + 1e-12) * 100) / 100;
}

export function round4(val: number): number {
  return val >= 0 ? Math.round((val + 1e-12) * 10000) / 10000 : -Math.round((-val + 1e-12) * 10000) / 10000;
}

interface SimpleDate {
  y: number;
  m: number;
  d: number;
  epochDays: number;
  iso: string;
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function parseIsoDate(s: string): SimpleDate | null {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const y = Number(s.slice(0, 4));
  const m = Number(s.slice(5, 7));
  const d = Number(s.slice(8, 10));
  if (m < 1 || m > 12) return null;
  const dim = daysInMonth(y, m);
  if (d < 1 || d > dim) return null;
  const epochDays = Math.floor(Date.UTC(y, m - 1, d) / 86400000);
  return { y, m, d, epochDays, iso: s };
}

export function readingFingerprint(
  meterNumber: string,
  fromDate: string,
  toDate: string,
  normalizedValue: number,
): string {
  const payload = `${meterNumber.trim().toUpperCase()}|${fromDate}|${toDate}|${round2(normalizedValue).toFixed(2)}`;
  return sha256Hex(payload).slice(0, 16);
}

function batchPayloadSha256(rows: RawIngestionRow[]): string {
  return sha256Hex(canonicalJson(rows));
}

export function calendarizeBill(
  meterNumber: string,
  fromDateStr: string,
  toDateStr: string,
  normalizedConsumption: number,
  baseUnit: string,
): CalendarizedSegment[] {
  const start = parseIsoDate(fromDateStr);
  const end = parseIsoDate(toDateStr);
  if (!start || !end || end.epochDays < start.epochDays) return [];

  const totalDays = end.epochDays - start.epochDays + 1;
  const monthDays: Array<[string, number, number]> = [];

  let curY = start.y;
  let curM = start.m;
  while (curY < end.y || (curY === end.y && curM <= end.m)) {
    const dim = daysInMonth(curY, curM);
    const mStart = Math.floor(Date.UTC(curY, curM - 1, 1) / 86400000);
    const mEnd = Math.floor(Date.UTC(curY, curM - 1, dim) / 86400000);
    const segStart = Math.max(start.epochDays, mStart);
    const segEnd = Math.min(end.epochDays, mEnd);
    const days = segEnd - segStart + 1;
    monthDays.push([`${String(curY).padStart(4, '0')}-${String(curM).padStart(2, '0')}`, days, dim]);
    if (curM === 12) {
      curY += 1;
      curM = 1;
    } else {
      curM += 1;
    }
  }

  const sign = normalizedConsumption < 0 ? -1 : 1;
  const totalCenti = Math.round(Math.abs(normalizedConsumption) * 100);
  const floors: number[] = [];
  const remainders: Array<[number, number]> = [];
  for (let i = 0; i < monthDays.length; i++) {
    const days = monthDays[i][1];
    const numer = totalCenti * days;
    const q = Math.floor(numer / totalDays);
    const r = numer % totalDays;
    floors.push(q);
    remainders.push([-r, i]);
  }
  const leftover = totalCenti - floors.reduce((a, b) => a + b, 0);
  remainders.sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]));
  for (let k = 0; k < leftover; k++) {
    floors[remainders[k][1]] += 1;
  }

  return monthDays.map(([ym, days, dim], idx) => ({
    meter_number: meterNumber,
    month: ym,
    days_covered: days,
    days_in_month: dim,
    bill_total_days: totalDays,
    weight: round4(days / totalDays),
    allocated_value: round2(sign * (floors[idx] / 100.0)),
    unit: baseUnit,
  }));
}

function rangesOverlap(aStart: SimpleDate, aEnd: SimpleDate, bStart: SimpleDate, bEnd: SimpleDate): boolean {
  return aStart.epochDays <= bEnd.epochDays && bStart.epochDays <= aEnd.epochDays;
}

export function processIngestionBatch(
  rows: RawIngestionRow[],
  metersRegistry: Record<string, MeterRegistryEntry>,
  existingReadings: ExistingReading[],
  mode: string = 'partial_quarantine',
  idempotencyKey: string = 'batch-default',
  priorBatches?: Record<string, { payload_sha256: string; result: IngestionBatchResult }>,
): IngestionBatchResult {
  const payloadHash = batchPayloadSha256(rows);
  if (priorBatches && priorBatches[idempotencyKey]) {
    const prev = priorBatches[idempotencyKey];
    if (prev.payload_sha256 !== payloadHash) {
      return {
        status: 'conflict',
        http_status: 409,
        idempotency_key: idempotencyKey,
        payload_sha256: payloadHash,
        replayed: false,
        mode,
        error: 'Idempotency-Key already used with a different payload',
        committed_rows: [],
        quarantined_rows: [],
        warnings: [],
        calendarized_months: [],
        summary: {
          total_rows: rows.length,
          committed_count: 0,
          quarantined_count: 0,
          warning_count: 0,
          exact_duplicates: 0,
          overlapping_rebills: 0,
          conservation_delta: 0.0,
        },
      };
    }
    const cached: IngestionBatchResult = JSON.parse(JSON.stringify(prev.result));
    cached.replayed = true;
    cached.http_status = 200;
    return cached;
  }

  const seenFingerprints = new Set<string>();
  const meterLedger: Record<string, Array<[SimpleDate, SimpleDate, number, string]>> = {};
  for (const ex of existingReadings) {
    const mnum = String(ex.meter_number).trim();
    const s = parseIsoDate(String(ex.from_date));
    const e = parseIsoDate(String(ex.to_date));
    const val = Number(ex.consumption_value);
    if (s && e) {
      const fp = readingFingerprint(mnum, ex.from_date, ex.to_date, val);
      seenFingerprints.add(fp);
      if (!meterLedger[mnum]) meterLedger[mnum] = [];
      meterLedger[mnum].push([s, e, val, fp]);
    }
  }

  const provisionalCommitted: CommittedRow[] = [];
  const quarantined: QuarantinedRow[] = [];
  const warnings: IngestionWarningItem[] = [];
  let exactDupCount = 0;
  let overlapCount = 0;

  for (let i = 0; i < rows.length; i++) {
    const raw = rows[i];
    const rowNum = Number(raw.row_number ?? i + 1);
    const meterNumber = String(raw.meter_number ?? '').trim();
    const propToken = String(raw.property_token ?? '').trim();
    const fromStr = String(raw.from_date ?? '').trim();
    const toStr = String(raw.to_date ?? '').trim();
    const unitRaw = String(raw.consumption_unit ?? '').trim().toLowerCase();
    const isCredit = Boolean(raw.is_credit_adjustment ?? false);
    const supersedes = raw.supersedes_reading_id;

    const rowErrors: IngestionErrorItem[] = [];
    const rowWarnings: IngestionErrorItem[] = [];

    const meter = metersRegistry[meterNumber];
    if (!meter) {
      rowErrors.push({
        code: 'UNKNOWN_METER',
        message: `Meter '${meterNumber || '(blank)'}' is not registered in this organization.`,
        remediation: 'Verify meter_number against GET /v2/properties/{token}/meters/ or onboard the meter first.',
      });
    } else if (propToken && propToken !== meter.property_token && propToken !== (meter.legacy_space_token || '')) {
      rowErrors.push({
        code: 'PROPERTY_METER_MISMATCH',
        message: `Meter '${meterNumber}' belongs to ${meter.property_token}, not '${propToken}'.`,
        remediation: "Update property_token to match the meter's parent property.",
      });
    }

    const start = parseIsoDate(fromStr);
    const end = parseIsoDate(toStr);
    if (!start || !end) {
      rowErrors.push({
        code: 'INVALID_DATE',
        message: `Invalid ISO date range: from_date='${fromStr}', to_date='${toStr}'.`,
        remediation: 'Provide YYYY-MM-DD dates for both from_date and to_date.',
      });
    } else if (end.epochDays < start.epochDays) {
      rowErrors.push({
        code: 'INVERTED_DATE_RANGE',
        message: `to_date (${toStr}) precedes from_date (${fromStr}).`,
        remediation: 'Swap or correct billing start and end dates.',
      });
    }

    const rawVal = raw.consumption_value;
    const parsedNum =
      rawVal === null || rawVal === undefined || rawVal === '' ? NaN : Number(rawVal);
    const valNum = Number.isFinite(parsedNum) ? parsedNum : null;
    if (valNum === null) {
      rowErrors.push({
        code: 'INVALID_NUMERIC_VALUE',
        message: `consumption_value '${String(rawVal)}' is not a valid number.`,
        remediation: 'Provide a numeric consumption reading without currency or unit suffixes.',
      });
    }

    if (valNum !== null && valNum < 0 && !isCredit) {
      const pyNum = Number.isInteger(valNum) ? `${valNum}.0` : String(valNum);
      rowErrors.push({
        code: 'UNVALIDATED_NEGATIVE_CONSUMPTION',
        message: `Negative consumption (${pyNum}) rejected without is_credit_adjustment=true.`,
        remediation: 'Confirm utility billing credit and set is_credit_adjustment=true, or fix sign error.',
      });
    }

    let normVal: number | null = null;
    let baseUnit = '';
    if (meter && valNum !== null) {
      const utype = meter.meter_type;
      const conv = UNIT_TO_BASE[utype]?.[unitRaw];
      if (!conv) {
        const allowed = Object.keys(UNIT_TO_BASE[utype] || {}).sort().join(', ');
        rowErrors.push({
          code: 'INCOMPATIBLE_UNIT',
          message: `Unit '${unitRaw || '(blank)'}' is invalid for ${utype} meter '${meterNumber}'.`,
          remediation: `Use one of: ${allowed}.`,
        });
      } else {
        baseUnit = conv[0];
        normVal = round2(valNum * conv[1]);
      }
    }

    const pyFloat = (n: number) => (Number.isInteger(n) ? `${n}.0` : String(n));

    if (rowErrors.length === 0 && meter && start && end && normVal !== null) {
      const fp = readingFingerprint(meterNumber, fromStr, toStr, normVal);
      if (seenFingerprints.has(fp)) {
        exactDupCount += 1;
        rowErrors.push({
          code: 'EXACT_DUPLICATE_READING',
          message: `Exact duplicate reading for ${meterNumber} (${fromStr}..${toStr}, ${pyFloat(normVal)} ${baseUnit}).`,
          remediation:
            'Deduplicate row — already committed (do NOT upload missing bills; fixes Help Center 12706550 copy bug).',
        });
      } else {
        const overlapping = (meterLedger[meterNumber] || []).filter(([es, ee]) =>
          rangesOverlap(start, end, es, ee),
        );
        if (overlapping.length > 0 && !supersedes) {
          overlapCount += 1;
          const [es, ee, ev] = overlapping[0];
          rowErrors.push({
            code: 'OVERLAPPING_REBILL_CONFLICT',
            message: `Date range ${fromStr}..${toStr} overlaps existing bill ${es.iso}..${ee.iso} (${pyFloat(ev)} ${baseUnit}) with different consumption (${pyFloat(normVal)} ${baseUnit}).`,
            remediation:
              'Pass supersedes_reading_id to replace the prior bill atomically, or trim overlapping dates to prevent double-counting.',
          });
        }
      }
    }

    if (rowErrors.length === 0 && meter && start && end && normVal !== null) {
      const days = end.epochDays - start.epochDays + 1;
      const baselineDaily = Number(meter.expected_daily_base || 0.0);
      if (baselineDaily > 0 && normVal > 0) {
        const actualDaily = normVal / days;
        const ratio = actualDaily / baselineDaily;
        if (ratio >= 10.0 || ratio <= 0.05) {
          rowWarnings.push({
            code: 'UNIT_SCALE_ANOMALY_SUSPECT',
            message: `Daily rate (${pyFloat(round2(actualDaily))} ${baseUnit}/day) is ${pyFloat(round2(ratio))}x historical baseline (${pyFloat(baselineDaily)}/day) — possible kWh/MWh or 1000x unit typo.`,
            remediation: 'Verify invoice unit against meter configuration; committed with QA/QC review flag.',
          });
        }
      }
      if (days > 45) {
        rowWarnings.push({
          code: 'LONG_BILLING_WINDOW',
          message: `Billing window spans ${days} days (>45 days); calendarizer will split across multiple calendar months.`,
          remediation: 'Confirm multi-month catch-up bill is intentional.',
        });
      }
      if (raw.billing_amount === null || raw.billing_amount === undefined || String(raw.billing_amount).trim() === '') {
        rowWarnings.push({
          code: 'MISSING_BILLING_AMOUNT',
          message:
            'billing_amount omitted; stored as null in v2 schema (utility rate derivation skipped for this row).',
          remediation: 'Add dollar cost later if cost-savings modeling requires bill-derived tariff rates.',
        });
      }

      const fp = readingFingerprint(meterNumber, fromStr, toStr, normVal);
      seenFingerprints.add(fp);
      if (!meterLedger[meterNumber]) meterLedger[meterNumber] = [];
      meterLedger[meterNumber].push([start, end, normVal, fp]);

      const billAmt =
        raw.billing_amount === null || raw.billing_amount === undefined || String(raw.billing_amount).trim() === ''
          ? null
          : round2(Number(raw.billing_amount));

      provisionalCommitted.push({
        row_number: rowNum,
        property_token: meter.property_token,
        meter_number: meterNumber,
        meter_type: meter.meter_type,
        from_date: fromStr,
        to_date: toStr,
        raw_value: valNum!,
        raw_unit: unitRaw,
        normalized_value: normVal,
        base_unit: baseUnit,
        billing_amount: billAmt,
        billing_currency: String(raw.billing_currency || meter.billing_currency || 'USD'),
        fingerprint: fp,
        warning_codes: rowWarnings.map((w) => w.code),
      });
      for (const w of rowWarnings) {
        warnings.push({ row_number: rowNum, meter_number: meterNumber, ...w });
      }
    } else {
      quarantined.push({
        row_number: rowNum,
        property_token: propToken,
        meter_number: meterNumber,
        from_date: fromStr,
        to_date: toStr,
        raw_value: raw.consumption_value ?? null,
        raw_unit: unitRaw,
        errors: rowErrors,
      });
    }
  }

  let committedRows: CommittedRow[];
  let status: string;
  let httpStatus: number;

  if (mode === 'all_or_nothing' && quarantined.length > 0) {
    committedRows = [];
    status = 'rejected_all_or_nothing';
    httpStatus = 422;
  } else {
    committedRows = provisionalCommitted;
    status =
      quarantined.length > 0 && committedRows.length > 0
        ? 'partial_committed'
        : committedRows.length > 0
          ? 'committed'
          : 'rejected_empty';
    httpStatus = quarantined.length > 0 && committedRows.length > 0 ? 207 : committedRows.length > 0 ? 201 : 422;
  }

  const calendarizedEntries: CalendarizedSegment[] = [];
  for (const row of committedRows) {
    const segs = calendarizeBill(row.meter_number, row.from_date, row.to_date, row.normalized_value, row.base_unit);
    for (const seg of segs) {
      calendarizedEntries.push({
        row_number: row.row_number,
        property_token: row.property_token,
        ...seg,
      });
    }
  }

  const rawSum = round2(committedRows.reduce((acc, r) => acc + r.normalized_value, 0));
  const calSum = round2(calendarizedEntries.reduce((acc, c) => acc + c.allocated_value, 0));
  const conservationDelta = round2(calSum - rawSum);

  const result: IngestionBatchResult = {
    status,
    http_status: httpStatus,
    idempotency_key: idempotencyKey,
    payload_sha256: payloadHash,
    replayed: false,
    mode,
    committed_rows: committedRows,
    quarantined_rows: quarantined,
    warnings,
    calendarized_months: calendarizedEntries,
    summary: {
      total_rows: rows.length,
      committed_count: committedRows.length,
      quarantined_count: quarantined.length,
      warning_count: warnings.length,
      exact_duplicates: exactDupCount,
      overlapping_rebills: overlapCount,
      conservation_delta: conservationDelta,
    },
  };

  if (priorBatches) {
    priorBatches[idempotencyKey] = { payload_sha256: payloadHash, result };
  }

  return result;
}

export function parseUtilityCsv(csvText: string): RawIngestionRow[] {
  const lines = csvText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length < 2) return [];
  const headers = lines[0].split(',').map((h) => h.trim().toLowerCase());
  const rows: RawIngestionRow[] = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(',').map((c) => c.trim());
    const rec: Record<string, string> = {};
    headers.forEach((h, idx) => {
      rec[h] = cols[idx] ?? '';
    });
    const rawVal = rec.consumption_value === '' ? '' : Number.isFinite(Number(rec.consumption_value)) ? Number(rec.consumption_value) : rec.consumption_value;
    const billAmt = rec.billing_amount === '' || rec.billing_amount === undefined ? undefined : Number(rec.billing_amount);
    rows.push({
      row_number: i,
      property_token: rec.property_token || '',
      meter_number: rec.meter_number || '',
      from_date: rec.from_date || '',
      to_date: rec.to_date || '',
      consumption_value: rawVal,
      consumption_unit: rec.consumption_unit || '',
      billing_amount: Number.isFinite(billAmt as number) ? billAmt : undefined,
      billing_currency: rec.billing_currency || undefined,
      is_credit_adjustment: rec.is_credit_adjustment === 'true',
      supersedes_reading_id: rec.supersedes_reading_id ? Number(rec.supersedes_reading_id) : undefined,
    });
  }
  return rows;
}

export function buildQuarantineCsv(quarantined: QuarantinedRow[]): string {
  const header = 'row_number,property_token,meter_number,from_date,to_date,consumption_value,consumption_unit,error_codes,remediation';
  const lines = quarantined.map((q) => {
    const codes = q.errors.map((e) => e.code).join('|');
    const rem = q.errors.map((e) => e.remediation.replace(/,/g, ';')).join(' | ');
    return [
      q.row_number,
      q.property_token,
      q.meter_number,
      q.from_date,
      q.to_date,
      q.raw_value ?? '',
      q.raw_unit,
      codes,
      `"${rem}"`,
    ].join(',');
  });
  return [header, ...lines].join('\n');
}

export { canonicalJson };
