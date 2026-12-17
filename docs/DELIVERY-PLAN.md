# Delivery plan — 5 phases

Status as of **17 Dec 2026**. Scope: a multi-tenant Indian HRMS whose salary engine is correct to
the paisa from day one, shipping first to one ~200-employee client and then to more tenants without
a rewrite. Full architecture and rationale: [ARCHITECTURE.md](../ARCHITECTURE.md). Statutory audit
trail: [ALGORITHMS.md](ALGORITHMS.md).

Each phase ends with a hard **exit gate**. Nothing moves to the next phase until the gate passes.

---

## Phase 1 — Salary engine + statutory rule-packs ✅ (core done)

**Goal:** compute one employee's and one run's payroll deterministically from a frozen input, with
every statutory rule traceable to a cited primary source.

**Delivered**

- `packages/money` — bigint paise, string/Decimal rates, named rounding modes, Indian digit grouping.
- `packages/payroll-engine` — pure `computeEmployeePayroll(input) → PayrollResult` and
  `computePayrollRun`; no clock, no I/O; deterministic `inputHash`/`outputHash`; 14-step pipeline;
  formula DAG; effective-dated rule-packs with `resolveRulePackSegments()` (splits a month at
  mid-month law changes, e.g. PF ceiling ₹25,000 from 17 Sep 2026).
- Engines: PF (EPF/EPS/EDLI/admin, statutory ceiling, VPF), ESI (0.75/3.25 %, round-up, coverage
  flag), PT (36 states/UTs: 20 live, 2 zero, 14 never-levied; 6 deliberately unencoded), LWF
  (16 charging states, 20 zero states; Kerala unencoded), wages (Code on Wages 50 % add-back),
  TDS (old/new regime, ITA 2025 from FY 2026-27, 87A marginal relief), gratuity, bonus, arrears.
- `packages/attendance-sheet` — biometric punches → day sheet → `AttendanceSummary` (the interim
  bridge into the engine until Phase 4).
- 70 automated tests (43 engine/money/attendance + 27 state PT/LWF vectors with boundary cases).
- [ALGORITHMS.md](ALGORITHMS.md) — verified rules, citations, confidence, open SME flags.
- `STATE-RULES-RESEARCH-2026-12-17.md` — primary-source research for every state.

**Remaining in Phase 1**

- Load the client's real salary structures + last 2–3 months of actual payroll into golden
  scenarios and reconcile to the rupee against the incumbent (greytHR/HROne).
- SME sign-off on the flagged items in ALGORITHMS.md (WB 1607-F.T. gazette, Kerala LWF deduction
  month, Odisha LWF split, Punjab PT threshold, MP exemption notification, gratuity tax base).
- Encode any of the 7 unencoded states if the client has employees there (currently fail loudly).

