import { describe, expect, it } from 'vitest';
import { CAMBIO_LIVE_OPENAPI_YAML } from '../data/cambioLiveSchema';
import generatedOpenApiV2 from '../data/generatedOpenApiV2.json';
import { buildQuarantineCsv, parseUtilityCsv } from '../engine/ingestion';
import { lintOpenApiSpec } from '../engine/openapiLinter';
import { runAllParityVectors } from '../engine/parityRunner';

describe('Cambio API Rail — 52-Case Python <-> TypeScript SHA-256 Parity Suite', () => {
  const results = runAllParityVectors();

  it('executes exactly 52 deterministic parity vectors', () => {
    expect(results.length).toBe(52);
  });

  for (const r of results) {
    it(`[${r.id}] ${r.title}`, () => {
      if (!r.passed) {
        throw new Error(`SHA-256 mismatch for ${r.id}: py=${r.python_sha256}, ts=${r.ts_sha256}, err=${r.error || 'none'}`);
      }
      expect(r.ts_sha256).toBe(r.python_sha256);
    });
  }
});

describe('OpenAPI Linter & CSV Helpers', () => {
  it('flags all 12 verified issues on live api.cambio.ai/schema/ and 0 on Django Ninja v2', () => {
    const v1 = lintOpenApiSpec(CAMBIO_LIVE_OPENAPI_YAML);
    const v2 = lintOpenApiSpec(JSON.stringify(generatedOpenApiV2));
    expect(v1.finding_count).toBe(12);
    expect(v1.health_score).toBe(22);
    expect(v2.finding_count).toBe(0);
    expect(v2.health_score).toBe(100);
  });

  it('parses messy utility CSV and exports annotated quarantine CSV', () => {
    const csv = [
      'property_token,meter_number,from_date,to_date,consumption_value,consumption_unit,billing_amount',
      'p_733third,CONED-E-101,2026-09-01,2026-09-30,88.5,mwh,18500',
      'p_733third,UNKNOWN-99,2026-09-01,2026-09-30,5000,kwh,',
    ].join('\n');
    const parsed = parseUtilityCsv(csv);
    expect(parsed).toHaveLength(2);
    expect(parsed[0].consumption_value).toBe(88.5);
    expect(parsed[1].billing_amount).toBeUndefined();

    const exported = buildQuarantineCsv([
      {
        row_number: 2,
        property_token: 'p_733third',
        meter_number: 'UNKNOWN-99',
        from_date: '2026-09-01',
        to_date: '2026-09-30',
        raw_value: 5000,
        raw_unit: 'kwh',
        errors: [{ code: 'UNKNOWN_METER', message: 'missing', remediation: 'Onboard meter first' }],
      },
    ]);
    expect(exported).toContain('UNKNOWN_METER');
    expect(exported).toContain('UNKNOWN-99');
  });
});
