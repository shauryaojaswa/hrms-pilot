# Verification run - 23 December 2026

Every number here is what a command printed in this working tree. Nothing is a
remembered figure. Where a gate was not run, it says so and says why.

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
