import { CAMBIO_LIVE_OPENAPI_YAML } from '../data/cambioLiveSchema';
import generatedOpenApiV2 from '../data/generatedOpenApiV2.json';
import parityVectorsRaw from '../data/parityVectors.json';
import {
  calendarizeBill,
  processIngestionBatch,
  readingFingerprint,
  type ExistingReading,
  type MeterRegistryEntry,
  type RawIngestionRow,
} from './ingestion';
import { lintOpenApiSpec } from './openapiLinter';
import {
  computePropertyEmissions,
  decodeKeysetCursor,
  encodeKeysetCursor,
  evaluatePropertyAlerts,
  resolveMutationDag,
  simulateConcurrentSyncDrift,
  type DagProperty,
  type MutationEvent,
  type SupplierFactor,
  type SyncMutation,
  type SyncRow,
} from './reactiveDag';
import { canonicalSha256 } from './sha256';

export interface ParityVector {
  id: string;
  category: string;
  title: string;
  fn: string;
  input: Record<string, unknown>;
  expected: unknown;
  python_sha256: string;
}

export interface ParityCheckResult {
  id: string;
  category: string;
  title: string;
  passed: boolean;
  python_sha256: string;
  ts_sha256: string;
  duration_ms: number;
  error?: string;
}

export function runAllParityVectors(): ParityCheckResult[] {
  const vectors = parityVectorsRaw as ParityVector[];
  const v2Json = JSON.stringify(generatedOpenApiV2);
  const results: ParityCheckResult[] = [];

  for (const v of vectors) {
    const t0 = performance.now();
    try {
      const inp = v.input;
      let got: unknown;

      switch (v.fn) {
        case 'lint_v1_live': {
          const r = lintOpenApiSpec(CAMBIO_LIVE_OPENAPI_YAML);
          got = {
            finding_ids: r.findings.map((f) => f.id),
            error_count: r.error_count,
            warning_count: r.warning_count,
            health_score: r.health_score,
            endpoint_count: r.endpoint_count,
            schema_count: r.schema_count,
          };
          break;
        }
        case 'lint_v2_ninja': {
          const r = lintOpenApiSpec(v2Json);
          got = {
            finding_ids: r.findings.map((f) => f.id),
            error_count: r.error_count,
            warning_count: r.warning_count,
            health_score: r.health_score,
          };
          break;
        }
        case 'lint_raw': {
          const r = lintOpenApiSpec(String(inp.yaml));
          got = {
            finding_ids: r.findings.map((f) => f.id),
            health_score: r.health_score,
          };
          break;
        }
        case 'calendarize_bill': {
          got = calendarizeBill(
            String(inp.meter_number),
            String(inp.from_date),
            String(inp.to_date),
            Number(inp.normalized_consumption),
            String(inp.base_unit),
          );
          break;
        }
        case 'process_ingestion_batch': {
          got = processIngestionBatch(
            inp.rows as RawIngestionRow[],
            inp.meters_registry as Record<string, MeterRegistryEntry>,
            inp.existing_readings as ExistingReading[],
            String(inp.mode),
            String(inp.idempotency_key),
          );
          break;
        }
        case 'idempotency_replay': {
          const cache: Record<string, { payload_sha256: string; result: ReturnType<typeof processIngestionBatch> }> = {};
          processIngestionBatch(
            inp.first_rows as RawIngestionRow[],
            inp.meters_registry as Record<string, MeterRegistryEntry>,
            inp.existing_readings as ExistingReading[],
            'partial_quarantine',
            String(inp.idempotency_key),
            cache,
          );
          const r2 = processIngestionBatch(
            inp.second_rows as RawIngestionRow[],
            inp.meters_registry as Record<string, MeterRegistryEntry>,
            inp.existing_readings as ExistingReading[],
            'partial_quarantine',
            String(inp.idempotency_key),
            cache,
          );
          got =
            r2.http_status === 200
              ? {
                  http_status: r2.http_status,
                  replayed: r2.replayed,
                  committed_count: r2.summary.committed_count,
                  payload_sha256: r2.payload_sha256,
                }
              : {
                  http_status: r2.http_status,
                  replayed: r2.replayed,
                  status: r2.status,
                  error: r2.error,
                };
          break;
        }
        case 'compute_property_emissions': {
          got = computePropertyEmissions(inp.prop as DagProperty, inp.supplier_factors as SupplierFactor[]);
          break;
        }
        case 'evaluate_property_alerts': {
          got = evaluatePropertyAlerts(inp.prop as DagProperty);
          break;
        }
        case 'resolve_mutation_dag': {
          got = resolveMutationDag(
            inp.portfolio as DagProperty[],
            inp.supplier_factors as SupplierFactor[],
            inp.mutation as MutationEvent,
          );
          break;
        }
        case 'simulate_concurrent_sync_drift': {
          got = simulateConcurrentSyncDrift(
            inp.initial_rows as SyncRow[],
            inp.mid_sync_mutations as SyncMutation[],
            Number(inp.page_size),
            Boolean(inp.order_desc),
          );
          break;
        }
        case 'cursor_roundtrip': {
          const cur = encodeKeysetCursor(String(inp.modified), Number(inp.id));
          const [dm, di] = decodeKeysetCursor(cur);
          got = { cursor: cur, decoded_modified: dm, decoded_id: di };
          break;
        }
        case 'reading_fingerprint': {
          got = {
            fingerprint: readingFingerprint(
              String(inp.meter_number),
              String(inp.from_date),
              String(inp.to_date),
              Number(inp.normalized_value),
            ),
          };
          break;
        }
        default:
          throw new Error(`Unsupported parity function: ${v.fn}`);
      }

      const tsSha = canonicalSha256(got);
      results.push({
        id: v.id,
        category: v.category,
        title: v.title,
        passed: tsSha === v.python_sha256,
        python_sha256: v.python_sha256,
        ts_sha256: tsSha,
        duration_ms: Math.round((performance.now() - t0) * 100) / 100,
      });
    } catch (err) {
      results.push({
        id: v.id,
        category: v.category,
        title: v.title,
        passed: false,
        python_sha256: v.python_sha256,
        ts_sha256: 'ERROR',
        duration_ms: Math.round((performance.now() - t0) * 100) / 100,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return results;
}
