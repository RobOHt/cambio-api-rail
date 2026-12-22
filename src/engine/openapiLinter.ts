import yaml from 'js-yaml';
import { canonicalJson } from './sha256';

export interface OpenApiFinding {
  id: string;
  severity: 'error' | 'warning';
  category: string;
  title: string;
  evidence: string;
  line: number;
  impact: string;
  fix: string;
}

export interface OpenApiLintReport {
  title: string;
  version: string;
  endpoint_count: number;
  schema_count: number;
  error_count: number;
  warning_count: number;
  finding_count: number;
  health_score: number;
  findings: OpenApiFinding[];
}

function findLine(lines: string[], needle: string): number {
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].includes(needle)) return i + 1;
  }
  return 1;
}

function canonicalShape(schema: Record<string, unknown>): string {
  const props = schema.properties as Record<string, Record<string, unknown>> | undefined;
  if (!props || typeof props !== 'object' || Object.keys(props).length === 0) return '';
  const norm: Record<string, unknown> = {};
  for (const k of Object.keys(props).sort()) {
    const v = props[k] && typeof props[k] === 'object' ? props[k] : {};
    const items = v.items && typeof v.items === 'object' ? (v.items as Record<string, unknown>) : {};
    norm[k] = {
      type: v.type ?? null,
      nullable: Boolean(v.nullable ?? false),
      ref: v.$ref ?? null,
      items: items.$ref ?? items.type ?? null,
    };
  }
  return canonicalJson(norm);
}

