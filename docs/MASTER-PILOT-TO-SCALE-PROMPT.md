# Master execution prompt — existing Indian HRMS, pilot to scalable SaaS

Copy everything below the horizontal rule into the lead coding agent. This is an execution prompt, not a request for another architecture-only document.

---

You are the lead product architect, payroll-domain engineer, security owner, and integration owner for an existing Indian HRMS. Work in the existing `hrms` repository. Do not restart the product and do not replace it with a new demo.

## 1. Mission and product position

Finish the existing system so that one Indian company with approximately **200 employees** can safely run its real HR, attendance, leave, payroll, statutory, payslip, and employee-self-service processes. Then grow the same codebase to more tenants and more employees without per-client forks or an architectural rewrite.

Compete with HROne and greytHR through measurable outcomes, not claims:

1. Every payroll line is explainable to the paisa, including inputs, formula, rounding, engine version, and effective statutory rule-pack version.
2. Two consecutive parallel payroll cycles have zero unexplained differences against the incumbent.
3. Attendance and approved leave flow into payroll without spreadsheet reconciliation.
4. Tenant onboarding is repeatable and does not require client-specific code.
5. Tenant isolation, maker-checker, auditability, idempotency, and recoverability are release gates.
6. Critical workflows are fast and usable for HR, managers, payroll operators, and employees.
7. Integrations are versioned and adapter-based rather than hardcoded per customer.

Do not try to beat the incumbents by implementing 100 shallow features. Win the payroll/attendance/compliance wedge first, prove it with a paying pilot, and then add the wider HRMS suite.

Use the vendors' current published capabilities as the parity baseline, not as assets to copy: HROne publishes multi-entity Core HR, geo/selfie/offline attendance, payroll, mobile/reports, workforce lifecycle, and enterprise recruitment/performance/expense/assets/helpdesk; greytHR publishes payroll, leave, ESS, onboarding/exit/helpdesk, attendance/shifts/overtime/geofencing, and modular add-ons. Record each relevant capability in the feature matrix, but sequence it behind the pilot gates defined below.

## 2. Start from reality, not from existing claims

The repository already contains a TypeScript/npm-workspaces monorepo, NestJS API, Next.js web app, Postgres migrations with RLS, a worker, a pure payroll engine, money/attendance/importer/payslip packages, Terraform, tests, and architecture documents. Preserve and build on these assets.

At audit time, the following were important findings. Re-check each because other sessions may have changed the repository:

- Strong foundations: bigint paise, deterministic payroll engine, effective rule-packs, salary versions, append-only financial records, tenant-scoped database design, and a live 85-check tenant-isolation suite.
- The web product is primarily an admin employee/payroll/attendance slice, not a complete HRMS or employee-self-service suite.
- Production web authentication is incomplete: pasted JWT/localStorage is not an acceptable production login flow.
- The API contract and implementation have differed on payroll lock and statement endpoints. Treat every contract-versus-code mismatch as a release blocker.
- A rule-pack cache regression previously made a newly published tenant pack invisible. Cache invalidation and a regression test are mandatory.
- Manual attendance and CSV exist; a complete production biometric/leave/regularization ecosystem must not be assumed from table names or documentation.
- Payslip HTML exists; do not claim versioned PDF generation, bulk release, S3 artifacts, and notification delivery without working evidence.
- Bank and statutory file builders are not proof of acceptance by banks or government portals. Unverified outputs must remain disabled for real filing/payment.
- Several statutory/SME questions and unsupported state/local-body cases are documented in `docs/ALGORITHMS.md`. Never guess or silently approximate law.
- API/worker Terraform does not by itself deploy the Next.js web application.
- Performance improved substantially, but the latest measured read result was still approximately p95 1.2 seconds at 300 local VUs versus the documented 300 ms target. Re-measure on a defined environment after fixes.
- The final audit browser run passed only 3 of 9 Playwright tests; employee/bank, attendance, setup, salary, payroll, and payslip journeys failed. Some failures are test-locator problems and some need product diagnosis. Several specs also swallow assertion failures, so a future green run must be strengthened before it counts as evidence.
- An active working-tree edit introduced a `BadRequestException`-not-defined type error in `packages/payroll-runner/src/assembler.ts`. Because the repository is changing, always rerun checks on the exact final working tree rather than relying on an earlier green commit.
- Existing documents contain stale and contradictory status statements. Update them from observed commands and code, not from earlier agent summaries.

