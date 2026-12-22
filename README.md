# Cambio API Rail

**Live Workbench:** <https://roboht.github.io/cambio-api-rail/>

**Cambio API Rail** is a Django 5 + Django Ninja v2 backend reference service, live OpenAPI schema linter, idempotent partial-quarantine utility ingestion engine, reactive dirty-subgraph sync simulator, and SQL benchmark workbench built from a live audit of Cambio AI's production OpenAPI spec (`https://api.cambio.ai/schema/`), public component library (`https://app.cambio.ai/component-library`), and Help Center (`https://help.cambio.ai/en/`).

![Live OpenAPI Audit and Django Ninja v2 Diff](docs/uat/01-openapi-audit.png)

## Why I built it

Inspecting Cambio's public backend surfaces revealed four concrete backend engineering opportunities aligned directly with Django/Ninja services, query performance, and tech debt reduction:

1. **12 verified contract & serializer issues in live `api.cambio.ai/schema/` (1,552-line `drf-spectacular` YAML):**
   - Sibling unit enum drift: `CambioApiProperty.area_unit` (`AreaUnitA45Enum`) and `CambioApiMeter.total_serviced_area_unit` emit `sf`/`sqm`, while `CambioApiCertification.floor_area_covered_unit` (`AreaUnitD63Enum`) emits `sqft`/`square_meters`.
   - Duplicate & leaked private serializers: three identical group schemas (`PortfolioMetricsGroup`, `_Group`, `_PortfolioMetricsGroup`), divergent fraction bounds (`_FractionValue` bounded `[0, 1]` vs unbounded `PortfolioMetricsFractionValue`), 10 private `_`-prefixed schemas, and 3 hashed collision enums (`AreaUnitA45Enum`, `AreaUnitD63Enum`, `Unit57dEnum`).
   - Missing estimation provenance (`is_estimated`, `estimation_pathway`) on `CambioApiMeterReading`, missing `location_based`/`market_based` split on `CambioApiEmission`, non-nullable `billing_amount` and `address.line_2`, untyped `CambioApiMeter` unit/currency strings, and dual `s_`/`p_` property tokens.
   - `OFFSET/LIMIT` pagination paired with `modified_after` across a documented **1-day API sync delay**, zero write/ingestion endpoints, and missing `4xx` error schemas on 13/15 endpoints.
2. **All-or-nothing blocking spreadsheet import & exact-match-only duplicate checks:**
   - Cambio's live Storybook `FileUploadErrorBanner` rejects entire spreadsheet batches when individual rows fail, and Help Center `12706550` only catches exact-match duplicates while missing overlapping utility rebills that double-count calendarized energy.
3. **Batch recalculation & alert resolution lag:**
   - Help Center `12706550` notes alert auto-resolution takes nightly checks up to a week, and `api.cambio.ai/docs` notes a 1-day sync delay. A targeted dirty-subgraph DAG + PostgreSQL transactional outbox resolves alerts and updates API read models in milliseconds.
4. **Real SQL query-plan pitfalls in Django ORM:**
   - Running `EXPLAIN QUERY PLAN` on 75,000 meter readings caught a classic Django keyset trap: naive `Q(modified__gt=c) | Q(modified=c, id__gt=i)` prevents B-tree index seeks and forces a full index `SCAN` (`32.3 ms`, slower than `OFFSET` at `14.2 ms`), whereas adding the lower bound `Q(modified__gte=c) & (Q(modified__gt=c) | Q(id__gt=i))` restores an `O(log N)` B-tree `SEARCH` (`3.96 ms` flat across 70,000 rows).

## What Cambio API Rail includes

### 1. Live `api.cambio.ai/schema/` Audit & Django Ninja v2 Diff
- Lints the verbatim 1,552-line snapshot of `api.cambio.ai/schema/` (`22/100`, 12 findings) side-by-side against our real Django Ninja v2 schema exported from [`backend/core/api.py`](backend/core/api.py) (`100/100`, 0 findings).
- Click any finding to inspect exact YAML line citations next to the Pydantic v2 / Django Ninja fix, paste custom OpenAPI YAML to lint live, or test v1 vs v2 payloads with legacy `s_` to canonical `p_` token resolution.