export function lintOpenApiSpec(rawText: string): OpenApiLintReport {
  const lines = rawText.split(/\r?\n/);
  const parsed = yaml.load(rawText);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('OpenAPI document must parse to an object');
  }

  const spec = parsed as Record<string, unknown>;
  const paths = (spec.paths as Record<string, Record<string, unknown>>) || {};
  const components = (spec.components as Record<string, unknown>) || {};
  const schemas = (components.schemas as Record<string, Record<string, unknown>>) || {};
  const info = (spec.info as Record<string, unknown>) || {};
  const infoDesc = String(info.description || '');

  const findings: OpenApiFinding[] = [];

  // 1. UNIT_ENUM_DRIFT
  const areaEnums: Record<string, string[]> = {};
  for (const [name, sdef] of Object.entries(schemas)) {
    if (sdef && typeof sdef === 'object' && Array.isArray(sdef.enum)) {
      const vals = sdef.enum.map(String).sort();
      const key = vals.join(',');
      if (key === 'sf,sqm' || key === 'sqft,square_meters') {
        areaEnums[name] = vals;
      }
    }
  }
  const distinctAreaSets = new Set(Object.values(areaEnums).map((v) => v.join(',')));
  if (distinctAreaSets.size > 1) {
    const names = Object.keys(areaEnums).sort();
    findings.push({
      id: 'UNIT_ENUM_DRIFT',
      severity: 'error',
      category: 'Schema Drift',
      title: 'Conflicting area unit enums across sibling property endpoints',
      evidence: names.map((n) => `${n}=[${areaEnums[n].join(',')}]`).join(', '),
      line: findLine(lines, `${names[0]}:`),
      impact:
        "Clients parsing Property.area_unit ('sf') and Certification.floor_area_covered_unit ('sqft') must maintain divergent parsers for the same physical unit.",
      fix: "Unify all area unit fields on a single canonical AreaUnitEnum ('sf' | 'sqm') across Django Ninja schemas.",
    });
  }

  // 2. DUPLICATE_STRUCTURAL_SCHEMAS
  const shapeMap: Record<string, string[]> = {};
  for (const [name, sdef] of Object.entries(schemas)) {
    if (sdef && typeof sdef === 'object' && sdef.type === 'object') {
      const shape = canonicalShape(sdef);
      if (shape) {
        if (!shapeMap[shape]) shapeMap[shape] = [];
        shapeMap[shape].push(name);
      }
    }
  }
  const dupGroups = Object.values(shapeMap)
    .filter((names) => names.length > 1)
    .map((names) => [...names].sort())
    .sort((a, b) => a[0].localeCompare(b[0]));

  if (dupGroups.length > 0) {
    const primary = dupGroups[0];
    findings.push({
      id: 'DUPLICATE_STRUCTURAL_SCHEMAS',
      severity: 'warning',
      category: 'Serializer Debt',
      title: 'Identical object schemas duplicated by serializer collisions',
      evidence: dupGroups.map((g) => g.join(' == ')).join('; '),
      line: findLine(lines, `${primary[0]}:`),
      impact:
        'Code generators emit redundant TypeScript/Python types for identical PortfolioMetricsGroup payloads.',
      fix: 'Share one reusable PortfolioMetricsGroup Pydantic Schema across all portfolio-metrics Ninja endpoints.',
    });
  }

  // 3. DIVERGENT_FRACTION_BOUNDS
  const fracSchemas: Record<string, Record<string, unknown>> = {};
  for (const [name, sdef] of Object.entries(schemas)) {
    const props = sdef && typeof sdef === 'object' ? (sdef.properties as Record<string, unknown> | undefined) : undefined;
    if (name.toLowerCase().includes('fraction') && props && 'value' in props) {
      fracSchemas[name] = sdef;
    }
  }
  if (Object.keys(fracSchemas).length >= 2) {
    const bounded = Object.entries(fracSchemas)
      .filter(([, s]) => {
        const vp = ((s.properties as Record<string, Record<string, unknown>>).value || {}) as Record<string, unknown>;
        return 'minimum' in vp;
      })
      .map(([n]) => n)
      .sort();
    const unbounded = Object.entries(fracSchemas)
      .filter(([, s]) => {
        const vp = ((s.properties as Record<string, Record<string, unknown>>).value || {}) as Record<string, unknown>;
        return !('minimum' in vp);
      })
      .map(([n]) => n)
      .sort();
    if (bounded.length > 0 && unbounded.length > 0) {
      findings.push({
        id: 'DIVERGENT_FRACTION_BOUNDS',
        severity: 'warning',
        category: 'Validation Gap',
        title: 'Equivalent fraction schemas disagree on [0, 1] bounds',
        evidence: `bounded=${bounded.join(',')}; unbounded=${unbounded.join(',')}`,
        line: findLine(lines, `${unbounded[0]}:`),
        impact:
          'Some endpoints clamp ratios to [0, 1] while sibling certification/rating fraction schemas omit numeric bounds.',
        fix: 'Use one FractionValue schema with Field(ge=0.0, le=1.0) everywhere.',
      });
    }
  }

  // 4. HASHED_ENUM_COLLISION
  const hashedEnums = Object.keys(schemas)
    .filter((name) => /[A-Za-z][0-9a-fA-F]{3}Enum$/.test(name))
    .sort();
  if (hashedEnums.length > 0) {
    findings.push({
      id: 'HASHED_ENUM_COLLISION',
      severity: 'error',
      category: 'Serializer Debt',
      title: 'Hashed drf-spectacular collision enums leaked into public contract',
      evidence: hashedEnums.join(', '),
      line: findLine(lines, `${hashedEnums[0]}:`),
      impact:
        'Auto-hashed names like AreaUnitA45Enum and Unit57dEnum silently break generated SDKs whenever field choices change.',
      fix: 'Define explicit StrEnum classes (AreaUnitEnum, ConsumptionUnitEnum) shared across Ninja schemas.',
    });
  }

  // 5. PRIVATE_UNDERSCORE_SCHEMA_LEAK
  const privateSchemas = Object.keys(schemas)
    .filter((name) => name.startsWith('_'))
    .sort();
  if (privateSchemas.length > 0) {
    const preview = privateSchemas.slice(0, 5).join(', ') + (privateSchemas.length > 5 ? '...' : '');
    findings.push({
      id: 'PRIVATE_UNDERSCORE_SCHEMA_LEAK',
      severity: 'warning',
      category: 'Serializer Debt',
      title: 'Private underscore-prefixed serializers exposed in public OpenAPI schema',
      evidence: `${privateSchemas.length} schemas: ${preview}`,
      line: findLine(lines, `${privateSchemas[0]}:`),
      impact: 'Internal DRF helper serializers leak into Redoc navigation and client codegen namespaces.',
      fix: 'Expose named public Pydantic models (CarbonEmissions, DateRange, UtilityBlock, DataCoverageResponse).',
    });
  }

  // 6. UNTYPED_METER_ENUM_FIELDS
  const meterSchema = schemas.CambioApiMeter || schemas.MeterOut;
  if (meterSchema && typeof meterSchema === 'object') {
    const mprops = (meterSchema.properties as Record<string, Record<string, unknown>>) || {};
    const untyped: string[] = [];
    for (const field of ['consumption_unit', 'billing_currency']) {
      const fdef = mprops[field];
      if (fdef && typeof fdef === 'object' && fdef.type === 'string' && !('$ref' in fdef) && !('allOf' in fdef) && !('anyOf' in fdef)) {
        untyped.push(field);
      }
    }
    if (untyped.length > 0) {
      findings.push({
        id: 'UNTYPED_METER_ENUM_FIELDS',
        severity: 'warning',
        category: 'Schema Drift',
        title: 'Meter unit and currency fields are untyped strings instead of enums',
        evidence: `CambioApiMeter loose string fields: ${untyped.join(', ')}`,
        line: findLine(lines, 'CambioApiMeter:'),
        impact: 'Meters return unconstrained strings while MeterReading enforces ConsumptionUnit/DisplayCurrency enums.',
        fix: 'Reference ConsumptionUnitEnum and CurrencyEnum on MeterOut.',
      });
    }
  }

  // 7. MISSING_ESTIMATION_PROVENANCE
  const readingSchema = schemas.CambioApiMeterReading || schemas.MeterReadingOut;
  if (readingSchema && typeof readingSchema === 'object') {
    const rprops = (readingSchema.properties as Record<string, unknown>) || {};
    if (!('is_estimated' in rprops)) {
      findings.push({
        id: 'MISSING_ESTIMATION_PROVENANCE',
        severity: 'error',
        category: 'Data Integrity',
        title: 'MeterReading omits is_estimated and estimation_pathway provenance',
        evidence: 'CambioApiMeterReading properties lack is_estimated / estimation_pathway (required by Help Center 16157185)',
        line: findLine(lines, 'CambioApiMeterReading:'),
        impact:
          'Downstream warehouse/BI pipelines cannot distinguish observed meter readings from 5P weather-estimated rows, risking illegal REC attribution on estimates.',
        fix: 'Add is_estimated: bool and estimation_pathway: Optional[EstimationPathwayEnum] to MeterReadingOut.',
      });
    }
  }

  // 8. MISSING_DUAL_EMISSIONS_SPLIT
  const emissionSchema = schemas.CambioApiEmission || schemas.PropertyEmissionOut;
  if (emissionSchema && typeof emissionSchema === 'object') {
    const eprops = (emissionSchema.properties as Record<string, unknown>) || {};
    if (!('location_based' in eprops) || !('market_based' in eprops)) {
      findings.push({
        id: 'MISSING_DUAL_EMISSIONS_SPLIT',
        severity: 'error',
        category: 'Domain Parity',
        title: 'Property emissions endpoint omits location-based vs market-based split',
        evidence: 'CambioApiEmission returns single emissions block without location_based/market_based parity',
        line: findLine(lines, 'CambioApiEmission:'),
        impact:
          'Portfolio consumption-emissions separates location_based and market_based, but per-property /emissions/ cannot distinguish supplier-specific market-based Scope 2.',
        fix: 'Expose both location_based and market_based CarbonMethodology blocks on PropertyEmissionOut.',
      });
    }
  }

  // 9. OVERLY_STRICT_REQUIRED_NULLABILITY
  const strictFields: string[] = [];
  if (readingSchema && typeof readingSchema === 'object') {
    const rprops = (readingSchema.properties as Record<string, Record<string, unknown>>) || {};
    const ba = rprops.billing_amount || {};
    const req = (readingSchema.required as string[]) || [];
    if (req.includes('billing_amount') && !ba.nullable && !('anyOf' in ba)) {
      strictFields.push('CambioApiMeterReading.billing_amount');
    }
  }
  const addrSchema = schemas.CambioApiAddress || schemas.AddressOut;
  if (addrSchema && typeof addrSchema === 'object') {
    const aprops = (addrSchema.properties as Record<string, Record<string, unknown>>) || {};
    const l2 = aprops.line_2 || {};
    const req = (addrSchema.required as string[]) || [];
    if (req.includes('line_2') && !l2.nullable && !('anyOf' in l2)) {
      strictFields.push('CambioApiAddress.line_2');
    }
  }
  if (strictFields.length > 0) {
    findings.push({
      id: 'OVERLY_STRICT_REQUIRED_NULLABILITY',
      severity: 'warning',
      category: 'Validation Gap',
      title: 'Optional submeter cost and address line_2 are required non-nullable',
      evidence: strictFields.join(', '),
      line: findLine(lines, 'billing_amount:'),
      impact: 'Submeters, tenant-paid meters, and estimated rows without dollar bills must either fabricate 0.0 or violate the schema.',
      fix: 'Make billing_amount: Optional[float] and line_2: Optional[str] explicitly nullable.',
    });
  }

  // 10. DUAL_PROPERTY_TOKEN_DEBT
  const partnersGet = (paths['/v1/partners/']?.get as Record<string, unknown>) || {};
  const partnersParams = (partnersGet.parameters as Array<Record<string, unknown>>) || [];
  const dualTokenHit = partnersParams.some((p) => {
    const desc = String(p.description || '');
    return desc.includes('s_') && desc.includes('p_');
  });
  if (dualTokenHit) {
    findings.push({
      id: 'DUAL_PROPERTY_TOKEN_DEBT',
      severity: 'warning',
      category: 'Legacy Migration Debt',
      title: 'Dual Space (s_) vs Property (p_) token convention leaked in public API',
      evidence: '/v1/partners/ property_token accepts both legacy s_ and native p_ tokens',
      line: findLine(lines, 'native'),
      impact: 'External integrators reconciling property_token across endpoints encounter two identifier prefixes for the same asset.',
      fix: 'Standardize canonical p_ tokens on all v2 responses while transparently resolving legacy s_ aliases via a single middleware resolver.',
    });
  }

  // 11. UNDECLARED_VALIDATED_QUERY_PARAMS
  const assetStatusGet = (paths['/v1/portfolio-metrics/asset-status/']?.get as Record<string, unknown>) || {};
  const asDesc = String(assetStatusGet.description || '');
  const asParams = new Set(
    ((assetStatusGet.parameters as Array<Record<string, unknown>>) || []).map((p) => String(p.name || '')),
  );
  if (asDesc.includes('start_date') && !asParams.has('start_date')) {
    findings.push({
      id: 'UNDECLARED_VALIDATED_QUERY_PARAMS',
      severity: 'warning',
      category: 'Contract Accuracy',
      title: 'Snapshot endpoint validates start_date/end_date without declaring them',
      evidence:
        '/v1/portfolio-metrics/asset-status/ description warns start_date/end_date must be valid dates, yet neither is declared in parameters',
      line: findLine(lines, '/v1/portfolio-metrics/asset-status/:'),
      impact: 'Snapshot endpoints behave inconsistently (some silently ignore dates, asset-status validates undeclared params).',
      fix: 'Explicitly reject unknown query params or document uniform snapshot query schemas across all snapshot endpoints.',
    });
  }

  // 12. OFFSET_SYNC_AND_ERROR_CONTRACT_GAPS
  let offsetWithMod = 0;
  let missingErrors = 0;
  let totalOps = 0;
  let hasWriteOp = false;
  const errCodes = new Set(['400', '401', '403', '404', '422', '429']);
  for (const methods of Object.values(paths)) {
    if (!methods || typeof methods !== 'object') continue;
    for (const [method, rawOp] of Object.entries(methods)) {
      const m = method.toLowerCase();
      if (!['get', 'post', 'put', 'patch', 'delete'].includes(m)) continue;
      const op = (rawOp as Record<string, unknown>) || {};
      totalOps += 1;
      if (['post', 'put', 'patch', 'delete'].includes(m)) hasWriteOp = true;
      const pnames = new Set(
        ((op.parameters as Array<Record<string, unknown>>) || []).map((p) => String(p.name || '')),
      );
      if (pnames.has('offset') && pnames.has('modified_after')) offsetWithMod += 1;
      const resps = Object.keys((op.responses as Record<string, unknown>) || {});
      if (!resps.some((code) => errCodes.has(code))) missingErrors += 1;
    }
  }
  const hasOneDayLag = infoDesc.toLowerCase().includes('one-day delay');
  if (offsetWithMod > 0 || hasOneDayLag || (!hasWriteOp && totalOps > 0) || missingErrors > 0) {
    const parts: string[] = [];
    if (offsetWithMod) parts.push(`${offsetWithMod} endpoints combine OFFSET with modified_after`);
    if (hasOneDayLag) parts.push('documented 1-day API sync delay');
    if (!hasWriteOp) parts.push('0 write/ingestion endpoints');
    if (missingErrors) parts.push(`${missingErrors}/${totalOps} operations omit 4xx error schemas`);
    findings.push({
      id: 'OFFSET_SYNC_AND_ERROR_CONTRACT_GAPS',
      severity: 'error',
      category: 'Performance & Sync',
      title: 'OFFSET pagination drift, 1-day sync lag, read-only surface, and missing error schemas',
      evidence: parts.join('; '),
      line: hasOneDayLag ? findLine(lines, 'one-day delay') : 1,
      impact:
        'OFFSET scans degrade linearly on large meter tables and skip/duplicate rows during concurrent incremental syncs; 1-day ETL lag prevents near-real-time BI and webhook integration.',
      fix: 'Adopt keyset cursor pagination (modified_at, id), transactional outbox incremental sync, idempotent POST ingestion, and uniform ErrorEnvelope 400/401/404/429 responses.',
    });
  }

  const errors = findings.filter((f) => f.severity === 'error').length;
  const warnings = findings.filter((f) => f.severity === 'warning').length;
  const score = Math.max(0, 100 - errors * 10 - warnings * 4);

  return {
    title: String(info.title || 'Unknown API'),
    version: String(info.version || '0.0.0'),
    endpoint_count: Object.keys(paths).length,
    schema_count: Object.keys(schemas).length,
    error_count: errors,
    warning_count: warnings,
    finding_count: findings.length,
    health_score: score,
    findings,
  };
}
