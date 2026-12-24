# Verification run - 23 December 2026 (updated 24 December 2026)

Every number here is what a command printed in this working tree. Nothing is a
remembered figure. Where a gate was not run, it says so and says why.

## O9 real-workbook convention reconciliation (24 Dec 2026, `627bb4d`)

Run on the lead's machine with `REAL_DATA_DIR` pointing at the owner's Downloads workbooks (never copied or stored):

| Gate | Result |
|---|---|
| `npx tsc -b --pretty` after adding `convention-reconcile.ts` | **exit 0** |
| `npx vitest run packages/payroll-engine` (includes 4 new synthetic comparator tests) | **171 passed** (all engine suites green) |
| `node --import tsx tests/real-data/reconcile-conventions.mts` | **201/201** rows computed, 0 refused; overlay `UNEXPLAINED` = **0** (`DATA` 4, `RULE` 298, total metric differences 302); statutory house policy `UNEXPLAINED` = **0** (524 differences with 88 extra rounding rules named) |
| Real-file anomaly counts (measured) | 4 rows without code, 2 rows `P_Days > M_Days`, 3 ESIC rows deviating from owner formula, 10 wide summary count disagreements (474 statements, 79 rows, `errorsReported` 10, `unreadableCells` 0) |
| Money input hygiene (measured) | 1 sub-paisa fractional fixed formula cell rounded half-up to paisa; 2 text `LWF` cells disclosed; net accounting identity holds on **201/201** rows |

Details and proof conditions: `docs/O9-CONVENTION-RECONCILIATION.md`. Docs commit `0464ec0` confirmed **13/13
non-Deploy CI jobs green**. At the last CI read on `627bb4d`, zero non-Deploy jobs had failed and semgrep +
gitleaks, migration lint and unit/property tests were already green (5 jobs — DB verify, Playwright, web build,
container web, agent readiness — still finishing); AWS STS check confirmed session still expired
(`aws: [ERROR]: Your session has expired. Please reauthenticate using 'aws login'.`).

---

## Multi-company cycle 2 (24 Dec 2026, commits through `8c17e04`)

All subagents ran on `opencode-go/subq-savant-1.4-free`. The lead re-ran every gate below on the
committed working tree (no subagent running) after applying local migrations through `0090`.

| Gate | Command | Result |
|---|---|---|
| Typecheck (project references) | `npx tsc -b --pretty` | exit 0 |
| Typecheck (`npm run typecheck`) | `npm run typecheck` | exit 0 |
| Typecheck (web) | `npm run typecheck:web` | exit 0 |
| Typecheck (e2e) | `npm run typecheck:e2e` | exit 0 |
| **FULL local test suite (all packages, `apps/api/test`, and `apps/api/src/**/test`)** | `npx vitest run` | **188 test files passed (188), 1723 tests passed (1723), 0 failed, exit 0** (185.16 s) |
| Tenant isolation + RLS proof | `npm run db:verify` | **274 checks, 0 failures** (81 tenant-scoped tables, expected 81; through migration `0090`) |
| Migration lint (squawk) | `npm run db:lint` | **0 new findings** (251 baseline unchanged; no `--write-baseline` used) |

Browser journeys run locally by the lead (each passed on its run; see individual rows — the full
Playwright suite also ran in CI and passed on `d7d5ef6`, `d0bd57b`, `e056bfa`, `008edd1` and `4b6f4de`,
each with **13/13 non-Deploy CI jobs green**; only `Deploy (OIDC)` fails, on expired AWS credentials):

| Playwright spec(s) | Result |
|---|---|
| `multi-company-gate.spec.ts` (operator 3-company switch; manual + Excel onboarding isolated; 3 companies on calendar/anchor-21/anchor-5 cycles: compute -> creator approval 400 maker-checker -> 2nd-user approve -> lock -> non-DRAFT XLSX/PDF) | **3/3 passed** locally (49.8 s) and in CI on `d7d5ef6`+ |
| `payroll-cycle-setup.spec.ts` (fixed Next route-announcer `role=alert` collision in `d0bd57b`; CI 13/13 green from `d0bd57b` onward) | **1/1 passed** locally and in CI |
| `payroll-period-picker.spec.ts` (New run wizard `Stored period (optional)` fills dates/FY by `period_key`; manual edit still works) | **1/1 passed** locally |
| `payroll.spec.ts` + `payslip.spec.ts` re-run after wizard picker edit (`--workers=2`) | **2/2 passed** (46.8 s) |
| `salary-import-ui.spec.ts` (`/employees/import-salary` preview, commit, re-preview all Unchanged and 0 new salary versions) | **1/1 passed** locally |
| `payable-days-derivation.spec.ts` (31-day month, 1 LOP -> basis `29` vs calendar `31`/`30` on run page) | **1/1 passed** locally |
| `run-exports.spec.ts`, `payslip.spec.ts`, `salary-components.spec.ts` | all **passed** locally |

### Defects found and fixed during this cycle's verification (worth knowing)
- **Anonymous IP rate-limit pool applied to authenticated session endpoints (`d7d5ef6`):** `GET /v1/auth/tenants`
  shared the 60/min per-IP sign-in bucket. Now `checkAnonymous` limits only `PRE_IDENTITY_AUTH_PATHS`; `tenants`/`me`/
  `switch-tenant` limit per verified tenant+user (`16/16` rate-limit tests pass, existing test untouched).