### 2. Idempotent Partial-Quarantine Ingestion & Day-Weighted Calendarizer
- Contrasts **All-or-Nothing** rejection (`HTTP 422`) against **Partial Quarantine + `Idempotency-Key`** (`HTTP 207`), isolating red rows (exact duplicates with corrected non-gap remediation, overlapping rebills without `supersedes_reading_id`, invalid units/dates) into a downloadable fix CSV while clean & yellow-warning rows commit immediately.
- Replays Celery/SQS retries (`HTTP 200 replayed: true`, zero duplicate inserts) and rejects mutated payloads reusing a key (`HTTP 409 Conflict`).
- Runs exact integer Hamilton largest-remainder day-weighted calendarization (`Δ = 0.00` conservation across 29-day leap February and multi-month spans).

![Partial-Quarantine Import and Day-Weighted Calendarizer](docs/uat/02-ingestion-quarantine.png)

### 3. Reactive Dirty-Subgraph DAG & Concurrent-Write Sync Drift Lab
- Resolves only dirty properties on bill uploads, December 2026 fund supplier-specific emission factor updates (updating market-based Scope 2 while leaving location-based untouched, enforcing the 5% restatement materiality threshold and blocking RECs on estimated kWh), Space Meter Assignment fixes, and Lifecycle Period transitions.
- Simulates live concurrent writes between Page 1 and Page 2 of `modified_after` polling, showing exact row IDs duplicated or silently skipped under `OFFSET/LIMIT` versus exact-once integrity under Keyset `(modified, id)` ascending cursors.

![Reactive DAG and Keyset Sync Drift Lab](docs/uat/03-reactive-dag-sync.png)

### 4. Real Django 5 SQL Benchmarks & 52-Case Python ↔ TypeScript SHA-256 Parity Suite
- Measured locally on Django 5 + SQLite seeded with **250 properties, 1,250 meters, and 75,000 meter readings** (`backend/benchmarks/run_benchmarks.py`):
  - **ORM N+1 vs Annotated SQL Aggregate:** `151 queries (224.3 ms)` → `1 query (3.11 ms)` (**72.1× faster**, 99.34% query reduction).
  - **Deep Pagination at Offset 70,000:** Naive ORM `OR`-Keyset (`32.34 ms`, full index `SCAN`) vs `OFFSET 70000` (`14.19 ms`) vs Lower-Bounded B-Tree Seek Keyset (`3.96 ms`, B-tree `SEARCH` — **3.58× faster than OFFSET, 8.16× faster than naive OR-keyset**).
  - **Full 250-Property Recompute vs Single-Bill Dirty Subgraph:** `65.53 ms` → `2.01 ms` (**32.6× faster**).
- Runs **52 canonical RFC 8785 SHA-256 parity vectors** verifying bit-for-bit identical outputs between the Python Django backend and the TypeScript web engine.

![Django 5 SQL Benchmarks and 52-Case Parity Suite](docs/uat/04-benchmarks-parity.png)

## How it was tested

- **Python / Django 5 + Django Ninja test suite:** `pytest -v backend/tests/test_cambio_rail.py` — 8 test suites covering Ninja HTTP endpoints (`TestClient`), unified `p_`/`s_` token lookup, keyset pagination + estimation filtering, idempotent `POST /v2/properties/{token}/meters/import/` (`207`, `200` replay, `409` conflict), transactional outbox feed, portfolio aggregations, and all 52 SHA-256 parity vectors.
- **TypeScript / Vitest suite:** `npm test` — 55 tests verifying all 52 SHA-256 parity digests match Python bit-for-bit plus OpenAPI linter and CSV quarantine helpers.
- **Production build & live-URL browser UAT:** `npm run build` (`tsc --noEmit && vite build`), deployed to GitHub Pages at `https://roboht.github.io/cambio-api-rail/`, and exercised end-to-end across all four workspaces in a real Chromium browser with screenshots archived under [`docs/uat/`](docs/uat/).

## Local development

```bash
# 1. Python / Django 5 + Django Ninja backend
python -m venv .venv
source .venv/bin/activate  # Windows: .venv\Scripts\activate
pip install -r backend/requirements.txt
python backend/benchmarks/run_benchmarks.py
pytest -v backend/tests/test_cambio_rail.py

# 2. Interactive web workbench
npm install
npm test
npm run dev
```
