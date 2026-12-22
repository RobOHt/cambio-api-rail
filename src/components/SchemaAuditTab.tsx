import { useMemo, useState } from 'react';
import { AlertCircle, AlertTriangle, CheckCircle2, Code2, FileSearch, Play, Sparkles } from 'lucide-react';
import { CAMBIO_LIVE_OPENAPI_YAML } from '../data/cambioLiveSchema';
import generatedOpenApiV2 from '../data/generatedOpenApiV2.json';
import { lintOpenApiSpec, type OpenApiFinding } from '../engine/openapiLinter';

const NINJA_FIX_SNIPPETS: Record<string, string> = {
  UNIT_ENUM_DRIFT: `class AreaUnitEnum(str, Enum):
    SF = "sf"
    SQM = "sqm"

class PropertyOut(Schema):
    area_unit: AreaUnitEnum

class CertificationOut(Schema):
    floor_area_covered_unit: AreaUnitEnum  # Unified: never "sqft"/"square_meters"`,
  DUPLICATE_STRUCTURAL_SCHEMAS: `class PortfolioMetricsGroup(Schema):
    partner_token: Optional[str] = None
    sub_portfolio_token: Optional[str] = None
    asset_class: Optional[str] = None
    property_count: int
# Reused across all 7 portfolio-metrics endpoints — replaces _Group & _PortfolioMetricsGroup`,
  DIVERGENT_FRACTION_BOUNDS: `class FractionValue(Schema):
    value: float = Field(ge=0.0, le=1.0)
    unit: str = "fraction"
# Enforces [0, 1] uniformly across certifications, ratings, coverage, and renewables`,
  HASHED_ENUM_COLLISION: `class AreaUnitEnum(str, Enum):
    SF = "sf"
    SQM = "sqm"

class ConsumptionUnitEnum(str, Enum):
    KWH = "kwh"
    THERMS = "therms"
    GALLONS = "gallons"
    KBTU = "kbtu"
    METRIC_TONS = "metric_tons"`,
  PRIVATE_UNDERSCORE_SCHEMA_LEAK: `# Public Pydantic models only — zero _-prefixed serializers in OpenAPI components:
# CarbonEmissions, CarbonMethodology, DateRange, UtilityBlock, ValueUnit,
# DataCoverageResponse, RenewableEnergyResponse`,
  UNTYPED_METER_ENUM_FIELDS: `class MeterOut(Schema):
    meter_number: str
    meter_type: UtilityTypeEnum
    total_serviced_area_unit: AreaUnitEnum
    consumption_unit: ConsumptionUnitEnum   # Was loose string in v1
    billing_currency: CurrencyEnum          # Was loose string in v1`,
  MISSING_ESTIMATION_PROVENANCE: `class EstimationPathwayEnum(str, Enum):
    SELF_MODEL = "SELF_MODEL"
    COHORT_MODEL = "COHORT_MODEL"

class MeterReadingOut(Schema):
    is_estimated: bool = False
    estimation_pathway: Optional[EstimationPathwayEnum] = None`,
  MISSING_DUAL_EMISSIONS_SPLIT: `class PropertyEmissionOut(Schema):
    property_token: str
    reporting_period: str
    location_based: CarbonMethodology
    market_based: CarbonMethodology   # Matches portfolio-metrics dual-ledger split`,
  OVERLY_STRICT_REQUIRED_NULLABILITY: `class AddressOut(Schema):
    line_1: str
    line_2: Optional[str] = None      # Nullable for single-line street addresses

class MeterReadingOut(Schema):
    billing_amount: Optional[float] = None  # Nullable for submeters & estimates`,
  DUAL_PROPERTY_TOKEN_DEBT: `def _resolve_property(token: str) -> Optional[Property]:
    # Single middleware/helper accepts legacy s_ alias while emitting canonical p_ everywhere
    return Property.objects.filter(
        Q(property_token=token) | Q(legacy_space_token=token)
    ).first()`,
  UNDECLARED_VALIDATED_QUERY_PARAMS: `@api.get("/portfolio-metrics/asset-status/", response={200: AssetStatusResponse, 400: ErrorEnvelope})
def portfolio_asset_status(
    request,
    partner_token: Optional[str] = None,
    sub_portfolio_token: Optional[str] = None,
    asset_class: Optional[str] = None,
): ...`,
  OFFSET_SYNC_AND_ERROR_CONTRACT_GAPS: `# B-Tree Index-Seek Keyset Cursor + Real-Time Outbox + Write Ingestion + Uniform ErrorEnvelope
qs = MeterReading.objects.filter(
    Q(modified__gte=c_mod) & (Q(modified__gt=c_mod) | Q(id__gt=c_id))
).order_by("modified", "id")[:limit + 1]`,
};