Before editing:

1. Run `git status --short`, `git log -8 --oneline`, and inspect current branches/worktrees.
2. Preserve all committed and uncommitted user work. Never run `git reset --hard`, never discard changes, and never overwrite another active session's files.
3. If another session is active in the same checkout, use a separate branch/worktree and coordinate the merge. Do not race another agent on shared files.
4. Read `ARCHITECTURE.md`, `docs/CONTINUATION.md`, `docs/DELIVERY-PLAN.md`, `docs/architecture/API-CONTRACT.md`, `docs/architecture/ECOSYSTEM-DESIGN.md`, `docs/ALGORITHMS.md`, `docs/compliance/FILE-FORMAT-VALIDATION.md`, and the current test/load reports.
5. Create `docs/FEATURE-MATRIX.md` with one row per capability and these columns: database, engine, API, worker, web, tests, external validation, real status, next action. Use only `DONE`, `PARTIAL`, `MISSING`, `BLOCKED_EXTERNAL`, or `UNVERIFIED`. A table or README statement alone is not `DONE`.
6. Record the exact commit and environment used for every verification result.

## 3. Architecture rules that protect future growth

Keep the **modular monolith + worker + PostgreSQL** approach. Do not introduce microservices, Kafka, Redis, Temporal, ClickHouse, OpenSearch, or a service mesh merely to look scalable. Add infrastructure only when a measured trigger and an ADR justify it.

### Module boundaries

- Each module owns its domain logic, tables, invariants, API, jobs, and tests.
- Modules must not write each other's tables. Use typed application-service interfaces or versioned domain events through the transactional outbox.
- Keep payroll computation pure and free of database, HTTP, clock, filesystem, and framework dependencies.
- Put shared API schemas in a versioned contracts package and generate OpenAPI. Remove `any` from public request/response boundaries incrementally.
- Use adapters for biometric devices, banks, statutory files, storage, notification providers, identity, and accounting. No tenant-specific adapter branches or customer-specific code forks.
- New tenant behavior belongs in validated, effective-dated configuration and rule-packs, not duplicated code.

### Data and money

- Every tenant-owned row requires `tenant_id`, forced RLS, tenant-safe composite foreign keys, and appropriate tenant-leading indexes.
- Money remains integer/bigint paise end to end. Rates use exact decimal arithmetic; JSON money uses integer strings. Never introduce floating-point money.
- Use UTC `timestamptz` for events and explicit tenant/location time zones for attendance business days. Date-only payroll values remain dates, not implicit UTC timestamps.
- Salary, policy, organization, roster, and statutory changes must be effective-dated. Expand bitemporal behavior where needed for historical truth and arrears.
- Locked financial runs and append-only ledgers are never edited. Corrections create linked adjustments, reversals, or arrears.
- Every mutation that can be retried needs idempotency semantics. Every payroll/disbursement transition needs concurrency protection and a persisted state machine.
- Use expand/contract migrations with backward-compatible deploys. Main integration assigns migration numbers to avoid agent conflicts.

### Security and privacy

- Implement Cognito/OIDC Authorization Code + PKCE through a secure web session/BFF pattern. Prefer secure, HttpOnly, SameSite cookies; do not persist bearer tokens in localStorage.
- Development header login must be impossible in production. Validate token issuer, audience, signature, expiry, tenant membership, user status, and current authorization on the server.
- RBAC/ABAC is deny-by-default. UI hiding is not authorization. Scope salary, bank, tax, documents, and payroll actions separately.
- Enforce maker-checker for salary/bank/rule-pack/payroll/disbursement actions. The same actor cannot request and approve.
- Mask and encrypt sensitive PII appropriately, audit sensitive reads, keep secrets out of source/logs, and avoid sensitive raw values in audit before/after payloads.
- Add secure upload limits, content validation, CSV formula-injection protection, XSS/CSRF protections as applicable, rate limits, and IDOR/cross-tenant tests for every endpoint.
- Implement DPDP notice/purpose/retention/access/correction/erasure workflows with statutory retention overrides. Obtain legal review where required.

