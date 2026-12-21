# Delivery plan — 5 phases

Status as of **18 Dec 2026**. Scope: a multi-tenant Indian HRMS whose salary engine is correct to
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
  (17 charging states, 19 zero states; the Kerala Shops & CE fund is not modelled), wages (Code on Wages 50 % add-back),
  TDS (old/new regime, ITA 2025 from FY 2026-27, 87A marginal relief), gratuity, bonus, arrears.
- `packages/attendance-sheet` — biometric punches → day sheet → `AttendanceSummary` (the interim
  bridge into the engine until Phase 4).
- 2,979 automated tests (the engine, the money package, the attendance sheet, and 28 state PT/LWF vectors with boundary cases).
- [ALGORITHMS.md](ALGORITHMS.md) — verified rules, citations, confidence, open SME flags.
- `STATE-RULES-RESEARCH-2026-12-17.md` — primary-source research for every state.

**Remaining in Phase 1**

- Load the client's real salary structures + last 2–3 months of actual payroll into golden
  scenarios and reconcile to the rupee against the incumbent (greytHR/HROne).
- SME sign-off on the flagged items in ALGORITHMS.md (WB 1607-F.T. gazette, Kerala LWF deduction
  month, Odisha LWF split, Punjab PT threshold, MP exemption notification, gratuity tax base).
- Encode any of the 6 unencoded states if the client has employees there (currently fail loudly).

**Exit gate:** golden scenarios reproduce the incumbent's last 2 months to ₹0 for every employee
(within the client's states), output hash stable across runs. **The gate is the client's data and the SME's time**, not engineering effort: the
engine and the harness are ready to run the moment those two arrive.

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
- ✅ **Applied and verified against live Postgres 17.12 in Docker** — 22 migrations applied,
  **99 RLS checks, 0 failures** (all 42 tenant tables force-RLS'd; cross-tenant INSERT/UPDATE/DELETE,
  cross-tenant FK, append-only enforcement, audit hash chain, privilege boundaries and the
  worker's one-job-at-a-time cross-tenant claim all verified).
- ✅ **API slice (`apps/api`, NestJS)** — tenant guard (dev headers now, JWT-ready), every query
  through a transaction with `set_config('app.tenant_id', …, true)`, rule-pack merge (platform law +
  tenant overrides), snapshot assembly from employee/salary/attendance rows, payroll preview and
  immutable persisted runs (frozen inputs, money lines, statements, audit trail), maker-checker
  approval with role checks. Covered by a **live end-to-end integration test** (provision two
  tenants → seed → run payroll over HTTP → money persisted → other tenant gets 404 → self-approval
  rejected). Total suite: **3,164 tests green**, typecheck clean.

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
(within the client's states), output hash stable across runs. **The gate is the client's data and the SME's time**, not engineering effort: the
engine and the harness are ready to run the moment those two arrive.

---

---

## Phase 3 - Attendance, leave, and real biometric automation (the bridge and the leave are built; the device itself is not)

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
golden output on the same data. **The gate is device access** - the model and its credentials - not engineering effort.

---

## Phase 4 - Core HR, ESS, manager workflows, and operational reporting (the screens are built; the manager workflows are not)

**Goal:** everything a 200-person payroll team actually touches daily, fast, on desktop and mobile
browser - one screen per task, with the state of the data visible before anyone acts on it.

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
core screens; zero critical/high findings in an internal security review. **The gate is the device model and its access credentials.**

---

## Phase 5 - Parallel run, go-live, and multi-tenant onboarding (the reconciliation workspace is built and rehearsed; the client's own file is the gate)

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
< 1 day. **The gate is the device model and its access credentials.**

---

## Timeline summary

| Phase | Content | Status |
|---|---|---|
| **1** | Salary engine + verified rules (all states) | **Core done** — the engine tests are part of the suite (an old revision said 2,984; the whole suite measured 677 tests on 21 Dec 2026); 6 states deliberately unencoded, loudly |
| **2** | DB/RLS + API + the AWS shape | **Deployed 19 Dec 2026** — measured 21 Dec 2026: 50 migration files (50 applied locally), 123 RLS checks, 677 tests, 26 browser journeys (the last recorded run: 26/26 on 20 Dec). Re-run the commands in FEATURE-MATRIX §5 for the current counts |
| **3** | Attendance, leave and real biometric automation | **The bridge exists** (punches → day sheet → payroll; the weekly off comes from the roster; a cross-midnight punch belongs to the day the shift started; regularization is maker-checked and a locked day cannot be changed). The device itself waits on the model and credentials |
| **4** | Core HR, ESS, manager workflows and reporting | **The screens are built** - employee master, salary, leave, payroll run with the variance report, payslips, devices, compliance, reconciliation, the pre-flight report, the audit trail and the employee self-service. **The manager workflows are built too**: a reporting line, the team view, and one inbox of everything awaiting the manager, with the scope enforced in the service. Tenant administration (users, roles, feature flags, calendars) is built too. Recruitment, performance and assets are deliberately out of scope |
| **5** | Parallel run, go-live, tenant #2+ | **The comparison workspace is built and rehearsed twice** (import the incumbent, classify every difference, sign the report); **the onboarding kit is built** (a tenant template applied to a new tenant, with reconciliation counts and row-level errors, and the bank payment flag off); the drills, the security review and the deploy runbook are done; the hot paths are measured and the growth triggers are written down (ADR-017). **The client's own file and the portal/bank validation are human inputs** |

**What is left is mostly not engineering:** AWS credentials and a domain, the client's employee master
and two or three months of incumbent payroll, a payroll SME for the flagged rules, a biometric
device, and the bank and portal templates. The engineering that remains is listed with its next
action in [FEATURE-MATRIX.md](FEATURE-MATRIX.md).

Phase 2 and 3 can partially overlap once the API contract is frozen, and the Phase 4 device work can
start in parallel as soon as the device model and credentials are available - neither waits on the
other. What no phase can start without is listed as an external input, not as a schedule. Cost to run
v1 stays in the ₹6–18k/month band in ARCHITECTURE.md §14 (lean pre-revenue variant → Fargate/RDS
production shape once client #1 signs).

## Non-negotiables carried through every phase

1. Money never touches a float; `bigint` paise + Decimal rates; named rounding.
2. Engine stays pure and deterministic — all new rules arrive as effective-dated rule-pack data
   with their own test vectors.
3. RLS + `FORCE ROW LEVEL SECURITY` + cross-tenant CI suite stay release blockers.
4. Append-only money/audit tables; corrections are reversals, never in-place edits.
5. Every statutory claim cites a primary source; unverified law fails loudly, never guesses.
