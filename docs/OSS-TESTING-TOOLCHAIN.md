# OSS testing toolchain for HRMS

**Date:** 19 December 2026 · **Scope:** free, self-hostable tools that would add real testing value to this
multi-tenant Indian HRMS/payroll product, with a prioritised shortlist.

**Method:** every candidate was checked against GitHub with `gh api repos/OWNER/REPO` (description, licence,
stars, last push) on 19 Dec 2026. Repo-specific claims were verified by reading this repository. Where a
fact could not be verified it is marked **unverified** rather than guessed. Product Hunt launches were
found by web search and are only reported when a GitHub repository could be verified.

## 0. What already exists (so nothing below duplicates it)

| Already in the repo | Where |
|---|---|
| Playwright browser journeys | `apps/web/e2e` (19 `*.spec.ts`) |
| Vitest unit + API integration suites | `apps/api/test`, `packages/*/test`, `vitest.config.ts` |
| Custom RLS isolation proof | `db/scripts/verify-rls.mjs` (structural + two-tenant isolation, run inside a rolled-back transaction) |
| Zero-dependency load harness | `tests/load` (`load.mjs`, 300 virtual users, payroll/read/mixed, worker drills) |
| Property invariants | `packages/payroll-engine/test/property/invariants.test.ts` (hand-rolled `mulberry32`, 3 seeds × 100 cases) |
| Accessibility | `@axe-core/playwright` in `apps/web/e2e/accessibility.spec.ts` |
| Container + dependency scanning | Trivy (images and lockfile) and `npm audit` in `.github/workflows/ci.yml` |
| Restore drill, deployed check, audit hash chain | `db/scripts/restore-drill.mjs`, `tools/deployed-check.mjs`, audit-log hash chain |

The gaps this report targets are therefore not "another unit test runner": they are **shrinking property
tests**, **mutation strength of the money/RLS assertions**, **OpenAPI-driven API fuzzing**, **static
multi-tenancy rules**, and **migration safety**.

## 1. Shortlist (adopt in this order)

