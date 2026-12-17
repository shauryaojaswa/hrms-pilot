# Indian HRMS — Final Architecture

**Status:** Decided · **Scope:** Multi-tenant SaaS HRMS (Core HR · Attendance · Leave · Payroll · Statutory Compliance · ESS)
**Launch target:** 1 client, ~200 employees → many clients on the same platform
**Host:** AWS ap-south-1 (Mumbai) · DPDP-compliant data residency
**Source analysis:** *The Architect's Playbook: Building a Superior Indian HRMS by Re-engineering Incumbent Weaknesses into Architectural Strengths* (20 pages)

---

## Table of contents

1. [Executive summary — the one-page decision](#1-executive-summary--the-one-page-decision)
2. [What we build in v1, what we deliberately skip](#2-what-we-build-in-v1-what-we-deliberately-skip)
3. [Architecture decisions (ADR-01 → ADR-16)](#3-architecture-decisions)
4. [System view and runtime flows](#4-system-view-and-runtime-flows)
5. [Tenancy model](#5-tenancy-model)
6. [Repository and module layout](#6-repository-and-module-layout)
7. [Data model](#7-data-model)
8. [Module specifications](#8-module-specifications)
9. [Payroll engine — the crown jewel](#9-payroll-engine--the-crown-jewel)
10. [Mobile offline-first sync](#10-mobile-offline-first-sync)
11. [Integrations](#11-integrations)
12. [Security, privacy and DPDP](#12-security-privacy-and-dpdp)
13. [Observability and operations](#13-observability-and-operations)
14. [Infrastructure and cost](#14-infrastructure-and-cost)
15. [Capacity math and scaling path](#15-capacity-math-and-scaling-path)
16. ["Never make mistakes" — the correctness machine](#16-never-make-mistakes--the-correctness-machine)
17. [24-week implementation roadmap](#17-24-week-implementation-roadmap)
18. [Top risks and mitigations](#18-top-risks-and-mitigations)
19. [Deviations from the playbook (and why)](#19-deviations-from-the-playbook-and-why)
20. [Next steps](#20-next-steps)

---

## 1. Executive summary — the one-page decision

Build a **modular monolith** in TypeScript (NestJS) backed by a **single PostgreSQL database with Row-Level Security multi-tenancy**, a **separate worker tier** for attendance computation, payroll runs, PDFs and notifications, and **S3** for documents. The payroll engine is a **pure, dependency-free library**: deterministic, versioned, explainable to the paisa, driven by **statutory rule-packs stored as data** (not code). Money is **bigint paise** — never floats. All HR facts are **effective-dated** (bitemporal-lite) so retroactive revisions produce arrears automatically. Attendance and leave feed payroll through a **locked, immutable input snapshot**.

### The five non-negotiables (cheap now, impossible to retrofit later)

| # | Decision | Why it cannot wait |
|---|----------|--------------------|
| 1 | `tenant_id` + Postgres RLS on **every** table from the first migration | Retrofitting tenancy into payroll ledgers after client #1 is a rewrite. It also costs nothing at 200 users. |
| 2 | All money as `bigint` paise; all rates as `numeric`; explicit rounding policy per rule | Float errors in payroll = lawsuits. This is a day-one type, not a refactor. |
| 3 | Effective-dated records (`valid_from/valid_to`, `recorded_at/recorded_until`) on all HR facts | Arrears, "as-of" reporting and audit are impossible to bolt on once salary history is overwritten. |
| 4 | Append-only ledgers (leave, payroll lines); runs become immutable when locked | Correctness provenance. Corrections are new rows, never UPDATEs. |
| 5 | Deterministic payroll engine + trace tree per rupee + golden dataset in CI | "Zero mistakes" is a property you prove on every commit, not a promise. |

### What the playbook prescribes vs. what I decided for 200 → 50,000 employees

The playbook is written for greytHR-scale (3.5M employees). At 200 employees, adopting Temporal + ClickHouse + OpenSearch + Kafka + Redis on day one means an ops team we don't have and a payroll run that finishes in **4 seconds**. I keep every *pattern* from the playbook (durable execution, CQRS, event outbox) but implement them with **Postgres-native machinery first**, with written triggers to graduate to the heavy tools. See [§19](#19-deviations-from-the-playbook-and-why).

---

## 2. What we build in v1, what we deliberately skip

### v1 (must ship — the 200-employee client runs payroll on this)

- **Core HR:** employee master (effective-dated), org (legal entity, location, department, designation, grade, cost centre, manager), onboarding checklist, document vault, separation + exit checklist.
- **Attendance:** punch ingestion from biometric devices + web check-in + bulk import, shifts/rosters, holiday calendars, day-computation worker, overtime, regularization workflow, attendance register.
- **Leave:** configurable leave types, accrual/grant/carry-forward, double-entry leave ledger, leave requests with multi-level approval, LOP mapping.
- **Payroll:** salary structures & component formula DAG, attendance-linked pay computation, LOP deduction, overtime pay, arrears (retro revisions & retro attendance), full & final settlement, advances/loans with repayment schedules, reimbursements.
- **Statutory:** EPF, ESI, PT (multi-state), LWF, gratuity provision, statutory bonus, TDS on salary (old + new regime, HRA/LTA exemptions, 80C/80D declarations, marginal relief), ECR/challan exports, Form 16.
- **Money movement:** bank file generation (per-bank bulk formats), disbursement reconciliation, payslip PDFs.
- **Workflow:** unified action inbox, configurable approval chains, maker-checker for money-affecting changes, notifications (email/WhatsApp/in-app).
- **Reporting:** in-app report builder + standard reports + CSV/XLSX/PDF export.
- **Platform:** audit trail, RBAC+ABAC, tenant admin, feature flags, observability, backups/restore.

### Explicitly deferred (with triggers)

| Deferred | When we build it |
|----------|------------------|
| Native mobile app (offline-first) | v1.1. Field workforce is the second client segment. Schema/API designed for it now (§10). |
| Recruitment (ATS), Performance (PMS), Helpdesk, Engagement, Asset mgmt | v1.2+. The playbook's #4 risk is scope creep. Payroll perfection first. |
| ClickHouse analytics, OpenSearch, Temporal, Redis, Kafka | Explicit triggers in [§15](#15-capacity-math-and-scaling-path). |
| SAML SSO + SCIM | When an enterprise prospect demands it (Cognito already supports SAML federation). |
| Face-match attendance, liveness, Play Integrity | When blue-collar/selfie attendance is sold. |
| DB-per-tenant enterprise tier | When a client demands physical isolation. |
| AI assistant ("explain this rupee" chat) | The explainability *data* exists from day one; the chat UI is trivial later. |

### Better-than-incumbents table (the "do it better" contract)

| Incumbent weakness (from playbook) | Our architectural answer | Acceptance criterion |
|------------------------------------|--------------------------|----------------------|
| Payroll is a black box; HR re-verifies in Excel | Every payslip line links to its rule, inputs, versions; "explain this rupee" API | HR verifies 0 lines in Excel; any rupee clickable in UI |
| "Export to Excel and do it there" | In-app report builder over the live DB; scheduled reports | All statutory + management reports render in-app |
| Slow, online-only mobile | Offline-first sync protocol (§10); instant local writes | Punch + leave work with zero connectivity; no lost punches |
| Statutory panic (hardcoded law) | Rule-packs as versioned data with `effective_from` | A PF ceiling change ships as a data publish, not a code release |
| Weeks-long, vendor-dependent implementation | Self-service tenant provisioning + importers + config templates | New client live in < 3 days with importer + template |
| APIs are an afterthought | OpenAPI-first, idempotent mutations, webhooks from day one | A third party can run payroll-read integrations without our help |

> **Legal note (playbook risk #9):** follow clean-room design. One person writes functional specs from *behavior* only; implementation is done from those specs with no competitor code/UI/assets in view. Do not copy greytHR/HROne/Keka screens, text, or code.

---

## 3. Architecture decisions

Each ADR: **Decision** · rationale · what it replaces from the playbook · upgrade trigger.

### ADR-01 — Modular monolith, not microservices
**Decision:** One NestJS API process + one worker process, organized as hard-bounded modules with their own tables, services and events. Modules talk through interfaces and an in-process event bus + transactional outbox — never through each other's tables.
**Why:** 200 employees produce trivial load. Distributed transactions and service coordination are pure cost now. The module boundaries are drawn so any module can be extracted later without redesign.
**Upgrade trigger:** a module needs independent scaling or its team deploys independently — realistically payroll-compute at multi-tenant scale.

### ADR-02 — PostgreSQL + RLS shared-schema multi-tenancy
**Decision:** One Postgres (17) database, every table carries `tenant_id`, RLS enforced at the database, connection pooling via PgBouncer in **transaction** mode. DB-per-tenant is a paid enterprise tier later.
**Why:** RLS is the safety net that turns a developer oversight into a non-event instead of a breach. Single migration path, cheapest ops. (Playbook p.6–8 says the same — this is a straight adoption.)
**Upgrade trigger:** a tenant with contractual isolation requirements (DB-per-tenant) or a single tenant > 20k employees (shard by tenant).

### ADR-03 — Money is `bigint` paise, rates are `numeric`, rounding is explicit
**Decision:** Every monetary column is `bigint` and named `*_paise`. Rates/percentages are `numeric(12,6)`. Rounding mode is part of every rule (`HALF_UP` to rupee for statutory, `HALF_UP` to paise for components). A shared `packages/money` library makes it impossible to write a float into a money path (lint rule + type check).
**Why:** Float math is the classic payroll-catastrophe (playbook risk #6). Zero tolerance for "off by a paisa" in parallel runs.

### ADR-04 — Effective-dated (bitemporal-lite) HR facts
**Decision:** Core HR facts (salary, designation, department, manager, location, shift, grade) are stored as versions with `valid_from`, `valid_to` (world timeline) and `recorded_at`, `recorded_until` (system-knowledge timeline). Corrections insert a new row and close the previous one; nothing is ever updated in place.
**Why:** Backdated raise = automatic arrears (§9.8). "What did we *believe* salary was on Feb 28?" answerable for audits. This is the single biggest correctness lever over incumbents.
**Note:** We implement the four-column pattern rather than PG18 native temporal tables — portable, well-understood, and works on managed Postgres today.

### ADR-05 — Append-only ledgers and immutable locked runs
**Decision:** `leave_ledger`, `payroll_lines`, `tds_ledger`, `audit_log` are insert-only (enforced by trigger). A `LOCKED`/`CLOSED` payroll run cannot change; corrections create a new run referencing it.
**Why:** Provenance and auditability; disputes resolve by reading history, not by archaeology.

### ADR-06 — Payroll engine as a pure library, rule-packs as versioned data
**Decision:** `packages/payroll-engine` has zero I/O: `compute(inputSnapshot, rulePacks, engineVersion) → { lines, trace }`. Statutory rules (PF/ESI/PT/LWF/TDS slabs, ceilings, rounding, effective dates) live in a `rule_packs` table as JSON with `effective_from`/`effective_to` and are versioned and published through an approval workflow. The engine version is stamped into every run.
**Why:** Same inputs must always produce the same output (determinism), and a legislative change must never require a code release (playbook risk #2). A pure library is also trivially testable against the golden dataset.

### ADR-07 — Durable execution: Postgres job queue + persisted state machine (Temporal deferred)
**Decision:** A `jobs` table (lease-based, `FOR UPDATE SKIP LOCKED`, retries, dead-letter) drives the worker tier. Payroll runs are explicit persisted state machines with per-step checkpoints (`payroll_run_steps`), so a crashed worker resumes from the last completed step. Domain steps are pure functions; the orchestrator is a thin runner.
**Why:** At 200 employees a payroll run is 200 × ~15 line computations — seconds of work. Temporal is a cluster to operate, debug and pay for. We keep the *properties* (resumable, idempotent, auditable) with Postgres machinery we already run.
**Upgrade trigger:** runs exceeding ~15 minutes of wall time, workflows with long timers/sagas across services, or > 50 concurrent workflows. Because steps are orchestrator-agnostic, moving to Temporal is a runner swap, not a rewrite.

### ADR-08 — Events via transactional outbox (SQS/Kafka deferred)
**Decision:** Domain events written to `outbox` in the same transaction as the state change; a dispatcher delivers them to in-process subscribers and external webhooks. No dual-writes.
**Why:** Correctness of the event stream without operating a broker. (Same pattern the playbook prescribes; the broker is deferred.)
**Upgrade trigger:** event throughput beyond what one Postgres can drain (~1–2k/s) or multiple independent consumers with their own SLAs → SQS first, Kafka/Redpanda if streaming analytics arrives.

### ADR-09 — Analytics in Postgres (ClickHouse deferred)
**Decision:** Reporting reads the OLTP database via read-optimized views and a nightly rollup schema (`reporting_*` tables). Report builder issues parameterized, allow-listed queries. CSV/XLSX exports stream from the same path.
**Why:** 200–2,000 employees is nothing for Postgres; a second analytic store doubles ops and data freshness problems. (Playbook's CQRS instinct is right — we implement it as "rollup tables + later a replica".)
**Upgrade trigger:** heavy dashboards slowing OLTP (p95 write latency), or > 10 clients with multi-year history → read replica first, ClickHouse via CDC when rollups stop being enough.

### ADR-10 — Search: Postgres FTS + `pg_trgm` (OpenSearch deferred)
**Decision:** Employee/document search over Postgres full-text and trigram indexes.
**Upgrade trigger:** fuzzy search across millions of documents → OpenSearch.

### ADR-11 — Locks and caching: Postgres advisory locks + in-process cache (Redis deferred)
**Decision:** Payroll run exclusivity via `pg_advisory_xact_lock(hash(tenant_id), run_id)`. Rule-packs cached in-process with version invalidation. Rate limiting per-instance (ALB + app-level).
**Why:** Distributed correctness without a distributed cache. With 1–2 app tasks, in-process caching is honest.
**Upgrade trigger:** > 2 app tasks needing shared cache/locks/session → Redis (ElastiCache).

### ADR-12 — Identity: managed OIDC (Cognito), in-app RBAC+ABAC, maker-checker
**Decision:** AWS Cognito user pool (one pool, `custom:tenant_id` claim) behind an OIDC abstraction — app never knows the vendor. Access tokens 15 min, rotating refresh tokens, device binding claims on mobile. Authorization is an in-app policy engine: permission catalog + scope attributes (tenant, legal entity, department, location, manager-self). Maker-checker is a platform primitive used by every money-affecting mutation.
**Why:** Auth is bought, not built. Managed = cheapest secure start; OIDC abstraction keeps Keycloak/Auth0 a config change. Cerbos/OPA deferred (upgrade trigger: enterprise ABAC requirements beyond attribute scoping).
**Enterprise tier later:** SAML 2.0 (via Cognito federation), SCIM provisioning, session recording.

### ADR-13 — Web in Next.js; mobile React Native + WatermelonDB (v1.1)
**Decision:** Next.js (SSR + React + TanStack Query) for admin/ESS web. Mobile is React Native with WatermelonDB local-first store (§10). One TypeScript language across stack and engine.
**Why:** The user requirement is *fast, cheap, mistake-proof*. One language halves hiring and context cost; TS is far more than fast enough for this workload (a payroll run is seconds); "no mistakes" comes from the deterministic engine + golden dataset, not the language. NestJS gives module boundaries, DI and guards that keep the monolith disciplined.

### ADR-14 — PDF generation via headless Chromium worker
**Decision:** Payslips, letters, Form 16 and reports render from versioned HTML/CSS templates to PDF via a Playwright/Chromium worker job; artifacts stored in S3 with SSE-KMS and presigned URLs.
**Why:** Deterministic, brandable, template-versionable output; keeps the API process light.

### ADR-15 — AWS ap-south-1, Terraform, ECS Fargate
**Decision:** Everything in `ap-south-1` (Mumbai) with cross-region backup to `ap-south-2`. ECS Fargate (API + worker), RDS PostgreSQL, S3, CloudFront, ALB, KMS, Secrets Manager, WAF. Terraform for all infra; GitHub Actions with OIDC deploy. Expand-contract DB migrations; feature flags for rollout.
**Why:** DPDP data residency is mandatory; Fargate is the cheapest path that is still managed and SOC 2-friendly (playbook's stack is a straight adoption here).

### ADR-16 — Correctness as CI, not as review
**Decision:** Golden dataset of 300+ hand-verified payroll scenarios replayed on every engine change; property-based tests; determinism hash test; mandatory cross-tenant isolation suite; parallel-run mode against the incumbent for the first clients. (See [§16](#16-never-make-mistakes--the-correctness-machine).)

---

## 4. System view and runtime flows

```
                         ┌──────────────────────────────────────────────────┐
   Browser (HR/Admin) ──▶│  Next.js (SSR + SPA)  ── CloudFront / WAF        │
   Browser (ESS)      ──▶│                                                  │
   Mobile (v1.1)      ──▶│  RN app ── offline queue ── Sync API             │
   Biometric devices  ──▶│  Device gateway (PUSH/ADMS ingest)               │
                         └───────────────────┬──────────────────────────────┘
                                             │ HTTPS (OIDC JWT, idempotency keys)
                         ┌───────────────────▼──────────────────────────────┐
                         │  API — NestJS modular monolith (ECS Fargate)     │
                         │  ┌────────┐ ┌─────────┐ ┌──────────┐ ┌────────┐ │
                         │  │identity│ │ core-hr │ │attendance│ │ leave  │ │
                         │  └────────┘ └─────────┘ └──────────┘ └────────┘ │
                         │  ┌────────┐ ┌─────────┐ ┌──────────┐ ┌────────┐ │
                         │  │payroll │ │workflow │ │ reports  │ │platform│ │
                         │  │        │ │ (inbox) │ │documents │ │tenancy │ │
                         │  └────────┘ └─────────┘ └──────────┘ └────────┘ │
                         └───────┬───────────────────────┬──────────────────┘
                                 │ transactions          │ jobs + outbox
                    ┌────────────▼───────────┐   ┌────────▼─────────────────┐
                    │  PostgreSQL 17 (RDS)  │   │  Worker tier (Fargate)   │
                    │  · RLS on every table  │   │  · attendance day compute│
                    │  · PgBouncer (tx mode) │   │  · payroll runs          │
                    │  · money = bigint      │   │  · PDF render (Chromium) │
                    │  · append-only ledgers │   │  · notifications         │
                    └────────────┬───────────┘   │  · accruals / schedulers │
                                 │               │  · report rollups        │
                    ┌────────────▼───────────┐   └──────────────────────────┘
                    │  S3 (payslips, docs,   │
                    │  exports) SSE-KMS      │      Observability: OTel →
                    └────────────────────────┘      Grafana/Loki/Tempo + Sentry
```

### The monthly payroll flow (the flow that matters)

```
1. OPEN        create payroll_period + payroll_run (DRAFT)
2. GATES       attendance LOCKED for period?  leave ledger settled?  inputs complete?
3. SNAPSHOT    freeze inputs: effective salary versions, attendance_summary,
               LOP days, OT hours, one-time earnings/deductions, loan schedules,
               TDS declarations, arrears carry, rule_pack versions, engine version
               → snapshot_hash (sha256 of canonical form)
4. COMPUTE     engine.compute(snapshot) per employee, chunked & parallel (pure)
5. VALIDATE    variance vs prior month, negative net, missing bank/UAN, outlier TDS,
               statutory sanity, sum-reconciliation → exception list blocks progress
6. APPROVE     maker-checker: CALCULATED → VALIDATED → APPROVED (second user)
7. LOCK        inputs + lines immutable (append-only enforced)
8. DISBURSE    bank file → upload → confirmation → reconciliation (saga w/ compensation)
9. STATUTORY   ECR / ESI / PT / LWF / Form 24Q exports, challan tracking
10. PUBLISH    payslip PDFs → ESS; notifications out; period CLOSED
```

Every stage writes a row in `payroll_run_steps` with status, counts and checksums. A worker crash mid-run resumes at the last completed step. Nothing is ever marked `PAID` optimistically.

---

## 5. Tenancy model

### Shared schema + RLS (default)

```sql
-- every tenant-scoped table, always:
ALTER TABLE payroll_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE payroll_lines FORCE ROW LEVEL SECURITY;   -- even table owner cannot bypass
CREATE POLICY tenant_isolation ON payroll_lines
  USING (tenant_id = current_setting('app.tenant_id', true)::uuid);

-- every unique/index starts with tenant_id
CREATE UNIQUE INDEX ON payroll_lines (tenant_id, employee_id, run_id, component_code, seq);
```

**Mandatory implementation details (playbook p.7 footguns):**

1. **Transaction-scoped context:** the tenancy middleware opens a transaction and runs `SET LOCAL app.tenant_id = '<uuid>'`. Never `SET` (session-level) — pooled connections leak it.
2. **PgBouncer in transaction mode** only, with the app configured to re-issue `SET LOCAL` per transaction.
3. **Every index leads with `tenant_id`** — without it, RLS predicates force sequential scans.
4. **`FORCE ROW LEVEL SECURITY`** on every table; the app role has no `BYPASSRLS`, and migrations run as a separate role.
5. **Automated cross-tenant isolation suite in CI** — for every endpoint, assert that a JWT for tenant B cannot read or mutate tenant A data (including by ID guessing). This is a release blocker, not a warning.
6. **Defense in depth:** application-layer scope checks *and* RLS. RLS is the net, not the only line.

### Tenancy support tables

- `tenants` — status, plan, region, feature flags, statutory config (states of operation, PT registration numbers, PF/ESI numbers), payroll calendar (period start/end, pay day), rounding/divisor policy.
- `tenant_settings` — versioned key/value (effective-dated) for policy knobs (grace minutes, OT multiplier, sandwich rule, leave year start, LOP divisor).
- **Rule-packs** are global, versioned data; tenants can pin a version and (rarely) carry overlays — never fork the pack in code.

### Enterprise tier (later)
DB-per-tenant behind a routing layer for clients requiring physical isolation. Because all access flows through a repository/tenant-context abstraction and every table already keys on `tenant_id`, this is a routing + migration exercise, not a redesign.

---

## 6. Repository and module layout

Monorepo (Turborepo/pnpm):

```
/apps
  /api          NestJS modular monolith (HTTP, auth, tenancy, modules)
  /worker       job runners: attendance, payroll, pdf, notifications, schedulers
  /web          Next.js (HR admin + ESS)
  /mobile       React Native (v1.1)
/packages
  /payroll-engine   PURE: rules, DAG, statutory, TDS, trace (no I/O, no framework)
  /money            Paise type, decimal rates, rounding policies
  /contracts        OpenAPI + zod DTOs shared by api/web/mobile
  /domain-core      effective-dating helpers, ChangeSet primitives, IDs
  /ui               shared React components
/infra              Terraform (VPC, ECS, RDS, S3, KMS, Cognito, alarms)
/tools
  /importers        greytHR / HROne / Keka / Excel → canonical CSV importers
  /golden-dataset   300+ verified payroll scenarios (data + replay harness)
/docs               ADRs, this file, runbooks
```

**Module layout inside `apps/api` (each is a hard boundary):**

```
modules/
  identity/    users, auth, sessions, RBAC+ABAC, maker-checker
  core-hr/     employees, org, versions (ChangeSet), onboarding, separation
  attendance/  punches, shifts, rosters, day-compute, regularization
  leave/       policies, ledger, requests, accruals
  payroll/     structures, runs, snapshots, arrears, F&F, banks, filings
  workflow/    inbox, approval chains, notifications
  documents/   vault, letters, templates
  reports/     report builder, standard reports, exports
platform/      db, tenancy, audit, jobs, outbox, idempotency, money, config
```

Rule: **modules never touch each other's tables** — only service interfaces and events. CI enforces it with dependency-boundary linting.

---

## 7. Data model

Conventions: `id uuid_pk` · `tenant_id uuid` on every row · `created_at/created_by/updated_at/updated_by` · money `*_paisa bigint` · rates `numeric(12,6)` · effective-dated rows carry `(valid_from, valid_to, recorded_at, recorded_until)` · soft-delete forbidden (status + effective dating instead) except document blobs.

### Platform

```
tenants(id, name, status, plan, statutory_config jsonb, payroll_calendar jsonb)
tenant_settings(tenant_id, key, value jsonb, valid_from, valid_to, ...)
users(id, tenant_id, email/phone, status, ...)            -- RLS-scoped
memberships(user_id, tenant_id, employee_id, roles[], scopes jsonb)
roles / permissions / role_permissions                     -- permission catalog
maker_checker_requests(tenant_id, action, payload, requested_by, approved_by,
                       status, ...)                        -- money-affecting changes
audit_log(tenant_id, actor, action, entity, entity_id, before jsonb, after jsonb,
          request_id, recorded_at)                          -- append-only, hash-chained
idempotency_keys(tenant_id, key, request_hash, response jsonb, status)
outbox(id, tenant_id, topic, payload, created_at, delivered_at, attempts)
jobs(id, tenant_id, queue, payload, run_at, lease_until, attempts, status, ...)
```

### Core HR

```
legal_entities / locations / departments / designations / grades / cost_centers
employees(tenant_id, employee_code, status, join_date, exit_date, ...)
employee_versions(           -- bitemporal-lite; corrections insert new rows
  employee_id, valid_from, valid_to, recorded_at, recorded_until, superseded_by,
  name, doj, confirmation_date, entity_id, dept_id, location_id, designation_id,
  grade_id, manager_id, employment_type, status, ...)
employee_documents(employee_id, doc_type, s3_key, verified_by, ...)
statutory_ids(employee_id, uan, esic_ip, pan, aadhaar_ref)   -- aadhaar/bank in PII vault (KMS)
```

### Attendance

```
devices(id, tenant_id, serial, kind, location_id, last_seen)
punches(                        -- partitioned by month
  tenant_id, employee_id, occurred_at, recorded_at, source, device_id,
  device_punch_id, lat, lng, geofence_id, selfie_s3_key, direction, correction_of)
UNIQUE (tenant_id, employee_id, device_punch_id)             -- idempotent ingestion
shifts(id, tenant_id, code, in_time, out_time, ot_policy jsonb, ...)
roster_assignments(employee_id, shift_id, valid_from, valid_to, ...)   -- effective-dated
holiday_calendars / holidays(id, tenant_id, date, calendar_id, optional_work bool)
attendance_day(                 -- partitioned by month; append-only, versioned
  tenant_id, employee_id, day, status, worked_minutes, ot_minutes,
  late_minutes, early_minutes, lop_weight numeric, anomalies jsonb,
  compute_version, computed_at, locked_at)
attendance_summary(tenant_id, employee_id, period_id, present_days, wo_days,
                   holidays, paid_leave_days, lop_days, half_days, ot_minutes,
                   locked_at)                                -- the payroll input
regularization_requests(employee_id, day, reason, status, ...)
```

### Leave

```
leave_types / leave_policies(tenant_id, leave_type_id, grant rules, accrual rule,
                             carry_forward_cap, pro_rata_on_join, valid_from, ...)
leave_ledger(                  -- double-entry, append-only
  tenant_id, employee_id, leave_type_id, entry_type GRANT|ACCRUAL|DEBIT|ADJUST|ENCASH,
  quantity numeric, day_date, period_id, reference_type, reference_id, posted_at)
-- balance is ALWAYS derived: SELECT sum(...) — never a stored mutable number
leave_requests(employee_id, leave_type_id, from, to, days, reason, status, ...)
```

### Payroll

```
salary_structures / structure_components(code, kind EARNING|DEDUCTION|EMPLOYER,
  formula text, depends_on[], round_policy, statutory_flags jsonb)
employee_salary_versions(employee_id, structure_id, ctc_paisa, components jsonb,
  valid_from, valid_to, recorded_at, recorded_until)          -- bitemporal-lite
rule_packs(id, code PF|ESI|PT|LWF|TDS|BONUS|GRATUITY|WAGES, state, fy,
  version, effective_from, effective_to, payload jsonb, status DRAFT|PUBLISHED,
  published_by, approved_by)                                  -- maker-checker on publish
payroll_periods(tenant_id, year, month, start, end, status)
payroll_runs(tenant_id, period_id, entity_id, status, engine_version,
  snapshot_hash, created_by, approved_by, locked_at, voided_at)
payroll_run_steps(run_id, step, status, started_at, finished_at, counts jsonb, error)
payroll_inputs_snapshot(run_id, employee_id, payload jsonb, hash)   -- frozen inputs
payroll_lines(                   -- append-only; the audit spine of money
  run_id, employee_id, component_code, kind, amount_paisa, qty numeric,
  rate_paisa, formula_ref, trace jsonb, rule_pack_versions jsonb, seq)
payroll_statements(run_id, employee_id, gross_paisa, deductions_paisa, net_paisa,
  pdf_s3_key, published_at)
tds_ledger(employee_id, fy, period_id, taxable_paisa, tax_paisa, regime, ...)
arrears(source_run_id, target_run_id, employee_id, reason, delta jsonb)
loans / loan_schedule / advances / one_time_entries(employee_id, period_id, ...)
bank_files(run_id, bank_code, format, s3_key, status) / disbursements(run_id, ...)
statutory_filings(run_id, kind, period, status, artifact_s3_key, reference_no)
```

Key constraints:

- `payroll_lines`: `CHECK (amount_paisa >= 0 OR kind = 'DEDUCTION')`, unique `(tenant_id, run_id, employee_id, component_code, seq)`.
- `attendance_day.lop_weight IN (0, 0.5, 1)` via check; `locked_at` set only by the lock job.
- Immutability triggers on `leave_ledger`, `payroll_lines`, `audit_log`, `tds_ledger` (reject UPDATE/DELETE).

---

## 8. Module specifications

### 8.1 Identity & authorization
- OIDC login (email+password, phone OTP, Google/Microsoft), 15-min access tokens, rotating refresh, device binding for mobile.
- Permission catalog (`payroll.run.approve`, `employee.salary.view`, …) + scope attributes (entity, department, location, self, direct-report). Deny by default.
- **Maker-checker primitive:** bank detail changes, salary changes, rule-pack publish, payroll approve, disbursement release require a second user. Entire lifecycle audited.

### 8.2 Core HR — the ChangeSet discipline
Every mutation goes through a `ChangeSet`: validate → write new effective version → close previous version → emit event → audit. This gives:
- retroactive changes with correct history,
- "as-of" reads (`salary_as_of(employee, date)` and `salary_as_believed_on(employee, date)`),
- automatic arrears detection when a version closes a period that was already paid.

Onboarding: offer → document collection → statutory ID capture (UAN/ESIC/PAN/Aadhaar vault) → employee code allocation → payroll onboarding (structure + bank + declarations). Separation: notice period, exit checklist, asset handover, F&F trigger, relieving letter.

### 8.3 Attendance

**Ingestion (idempotent, multi-source):**
- Biometric devices (ZKTeco ADMS/PUSH protocol) → device gateway endpoint; dedup on `(tenant_id, employee_id, device_punch_id)`; devices are provisioned per location with their own credentials.
- Web check-in (IP/optional geofence), mobile app (GPS + geofence + optional selfie, offline queue — §10).
- Bulk CSV import (for legacy devices), manual punches with maker-checker.
- Guards: clock skew guard (reject/flag punches with `occurred_at` far from `recorded_at`), impossible-travel detection (haversine between consecutive punches), duplicate-burst collapsing.

**Day computation** (`computeAttendanceDay` — pure, versioned, async):
inputs = punches(day) + shift + roster + leave + holiday + tenant policy →
outputs = `status`, `worked_minutes`, `ot_minutes`, `late/early_minutes`, `lop_weight`, `anomalies[]`.

Status taxonomy: `PRESENT`, `PRESENT_HALF`, `ABSENT_UNAUTH`, `WEEKLY_OFF`, `HOLIDAY`, `PAID_LEAVE`, `LOP_LEAVE`, `ON_DUTY`, `WFH`, `MATERNITY`, `COMP_OFF`.

Policy knobs (tenant-settings, effective-dated): grace minutes, OT eligibility (grade-wise), OT rounding unit (15/30 min) and daily cap, OT multiplier, half-day thresholds, sandwich rule (absence adjacent to WO/HOT counts as LOP or not), comp-off credit rules, night-shift allowances.

Recomputation is triggered by punch corrections, leave approvals, roster changes, holiday edits, or policy changes — always idempotent (`compute_version` bump). Anomalies (missing punch, >12h span, single punch) auto-create regularization tasks in the inbox.

**Attendance lock gate:** payroll cannot snapshot until `attendance_summary` is locked for the period. After lock, changes flow through the arrears path (§9.8).

### 8.4 Leave
- Balance = `SUM(leave_ledger)` — derived, never stored mutable.
- Grant/accrual jobs post ledger entries (pro-rata on join/exit, monthly/annual cycles, carry-forward caps, proration rules).
- Approvals post `DEBIT` entries referencing the approval ID. Insufficient balance → auto-switch to LOP leave (configurable).
- Concurrency: `SELECT ... FOR UPDATE` on the employee's ledger row (or serializable transaction) before posting debits — no double-spending balances.
- Encashment posts `ENCASH` entries and feeds F&F/annual encashment runs.

---

## 9. Payroll engine — the crown jewel

**Properties (non-negotiable):** deterministic · versioned · idempotent · explainable · auditable.

```
compute(InputSnapshot, RulePacks[], EngineVersion) -> { employee: Line[], trace }
```

Pure function. Same snapshot + same rule-packs + same engine version ⇒ byte-identical output (CI asserts a hash).

### 9.1 Salary structures and the component DAG
Components: earnings (`BASIC`, `HRA`, `SPECIAL_ALLOWANCE`, `LTA`, `MEDICAL`, `CONVEYANCE`, `OT`…), deductions (`PF`, `ESI`, `PT`, `TDS`, `LOP`, `LOAN_EMI`, `ADVANCE`…), employer contributions (`ER_PF`, `ER_ESI`, `GRATUITY_PROVISION`, `NPS`…).

Formulas are expressions over other components (e.g., `HRA = 0.40 * BASIC`, `SPECIAL = GROSS - BASIC - HRA`), validated at authoring time into a DAG and evaluated in **topological order**. Cycles are rejected at save time, not at payroll time.

Each component carries **statutory flags** — `is_pf_wage`, `is_esi_wage`, `is_pt_wage`, `ot_base`, `gratuity_base`, `bonus_base`, `exempt_under` (HRA/LTA/reimbursement) — because what a component *means* legally matters more than what it is called.

### 9.2 Input snapshot (frozen at run start)
For each employee: effective-dated salary version as-of each day of the period, `attendance_summary` (locked), LOP days/half-days, OT minutes, one-time earnings/deductions, loan schedules, leave encashment, arrears carry, TDS declarations + previous-employer income (Form 12B), regime choice, and the exact `rule_pack` versions + engine version. Everything hashed into `snapshot_hash`.

### 9.3 Computation pipeline (per employee, fixed order)

```
1. INPUT SNAPSHOT        (frozen; no live reads inside the engine)
2. GROSS EARNINGS + PRORATION
3. WAGE-CODE NORMALIZATION (statutory wage floor / 50% rule)
4. STATUTORY DEDUCTIONS  (PF → ESI → PT → LWF)
5. INCOME TAX (TDS)
6. OTHER DEDUCTIONS      (loans, advances, penalties, LOP)
7. NET PAY + RECONCILIATION (line-sum = totals, exactly)
```

### 9.4 Attendance → salary math (the core formula set)

**Day weights → LOP days:**

```
lop_days = Σ over days in period of lop_weight
  PRESENT / WEEKLY_OFF / HOLIDAY / PAID_LEAVE / ON_DUTY / WFH ......... 0
  PRESENT_HALF ....................................................... 0.5
  ABSENT_UNAUTH / LOP_LEAVE .......................................... 1.0
  (sandwich rule may convert WO/HOLIDAY adjacent to absence → 1.0, per policy)

payable_days = days_in_period − lop_days
```

**Component proration (tenant policy chooses divisor: `30` default | `days_in_month` | `26`):**

```
component_pay = round_paisa( component_monthly_paisa × payable_days / divisor )
```

**Rounding reconciliation (the "never off by a paisa" rule):** components are computed at full Decimal precision and rounded per rule; a designated balancing component absorbs the residual so `Σ earnings = gross` **exactly**. The residual is always shown as an explicit `ROUNDING_ADJUSTMENT` trace line — never silently absorbed.

**Overtime:**

```
ot_rate_paisa = (basic + da)_monthly / ot_divisor(26) / 8 × ot_multiplier(1.0 | 2.0)
ot_pay = ot_rate × ot_hours     (OT minutes rounded per policy before conversion)
```
Statutory floors (Factories Act / OSH Code: double wages beyond 9h/day or 48h/week) live in the OT rule-pack, not code.

**Loss of pay deduction:**

```
lop_deduction = Σ over components where is_lop_applicable of
                round_paisa( component_monthly × lop_days / divisor )
```

**Wage normalization (Code on Wages 2019 — the "50% rule"):**
`statutory_wage_floor = max(basic + da, 50% × total_remuneration)`. If `basic + da` is below the floor, allowance components are re-classified as wages up to the floor before PF/ESI/bonus/gratuity bases are computed. The reclassification is visible in the trace (this is exactly where incumbent black boxes hide money).

### 9.5 Statutory engines (rule-packs)

Rule-packs are versioned JSON with `effective_from` per state/FY, published through maker-checker. Example shape (values illustrative — verified by the payroll domain expert at publish time; the point is the shape, not the number):

```json
{
  "code": "PF", "fy": "2026-27", "version": "2026.09.01", "effective_from": "2026-09-01",
  "params": {
    "wage_ceiling_paisa": 1500000,
    "employee_rate": "0.12", "employer_rate": "0.12",
    "eps_rate": "0.0833", "edli_rate": "0.005",
    "admin_rate": "0.005", "admin_min_paisa": 7500,
    "wage_floor_rule": "max(basic_da, 0.5 * total_remuneration)",
    "rounding": "NEAREST_RUPEE"
  }
}
```

Engines: **PF** (employee/employer split, EPS on capped wage, EDLI + admin charges, VPF), **ESI** (0.75/3.25%, wage limit, next-higher-rupee rounding, OT included in wages), **PT** (per-state slab tables + monthly/annual collection states), **LWF** (per-state, bi-annual), **statutory bonus** (8.33–20% on eligible wage), **gratuity** (15/26 × last drawn × years, eligibility, ₹20L cap), **NPS/VPF, CTC-vs-gross structures** (CTC mode solves gross from CTC including employer contributions — a required mode for offer-letter driven Indian payroll).

### 9.6 TDS engine
- Annual projection (cumulative method) over remaining months; handles mid-year joiners/exits and months with LOP.
- Exemptions: HRA (least-of rule with metro 50%/non-metro 40% of salary), LTA, notified reimbursements; standard deduction per regime/FY; Chapter VI-A (old regime) from employee declarations; professional tax.
- **Regime comparison:** compute old (115B) and new (115BAC) side by side; apply the employee's declared regime; show both in the TDS worksheet. New-regime slabs + **§87A rebate with marginal relief** around the ₹12L threshold are rule-pack data (this is where most home-grown calculators err).
- Surcharge + 4% cess; final tax rounded per **§288B (nearest ₹10)**.
- Q1–Q3 run on estimated declarations; Q4 proof validation true-up; YTD ledger prevents over/under-deduction across revisions.

### 9.7 Full & final settlement
Notice pay recovery (pay-in-lieu), leave encashment, gratuity, pending arrears, loan/advance recovery, statutory deductions on taxable components, F&F payslip + full statement. Same engine, same traces — no special-casing math in an F&F spreadsheet.

### 9.8 Arrears — the bitemporal payoff
When a ChangeSet closes a **paid** period (backdated raise, retro promotion, attendance regularization after lock):
1. Diff engine re-runs each affected historical period **under its original rule-pack + engine versions** with the corrected facts.
2. Delta per component is computed against the locked run's lines.
3. Deltas aggregate into `arrears` and post to the **current open run** as `ARREARS_BASIC`, `ARREARS_PF`, … with references to source runs and versions.
4. Statutory deltas (PF/ESI/TDS on arrears) are handled per the statutory rules in the packs (e.g., TDS on arrears relief u/s 89 is a declaration-side concern).

### 9.9 Run lifecycle (state machine)

```
DRAFT → INPUTS_SNAPSHOT → CALCULATING → CALCULATED → VALIDATING → VALIDATED
      → APPROVAL_PENDING → APPROVED → LOCKED → DISBURSING → DISBURSED
      → RECONCILED → CLOSED
(void / reopen only pre-LOCK; post-LOCK corrections = new run + arrears)
```

- Exclusivity per (tenant, period, entity) via advisory lock.
- **Validation gate** blocks approval on: variance > configurable % vs prior month (with reason codes), negative net, missing bank/UAN/PAN, duplicate statutory IDs, ESI-eligible with zero contribution and vice versa, sum-reconciliation mismatch (must be zero).
- **Disbursement saga:** generate bank file → upload → collect bank response → match lines → mark `DISBURSED` only for confirmed credits → reconciliation workflow for unmatched entries with compensating actions. Never optimistic.
- Bank file formats per bank (HDFC/ICICI/SBI/IDFC bulk/NACH) generated from templates with control totals; penny-drop account verification at onboarding.

### 9.10 Explainability — "explain this rupee"
Every `payroll_lines` row stores a `trace` JSONB tree:

```json
{ "component": "HRA", "formula": "0.40 * BASIC",
  "inputs": { "BASIC": 4000000, "payable_days": 30, "divisor": 30 },
  "rule_packs": { "WAGES": "2026.09.01" }, "engine": "1.4.2",
  "rounding": "HALF_UP_PAISA", "result": 1600000 }
```

UI: click any payslip line → rule, inputs, effective dates, and the exact statutory clause reference. Variance reports attribute month-over-month deltas to causes (attendance delta, revision, arrears, TDS true-up) — killing the "why did my salary change?" support ticket.

---

## 10. Mobile offline-first sync

Designed now, shipped in v1.1 (field/blue-collar segment):

- **Local-first:** WatermelonDB (SQLite) is the source of truth for the UI; every action writes locally and returns instantly.
- **Outbox + idempotency:** every operation carries a client-generated `op_id`; the server dedups on it (same primitive as device punches). Network retries can never double-apply.
- **Staged sync:** client sends compact change headers → server returns a minimal plan → client pushes compressed batches with exponential backoff → server pushes deltas by cursor.
- **Conflict policy:** LWW for scalar settings, field-level merge for profile-ish records, CRDT (LWW-register/OR-set) for collaborative lists. Conflicts are embraced and surfaced, never silently dropped.
- Punch capture works fully offline (GPS + geofence + optional selfie), syncs when connected — the differentiator against online-only incumbents.

---

## 11. Integrations

| Integration | Mechanism | Phase |
|-------------|-----------|-------|
| Biometric devices (ZKTeco et al.) | PUSH/ADMS device gateway, per-device credentials | v1 |
| Bank payouts | Bulk file upload/download per bank + response parsing | v1 |
| EPFO / ESIC / PT | File exports (ECR, challans); portal automation only as fallback | v1 |
| Tally / Busy accounting | Journal export templates (payroll → voucher mapping) | v1 |
| Email / SMS / WhatsApp | MSG91 / Gupshup via outbox notifications | v1 |
| Google / Microsoft sign-in | OIDC via Cognito federation | v1 |
| TDS filing stack | 24Q/16 data export to CompuTax/Saral-class tools; TRACES when viable | v1 |
| SAML SSO / SCIM | Cognito federation + SCIM endpoints | enterprise tier |
| Public API | OpenAPI-first REST, webhook subscriptions, API keys per tenant | v1 |

---

## 12. Security, privacy and DPDP

- **PII vault:** Aadhaar, bank account, PAN stored in column-level encrypted fields (KMS envelope encryption); access through a vault service that audits every read; masked in UI by default (`XXXX1234`).
- **Encryption:** TLS 1.2+ in transit; KMS at rest (RDS, S3 SSE-KMS); per-tenant data keys where required.
- **RBAC + ABAC** as in §8.1; deny-by-default; quarterly access reviews.
- **Audit:** append-only, hash-chained `audit_log`; admin actions and money-affecting changes include before/after payloads.
- **Sessions:** short-lived access tokens, refresh rotation + reuse detection, device binding on mobile, admin session revocation.
- **AppSec:** WAF + rate limits, idempotency keys on mutations, strict input validation via shared contracts, dependency + container scanning in CI, annual VAPT before launch and after major releases.
- **DPDP Act compliance:** consent capture for data processing, purpose limitation, data-principal rights workflows (access/correction/erasure) with **statutory retention overrides** (payroll/statutory records retained 7–8 years per Companies Act/labour law — retention schedule is data, not code), breach response runbook, data residency locked to `ap-south-1` (no cross-region processing without contractual basis; DR region holds encrypted backups only).
- **Backups:** PITR (7 days) + automated snapshots + logical dumps, **monthly restore drills** (an untested backup is not a backup).

---

## 13. Observability and operations

- **OTel →** Prometheus/Grafana + Loki + Tempo (or Grafana Cloud), Sentry for errors.
- **Business SLOs (alert on these, not just CPU):** punch ingestion lag < 2 min; day-compute freshness (yesterday complete by 06:00); payroll run success rate 100%; notification delivery; PDF render backlog.
- **Runbooks:** payroll run resumption, rule-pack publish/rollback, restore, tenant onboarding, incident comms.
- **Migrations:** expand-contract only; no destructive DDL in the same release as the code that stops using it. Feature flags for tenant-scoped rollout.

---

## 14. Infrastructure and cost

**Target: cheapest that is still correct and SOC 2-friendly.** All in `ap-south-1`.

| Component | v1 (1 client, 200 emp) | Notes |
|-----------|----------------------|-------|
| ECS Fargate — API | 1 × 0.5 vCPU / 1 GB | autoscale 1→4 on CPU/RPS |
| ECS Fargate — Worker | 1 × 0.5 vCPU / 1 GB (Spot OK) | payroll, PDF, notifications |
| RDS PostgreSQL 17 | `db.t4g.micro` → `medium`, Single-AZ, PITR | **do not self-manage the DB** |
| PgBouncer | sidecar / small task | transaction mode (mandatory) |
| S3 + CloudFront | documents, payslips, exports | SSE-KMS, lifecycle to IA |
| ALB + WAF | single ALB | |
| Cognito | auth | free tier covers launch |
| Observability | Grafana Cloud free / Sentry free tier | |
| **Est. monthly** | **₹12,000 – 18,000** | lean variant ≈ ₹6–8k (single EC2 + compose; acceptable pre-revenue, not for client #2) |

Cost discipline: Spot for workers, no NAT-per-AZ (single NAT / VPC endpoints), S3 lifecycle rules, reserved capacity only after revenue is real. Infrastructure is 100% Terraform — environments `dev`, `staging`, `prod` from one module set.

---

## 15. Capacity math and scaling path

### The numbers (200 employees)
- Punches: 200 × 2 × 26 ≈ **10k rows/month** — noise for Postgres.
- Attendance day rows: 200 × 30 = 6k/month.
- Payroll lines: 200 × ~15 = **3k rows/run**; full run compute ≈ **seconds**.
- DB size growth: ≈ 50–100 MB/year. Backups are tiny.
- Peak concurrency: ~150 users at 09:30 punch-in — a single 0.5 vCPU task handles it with SSR + API caching.

**Conclusion:** the v1 topology is *at least* 100× over-provisioned for one client. That's intentional — the platform shape, not the hardware, is the investment.

### Scaling triggers (graduate only when triggered)

| When | Then |
|------|------|
| 2+ app tasks need shared cache/locks | Redis (ElastiCache) |
| Payroll runs > 15 min wall time or complex multi-service sagas | Temporal (runner swap; engine untouched) |
| Analytics p95 impacts OLTP writes | Read replica → later ClickHouse via CDC |
| > 10 clients / multi-year history in reports | Rollup schema → replica → ClickHouse |
| Event consumers with independent SLAs / > 1–2k events/s | Outbox → SQS → Kafka |
| Fuzzy search over millions of docs | OpenSearch |
| Single tenant > 20k employees or contractual isolation | DB-per-tenant routing |
| Module needs independent deploy/scale (likely payroll-compute) | Extract service at existing module boundary |

### Target shape: 100 clients × 500 employees (50k employees)
Same architecture: RDS Multi-AZ `db.m7g.large` (+1 read replica), API autoscale 2→8, worker fleet on Spot, monthly-partitioned `punches`/`attendance_day`, rollup reporting, Temporal for payroll orchestration. **No rewrite required — this is the point of the discipline now.**

---

## 16. "Never make mistakes" — the correctness machine

Correctness is an engineered pipeline, not a QA phase:

1. **Golden dataset (300+ scenarios)** — hand-verified by a payroll domain expert/CA: monthly payroll (simple/complex structures), LOP + half-days, OT, mid-month join/exit, revisions with arrears, retro attendance, ESI eligibility edges, PT multi-state, PF ceiling/voluntary PF, TDS old/new regime, marginal relief, HRA metro/non-metro, 80C true-up, loss-of-pay + TDS interaction, F&F, encashment, CTC→gross solving. **Replayed on every engine/rule-pack PR — release blocked on any diff.**
2. **Property-based tests** — invariants: no float ever reaches a money column; Σ lines == totals exactly (0 paisa); more LOP never increases statutory wages; net < 0 always raises an exception; determinism (same snapshot ⇒ same hash).
3. **Differential testing** — first 3 clients run **parallel** with the incumbent for ≥ 2 cycles; tolerance = ₹0. Any diff is classified (bug / rule interpretation / data issue) before cutover. This is the go-live gate, not a nicety.
4. **Rule-pack test vectors** — every published pack ships with its own verified cases (e.g., "PT Karnataka, ₹26,000 monthly, July 2026 → ₹200").
5. **Cross-tenant isolation suite** in CI (release blocker) + RLS policy unit tests.
6. **Chaos/resume tests** — kill workers mid-run; assert the run resumes and the output hash matches an uninterrupted run.
7. **Rounding harness** — property tests over boundary values (₹X.50, 0.5-day LOP, 0.4999-hour OT) for every rounding policy.
8. **Migration tests** — expand-contract verified against production-shaped data volumes in staging.

---

## 17. Delivery phases and reference team roadmap

**Active delivery plan:** [docs/DELIVERY-PLAN.md](docs/DELIVERY-PLAN.md) — 5 phases (engine → DB/API →
web → biometric attendance → parallel-run go-live). The table below is the reference roadmap for a
5-person team if we scale headcount later.

**Reference team:** 2 backend + 1 frontend (+0.5 mobile from week 18) + 1 QA/automation + payroll domain expert (part-time, owns the golden dataset and rule-packs). 

### First commit checklist (day 1 — the playbook's non-negotiable start)
Monorepo scaffolding · tenancy middleware (`SET LOCAL app.tenant_id`) · RLS migration harness + first policies · `packages/money` Paise type + lint rule · audit log + idempotency primitives · health endpoints · CI with cross-tenant test skeleton · ADR-001..005 written.

| Weeks | Deliverable |
|-------|-------------|
| **0–2** | Foundations (above) + Terraform + Cognito + CI/CD + expand-contract migration tooling |
| **3–6** | Core HR: org model, employees + ChangeSet/effective dating, onboarding, documents, statutory ID vault, audit UI |
| **7–10** | Attendance: punch ingestion (device gateway + import + web), shifts/rosters/holidays, day-compute worker, register, regularization |
| **11–13** | Leave: policies, ledger, accruals, requests, approval chains + unified inbox + notifications |
| **14–20** | **Payroll:** structures + DAG, rule-pack framework + PF/ESI/PT/LWF, engine + trace + golden harness, TDS (old/new, 87A marginal relief), runs + snapshot + validation + maker-checker + lock, bank files + reconciliation, ECR/statutory exports, payslip PDFs, arrears engine, F&F, loans/advances |
| **21–22** | Reporting (report builder + standard reports), ESS polish, variance/explain UI, importers (greytHR/HROne/Keka/Excel) |
| **23–24** | **Design-partner parallel run #1** (paisa-exact vs incumbent), UAT, security review, SOC 2 Type I kickoff, go-live checklist |

Post-launch (v1.1): mobile offline-first · arrears/encashment refinements · more bank formats · rule-pack admin UI · SAML/SCIM enterprise tier.

---

## 18. Top risks and mitigations

| # | Risk | Mitigation (owner) |
|---|------|--------------------|
| 1 | Wrong payslips | Golden dataset + parallel runs with ₹0 tolerance + variance gate (payroll SME + eng) |
| 2 | Statutory whiplash (PF ceiling, Labour Codes) | Rule-packs as data + SME owns interpretation + publish/rollback workflow |
| 3 | Cross-tenant leak | RLS + FORCE RLS + PgBouncer tx mode + CI isolation suite as release blocker |
| 4 | Scope creep (ATS/PMS/helpdesk) | §2 deferral list is contractual; payroll perfection is the launch gate |
| 5 | Premature distribution (microservices, Temporal, Kafka) | ADR triggers; module boundaries keep extraction cheap later |
| 6 | Float/rounding errors | `bigint` paise + lint/CI enforcement + rounding harness (ADR-03) |
| 7 | Lost/duplicated attendance | Idempotent ingestion + device dedup + chaos resume tests |
| 8 | Bank file mismatch | Saga + reconciliation; never optimistic `PAID`; control totals |
| 9 | Enterprise deals blocked on certifications | SOC 2 Type I within 6 months of launch (start at week 23) |
| 10 | IP infringement | Clean-room process: behavior-only specs, separate implementers, no competitor assets |
| 11 | Bus factor / key-person risk on payroll rules | Rule-packs + golden dataset are the knowledge store, versioned in git |

---

## 19. Deviations from the playbook (and why)

| Playbook prescribes | Final decision | Why at 200 employees | Revisit trigger |
|---------------------|----------------|----------------------|-----------------|
| Temporal for payroll orchestration | Postgres job queue + checkpointed state machine | A run is seconds; Temporal is a cluster to operate | Runs > 15 min / complex sagas |
| ClickHouse for analytics | Postgres views + nightly rollups | Volume is trivial; one store = fresher data | OLTP p95 impact / 10+ clients |
| OpenSearch | Postgres FTS + pg_trgm | Documents are thousands, not millions | Fuzzy search at scale |
| Redis cache/locks | Advisory locks + in-process cache | 1–2 app tasks; Postgres is right there | > 2 tasks, shared sessions |
| SQS/EventBridge events | Transactional outbox + dispatcher | Correctness without a broker | Independent consumer SLAs |
| Keycloak/Cognito/Auth0 | **Cognito** behind OIDC abstraction | Managed + free + AWS-native; app is vendor-neutral | SAML/SCIM needs → any OIDC provider |
| Cerbos/OPA ABAC | In-app policy engine (catalog + scopes) | Simple, testable, no sidecar | Enterprise ABAC complexity |
| React Native offline-first mobile at core | v1.1 (schema/API ready now) | First client is office workforce; payroll is the gate | Blue-collar client signed |
| PostgreSQL 16 | PostgreSQL 17 (managed) | Current stable on RDS | — |
| EKS + Karpenter at scale | ECS Fargate now | Cheapest managed path; migration later | > 8 tasks / multi-service |
| Bitemporal via PG18 temporal tables | Four-column effective dating | Portable, works on managed PG17 | PG18 maturity on RDS |

Everything else — modular monolith, RLS tenancy, bigint paise, rule-packs, golden dataset, outbox, offline-first sync, explainability, clean-room IP — is adopted as written.

---

## 20. Next steps

1. **Confirm this document** as the ADR baseline (specifically: ADR-07 Temporal-deferred, ADR-13 language choice, v1 deferral list).
2. **Hire/assign the payroll domain expert** — the golden dataset and rule-packs are the long pole, not the code.
3. **Week 0 scaffolding:** monorepo + tenancy middleware + RLS harness + `packages/money` + CI (first-commit checklist, §17).
4. **Data collection from the design partner:** current structures, attendance sources (device models!), states of operation (PT/LWF), leave policy, TDS declarations — these seed the first rule-packs and importers.
5. **Write the golden dataset skeleton** (start with 20 scenarios: the LOP/half-day/OT/mid-month join/revision matrix) so the engine is built test-first.

---

*Decisions in this document are final for v1 unless a stated trigger fires. Every deferred technology has a written trigger — deferral is a strategy, not an oversight.*
