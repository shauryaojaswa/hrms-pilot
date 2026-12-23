# Verification run - 23 December 2026

Every number here is what a command printed in this working tree. Nothing is a
remembered figure. Where a gate was not run, it says so and says why.

## The full local suite (baseline, `5a1892c`, before this cycle's commits)

| Gate | Command | Result |
|---|---|---|
| Test suite | `npx vitest run` | **131 files, 1121 tests passed**, 0 failed (281.99 s) |
| Typecheck (api, worker, packages) | `npm run typecheck` | PASS (no output) |
| Typecheck (web) | `npm run typecheck:web` | PASS (no output) |

## This cycle (multi-company onboarding, commits `aaef918` … `90b6e15`)

| Gate | Command | Result |
|---|---|---|
| Typecheck (api, worker, packages) | `npm run typecheck` | PASS (no output) |
| Tenant isolation proof | `npm run db:verify` | **265 checks, 0 failures** (was 224 before migrations 0074-0076) |
| Migration lint | `npm run db:lint` | 237 known, **0 new** |
| Tenancy gate | `npm run lint:tenancy` | **0 errors**, 2 warnings (both pre-existing: `invites.service.ts`, `rate-limit.service.ts`) |
| Secret gate | `npm run lint:secrets` | 0 history findings, 0 staged findings |

Targeted suites run against the changed code (the full suite was not re-run locally
after these commits; CI ran it - see below):

| Suite | Command | Result |
|---|---|---|
| Platform operator (dev mode) | `npx vitest run apps/api/test/platform-operator.integration.test.ts` | 10 passed |
| Company switch with a real session cookie (jwt mode) | `npx vitest run apps/api/test/operator-switch-jwt.integration.test.ts` | 5 passed |
| Employee email on create | `npx vitest run apps/api/test/employee-email.integration.test.ts` | 3 passed |
| Employees + session unit tests | `npx vitest run apps/api/test/unit/employees.test.ts apps/api/test/unit/session.test.ts` | 30 passed |
| Auth, session, tenancy, onboarding kit | `npx vitest run apps/api/test/unit/auth.test.ts apps/api/test/unit/tenant-guard.test.ts apps/api/test/unit/session-guard.test.ts apps/api/test/session.integration.test.ts apps/api/test/session-tenant-scope.integration.test.ts apps/api/test/tenant-admin.integration.test.ts apps/api/test/onboarding-kit.integration.test.ts` | 53 passed |
| Import parsing primitives | `npx vitest run packages/importers` | 4 files, 189 passed |

## CI

| Run | Commit | Result |
|---|---|---|
| `51297808905` | `4187c3b` | 13 gates green (Verify, DB verify, Migration lint, Browser journeys, Web typecheck + build, Property tests, Tenancy + secrets, Dependency scan, Terraform, Agent readiness, three container builds). **Deploy (OIDC) failed**: `Could not load credentials from any providers` - the OIDC trust / IAM role is still not configured. |

## Not run, and why

| Gate | Why |
|---|---|
| Browser journeys (local) | Not re-run on this tree: the web lane was in flight. CI ran them green for `4187c3b`. |
| Deployed checks | AWS credentials are expired (`aws sts get-caller-identity` fails); the owner must run `aws login` / `aws sso login`. |
| Fresh-database migrate | Not run this cycle; `node db/scripts/migrate.mjs` applied 0074-0076 to the local database and `npm run db:verify` passed against it. |