## 4. Engineering operating rules

- Do not produce only a plan. Implement working vertical slices, integrate them, and test them.
- Use small commits after each green slice. Do not commit unrelated user changes.
- Main integration owns shared contracts, `app.module`, root configuration, migration ordering, merges, and final verification.
- Use subagents only in non-overlapping lanes. Assign the strongest reviewer to payroll correctness, tenancy, auth, and disbursement. Lightweight agents may handle documentation, fixtures, and isolated tests.
- Every subagent must return files changed, commands run, exact results, and unresolved issues. Main integration must independently rerun the relevant checks.
- Never weaken, delete, skip, or rewrite a failing test merely to make the suite green. Prove whether the code or test is wrong and fix the cause.
- Never mark a feature complete because a schema, controller stub, static page, or subagent summary exists. Complete means a working user journey with tests.
- Never fabricate laws, gazettes, portal validation, bank approval, AWS deployment, customer data, or production credentials.
- Continue with every task that can be completed locally. Ask for human input only for actual external dependencies or legal/payroll interpretation.
- Keep `docs/CONTINUATION.md` accurate after every phase: exact commit, implemented journeys, verification evidence, external blockers, and next action.

## 5. Mandatory stop-ship backlog from the source audit

Verify each item against the latest code and add a regression test before closing it. Until the financial/security items are resolved, restrict the system to controlled shadow calculation and reconciliation. Disable production approval, bank disbursement, and statutory filing by default.

1. **Make deployment fail closed.** Terraform supplies database secret names that do not match the API/worker's required `APP_DATABASE_URL`; production auth can default to development headers; and the single Docker image does not reliably contain both API and worker entrypoints. Correct environment contracts, require complete JWT/Cognito configuration outside development, build separate working images or a proven dual-entrypoint image, and add deployed smoke tests. Relevant files: `apps/api/src/config.ts`, `apps/worker/src/main.ts`, `infra/terraform/ecs.tf`, `Dockerfile`.
2. **Make blockers real financial gates.** Approval, lock, export, and bank-file generation must transactionally reject unresolved blockers, incomplete/unlocked attendance, negative net, invalid run state, and invalid entity scope. Missing attendance must never silently become zero absence and full pay. Relevant files: `apps/api/src/payroll/payroll.service.ts`, `apps/api/src/payroll/snapshot-assembler.ts`, `apps/api/src/bank/bank.service.ts`.
3. **Prevent duplicate salary obligations and payments.** Implement request-hash idempotency, explicit run supersession/void semantics, active-run uniqueness, and a per-employee/per-run payment-obligation ledger. Serialize bank-batch generation with database constraints and locking. Regenerate only returned/unpaid obligations, never employees already credited. Different live formats must not create duplicate payable obligations.
4. **Complete the actual payroll snapshot.** Remove hard-coded empty `oneTime`, `loans`, and `tds` inputs. Wire saved declarations, YTD taxable/TDS/PT values, one-time entries, loans, recurring deductions, and employer components into the same computation path used by API and worker. Prove that changing a saved declaration changes the correct payroll result.
5. **Fix statutory correctness defects before relying on the engine.** In particular, verify and regression-test the reported annual-exemption sign error in `packages/payroll-engine/src/tds.ts`; establishment-level PF/LWF minimums and their persisted liabilities; deduction-cap carry-forward behavior; senior-citizen regimes; and ESI eligibility inputs. External SME reconciliation is still required after unit tests pass.
6. **Close authorization and governance holes.** Require appropriate read roles/scopes for employee PII, CTC, salary, tax, attendance, and preview. Replace caller-supplied rule-pack approver UUIDs with authenticated second-actor approval through the real maker-checker flow, and invoke structural pack validation before publication.
7. **Make attendance locks and worker execution authoritative.** Reject locked-day mutation in SQL, require locked/complete attendance for payroll, and connect ingestion → day computation → persisted days → summary. Put real runs on the queue with atomic run+job+outbox creation, scheduled lease reclamation, asynchronous heartbeats, fencing tokens, exponential retry/dead-letter handling, and immutable hash-checked resume.
8. **Remove scaling and replay corruption.** Replace O(E²) lookups and per-row writes with indexed maps and batched/chunked persistence. A retry must verify the original frozen manifest/result hash, never update a run header from newly assembled live data while old lines remain. Bound caches, audit verification, exports, and full-run sizes explicitly.
9. **Repair effective dating and entity scoping.** Split mid-period salary revisions correctly, enforce non-overlapping versions and safe concurrent creation, prevent reused period dates from rewriting history, restrict runs to the selected legal entity/establishment, and preserve historical rule-pack resolution when tenant overrides exist.
10. **Repair bank and sensitive-data controls.** Employee creation must not self-activate bank accounts; bank approval must not violate immutable `valid_from`; enforce one active primary account with database constraints; encrypt/mask bank and statutory identifiers appropriately; never persist raw secrets in logs or audit payloads.
11. **Freeze complete historical evidence.** Store the full run manifest—period, entity, policy, rule-pack payloads/versions, engine version, inputs, and hashes—not only employee snapshots. Payslips and statutory exports must render from frozen historical data rather than mutable current master data. Audit every sensitive employee, salary, attendance, rule-pack, and payroll mutation.
12. **Make imports and CI trustworthy.** Never fall back to an arbitrary first location/statutory state, never default unknown statutory eligibility to true, and never count zero-row salary inserts as successes. Re-import must be idempotent. Repair CI so API/worker database tests have a working isolated Postgres and app-role login; add concurrency, blocker, locked-attendance, production assembly, deployment-environment, and image smoke tests.