- **`AuthModule` missing explicit `OperatorModule` import (`8c17e04`):** two test modules under
  `apps/api/src/{manager,notifications}/test/` (not matched by CI's `apps/api/test` path filter) import `AuthModule`
  without `OperatorModule`, so Nest boot DI failed in `beforeAll` and killed 2 vitest fork workers. `AuthModule` now
  imports `OperatorModule` explicitly. Tests unchanged; both suites pass 13/13 and full local `vitest run` is 188/188.
  CI `DB verify` test command now includes `apps/api/src` so those files are no longer skipped in CI. **CI run on
  `8c17e04` verified green: all 13 non-Deploy jobs succeeded, including DB verify (with `apps/api/src` tests), Migration
  lint, Tenancy + secret gates (semgrep + gitleaks), container builds and full Browser journeys (Playwright).** Only
  `Deploy (OIDC)` fails, on expired AWS credentials.

---

## The full local suite (baseline, `5a1892c`, before this cycle's commits)

| Gate | Command | Result |
|---|---|---|
| Test suite | `npx vitest run` | **131 files, 1121 tests passed**, 0 failed (281.99 s) |
| Typecheck (api, worker, packages) | `npm run typecheck` | PASS (no output) |
| Typecheck (web) | `npm run typecheck:web` | PASS (no output) |

## This cycle (multi-company onboarding, commits `aaef918` … `74b0858`)

| Gate | Command | Result |
|---|---|---|
| Typecheck (api, worker, packages) | `npm run typecheck` | PASS (no output) |
| Typecheck (web) | `npm run typecheck:web` | PASS (no output) |
| Typecheck (e2e) | `npm run typecheck:e2e` | PASS (no output) |
| Tenant isolation proof | `npm run db:verify` | **268 checks, 0 failures** (72 tenant tables before this cycle; 75 after 0077 and 0080) |
| Migration lint | `npm run db:lint` | 248 known, **0 new** |
| Browser journeys | `npx playwright test e2e/pages.spec.ts e2e/auth.spec.ts e2e/company-switcher.spec.ts e2e/ui-axe.spec.ts e2e/ui-overflow.spec.ts` | **11 passed** (pages 1, auth 3, company-switcher 4, ui-axe 2, ui-overflow 1) |

Targeted suites run against the changed code (the full suite was not re-run locally
after these commits; CI runs it):

| Suite | Command | Result |
|---|---|---|
| Payroll engine + runner | `npx vitest run packages/payroll-engine packages/payroll-runner` | 10 files, 142 passed |
| Importers (parser, onboarding, real register when `REAL_DATA_DIR` has it) | `npx vitest run packages/importers` | 11 files, 301 passed |
| Employee fields (definitions, values, masking, isolation) | `npx vitest run apps/api/test/employee-fields.integration.test.ts` | 12 passed |
| Employee drafts (nullable DOB/gender/location/joining date) | `npx vitest run apps/api/test/employee-draft.integration.test.ts` | 5 passed |
| Onboarding workbook import (preview, commit, exports, identity matching) | `npx vitest run apps/api/test/employee-imports.integration.test.ts` | 9 passed |
| Payroll period frame (stored range wins; the company's cycle is applied) | `npx vitest run apps/api/test/payroll-period-immutability.integration.test.ts apps/api/test/payroll-calendar.integration.test.ts` | 8 passed |
| Worker queue (policy carried to the worker, no double write) | `npx vitest run apps/api/test/worker.integration.test.ts` | 5 passed |
| Leave (idempotent accrual/carry-forward, locked days) + validation report (documents merged, attendance lock state) | `npx vitest run apps/api/test/leave.integration.test.ts apps/api/test/validation-report.integration.test.ts` | 2 files, 16 passed |
| Platform operator + company switch (dev mode) | `npx vitest run apps/api/test/platform-operator.integration.test.ts` | 10 passed |
| TDS ledger + tax certificate (address column) + release + employee email | `npx vitest run apps/api/test/tds-ledger.integration.test.ts apps/api/test/tds-declaration-window.integration.test.ts apps/api/test/release.integration.test.ts apps/api/test/employee-email.integration.test.ts` | 4 files, 27 passed |
| The retired `personal` bag | `npx vitest run apps/api/test/employee-personal-retired.integration.test.ts` | 2 passed |

## CI

| Run | Commit | Result |
|---|---|---|
| `51297808905` | `4187c3b` | 13 gates green (Verify, DB verify, Migration lint, Browser journeys, Web typecheck + build, Property tests, Tenancy + secrets, Dependency scan, Terraform, Agent readiness, three container builds). **Deploy (OIDC) failed**: `Could not load credentials from any providers` - the OIDC trust / IAM role is still not configured. |

The runs for the commits after `4187c3b` were not read back one by one; the
latest observed run for `f356e05` was still in progress with every job seen so
far green or running. `Deploy (OIDC)` remains the only known red gate.

## Not run, and why

| Gate | Why |
|---|---|
| The whole local suite at once | Not re-run on this tree after this cycle's commits; the targeted suites above were, and CI runs the full suite. |
| Deployed checks | AWS credentials are expired (`aws sts get-caller-identity` fails); the owner must run `aws login` / `aws sso login`. |
| Fresh-database migrate | Not run this cycle; `node db/scripts/migrate.mjs` applied 0079-0083 to the local database and `npm run db:verify` passed against it. |