**Exit gate:** golden scenarios reproduce the incumbent's last 2 months to ₹0 for every employee
(within the client's states), output hash stable across runs. **Approx. 1–2 weeks** (mostly the
client's payroll data + SME time).

---

## Phase 2 — Data layer, tenancy, and API (in progress)

**Goal:** a deployable multi-tenant backend that stores employees, structures, rule-packs, and
immutable payroll runs, with tenant isolation enforced by Postgres, not by application discipline.

**Delivered so far**

- `db/migrations/0001…0004` — tenants, users, memberships, settings, maker-checker, idempotency,
  hash-chained audit log, outbox, jobs, org + employees + bitemporal salary versions, biometric
  devices + punches + attendance days + leave ledger, rule-packs, payroll periods/runs/steps/
  frozen input snapshots/append-only lines/statements/TDS ledger.
- RLS pattern on every tenant table: `ENABLE` + `FORCE ROW LEVEL SECURITY`, deny-by-default
  `app_current_tenant()` predicate, composite tenant-safe FKs, append-only triggers, every index
  leading with `tenant_id`, `hrms_app` role with no BYPASSRLS and no write rights on append-only
  tables or tenants.
- `db/scripts/migrate.mjs` (forward-only, checksum-guarded), `db/scripts/verify-rls.mjs`
  (structural + live two-tenant isolation proof, rolled back atomically).
- `db/docker-compose.yml` (Postgres 17 + app role bootstrap) and `db/scripts/dev-bootstrap.ps1`
  (engine → compose → migrate → verify in one shot).
- ✅ **Applied and verified against live Postgres 17.12 in Docker** — 8 migrations applied,
  **81 RLS checks, 0 failures** (all 35 tenant tables force-RLS'd; cross-tenant INSERT/UPDATE/DELETE,
  cross-tenant FK, append-only enforcement, audit hash chain, privilege boundaries and the
  worker's one-job-at-a-time cross-tenant claim all verified).
- ✅ **API slice (`apps/api`, NestJS)** — tenant guard (dev headers now, JWT-ready), every query
  through a transaction with `set_config('app.tenant_id', …, true)`, rule-pack merge (platform law +
  tenant overrides), snapshot assembly from employee/salary/attendance rows, payroll preview and
  immutable persisted runs (frozen inputs, money lines, statements, audit trail), maker-checker
  approval with role checks. Covered by a **live end-to-end integration test** (provision two
  tenants → seed → run payroll over HTTP → money persisted → other tenant gets 404 → self-approval
  rejected). Total suite: **3,017 tests green**, typecheck clean.

**Delivered since (API complete)**

- **Every endpoint in the frozen contract** (`docs/architecture/API-CONTRACT.md`): reference data,
  employees + salary versions (ChangeSet semantics), TDS declarations, attendance (sheet, manual
  days, CSV import, punches, lock), payroll (preview, runs, approve, lock, statements), payslips
  (HTML / text / JSON), six statutory exports (ECR, ESI, PT, LWF, 24Q, employee register), bank
  files with the disbursement state machine, notifications, audit log with chain verification,
  rule-pack publish, and bulk import (greytHR / Keka / Excel).
- **Worker** (`apps/worker`): leased, resumable payroll jobs claimed across tenants through a
  single `SECURITY DEFINER` function; heartbeat every 60s; idempotent writes so a re-claimed job
  never doubles money.
- **Shared persistence** (`packages/payroll-runner`): one implementation of "how a run is written",
  used by both the API and the worker.
- **Auth**: Cognito JWT verification wired into the tenant guard (dev headers for local work).
- **Global error mapping**: validation ? 400, unencoded law ? 422, real failures ? 500 without
  internals.
- **Container build** (`Dockerfile`): multi-stage, app-selectable (`--build-arg APP=api|worker`),
  non-root runtime, verified with a real `docker build`.

**Verified**: 3,105 tests green ? typecheck clean ? **85 RLS checks across 39 tenant tables** ?
the whole month end proven over real HTTP (entity ? location ? employee ? salary version ?
attendance ? payroll run ? statements) and through the worker.

**Remaining**

- Finish the web modules (employees, attendance, setup) and run `next build` over the whole app.
- AWS `ap-south-1`: apply the Terraform (`infra/terraform/`, minimum-cost pilot shape per
  ADR-013), DNS + ACM, first deploy, CI on GitHub Actions.
- The parallel run against the client's real payroll ? the gate that decides the numbers are right.
- Statutory file formats must be validated against the live EPFO/ESIC/state portals before they are
  used for a real filing (the export builders are tested against our own expectations, and the
  reports say so).

**Exit gate:** golden scenarios reproduce the incumbent's last 2 months to ₹0 for every employee
(within the client's states), output hash stable across runs. **Approx. 1–2 weeks** (mostly the
client's payroll data + SME time).

---

## Phase 2 — Data layer, tenancy, and API (in progress)

**Goal:** a deployable multi-tenant backend that stores employees, structures, rule-packs, and
immutable payroll runs, with tenant isolation enforced by Postgres, not by application discipline.

**Delivered so far**

- `db/migrations/0001…0004` — tenants, users, memberships, settings, maker-checker, idempotency,
  hash-chained audit log, outbox, jobs, org + employees + bitemporal salary versions, biometric
  devices + punches + attendance days + leave ledger, rule-packs, payroll periods/runs/steps/
  frozen input snapshots/append-only lines/statements/TDS ledger.
- RLS pattern on every tenant table: `ENABLE` + `FORCE ROW LEVEL SECURITY`, deny-by-default
  `app_current_tenant()` predicate, composite tenant-safe FKs, append-only triggers, every index
  leading with `tenant_id`, `hrms_app` role with no BYPASSRLS and no write rights on append-only
  tables or tenants.
- `db/scripts/migrate.mjs` (forward-only, checksum-guarded), `db/scripts/verify-rls.mjs`
  (structural + live two-tenant isolation proof, rolled back atomically).
- `db/docker-compose.yml` (Postgres 17 + app role bootstrap) and `db/scripts/dev-bootstrap.ps1`
  (engine → compose → migrate → verify in one shot).
- ✅ **Applied and verified against live Postgres 17.12 in Docker** — 8 migrations applied,
  **81 RLS checks, 0 failures** (all 35 tenant tables force-RLS'd; cross-tenant INSERT/UPDATE/DELETE,
  cross-tenant FK, append-only enforcement, audit hash chain, privilege boundaries and the
  worker's one-job-at-a-time cross-tenant claim all verified).
- ✅ **API slice (`apps/api`, NestJS)** — tenant guard (dev headers now, JWT-ready), every query
  through a transaction with `set_config('app.tenant_id', …, true)`, rule-pack merge (platform law +
  tenant overrides), snapshot assembly from employee/salary/attendance rows, payroll preview and
  immutable persisted runs (frozen inputs, money lines, statements, audit trail), maker-checker
  approval with role checks. Covered by a **live end-to-end integration test** (provision two
  tenants → seed → run payroll over HTTP → money persisted → other tenant gets 404 → self-approval
  rejected). Total suite: **3,017 tests green**, typecheck clean.

**Remaining**

- Worker process: job claiming through `claim_next_job()` (migration 0008 — the only cross-tenant
  door, leasing one job at a time), payroll-run orchestration on the `jobs` queue with
  `payroll_run_steps` resume, the outbox relay, payslip PDF and statutory exports.
- OIDC auth (Cognito JWT) replacing dev headers; employee/salary write APIs and the ChangeSet flow.
- Bank files + disbursement saga; audit log viewer.
- AWS `ap-south-1` environment: Terraform under `infra/terraform/` (VPC, RDS, ECS, ALB/WAF,
  S3/KMS, Cognito, PgBouncer), CI running `npm test` + `typecheck` + the RLS suite.
- AWS `ap-south-1` environment (Terraform): ECS Fargate or single EC2 for API/worker, RDS Postgres 17
  single-AZ + PITR, S3 + CloudFront, ALB + WAF, Cognito, Secrets Manager; CI (GitHub Actions) running
  `npm test` + `typecheck` + RLS verification; staging + prod.
- Seed the pilot tenant.

**Exit gate:** API deployed in `ap-south-1`; CI green including RLS suite; a payroll run for 200
seeded employees completes end-to-end via API in < 30 s with snapshot hash matching a local
recompute; audit log chain verifies; restore-from-PITR drill passes. **Approx. 3–4 weeks.**

---

## Phase 3 — Web application

**Goal:** everything a 200-person payroll team actually touches daily, fast, on desktop and mobile
browser.

**Deliver**

- Next.js app (`apps/web`): login, dashboard, employee master + onboarding/separation, salary
  structure builder and CTC revisions (ChangeSet), payroll run wizard (validate → compute →
  variance report vs last month → approve → lock, maker-checker on approve), payslip viewer +
  bulk download, bank file download + upload reconciliation, statutory reports (PF ECR, ESI, PT,
  LWF, TDS), attendance import/review screens, audit trail viewer, tenant admin.
- Variance/explain UI: click any line on a payslip to see the rule, rule-pack version, formula and
  inputs that produced it (the engine's trace tree made visible).
- Statutory-ID vault (UAN/PAN/Aadhaar/ESIC) encrypted at the application layer with envelope keys
  in KMS; access audited; DPDP consent/notice fields.

**Exit gate:** UAT script signed off by the client's payroll lead; Lighthouse performance ≥ 90 on
core screens; zero critical/high findings in an internal security review. **Approx. 3–4 weeks.**

---

## Phase 4 — Attendance & biometric integration

**Goal:** replace manual attendance data with automated biometric-driven attendance feeding the
engine.

**Deliver**

- ZKTeco ADMS/PUSH device gateway (or CSV/pull adapter for the client's existing device model),
  idempotent punch ingestion, clock-skew and duplicate guards.
- Shifts (incl. cross-midnight), rosters, holidays, leave policies + append-only ledger, accrual
  jobs, request/approval flows.
- `computeAttendanceDay` productionised: day summaries, regularization with maker-checker, lock
  before payroll, LOP/OT into `AttendanceSummary` → engine.
- Overtime run (Code on Wages s.14 rates), weekly-off/holiday pay rules, attendance register
  exports, exception reports (missed punches, single-punch days).

**Exit gate:** 30 consecutive days where biometric-derived attendance matches the manual register
after approved regularizations; payroll computed from biometric attendance equals the Phase 1
golden output on the same data. **Approx. 3–4 weeks** (device access is the schedule risk).

---

## Phase 5 — Parallel run, go-live, and multi-tenant onboarding

**Goal:** zero-diff cutover for client #1 and a repeatable onboarding playbook for clients #2..N.

**Deliver**

- Three months (or two full payroll cycles + one statutory remittance cycle) run in parallel with
  the incumbent for all ~200 employees; every diff classified as bug / rule interpretation / data
  issue and resolved; signed reconciliation report.
- Statutory filing dry runs: PF ECR, ESI, PT, LWF, TDS 24Q; challans verified against the engine's
  totals.
- Cutover runbook (freeze, final import, lock, bank file, payslip release), rollback plan,
  on-call/alerting (Grafana Cloud/Sentry free tiers), backup/restore drill.
- Training + help docs; go-live checklist signed.
- Onboarding kit for the next tenant: `provision_tenant`, rule-pack seeding, salary template
  importer, state expansion (encode remaining states before selling into them), cost/scale review.

**Exit gate:** two consecutive months paid from the new system with zero employee escalations from
calculation errors; all statutory remittances reconciled; the next tenant can be provisioned in
< 1 day. **Approx. 3–4 weeks.**

---

## Timeline summary

| Phase | Content | Estimate | Status |
|---|---|---|---|
| **1** | Salary engine + verified rules (all states) | 1–2 wks remaining | Core done; 70 tests green |
| **2** | DB/RLS + API + AWS ap-south-1 deploy | 3–4 wks | **Schema live + RLS verified (71 checks)**; API next |
| **3** | Next.js web app | 3–4 wks | Not started |
| **4** | Biometric attendance | 3–4 wks | Punches→sheet bridge exists |
| **5** | Parallel run, go-live, tenant #2+ | 3–4 wks | Not started |
| | **Total to client #1 live** | **≈ 14–18 weeks** | |

Phase 2 and 3 can partially overlap once the API contract is frozen; Phase 4 device work can start
in parallel from week 3 of Phase 2 if device model and credentials are available. Cost to run
v1 stays in the ₹6–18k/month band in ARCHITECTURE.md §14 (lean pre-revenue variant → Fargate/RDS
production shape once client #1 signs).

## Non-negotiables carried through every phase

1. Money never touches a float; `bigint` paise + Decimal rates; named rounding.
2. Engine stays pure and deterministic — all new rules arrive as effective-dated rule-pack data
   with their own test vectors.
3. RLS + `FORCE ROW LEVEL SECURITY` + cross-tenant CI suite stay release blockers.
4. Append-only money/audit tables; corrections are reversals, never in-place edits.
5. Every statutory claim cites a primary source; unverified law fails loudly, never guesses.