## 6. Execution phases and hard gates

### Phase 0 — Rebaseline and stabilize the current code

1. Preserve active work and establish the feature matrix described above.
2. Bring up the Docker Postgres environment without destroying existing data; apply and verify migrations.
3. Run the full unit/integration suite, all typechecks, clean web production build, RLS verification, Playwright journeys, API/worker container builds, and Terraform fmt/validate.
4. Fix all current P0 correctness regressions, including the tenant rule-pack cache issue if still present. Cache entries must be correctly keyed and invalidated synchronously after publish/override changes; prove a new pack affects the very next payroll computation.
5. Align API contract, implementation, and UI for payroll preview, create, approve, lock, statements, payslips, and errors. Add missing endpoints or explicitly version the contract—never leave the UI calling a non-existent route.
6. Make a clean `.next` build reproducible from a fresh checkout and make Playwright start its own known API/web build rather than silently reusing stale servers.
7. Remove duplicate/stale delivery-plan sections and replace aspirational status statements with verified status.

**Gate 0:** clean checkout reproducibility; all existing and new tests green; 85+ RLS checks green; clean web build green; critical browser journeys green; no known contract mismatch; Terraform validates. If a check cannot run, record the precise external blocker rather than claiming success.

### Phase 1 — Production identity, security, and deployable application shell

1. Replace pasted-JWT and production localStorage sessions with the real Cognito hosted OIDC/PKCE flow, callback, logout, token renewal, session expiry, and unauthorized/forbidden handling.
2. Add route protection and role/scope-aware navigation while retaining server-side authorization on every API.
3. Implement tenant/user/membership administration and a secure platform-admin tenant-provisioning flow. Tenant creation must seed only approved templates and must never require direct developer SQL for client #2.
4. Add the missing production web hosting path. Either containerize Next.js alongside API/worker or use a static/CloudFront design only if all routes are proven compatible. Wire API origin, Cognito callbacks, CORS, HTTPS, secrets, and environment configuration.
5. Extend CI to include web typecheck/build, browser journeys against Postgres, migration/RLS checks, API/worker/web builds, Terraform validation, and dependency/container security checks.
6. Add remote Terraform state/locking and GitHub OIDC deployment for staging/production without long-lived AWS keys in CI.
7. Reconcile infrastructure cost documents. Keep dev/pilot lean, but define the production availability target explicitly. Enable Multi-AZ, appropriate PITR, deletion protection, and restore testing before paid production if required by that target.
8. Implement structured logs with request/tenant-safe correlation, health/readiness behavior under load, error tracking, and basic business/technical alarms.