| # | Tool | Licence | What it adds here | Effort |
|---|------|---------|-------------------|--------|
| 1 | [fast-check](https://github.com/dubzzz/fast-check) | MIT | Shrinking property tests over paise rounding, LOP, OT and statutory boundaries; replaces the non-shrinking `mulberry32` generator | 2–4 h |
| 2 | [StrykerJS](https://github.com/stryker-mutator/stryker-js) (+ `vitest-runner`) | Apache-2.0 | Measures whether the payroll/money/RLS tests actually kill bugs, not just execute lines | 4–8 h, then nightly |
| 3 | [Schemathesis](https://github.com/schemathesis/schemathesis) | MIT | Schema-driven API fuzzing against every `/v1` route, including cross-tenant IDOR probes; needs an OpenAPI document first | 2–5 days (spec is the lift) |
| 4 | [Semgrep](https://github.com/semgrep/semgrep) + [Gitleaks](https://github.com/gitleaks/gitleaks) | LGPL-2.1 / MIT | Custom rules that forbid bypassing `withTenant()` / `set_config` outside `DatabaseService`, plus a secret gate | 2–4 h |
| 5 | [squawk](https://github.com/sbdchd/squawk) | Apache-2.0 | Lints the SQL migrations in `db/migrations` (50 `.sql` files on 21 Dec 2026) for lock-taking DDL before it reaches the live RDS pilot | 30–60 min |

## 2. Recommended tools in detail

### 2.1 fast-check — property-based testing

- **GitHub:** https://github.com/dubzzz/fast-check · **Licence:** MIT · **Language:** TypeScript
- **Activity:** latest release `v5.0.1` published 2026-12-17; pushed 2026-12-19; not archived. Free and
  self-hostable (npm package), no paid tier for the core.
- **What it adds to THIS product:** the existing property test at
  `packages/payroll-engine/test/property/invariants.test.ts` generates cases with a hand-rolled
  `mulberry32` PRNG (lines 54–62) and runs them as 300 separate `it()` blocks (3 seeds × 100). When one
  fails you get a seed and an index, not a minimal counterexample. fast-check adds **shrinking**,
  arbitrary composition (`fc.record`, `fc.bigInt`, `fc.oneof`) and `fc.commands` model-based testing.
  The invariants it should own are the ones already stated in `ARCHITECTURE.md` §16:
  - `Σ earnings == grossPaise`, `Σ deductions == employeeDeductionsPaise`,
    `net == gross − deductions` (currently asserted case-by-case at lines 172–181);
  - more LOP never increases statutory wages;
  - `netPaise < 0` always raises a validation exception;
  - determinism of `inputHash`/`outputHash` for the same snapshot;
  - rounding boundaries for `HALF_UP` to paisa and to rupee.
  It can also drive the API RLS layer: generate two tenants and random resource IDs, and assert that a
  request authenticated as A can never see B's row in `/v1/employees` or `/v1/payroll/runs` (the same
  class of defect as the untested IDOR path).
- **Effort:** 2–4 h for the first two properties; low risk (pure test dependency, deterministic seeds in
  failures).
- **Install and plug in:**

  ```powershell
  npm install --save-dev fast-check
  ```

  ```ts
  // packages/payroll-engine/test/property/rounding.property.test.ts
  import { describe, it } from 'vitest';
  import fc from 'fast-check';
  import { computeEmployeePayroll, VERIFIED_RULE_PACKS } from '@hrms/payroll-engine';

  describe('payroll properties', () => {
    it('totals reconcile exactly, in paise', () => {
      fc.assert(
        fc.property(
          fc.integer({ min: 10, max: 40 }).map((r) => BigInt(r * 1000 * 100)), // basic paise
          fc.integer({ min: 0, max: 31 }),                                      // LOP days
          fc.integer({ min: 0, max: 600 }),                                     // OT minutes
          (basicPaise, lopDays, otMinutes) => {
            const result = computeEmployeePayroll({
              snapshot: snapshotWith({ basicPaise, lopDays, otMinutes }),
              period: { periodStart: '2026-11-01', periodEnd: '2026-11-30', financialYear: '2026-27' },
              policy: TEST_POLICY,
              rulePacks: VERIFIED_RULE_PACKS,
            });
            const earnings = result.lines
              .filter((l) => l.kind === 'EARNING')
              .reduce((t, l) => t + l.amountPaise, 0n);
            return earnings === result.grossPaise;
          },
        ),
        { numRuns: 1000 },
      );
    });
  });
  ```

  `snapshotWith` and `TEST_POLICY` are the helpers already in `invariants.test.ts` (`policy`, `genCase`);
  refactor them to take arbitraries instead of a seed.

### 2.2 StrykerJS — mutation testing

- **GitHub:** https://github.com/stryker-mutator/stryker-js · **Licence:** Apache-2.0 · **Language:** TypeScript
- **Activity:** pushed 2026-12-18, not archived, 3.5k stars. The repo contains a maintained
  `packages/vitest-runner` (verified in the package listing). Free and self-hostable.
- **What it adds to THIS product:** coverage says a line ran; mutation testing says the assertion would
  notice if the line were wrong. Target the code where a wrong mutation is money:
  - `packages/money/src/index.ts` (rounding, paise conversion),
  - `packages/payroll-engine/src/statutory.ts`, `tds.ts`, `compute.ts`, `wages.ts` (PF/ESI/PT slabs, TDS,
    50% wage floor),
  - `apps/api/src/tenancy/tenant.guard.ts` and `scope.ts` (auth/scope decisions).
  A surviving mutant in a rounding branch is exactly the "off by one paisa" class of defect the golden
  dataset is meant to catch. Note: `package.json` has a `test:golden` script pointing at
  `packages/payroll-engine/test/golden`, which does not exist on disk; engine tests live in
  `engine.test.ts`. That makes mutation testing more valuable, not less.
- **Effort/risk:** 4–8 h to configure and triage; full runs are slow, so scope `mutate` narrowly and run
  nightly, not on every PR. False positives are rare; "survived" mutants usually mean a weak assertion.
- **Install and plug in:**

  ```powershell
  npm install --save-dev @stryker-mutator/core @stryker-mutator/vitest-runner
  ```

  ```json
  // stryker.config.json
  {
    "$schema": "./node_modules/@stryker-mutator/core/schema/stryker-schema.json",
    "testRunner": "vitest",
    "vitest": { "configFile": "vitest.config.ts" },
    "mutate": [
      "packages/money/src/**/*.ts",
      "packages/payroll-engine/src/statutory.ts",
      "packages/payroll-engine/src/tds.ts",
      "packages/payroll-engine/src/compute.ts",
      "apps/api/src/tenancy/*.ts"
    ],
    "reporters": ["clear-text", "progress", "html"],
    "thresholds": { "high": 80, "low": 60, "break": 50 },
    "concurrency": 4
  }
  ```

  ```powershell
  npx stryker run
  ```

  The `vitest.configFile` option is verified against
  `packages/vitest-runner/schema/vitest-runner-options.json` in the Stryker repo.

### 2.3 Schemathesis — OpenAPI-driven API fuzzing

- **GitHub:** https://github.com/schemathesis/schemathesis · **Licence:** MIT · **Language:** Python
- **Activity:** pushed 2026-12-19, 3.9k stars, not archived. Free and self-hostable (`pip`/`uv`), no paid
  tier required for the CLI.
- **What it adds to THIS product:** it generates requests from an OpenAPI schema, adapts to responses,
  chains operations, and explicitly looks for 500s, schema violations, validation bypasses and **broken
  object-level authorization** (its README lists BOLA). For this product that means: act as tenant A,
  feed B's UUIDs into `/v1/employees/:id`, `/v1/payroll/runs/:id`, `/v1/leave/requests/:id`, and assert
  either 404/403 but never 200 with B's payload. The DB RLS verifier proves the database net holds; this
  proves the API layer in front of it holds too (defence in depth, `ARCHITECTURE.md` §5.6).
- **The real prerequisite:** there is **no OpenAPI document** in the repo today. The contract is
  `docs/architecture/API-CONTRACT.md` (markdown) and the NestJS controllers have no Swagger decorators
  (`@nestjs/swagger` is not in `apps/api/package.json`). The cheap path is to add `@nestjs/swagger` to
  the API and emit `openapi.json` from the existing controllers/DTOs at build time; the slow path is to
  hand-write a spec from `API-CONTRACT.md`. Budget most of the 2–5 days there.
- **Risk:** it sends real mutations and deletes (its README says to point it at dev/staging, not
  production). Run it against a seeded, disposable database, and never against the CloudFront instance
  without a dedicated tenant. Auth is header/token based; in dev mode the API accepts `x-tenant-id`,
  `x-user-id`, `x-roles` (`apps/api/src/tenancy/tenant-context.ts`).
- **Install and plug in:**

  ```powershell
  uv tool install schemathesis   # or: pip install schemathesis
  ```

  ```powershell
  # local API on :3000, OpenAPI emitted by the Nest app
  schemathesis run openapi.json --url http://127.0.0.1:3000 `
    --header "x-tenant-id: $TENANT_A" `
    --header "x-user-id: $USER_A" `
    --header "x-roles: hr.view,payroll.run" `
    --checks all --report junit --output reports/schemathesis.xml
  ```

  Flag spelling is version-dependent; confirm with `schemathesis run --help` before wiring CI. A
  `schemathesis.toml` config (supported per its README) keeps auth and per-operation overrides out of the
  command line.

### 2.4 Semgrep + Gitleaks — static multi-tenancy and secret gates

- **Semgrep:** https://github.com/semgrep/semgrep · **Licence:** LGPL-2.1 (OSS engine) · **Language:** C/OCaml
  (rules are YAML). Pushed 2026-12-18, 18k stars. The CLI and community rules are free; the hosted
  platform is the paid tier and is not required for local `--config` runs.
- **Gitleaks:** https://github.com/gitleaks/gitleaks · **Licence:** MIT · **Language:** Go · latest
  release `v8.30.1` (2026-03-21). The README now says it is feature-complete and will receive security
  patches only, so treat it as a stable gate, not a moving target.
- **What it adds to THIS product:** the codebase has one blessed path to the database:
  `DatabaseService.withTenant()` opens a transaction and issues
  `set_config('app.tenant_id', ..., true)` (`apps/api/src/db/database.service.ts`). `withPlatform()` and
  `withTenantIdentity()` deliberately bypass that context. A Semgrep rule that flags `withPlatform(` or a
  raw `set_config('app.tenant_id'` outside the db/admin/session modules is a mechanical guard against a
  future endpoint accidentally reading across tenants. Gitleaks closes the other half: an `.env`,
  connection string, Cognito secret or KMS key committed to git.
- **Effort:** 2–4 h. **Risk:** rule tuning (false positives on tests and scripts); Gitleaks needs a
  baseline once old history is scanned.
- **Install and plug in:**

  ```powershell
  python -m pip install semgrep
  # Gitleaks ships as a Go binary (release asset / Docker / gitleaks-action); no npm package is needed.
  ```

  ```yaml
  # .semgrep/tenancy.yml
  rules:
    - id: platform-db-access-outside-admin
      languages: [typescript]
      severity: ERROR
      message: >-
        withPlatform() runs WITHOUT a tenant context. Outside platform administration
        this is a cross-tenant read waiting to happen; use withTenant().
      patterns:
        - pattern: $DB.withPlatform(...)
      paths:
        exclude:
          - apps/api/src/admin/**
          - apps/api/src/tenancy/**

    - id: manual-tenant-context-outside-database-service
      languages: [typescript]
      severity: ERROR
      message: Tenant context is owned by DatabaseService.withTenant(); do not set it by hand.
      patterns:
        - pattern: set_config('app.tenant_id', ...)
      paths:
        exclude:
          - apps/api/src/db/database.service.ts
          - apps/api/test/**
  ```

  ```powershell
  semgrep --config p/typescript --config .semgrep/ apps packages
  gitleaks git --no-banner --redact
  ```

  `gitleaks git` and `gitleaks dir` are the current command names (verified in the v8 README).

### 2.5 squawk — Postgres migration linter

- **GitHub:** https://github.com/sbdchd/squawk · **Licence:** Apache-2.0 · **Language:** Rust
- **Activity:** latest release `v2.75.0` (2026-12-07), pushed 2026-12-19. Free and self-hostable
  (`npm install -g squawk-cli`, `pip install squawk-cli`, binary, Docker, or the GitHub Action).
- **What it adds to THIS product:** `db/migrations` holds the SQL migrations that run against a live
  RDS Postgres 17 in the pilot (50 `.sql` files on 21 Dec 2026 - count with
  `Get-ChildItem db/migrations/*.sql`). Counted over those files on 21 Dec 2026: **82 `CREATE INDEX`
  statements that are not `CONCURRENTLY`** (squawk reports the same 82 findings) and **44
  `CREATE POLICY` statements**. On a non-empty production database a plain
  `CREATE INDEX` takes a `SHARE` lock that blocks writes (INSERT/UPDATE/DELETE) for the whole build; on
  `payroll_lines` or `employees` that is a payroll outage, not a slow query. squawk flags that, plus
  `ADD COLUMN ... NOT NULL DEFAULT`, constraint validation and other lock-taking DDL. It complements
  (does not replace) the existing fresh-migrate check and restore drill.
- **Effort:** 30–60 min. **Risk:** the existing migrations will produce a backlog of findings; adopt with
  a baseline (`--exclude` or `.squawk.toml`) and enforce on new migrations.
- **Install and plug in:**

  ```powershell
  npm install --save-dev squawk-cli
  ```

  ```powershell
  # --pg-version is a verified flag; pin it to the RDS major version
  Get-ChildItem db/migrations/*.sql | ForEach-Object {
    npx squawk-cli --pg-version 17.0 $_.FullName
  }
  ```

  ```toml
  # .squawk.toml (read automatically from the repo root; exact keys per squawkhq.com/docs)
  excluded_rules = ["prefer-robust-stmts"]
  ```

## 3. Second wave (good fit, adopt after the shortlist)

| Tool | Licence / activity | Concrete use here |
|---|---|---|
| [pgTAP](https://github.com/theory/pgtap) | PostgreSQL-style permissive licence; pushed 2026-09-27 | In-DB policy unit tests (`CREATE EXTENSION pgtap;` then `set_config` tenant A/B and `is(count, 0)`), complementary to `verify-rls.mjs`. `postgres:17-alpine` does not ship pgtap, so CI needs a custom image or PGXS build. |
| [Toxiproxy](https://github.com/Shopify/toxiproxy) | MIT; v2.13.0 (2026-10-14); Windows binaries documented | Put a proxy between the worker and Postgres/PgBouncer, add `latency`/`down` toxics mid payroll run, and assert the run resumes with the same output hash (the chaos/resume property in `ARCHITECTURE.md` §16.6). `toxiproxy-cli create -l 127.0.0.1:55433 -u 127.0.0.1:55432 pg` then `toxiproxy-cli toxic add -t latency -a latency=2000 pg`. |
| [Greenmask](https://github.com/greenmaskio/greenmask) | Apache-2.0; pushed 2026-12-16 | Anonymise a production-shaped payroll dump into the test database while preserving referential integrity (pg_dump/pg_restore-compatible, with transformers and synthetic generators). Better than hand-maintained seeds for PII-heavy payroll. CLI is config-driven; exact flags in greenmask.io docs (**unverified** here). |
| [Jazzer.js](https://github.com/CodeIntelligenceTesting/jazzer.js) | Apache-2.0; pushed 2026-12-16 | Coverage-guided fuzzing of `packages/money` parsing and payroll input validation. `npm i -D @jazzer.js/core`, target `module.exports.fuzz = (data) => parseMoney(data.toString())`, run `npx jazzer fuzz/money`. |
| [Pact JS](https://github.com/pact-foundation/pact-js) + [Pact Broker](https://github.com/pact-foundation/pact_broker) | MIT (both); pushed 2026-12-19 / 2026-12-18 | Consumer contract for the Next.js web app → NestJS API, and API → worker events. Official [nestjs-pact](https://github.com/pact-foundation/nestjs-pact) exists (listed in the Pact JS README). `npm i -D @pact-foundation/pact`. |
| [dependency-cruiser](https://github.com/sverweij/dependency-cruiser) | MIT; pushed 2026-12-15 | There is no ESLint or dependency-boundary config in the repo, although ADR-01 says CI enforces module boundaries. Rules such as "payroll-engine may not import pg/@nestjs" and "web may not import api" make that true. `npx depcruise --config .dependency-cruiser.cjs apps packages`. |
| [pg-schema-diff](https://github.com/stripe/pg-schema-diff) | MIT; pushed 2026-12-18 | Drift between the migrated schema and the deployed RDS schema. `pg-schema-diff plan --from-dsn "$DEPLOYED" --to-dir ./schema` (CLI shape verified in its README; `--to-dir` is the verified flag). A maintained successor to migra. |
| [Lighthouse CI](https://github.com/GoogleChrome/lighthouse-ci) | Apache-2.0; pushed 2026-12-17 | Budgets for performance/accessibility/best-practices on the deployed CloudFront app, with assertions in `lighthouserc.json` (`npx lhci autorun`). Complements axe-core, which only checks accessibility rules. |
| [Pa11y](https://github.com/pa11y/pa11y) | LGPL-3.0; pushed 2026-12-10 | Server-rendered accessibility checks outside the Playwright journeys: `npx pa11y https://d2fra7jilxrhj8.cloudfront.net --standard WCAG2AA --threshold 0`. |
| [Agentrail](https://github.com/agentrail-co/agentrail) + [agent-readiness scorecard](https://github.com/kodustech/agent-readiness) | Apache-2.0 / MIT; pushed 2026-12-19 / 2026-10-30 | Agentrail is already being integrated; the repo already publishes `apps/web/public/.well-known/ard.json`, `llms.txt`, `robots.txt` and `sitemap.xml`. The MIT scorecard is an optional second opinion. |
| [@faker-js/faker](https://github.com/faker-js/faker) | MIT (verified in LICENSE); pushed 2026-12-18 | Seeded synthetic tenants/employees for `tests/load/seed.mjs` when a second tenant is added. |

**Repo-native gap worth closing without a new tool:** `tests/load/load.mjs` authenticates as a single
tenant (`x-tenant-id: state.tenantId`, line 63). The highest-value load change is to have half the virtual
users act as tenant B and assert that no A response ever contains B's data under concurrency. That is a
tenancy-aware concurrency test with zero new dependencies, and it targets the same risk as Schemathesis
from the performance side. `pgbench` (bundled with Postgres) can do the same at the SQL layer with two
scripts that `SET LOCAL app.tenant_id` and assert cross-reads are zero.

**Clock control:** vitest already exposes `vi.useFakeTimers()` / `vi.setSystemTime()` (verified in
`node_modules/vitest/dist/index.d.ts`), so no new tool is needed for `new Date()` in tests. The real gap
is server-side `now()` and the many `new Date()` calls in services (e.g. `apps/api/src/payroll/*`); inject
a clock into those services rather than adding `libfaketime` (GPL-2.0, process-wide, awkward on Windows).

## 4. Looked at and rejected

| Tool | Why not, for this repo |
|---|---|
| [mutmut](https://github.com/boxed/mutmut) | Python-only mutation testing; this codebase is TypeScript. StrykerJS is the right engine. |
| [Dredd](https://github.com/apiaryio/dredd) | Archived (last push 2024-05-11); no maintenance. |
| [RESTler](https://github.com/microsoft/restler-fuzzer) | Good stateful REST fuzzer (MIT, pushed 2026-06-10) but heavier to set up than Schemathesis and also needs an OpenAPI spec; keep as an alternative if Schemathesis is too shallow. |
| [SQLancer](https://github.com/sqlancer/sqlancer) | Java/Maven; it fuzzes the DBMS itself and knows nothing about `app.tenant_id`/RLS, so it would not test this product's policies. |
| [sqllogictest-rs](https://github.com/risinglightdb/sqllogictest-rs) | CLI does support Postgres, but 236 stars and last push 2026-02-14; pgTAP is the better-supported way to write SQL-level RLS assertions. |
| [AltWalker](https://github.com/altwalker/altwalker) | GPL-3.0, 24 stars, Python/.NET only; fast-check `fc.commands` covers model-based testing in the existing stack. |
| [k6](https://github.com/grafana/k6) | AGPL-3.0 and a new binary/toolchain; `tests/load/README.md` explicitly prefers the zero-dependency Node harness. |
| [Gatling](https://github.com/gatling/gatling) | JVM/Scala DSL and its own runtime for a load harness that already exists. |
| [Locust](https://github.com/locustio/locust) | Adds a Python harness next to the working Node harness; only worth it if distributed load becomes a requirement. |
| [autocannon](https://github.com/mcollina/autocannon) | MIT and fast, but duplicates what `tests/load/load.mjs` already does, without tenant/session modelling. |
| [Pumba](https://github.com/alexei-led/pumba) | Docker-container chaos; the product runs on ECS Fargate, and Toxiproxy gives more precise DB fault injection. |
| [Chaos Mesh](https://github.com/chaos-mesh/chaos-mesh) / [LitmusChaos](https://github.com/litmuschaos/litmus) | Kubernetes-only chaos platforms; this deployment is ECS Fargate, so they would require infrastructure the product does not have. |
| [CodeQL](https://github.com/github/codeql) | MIT CLI, but code scanning on a **private** repo requires GitHub Advanced Security; the free licence is for public repos / research. |
| [Bearer](https://github.com/Bearer/bearer) | Elastic License 2.0 (verified in its LICENSE), i.e. source-available, not open source; Semgrep covers the need. |
| [libfaketime](https://github.com/wolfcw/libfaketime) | GPL-2.0, preloads into every process and is painful on Windows; vitest fake timers + an injected clock are enough. |
| [Neosync](https://github.com/nucleuscloud/neosync) | Archived 2025-08-30. Greenmask replaces it. |
| [TonicAI/condenser](https://github.com/TonicAI/condenser) | MIT subsetting tool but last push 2025-07-28 and less active than Greenmask. |
| [Testcontainers for Node](https://github.com/testcontainers/testcontainers-node) | Would need Docker in the test loop; CI already provides Postgres 17 as a service container. |
| [axe-core](https://github.com/dequelabs/axe-core) | Already used through `@axe-core/playwright`. |
| [Trivy](https://github.com/aquasecurity/trivy) | Already in CI for images and the lockfile. |

## 5. Explicit "not adopted" list (with reasons)

| Tool | Status | Reason |
|---|---|---|
| mutflow (Product Hunt, Mar 2026) | Not adopted | Kotlin-only mutation testing ([anschnapp/mutflow](https://github.com/anschnapp/mutflow), Apache-2.0, 44 stars); wrong runtime. |
| mutdiff (Product Hunt 2026) | Not adopted | [AmerAlali/mutdiff](https://github.com/AmerAlali/mutdiff) has 3 stars and no track record; StrykerJS is the established engine. |
| tautest (Product Hunt 2026) | Not adopted | [canblmz1/tautest](https://github.com/canblmz1/tautest) (6 stars) is a thin workflow on top of StrykerJS; adopt Stryker directly. |
| Vayu (Product Hunt 2026) | Not adopted | [athrvk/vayu](https://github.com/athrvk/vayu) is AGPL-3.0 / 18 stars and is an API client, not a CI testing tool. |
| Stubsmith (Product Hunt 2026) | Not adopted | Hosted API-recording service; only the SDKs are MIT, so the core is not self-hostable. |
| API Spector (Product Hunt 2026) | Unverified | No GitHub repository could be verified from the launch page; cannot assess licence or maintenance. |
| k6 / Gatling / Locust | Not adopted | Redundant with `tests/load`; see §4. |
| Chaos Mesh / LitmusChaos | Not adopted | Require Kubernetes; the product runs on ECS Fargate. |
| CodeQL / Bearer | Not adopted | Licence/private-repo constraints; see §4. |
| Pact, pgTAP, Toxiproxy, Greenmask, Jazzer.js | Deferred, not rejected | Good fit but lower value per hour than the shortlist; see §3. |
| libfaketime | Not adopted | vitest fake timers already exist; use an injected clock instead. |

## 6. Product Hunt signal

Only launches that could be traced to a GitHub repository are asserted here; the Product Hunt pages
themselves were not fetched, so launch dates and upvote counts are **unverified**.

| Launch | GitHub | Verified facts | Verdict |
|---|---|---|---|
| mutflow | `anschnapp/mutflow` | Kotlin, Apache-2.0, 44 stars, pushed 2026-12-07 | Not a fit (Kotlin). |
| mutdiff | `AmerAlali/mutdiff` | 3 stars | Too early. |
| tautest | `canblmz1/tautest` | 6 stars, StrykerJS-based | Too early; use StrykerJS. |
| Vayu | `athrvk/vayu` | AGPL-3.0, 18 stars, TypeScript | Not a fit. |
| Stubsmith | SDKs only | Hosted service, MIT SDKs | Not self-hostable. |
| API Spector | none found | — | Unverified. |

## 7. What I could not verify

- **Product Hunt launch metadata** (dates, upvotes, maker claims): PH pages were not fetched; only the
  GitHub repositories above were checked.
- **Greenmask's exact CLI flags and config schema** — the project description is verified, but I did not
  read enough docs to quote a command safely.
- **`pgbench` availability inside `postgres:17-alpine`** — it is part of the standard Postgres
  distribution, but I could not run the image here to confirm.
- **Schemathesis flag spelling for the version you install** (`--url`/`--header`) — verify with
  `schemathesis run --help`.
- **Exact `.squawk.toml` key names** — the `--pg-version` CLI flag is verified; the config keys are not.
- **The reported "123 checks over 64 tenant tables"** in `verify-rls.mjs` (the figure on 21 Dec 2026;
  an earlier revision said 121) — the verifier's structure is verified by reading it, but it needs a
  live database and was not run here.
- **Agentrail's exact integration state** beyond the presence of `ard.json`, `llms.txt`, `robots.txt` and
  `sitemap.xml` in the working tree.