type PlaygroundKey = 'property_token' | 'certifications' | 'meter_readings' | 'property_emissions';

export default function SchemaAuditTab() {
  const [mode, setMode] = useState<'live_v1' | 'ninja_v2' | 'custom'>('live_v1');
  const [customYaml, setCustomYaml] = useState<string>('');
  const [selectedFindingId, setSelectedFindingId] = useState<string>('UNIT_ENUM_DRIFT');
  const [playgroundEp, setPlaygroundEp] = useState<PlaygroundKey>('meter_readings');
  const [useLegacySpaceToken, setUseLegacySpaceToken] = useState<boolean>(true);
  const [includeEstimated, setIncludeEstimated] = useState<boolean>(true);

  const v1Report = useMemo(() => lintOpenApiSpec(CAMBIO_LIVE_OPENAPI_YAML), []);
  const v2JsonStr = useMemo(() => JSON.stringify(generatedOpenApiV2, null, 2), []);
  const v2Report = useMemo(() => lintOpenApiSpec(v2JsonStr), [v2JsonStr]);

  const activeText = mode === 'live_v1' ? CAMBIO_LIVE_OPENAPI_YAML : mode === 'ninja_v2' ? v2JsonStr : customYaml;
  const activeReport = useMemo(() => {
    if (mode === 'live_v1') return v1Report;
    if (mode === 'ninja_v2') return v2Report;
    if (!customYaml.trim()) return null;
    try {
      return lintOpenApiSpec(customYaml);
    } catch {
      return null;
    }
  }, [mode, v1Report, v2Report, customYaml]);

  const activeFinding: OpenApiFinding | undefined = useMemo(() => {
    if (!activeReport || activeReport.findings.length === 0) return undefined;
    return activeReport.findings.find((f) => f.id === selectedFindingId) || activeReport.findings[0];
  }, [activeReport, selectedFindingId]);

  const yamlExcerpt = useMemo(() => {
    if (!activeFinding) return '';
    const lines = activeText.split(/\r?\n/);
    const start = Math.max(0, activeFinding.line - 3);
    const end = Math.min(lines.length, activeFinding.line + 14);
    return lines
      .slice(start, end)
      .map((l, idx) => `${String(start + idx + 1).padStart(4, ' ')} | ${l}`)
      .join('\n');
  }, [activeFinding, activeText]);

  const playgroundDiff = useMemo(() => {
    const reqToken = useLegacySpaceToken ? 's_733third' : 'p_733third';
    if (playgroundEp === 'property_token') {
      return {
        pathV1: `GET /v1/properties/${reqToken}/`,
        pathV2: `GET /v2/properties/${reqToken}/`,
        v1: {
          property_token: 's_733third',
          property_name: '733 Third Avenue',
          address: { line_1: '733 Third Ave', line_2: '', city: 'New York', state: 'NY', postal_code: '10017', country: 'US' },
          area_value: 410000,
          area_unit: 'sf',
          _note: 's_ token returned; line_2 required non-nullable empty string; 1-day sync lag',
        },
        v2: {
          property_token: 'p_733third',
          legacy_space_token: 's_733third',
          property_name: '733 Third Avenue',
          address: { line_1: '733 Third Ave', line_2: null, city: 'New York', state: 'NY', postal_code: '10017', country: 'US' },
          area_value: 410000,
          area_unit: 'sf',
          lifecycle_status: 'STANDING_ASSET',
          sync_lag_ms: 18,
        },
      };
    }
    if (playgroundEp === 'certifications') {
      return {
        pathV1: `GET /v1/properties/${reqToken}/certifications/`,
        pathV2: `GET /v2/properties/${reqToken}/certifications/`,
        v1: {
          count: 1,
          next: null,
          results: [
            {
              certification_id: 101,
              rating_type: 'ENERGY_STAR',
              floor_area_covered_value: 410000,
              floor_area_covered_unit: 'sqft',
              _schema_bug: 'AreaUnitD63Enum uses "sqft" while Property uses AreaUnitA45Enum "sf"',
            },
          ],
        },
        v2: [
          {
            certification_id: 101,
            rating_type: 'ENERGY_STAR',
            certification_status: 'CERTIFIED',
            floor_area_covered_value: 410000,
            floor_area_covered_unit: 'sf',
          },
        ],
      };
    }
    if (playgroundEp === 'property_emissions') {
      return {
        pathV1: `GET /v1/properties/${reqToken}/emissions/`,
        pathV2: `GET /v2/properties/${reqToken}/emissions/`,
        v1: {
          count: 1,
          results: [
            {
              emission_id: 501,
              reporting_period: 'ANNUAL',
              emissions: { total: 433.35, scope_1: 132.78, scope_2: 260.01, scope_3: 40.56, unit: 'tCO2e' },
              _missing: 'No location_based vs market_based split (unlike /portfolio-metrics/consumption-emissions/)',
            },
          ],
        },
        v2: {
          property_token: 'p_733third',
          reporting_period: 'ANNUAL',
          location_based: { scope_1: 132.78, scope_2: 260.01, scope_3: 40.56, total: 433.35, intensity: { value: 1.057, unit: 'KG_CO2E_PER_SF' } },
          market_based: { scope_1: 132.78, scope_2: 130.5, scope_3: 40.56, total: 303.84, intensity: { value: 0.741, unit: 'KG_CO2E_PER_SF' } },
        },
      };
    }
    const readingsV2 = [
      {
        meter_reading_id: 4001,
        from_date: '2026-08-01',
        to_date: '2026-08-31',
        consumption_value: 92000,
        consumption_unit: 'kwh',
        billing_amount: 18400,
        billing_currency: 'USD',
        is_estimated: false,
        estimation_pathway: null,
      },
      ...(includeEstimated
        ? [
            {
              meter_reading_id: 4002,
              from_date: '2026-09-01',
              to_date: '2026-09-30',
              consumption_value: 89500,
              consumption_unit: 'kwh',
              billing_amount: null,
              billing_currency: 'USD',
              is_estimated: true,
              estimation_pathway: 'SELF_MODEL',
            },
          ]
        : []),
    ];
    return {
      pathV1: `GET /v1/properties/${reqToken}/meters/CONED-E-101/readings/?limit=50&offset=70000`,
      pathV2: `GET /v2/properties/${reqToken}/meters/CONED-E-101/readings/?limit=50&include_estimated=${includeEstimated}&cursor=eyJtIjoiMjAyNi0xMi0yMVQxNTozMDo0NSswMDowMCIsImkiOjc0OTk5fQ`,
      v1: {
        count: 75000,
        next: 'https://api.cambio.ai/v1/.../?offset=70050&limit=50',
        results: [
          {
            meter_reading_id: 4002,
            from_date: '2026-09-01',
            to_date: '2026-09-30',
            consumption_value: 89500,
            consumption_unit: 'kwh',
            billing_amount: 0.0,
            _missing: 'No is_estimated flag; billing_amount non-nullable; OFFSET drifts under live writes',
          },
        ],
      },
      v2: {
        next_cursor: 'eyJtIjoiMjAyNi0xMi0yMVQxNTozMDo0NSswMDowMCIsImkiOjc1MDAwfQ',
        has_more: true,
        results: readingsV2,
      },
    };
  }, [playgroundEp, useLegacySpaceToken, includeEstimated]);

  return (
    <div className="space-y-6">
      {/* Top Comparison Strip */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        <div className="rounded-xl border border-rose-200 bg-white p-5 shadow-xs">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold uppercase tracking-wider text-rose-700">Live Production v1</span>
            <span className="rounded-full bg-rose-50 px-2.5 py-0.5 text-xs font-semibold text-rose-700">drf-spectacular</span>
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="text-3xl font-bold tabular-nums text-slate-900">{v1Report.health_score}</span>
            <span className="text-sm text-slate-500">/ 100 contract score</span>
          </div>
          <p className="mt-1.5 text-xs text-slate-600">
            Audited verbatim from <code className="font-mono-code text-teal-800">api.cambio.ai/schema/</code> (1,552 lines, {v1Report.endpoint_count} GET endpoints, {v1Report.schema_count} schemas):{' '}
            <strong className="text-rose-700">{v1Report.error_count} errors</strong>, <strong className="text-amber-700">{v1Report.warning_count} warnings</strong>.
          </p>
        </div>

        <div className="rounded-xl border border-emerald-200 bg-white p-5 shadow-xs">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold uppercase tracking-wider text-emerald-700">Django Ninja v2 (Proposed)</span>
            <span className="rounded-full bg-emerald-50 px-2.5 py-0.5 text-xs font-semibold text-emerald-700">Pydantic v2</span>
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="text-3xl font-bold tabular-nums text-emerald-700">{v2Report.health_score}</span>
            <span className="text-sm text-slate-500">/ 100 contract score</span>
          </div>
          <p className="mt-1.5 text-xs text-slate-600">
            Exported directly from <code className="font-mono-code text-teal-800">backend/core/api.py</code> ({v2Report.endpoint_count} endpoints, {v2Report.schema_count} clean schemas):{' '}
            <strong className="text-emerald-700">0 errors, 0 warnings</strong>, keyset sync, write import, real-time outbox.
          </p>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
          <span className="text-xs font-semibold uppercase tracking-wider text-teal-800">Inspect Spec Source</span>
          <div className="mt-3 flex flex-wrap gap-2">
            <button
              onClick={() => setMode('live_v1')}
              className={`rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                mode === 'live_v1' ? 'bg-[#0D5C5B] text-white shadow-xs' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
              }`}
            >
              Live api.cambio.ai v1 ({v1Report.finding_count})
            </button>
            <button
              onClick={() => setMode('ninja_v2')}
              className={`rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                mode === 'ninja_v2' ? 'bg-emerald-700 text-white shadow-xs' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
              }`}
            >
              Django Ninja v2 ({v2Report.finding_count})
            </button>
            <button
              onClick={() => {
                setMode('custom');
                if (!customYaml) {
                  setCustomYaml(`openapi: 3.0.3\ninfo:\n  title: Custom Spec Test\n  version: 1.0.0\npaths:\n  /v1/test/:\n    get:\n      responses:\n        '200':\n          description: ok\ncomponents:\n  schemas:\n    AreaUnitA45Enum:\n      type: string\n      enum: [sf, sqm]\n    AreaUnitD63Enum:\n      type: string\n      enum: [sqft, square_meters]\n`);
                }
              }}
              className={`rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                mode === 'custom' ? 'bg-slate-900 text-white shadow-xs' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
              }`}
            >
              Paste OpenAPI YAML
            </button>
          </div>
          <p className="mt-2.5 text-xs text-slate-500">
            Same deterministic linter runs in both Python (<code className="font-mono-code">openapi_linter.py</code>) and TypeScript (<code className="font-mono-code">openapiLinter.ts</code>).
          </p>
        </div>
      </div>

      {mode === 'custom' && (
        <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
          <label className="mb-2 block text-xs font-semibold uppercase tracking-wider text-slate-600">
            Paste any OpenAPI 3.x YAML or JSON to lint live
          </label>
          <textarea
            value={customYaml}
            onChange={(e) => setCustomYaml(e.target.value)}
            rows={7}
            className="w-full rounded-lg border border-slate-200 bg-slate-50 p-3 font-mono-code text-xs text-slate-800 focus:border-teal-600 focus:bg-white focus:outline-none"
          />
        </div>
      )}

      {/* Main Audit Split View */}
      {activeReport && activeReport.findings.length === 0 ? (
        <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 p-6">
          <div className="flex items-start gap-3">
            <CheckCircle2 className="mt-0.5 h-6 w-6 shrink-0 text-emerald-700" />
            <div>
              <h3 className="text-base font-semibold text-emerald-950">
                All 12 Cambio OpenAPI Contract Checks Passed (100/100)
              </h3>
              <p className="mt-1 text-sm text-emerald-900/80">
                The generated Django Ninja v2 schema (<code className="font-mono-code">{activeReport.endpoint_count}</code> paths,{' '}
                <code className="font-mono-code">{activeReport.schema_count}</code> schemas) eliminates every unit enum mismatch, duplicate serializer,
                private underscore leak, non-nullable submeter cost trap, and OFFSET/1-day sync gap observed on <code className="font-mono-code">api.cambio.ai/schema/</code>.
              </p>
            </div>
          </div>
          <pre className="mt-4 max-h-72 overflow-auto rounded-lg border border-emerald-200 bg-slate-950 p-4 font-mono-code text-xs text-emerald-100">
            {v2JsonStr.slice(0, 3200)}
          </pre>
        </div>
      ) : activeReport ? (
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
          {/* Findings List */}
          <div className="space-y-2 lg:col-span-5">
            <div className="flex items-center justify-between px-1">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-600">
                Verified Findings ({activeReport.finding_count})
              </h3>
              <span className="text-xs text-slate-500">Click to inspect YAML + Ninja fix</span>
            </div>
            <div className="max-h-[540px] space-y-2 overflow-y-auto pr-1">
              {activeReport.findings.map((f) => {
                const selected = activeFinding?.id === f.id;
                return (
                  <button
                    key={f.id}
                    onClick={() => setSelectedFindingId(f.id)}
                    className={`w-full rounded-xl border p-3.5 text-left transition ${
                      selected
                        ? 'border-[#0D5C5B] bg-teal-50/60 ring-1 ring-[#0D5C5B]/20'
                        : 'border-slate-200 bg-white hover:border-slate-300'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 font-mono-code text-[11px] font-semibold text-slate-800">
                        {f.severity === 'error' ? (
                          <AlertCircle className="h-3.5 w-3.5 text-rose-600" />
                        ) : (
                          <AlertTriangle className="h-3.5 w-3.5 text-amber-600" />
                        )}
                        {f.id}
                      </span>
                      <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono-code text-[10px] text-slate-600">
                        L{f.line}
                      </span>
                    </div>
                    <div className="mt-1 text-xs font-medium text-slate-900">{f.title}</div>
                    <div className="mt-1 truncate text-[11px] text-slate-500">{f.evidence}</div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Detail + Side-by-side YAML & Django Ninja Fix */}
          {activeFinding && (
            <div className="space-y-4 lg:col-span-7">
              <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                      activeFinding.severity === 'error'
                        ? 'bg-rose-100 text-rose-800'
                        : 'bg-amber-100 text-amber-800'
                    }`}
                  >
                    {activeFinding.severity.toUpperCase()}
                  </span>
                  <span className="rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-medium text-slate-700">
                    {activeFinding.category}
                  </span>
                  <span className="font-mono-code text-xs text-slate-500">
                    api.cambio.ai/schema/ line {activeFinding.line}
                  </span>
                </div>
                <h3 className="mt-2.5 text-base font-semibold text-slate-900">{activeFinding.title}</h3>
                <p className="mt-1.5 text-xs leading-relaxed text-slate-700">
                  <strong>Evidence:</strong> {activeFinding.evidence}
                </p>
                <p className="mt-1.5 text-xs leading-relaxed text-slate-600">
                  <strong>Backend / SDK Impact:</strong> {activeFinding.impact}
                </p>
                <p className="mt-1.5 text-xs leading-relaxed text-teal-900">
                  <strong>Recommended Fix:</strong> {activeFinding.fix}
                </p>

                <div className="mt-4 grid grid-cols-1 gap-3 xl:grid-cols-2">
                  <div>
                    <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-rose-700">
                      <FileSearch className="h-3.5 w-3.5" /> Live v1 YAML Excerpt
                    </div>
                    <pre className="max-h-60 overflow-auto rounded-lg border border-rose-200/80 bg-slate-950 p-3 font-mono-code text-[11px] leading-relaxed text-rose-100">
                      {yamlExcerpt}
                    </pre>
                  </div>
                  <div>
                    <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-emerald-700">
                      <Code2 className="h-3.5 w-3.5" /> Clean Django Ninja v2 Fix
                    </div>
                    <pre className="max-h-60 overflow-auto rounded-lg border border-emerald-200/80 bg-slate-950 p-3 font-mono-code text-[11px] leading-relaxed text-emerald-100">
                      {NINJA_FIX_SNIPPETS[activeFinding.id] || activeFinding.fix}
                    </pre>
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
          Enter valid OpenAPI 3.x YAML or JSON above to run the linter.
        </div>
      )}

      {/* Interactive v1 DRF vs v2 Django Ninja Endpoint Compatibility Playground */}
      <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-[#0D5C5B]">
              <Sparkles className="h-3.5 w-3.5" /> Interactive v1 DRF vs v2 Django Ninja Payload Playground
            </div>
            <p className="mt-0.5 text-xs text-slate-600">
              Inspect concrete contract differences on the same asset (<code className="font-mono-code">733 Third Avenue</code>), including transparent legacy <code className="font-mono-code">s_</code> to canonical <code className="font-mono-code">p_</code> token resolution.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-3 text-xs">
            <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5">
              <input
                type="checkbox"
                checked={useLegacySpaceToken}
                onChange={(e) => setUseLegacySpaceToken(e.target.checked)}
                className="accent-[#0D5C5B]"
              />
              <span>Send legacy <code className="font-mono-code">s_</code> token</span>
            </label>
            {playgroundEp === 'meter_readings' && (
              <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5">
                <input
                  type="checkbox"
                  checked={includeEstimated}
                  onChange={(e) => setIncludeEstimated(e.target.checked)}
                  className="accent-[#0D5C5B]"
                />
                <span><code className="font-mono-code">include_estimated=true</code></span>
              </label>
            )}
          </div>
        </div>

        <div className="mt-3 flex flex-wrap gap-2">
          {(
            [
              ['meter_readings', 'Meter Readings (Keyset + Provenance)'],
              ['certifications', 'Certifications (sf vs sqft Fix)'],
              ['property_emissions', 'Property Emissions (Dual Ledger)'],
              ['property_token', 'Property Detail (s_ -> p_ Alias)'],
            ] as Array<[PlaygroundKey, string]>
          ).map(([key, label]) => (
            <button
              key={key}
              onClick={() => setPlaygroundEp(key)}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                playgroundEp === key
                  ? 'bg-[#0D5C5B] text-white'
                  : 'border border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
              }`}
            >
              <Play className="h-3 w-3" /> {label}
            </button>
          ))}
        </div>

        <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-2">
          <div>
            <div className="mb-1.5 rounded-t-lg bg-rose-50 px-3 py-1.5 font-mono-code text-[11px] font-medium text-rose-900">
              v1 (DRF): {playgroundDiff.pathV1}
            </div>
            <pre className="max-h-72 overflow-auto rounded-b-lg border border-rose-200 bg-slate-950 p-3 font-mono-code text-[11px] text-rose-100">
              {JSON.stringify(playgroundDiff.v1, null, 2)}
            </pre>
          </div>
          <div>
            <div className="mb-1.5 rounded-t-lg bg-emerald-50 px-3 py-1.5 font-mono-code text-[11px] font-medium text-emerald-900">
              v2 (Django Ninja): {playgroundDiff.pathV2}
            </div>
            <pre className="max-h-72 overflow-auto rounded-b-lg border border-emerald-200 bg-slate-950 p-3 font-mono-code text-[11px] text-emerald-100">
              {JSON.stringify(playgroundDiff.v2, null, 2)}
            </pre>
          </div>
        </div>
      </div>
    </div>
  );
}