**Gate 1:** a real user can sign in through Cognito and use the deployed web application over HTTPS; dev auth is rejected in production; tenant B cannot access tenant A through any route; a second tenant can be provisioned without a code change; CI/CD and staging are reproducible; a restore drill is documented and executed in the target environment.

### Phase 2 — Complete the payroll pilot vertical slice

Implement the full workflow, not isolated endpoints:

1. Tenant/entity/location/pay-group configuration, employee bulk import, opening balances/YTD, salary structures and revisions, statutory IDs, bank maker-checker, TDS declarations, and validation/error reports.
2. Payroll period/run state machine: input readiness → locked attendance → frozen snapshot → compute → validate → exception resolution → second-person approval → lock → artifact generation → publish → disburse/reconcile → close.
3. Block approval/lock on blockers and invalid states. Require explicit, audited acknowledgement for permitted warnings. Prevent duplicate concurrent runs for the same tenant/pay group/period unless an intentional run type allows them.
4. Move heavy full-run computation to resumable worker jobs with bounded chunks, per-tenant fairness, checkpoints, and deterministic snapshot/result hashes. Retrying or re-claiming must never duplicate money or artifacts.
5. Complete per-employee statements, line traces, variance attribution, payslip templates, deterministic PDFs, S3-compatible artifact storage, bulk release, and notification outbox/delivery status.
6. Implement and test the pilot-required payroll inputs: proration, mid-month join/exit, LOP, overtime, one-time earnings/deductions, arrears from retro salary and attendance, loans/advances and schedules, reimbursements/FBP where sold, off-cycle/adjustment runs, and full-and-final settlement.
7. Preserve historical law and engine behavior during retro recomputation. Statutory deltas must be explicit and traceable; do not recalculate old locked runs under today's rules.
8. Build bank/statutory adapters behind tenant feature flags. Real payment/filing remains disabled until the exact template and end-to-end totals pass the relevant bank/portal validation. Keep unsupported cases loud and actionable.
9. Add a parallel-run workspace: import incumbent results, compare every employee/component/total, classify differences as data/rule interpretation/bug, record resolution, and export a signed reconciliation report.
10. Add compliance calendar and filing/challan status so calculated exports become an operational compliance workflow rather than download buttons.

**Gate 2:** 200 synthetic employees complete the entire cycle through the UI and worker with no developer SQL; a full 200-person run meets the agreed runtime target; retry/resume is exactly-once in effect; every rupee is traceable; no unverified bank/statutory output can be used in production; two real parallel cycles finish with zero unexplained differences before real go-live.

### Phase 3 — Attendance, leave, and real biometric automation

1. Implement effective-dated shifts, rosters, holiday calendars, leave types/policies, eligibility, accrual, pro-rata grants, carry-forward/lapse, encashment, and append-only balances.
2. Implement leave request/cancel/approve/reject workflows with concurrency-safe balance handling, manager scopes, and paid/LOP mapping into attendance/payroll.
3. Productionize day computation for cross-midnight shifts, breaks, weekly offs, holidays, half days, missing/single punches, overtime, comp-off where sold, and tenant-specific rounding/rules.
4. Implement attendance regularization with maker-checker, period lock, and post-lock correction through arrears rather than mutation of locked facts.
5. Build the actual device ingestion gateway, starting with the pilot device protocol and a CSV/manual fallback. Use per-device credentials, source allowlists where appropriate, idempotency keys, dedupe, clock-skew handling, local-time correctness, raw-punch retention, replay protection, and ingestion monitoring.
6. Add scheduled day-compute, accrual, outbox, notification, and reconciliation jobs with retries, dead-letter handling, tenant fairness, and backpressure.
7. Add HR exception queues and manager/employee responsive-web workflows for leave and regularization.

**Gate 3:** 30 consecutive days of synthetic/device-pilot attendance reconcile to the approved manual register after regularization; duplicated/retried punches create no duplicates; cross-midnight and timezone cases pass; locked attendance cannot be silently changed; payroll from device-derived attendance matches the approved golden payroll.

### Phase 4 — Core HR, ESS, manager workflows, and operational reporting

1. Complete onboarding, confirmation, transfer, separation, checklists, document vault, letters/templates, and F&F initiation using effective-dated employee facts.
2. Deliver employee self-service for profile/permitted corrections, attendance, leave, regularization, payslips, tax declarations/proofs, documents, and notifications.
3. Deliver manager self-service for team attendance/leave/approvals with direct-report and location/entity scopes.
4. Deliver a unified action inbox and configurable approval chains without bypassing module invariants.
5. Add tenant administration for users, roles, scopes, policies, feature flags, payroll calendars, and audit review.
6. Add standard HR/payroll/attendance/statutory reports, streaming exports, audit viewer, and a safe allow-listed report builder if required by the pilot.
7. Make critical screens responsive, accessible, keyboard usable, and clear about empty/loading/error/forbidden states. Show actions only when valid for the current state and role, while keeping API enforcement authoritative.

**Gate 4:** HR, payroll operator, manager, employee, and tenant admin each complete their critical Playwright journeys using only their permitted data/actions; no employee can read another employee's salary/bank/tax/documents; no route relies on UI-only security.

### Phase 5 — Scale, reliability, go-live, and repeatable tenant onboarding

1. Build onboarding templates for entities, locations, salary structures, leave/shift policies, statutory registrations, opening YTD/balances, users/roles, and feature flags. Import must produce reconciliation counts and row-level errors.
2. Add per-tenant quotas/rate limits, fair worker scheduling, bounded exports, cursor pagination where offset becomes expensive, and tenant-safe caching with explicit invalidation.
3. Measure query plans and data growth. Add indexes, partition high-volume punches/attendance only when justified, use rollups/read replicas when reporting affects OLTP, and document each trigger in an ADR.
4. Load-test realistic journeys, not only health endpoints: employee browsing, attendance/punch bursts, leave approval, payroll preview, full worker runs, exports, and mixed tenant traffic. Include a noisy-neighbor test.
5. Chaos-test worker termination, duplicate HTTP retries, duplicate device pushes, stale jobs, DB timeouts, and deployment during a payroll run. Prove no duplicate salary, payslip, notification side effect, or disbursement.
6. Complete backup/PITR restore, RPO/RTO evidence, incident/payroll resumption/rule-pack rollback/tenant onboarding runbooks, dashboards, alerts, and support ownership.
7. Perform security review and remediation, including tenant isolation, auth/session, IDOR, file imports, injection, rate limiting, secrets, dependency/container scanning, and sensitive-data exposure.
8. Execute UAT, statutory dry runs, bank validation, training, cutover/rollback, and two consecutive paid parallel cycles with human payroll/SME sign-off.

**Gate 5:** the defined production environment meets all SLOs and security gates; the first client signs off the parallel runs and statutory reconciliation; restore and failure drills pass; a second tenant is onboarded in under one business day without engineering changes. Do not declare production go-live while bank formats, statutory formats, legal interpretations, or real-data reconciliation remain unverified.

### Phase 6 — Expand only after the pilot proves the wedge

Build additional HROne/greytHR-parity modules one validated vertical slice at a time, based on paying-customer demand: expenses, recruitment/ATS, performance, helpdesk, assets, engagement, accounting/marketplace integrations, native/offline mobile, SAML/SCIM, advanced analytics, and AI assistance.

Reuse the existing identity, tenancy, effective-dating, workflow, outbox, document, reporting, and audit primitives. AI may explain existing trace data, but must never invent payroll calculations or statutory conclusions. Keep competitor screens, text, code, and proprietary assets out of the implementation; use clean-room functional requirements.

## 7. Required verification matrix

Add tests at the lowest reliable level and critical end-to-end tests for every vertical slice.

### Payroll and statutory

- Determinism and stable hashes; exact line/total reconciliation; rounding boundaries; no float money.
- Mid-month join/exit and salary/rule changes; LOP/half-day/OT; negative net/deduction caps; arrears; F&F; loans; off-cycle corrections.
- PF/EPS/EDLI/ESI/PT/LWF/TDS boundaries, age/regime cases, state/local-body coverage, unsupported cases, and source-cited golden vectors.
- Historical recomputation uses the original rule-pack/engine versions unless an explicit new-version comparison is requested.

### API and tenancy

- Every endpoint: unauthenticated, forbidden role, insufficient scope, malformed input, idempotent retry, cross-tenant read/write/ID guessing.
- Contract tests from OpenAPI; database RLS and tenant-safe FK checks for every new table.
- Approval cannot be performed by the requester; invalid state transitions and concurrent approvals/runs are rejected.

### Browser and accessibility

- Separate critical journeys for HR, payroll maker, payroll checker, manager, employee, and tenant/platform admin.
- No silent button failures, stale servers, arbitrary sleeps as synchronization, swallowed assertion failures such as `.catch(() => {})`, or tests that only check page presence. Cover approval, lock, persistence after reload, cross-tenant denial, and actual output values.
- Responsive and keyboard/accessibility checks on the highest-use screens.

### Performance and resilience

Use the existing targets unless a stricter production SLO is agreed:

- Read endpoint p95 < 300 ms on the defined target environment and workload.
- One-employee payroll preview p95 < 2 seconds.
- Error rate < 0.1%, with unexpected 4xx also treated as defects.
- Full 200-employee persisted payroll run < 30 seconds, with deterministic hash verification.
- 300 simultaneous device/session activity causes no lost/duplicate punch and no OOM; record exact throughput and latency rather than only counting connected users.
- Worker kill/resume and request/device retries have exactly-once business effects.

Run one load scenario at a time on a documented environment. Save artifacts and update `docs/performance/LOAD-TEST-REPORT.md` with commit, hardware, pool/database configuration, data volume, workload, p50/p95/p99, errors, and bottlenecks. Do not extrapolate 50,000-employee capacity from a 300-row local test; create staged volume tests and measured scaling triggers.

## 8. Human/external inputs required before real money or filings

Continue all independent engineering while these are pending. Request them clearly when needed:

- Pilot employee master, salary structures, policies, opening YTD/balances, and 2–3 months of incumbent payroll/payslips/challans.
- Payroll SME/counsel decisions for every open item in `docs/ALGORITHMS.md` and the states/local bodies used by the client.
- Exact biometric device model/protocol/credentials and a test device.
- Official bank templates and test validation/relationship contact; EPFO/ESIC/state/TDS templates, utilities, and portal validation access.
- AWS credentials/OIDC permission, domain/DNS/ACM, notification-provider credentials, and production support contacts.

Never put real credentials or employee PII in source control, prompts, fixtures, screenshots, logs, or test reports. Use synthetic data for automated tests.

## 9. Required final artifacts and reporting

Continuously maintain:

- Working code, migrations, adapters, UI, worker jobs, CI/CD, Terraform, and automated tests.
- `docs/FEATURE-MATRIX.md` with evidence for every claimed capability.
- Updated architecture/API/event contracts and ADRs for material changes.
- Updated `docs/DELIVERY-PLAN.md`, `docs/CONTINUATION.md`, deployment/restore/incident/payroll runbooks, compliance validation record, load report, and parallel-run reconciliation report.

After every work cycle, report only:

1. Exact commit/branch and files changed.
2. User journeys completed.
3. Commands run and exact pass/fail counts.
4. Performance/reliability evidence where relevant.
5. Remaining product, security, compliance, and external blockers.
6. The next executable action.

Do not say “feature-complete,” “better than HROne/greytHR,” “production-ready,” or “scales to 50,000” unless the corresponding hard gate and measured evidence above actually pass.

## 10. Start now

Begin with Phase 0 immediately. Inspect and preserve the current work, establish the evidence matrix, run the baseline checks, fix the highest-priority correctness/contract/build failures, and continue through the phases without waiting for another prompt. Do not begin recruitment, performance, engagement, or AI work before the payroll/attendance pilot gates are green.
