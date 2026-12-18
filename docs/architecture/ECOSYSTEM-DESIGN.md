# Ecosystem Design — Multi-tenant Indian HRMS

**Status:** decided · **Scope:** how the parts communicate (companion to `ARCHITECTURE.md`, ADR-01..ADR-16)
**Audience:** a developer who must implement an interaction without asking questions. Every contract below names real tables/columns and real endpoints.

---

## 1. Component map and responsibilities

| Component | Runtime | Responsibility | Owns (tables) |
|---|---|---|---|
| Web app (Next.js) | CloudFront + ECS | HR admin + ESS UI; TanStack Query; never touches DB | — |
| API (NestJS modular monolith) | ECS Fargate, 1–4 tasks | HTTP, auth, tenancy, validation, domain modules, outbox write | all OLTP tables via `DatabaseService.withTenant` |
| Rate limiter (API module) | in the API process | per-route-class quotas, keyed by the VERIFIED identity (the sign-in paths by IP); deny by default | `rate_limit_buckets` (platform state, owner role) |
| Idempotency store (API module) | in the API process | the key of a retried mutation, so a retry acts once | `idempotency_keys` |
| Worker | ECS Fargate, 1+ tasks (Spot) | Attendance day compute, payroll runs, PDF render, notifications, schedulers, rollups | jobs/outbox consumers |
| Payroll engine (`@hrms/payroll-engine`) | pure library, no I/O | `computePayrollRun` deterministic | — |
| Attendance-sheet library (`@hrms/attendance-sheet`) | pure library | sheet rendering/export | — |
| Money (`@hrms/money`) | pure library | Paise bigint, rounding | — |
| PostgreSQL 17 (RDS) | managed | OLTP, RLS, advisory locks, outbox/jobs | all tables |
| PgBouncer | sidecar/task | connection pooling, **transaction mode only** | — |
| Object storage (S3 SSE-KMS) | managed | payslips, docs, exports, bank files | keys under `tenant/<tenant_id>/...` |
| Biometric device gateway | API module (v1) | ADMS/PUSH ingest, CSV import, web check-in | `biometric_devices`, `attendance_punches` |
| PDF/exporter (worker) | Playwright/Chromium | payslip PDF, Form 16, statutory exports, bank files | `payroll_statement_artifacts` |
| Notification sender | worker | email/WhatsApp/SMS via MSG91/Gupshup | outbox `notification.requested` |
| Identity provider | Cognito | OIDC JWT, `custom:tenant_id`, `sub`, `custom:roles` | — |

**Rule:** modules never read each other's tables directly; they call services or consume outbox events (ADR-01).

---

## 2. Interaction contracts

Numbering `C-NN`. For each: **caller → callee**, sync/async, payload, idempotency key, retries, ordering, failure.

### C-01 Punch ingestion (device → gateway → attendance_punches)
- **Flow:** ZKTeco ADMS device POSTs punch batch to gateway endpoint (`/v1/attendance/punches/ingest` or device push URL). Gateway validates device serial + comm-key hash (`biometric_devices.comm_key_hash`), resolves `employee_id` from device user id, writes one row per punch into `attendance_punches` with `source='BIOMETRIC'`, `device_id`, `device_punch_id`, `occurred_at`, `recorded_at=now()`.
- **Dedup key:** `(tenant_id, employee_id, device_punch_id)` unique index `attendance_punches_dedup_uq`. Replays (device retries) insert `ON CONFLICT DO NOTHING`; gateway returns 200 with `inserted`/`duplicate` counts.
- **Idempotency:** client/device retries safe. HTTP idempotency key header optional for manual entry; device dedup is the primitive.
- **Retries:** device retries with exponential backoff (device-side); gateway is idempotent. Gateway returns 200 even on partial duplicate.
- **Ordering:** none across devices; per-employee ordering by `occurred_at` at compute time.
- **Failure:** unknown device → 401; unknown employee → log + skip punch (dead-letter row in `outbox`? no — write to `attendance_punches` rejected by FK; gateway records in a `punch_rejects` log table — *decision: gateway keeps an in-memory/DB reject log; for v1 store rejects in `outbox` topic `attendance.punch.rejected` for audit*). Clock skew > 10 min → flag `flags.clock_skew=true`, still store. Impossible-travel → `flags.impossible_travel=true`, still store (anomaly surfaced at day compute).
- **At-least-once** delivery from device; exactly-once effect via dedup key.

### C-02 Manual punch (ESS/web) 
- **Flow:** user submits punch via `/v1/attendance/punches` with `Idempotency-Key` header. Service inserts `attendance_punches` source `WEB/MOBILE/MANUAL/CSV`, `device_punch_id = idempotency key` (or generated UUID for manual). Maker-checker for backdated manual punches.
- **Idempotency:** `idempotency_keys` (tenant, key) dedups the HTTP request; plus attendance dedup key.

### C-03 Day computation (attendance_days)
- **Trigger:** scheduler enqueues `jobs` row queue `attendance.compute` with payload `{employeeId?, fromDate, toDate}` per tenant after punch ingestion threshold, or on demand. Worker claims job, establishes tenant context, reads punches/shift/roster/leave/holiday, calls pure `computeAttendanceDay`, upserts `attendance_days` (status, worked_minutes, ot_minutes, lop_weight, computed_version, computed_at). `locked_at` set only by lock step.
- **Idempotency:** recompute bumps `computed_version`; safe to rerun. Worker writes `payroll_run_steps`? No — attendance uses `jobs` only.
- **Failure:** worker crash mid-batch → job `lease_until` expires, another worker reclaims (attempts++); idempotent recompute. After 5 attempts → status `FAILED`, dead-letter via outbox topic `attendance.day.compute.failed`.
- **Lock gate:** payroll snapshot requires `attendance_days.locked_at IS NOT NULL` for all days in period (or period status `LOCKED`). Lock is a separate admin action setting `locked_at=now()`; after lock, changes route through arrears.

### C-04 Payroll run lifecycle (the big one)
See section 3 sequence diagram. Summary:
1. `POST /v1/payroll/runs` → API creates `payroll_runs` status `COMPUTING`? Actually current code inserts `COMPUTING` then computes synchronously in request. **Design decision D-01:** move computation to worker job to avoid HTTP timeout and enable resume; API creates run `DRAFT`/`COMPUTING`? We align with migration status enum: `DRAFT → COMPUTING → COMPUTED → PENDING_APPROVAL → APPROVED → LOCKED → VOIDED`. API `POST /v1/payroll/runs` creates `DRAFT` run row + enqueues `jobs` queue `payroll.run` payload `{runId}`; returns 202 with runId. Worker computes. (See inconsistency note: current code computes inline and sets status `COMPUTING`? It inserts status 'COMPUTING' then sets 'COMPUTED'. We recommend async.)
   - *But to not break existing tests? We're docs only. Recommend.*
2. Worker claims job with advisory lock `pg_advisory_xact_lock(hashtext('payroll_run'), runId)` so two workers never compute same run. Job leasing: set `status='LEASED'`, `lease_until=now()+5min`, `attempts++`. On completion set `DONE`.
3. Worker writes `payroll_run_steps` rows per step (INPUTS_SNAPSHOT, COMPUTE, VALIDATE) with status transitions.
4. Snapshot freeze: for each employee, insert `payroll_inputs_snapshot` (append-only) with `payload`, `hash`. Then compute via engine.
5. Insert `payroll_lines`, `payroll_statements` in same transaction. Set run status `COMPUTED`, `snapshot_hash=runHash`. Insert outbox `payroll.run.computed`.
6. Validation gate: worker runs validators (variance, negative net, missing bank/UAN, sum reconciliation). If blockers → status stays `COMPUTED` with blockers recorded in `payroll_run_steps` counts; approval endpoint rejects if blockers unresolved? Design: status `PENDING_APPROVAL` only after validation passes; else `COMPUTED` with `validation_blockers` in step counts. API `POST .../validate` optional.
7. Approval: `POST /v1/payroll/runs/:id/approve` (maker-checker: approver ≠ creator, roles `payroll.approve`). Sets status `APPROVED`, `approved_by`, `approved_at`. Inserts outbox `payroll.run.approved`. Audit log.
8. Lock: `POST /v1/payroll/runs/:id/lock` (role `payroll.lock`) sets status `LOCKED`, `locked_at`. After lock immutable; corrections = new run + arrears. Inserts outbox `payroll.run.locked`.
9. Disbursement saga (C-05).
10. Statutory exports (C-06), payslip publish (C-07).

**Resuming interrupted run:** worker on claim checks `payroll_run_steps` for last `DONE` step; skips completed. Advisory lock ensures single owner. If worker dies mid-lease, `lease_until < now()` allows reclaim; in-progress step marked `FAILED`? Design: reclaiming worker resets step status from `RUNNING`→`PENDING` if `finished_at IS NULL` and re-runs it (idempotent writes use upserts/append-only guards). Money lines insert is idempotent via unique index `(tenant,run,employee,component,seq)`; if already present, skip.

**Run hash:** `result.runHash` (engine output) stored in `payroll_runs.snapshot_hash` and `payroll_statements.output_hash`.

### C-05 Bank file saga (disbursement)
- States: `APPROVED → DISBURSING → DISBURSED` (not in migration enum? migration payroll_runs status enum lacks DISBURSING/DISBURSED/RECONCILED/CLOSED. **Inconsistency note I-01**: ARCHITECTURE §9.9 lists those states but migration enum only has DRAFT,COMPUTING,COMPUTED,PENDING_APPROVAL,APPROVED,LOCKED,VOIDED. Recommend adding statuses or track disbursement in a separate `disbursement_batches` table. We recommend new table `disbursement_batches` with status enum; run stays LOCKED.)
- Steps: generate bank file (worker) → upload to bank portal (manual/API) → collect bank response → match credits → mark `DISBURSED` only for confirmed credits → reconciliation workflow for unmatched.
- **Never mark PAID optimistically.** `payroll_statement_artifacts`? No paid flag there. Add `disbursement_lines` table? Decision: worker creates `disbursement_batches` (id, tenant, run_id, bank_code, file_s3_key, status, created_at) and `disbursement_lines` (batch_id, employee_id, amount_paisa, status, bank_ref, credited_at). Only set line status `CREDITED` on bank confirmation.
- Idempotency: bank file generation keyed by `(tenant, run_id, bank_code)`; regenerate only if status DRAFT. File hash stored.
- Compensation: if file rejected by bank, regenerate; no money moved. If partial credits, reconciliation workflow creates arrears/adjustments in next run.
- Outbox event `bank_file.generated` after file persisted.

### C-06 Statutory export generation
- Worker generates ECR (EPF), ESIC challan, PT returns (per state), LWF, Form 24Q data on request (`POST /v1/exports/statutory` enqueues job). Artifacts stored in S3; metadata in a `statutory_exports` table (decision: add table) or reuse outbox. We recommend `statutory_exports (id, tenant, run_id, kind, state, period, s3_key, hash, generated_at, generated_by)`.
- Idempotent by `(tenant, run_id, kind, state)`.
- Outbox `statutory_export.generated`.

### C-07 Payslip generation and publication
- Worker renders PDF per employee from versioned HTML template, stores S3 key `tenant/<t>/payslips/<run>/<emp>.pdf`, updates `payroll_statement_artifacts.pdf_s3_key`, `pdf_generated_at`.
- Publication: `published_at`, `published_by` set when released to ESS (after lock). Notifications fan out.
- Idempotent: if `pdf_s3_key` already set and hash matches, skip render.

### C-08 Notification fan-out
- Any module inserts `outbox` row topic `notification.requested` payload `{channel, template, recipients, variables, tenantId}`. Worker consumes, renders template, sends via MSG91/Gupshup/SES, records delivery status. Retries 5 with backoff; dead-letter after.
- At-least-once; dedup by `notification_id` in payload (generated by producer).

### C-09 Maker-checker flow
- `maker_checker_requests` table. Money-affecting mutations (salary revision, bank account change, rule-pack publish, payroll approve) create a request with `action`, `payload`, `requested_by`, status `PENDING`. Approver (different user) calls `POST /v1/maker-checker/:id/decide` with `APPROVED/REJECTED`. On approve, apply payload (transactional) + audit log + outbox. On reject, mark rejected.
- Idempotency: request idempotency key; duplicate decide returns current state.

### C-10 Rule-pack publish flow
- Author creates DRAFT pack (tenant or platform). Maker-checker: publisher ≠ approver. On approve, insert `rule_packs` row status `PUBLISHED` with `published_by`, `approved_by`. Effective dating via `effective_from/to`. Rollback = publish correcting pack (new version) with earlier? Actually new version with new effective_from; old pack's `effective_to` set? Rule packs immutable? Decision: packs are versioned rows; rollback publishes a new version reverting values with new `effective_from` = today. Never delete/edit published pack. Platform packs (`tenant_id NULL`) written via owner role only.
- Outbox `rule_pack.published`.

### C-11 Tenant provisioning flow
- Platform admin (owner role) calls `provision_tenant(name, statutory, calendar)` (SECURITY DEFINER) → tenant row. Then seed: default legal entity? created by tenant admin. Create first admin user + membership with roles. Audit log entry (platform audit? tenant audit_log requires tenant context; run with tenant context after creation). Idempotency: idempotency key on provisioning request.

### C-12 Audit-log append + hash-chain verification
- Every mutation inserts `audit_log` row within same transaction. Trigger computes `prev_hash`/`entry_hash` with advisory lock per tenant. Verification job recomputes chain per tenant nightly and alerts on mismatch.
- `request_id` propagated from `X-Request-Id` header into `audit_log.request_id`.

---

## 3. Sequence diagrams

### Payroll run end-to-end
```mermaid
sequenceDiagram
  participant HR as HR Admin (Web)
  participant API as API
  participant DB as Postgres
  participant W as Worker
  participant S3 as S3
  HR->>API: POST /v1/payroll/runs (Idempotency-Key)
  API->>DB: INSERT payroll_runs (DRAFT/COMPUTING) + jobs(payroll.run)
  API-->>HR: 202 {runId}
  W->>DB: claim job (LEASED, lease_until)
  W->>DB: advisory lock payroll_run
  W->>DB: INSERT payroll_run_steps INPUTS_SNAPSHOT
  W->>DB: freeze payroll_inputs_snapshot per employee
  W->>W: computePayrollRun (pure)
  W->>DB: INSERT payroll_lines, payroll_statements; UPDATE run COMPLETED; steps
  W->>DB: INSERT outbox payroll.run.computed
  HR->>API: POST /v1/payroll/runs/:id/approve
  API->>DB: UPDATE status APPROVED; audit; outbox payroll.run.approved
  HR->>API: POST /v1/payroll/runs/:id/lock
  API->>DB: UPDATE status LOCKED; outbox payroll.run.locked
  W->>DB: claim payroll.pdf job
  W->>S3: put payslip PDF
  W->>DB: UPDATE payroll_statement_artifacts
  W->>DB: outbox notification.requested (payslip.published)
```

### Punch-to-payslip
```mermaid
sequenceDiagram
  participant D as Biometric device
  participant G as Gateway
  participant DB as Postgres
  participant W as Worker
  D->>G: push punches
  G->>DB: INSERT attendance_punches (dedup key)
  W->>DB: claim attendance.compute job
  W->>DB: upsert attendance_days
  Note over DB: lock attendance_days (locked_at)
  HR->>API: POST /v1/payroll/runs
  API->>DB: run + snapshot freeze (reads locked attendance_days)
  W->>W: compute
  W->>DB: lines + statements
  W->>S3: payslip PDF
  W->>DB: artifact + notification
```

### Bank file saga
```mermaid
sequenceDiagram
  participant HR as HR
  participant API as API
  participant DB as Postgres
  participant W as Worker
  participant Bank as Bank portal
  HR->>API: POST /v1/payroll/disbursements (runId)
  API->>DB: INSERT disbursement_batches (DRAFT)
  API->>DB: enqueue job payroll.bankfile
  W->>DB: claim job; advisory lock
  W->>DB: read run statements
  W->>W: render bank file (template, control totals)
  W->>S3: put bank file
  W->>DB: UPDATE batch status GENERATED; outbox bank_file.generated
  HR->>Bank: upload file (manual)
  Bank-->>HR: response file
  HR->>API: POST /v1/disbursements/:id/reconcile (response)
  API->>DB: match lines; mark CREDITED only confirmed
  API->>DB: audit; outbox notification.requested
```

### Maker-checker approval
```mermaid
sequenceDiagram
  participant M as Maker
  participant A as Approver
  participant API as API
  participant DB as Postgres
  M->>API: POST mutation (creates maker_checker_requests PENDING)
  API->>DB: insert request + audit
  A->>API: POST /v1/maker-checker/:id/decide {APPROVED}
  API->>DB: update request APPROVED; apply payload; audit; outbox
```

---

## 4. Failure modes and semantics

| Interaction | Semantics | On failure |
|---|---|---|
| Punch ingest | at-least-once delivery, exactly-once effect (dedup key) | device retries; gateway idempotent |
| Day compute | at-least-once job, idempotent recompute | lease expiry → reclaim; 5 attempts → FAILED + outbox |
| Payroll compute | exactly-once per run via advisory lock; resumable via steps | crash → reclaim; re-run idempotent inserts |
| Money lines insert | append-only; unique index prevents dup | skip if exists |
| Payslip render | at-least-once, idempotent by artifact key | re-render if missing/mismatched hash |
| Bank file | at-least-once generation; money never marked paid optimistically | regenerate; reconcile |
| Notification | at-least-once | dedup by notification_id; dead-letter after 5 |
| Outbox relay | at-least-once delivery | see below |

**Outbox relay design:**
- Dispatcher (worker process or API background) polls `outbox WHERE delivered_at IS NULL ORDER BY created_at` in batches of 100 using `SELECT ... FOR UPDATE SKIP LOCKED` (transaction), publishes to in-process subscribers + external webhooks, sets `delivered_at=now()`, increments `attempts` on failure.
- Backoff: `run_at`-style not present; use `attempts` with delay computed in dispatcher: `delay = min(2^attempts * 5s, 5min)`. Add `next_attempt_at timestamptz`? Decision: add column `outbox.next_attempt_at timestamptz DEFAULT now()` via migration (future). For v1, dispatcher sleeps based on attempts with in-memory scheduling; acceptable for single worker.
- Dead-letter: after 10 attempts move to `outbox_dead_letter` table (decision: add table) and alert.
- Ordering: per-tenant, by `created_at`/id within a topic; global order not guaranteed. Consumers must be idempotent.

**Job leasing:** `jobs.lease_until`. Claim query:
```sql
UPDATE jobs SET status='LEASED', lease_until=now()+interval '5 minutes', attempts=attempts+1
WHERE id IN (SELECT id FROM jobs WHERE status='PENDING' AND run_at<=now() ORDER BY run_at FOR UPDATE SKIP LOCKED LIMIT 1)
RETURNING *;
```
Worker heartbeat extends lease every 60s. On worker death, lease expires; sweeper resets `LEASED` with `lease_until < now()` back to `PENDING` (attempts retained; if attempts>=5 → `FAILED` + outbox). Advisory lock released on connection close (transaction end).

**Worker dies mid-lease:** new worker reclaims after lease expiry; step marked RUNNING with no finished_at → reset to PENDING and rerun; idempotent writes prevent duplicates.

---

## 5. API conventions

- Base path `/v1/...` (versioned). Health at `/health`, `/health/ready`.
- Money in JSON: **decimal strings of paise** (never numbers). `toJsonSafe` converts bigint → string. Client parses with `BigInt`. Pattern `^-?[0-9]+$`.
- Error envelope: `{ error: { code, message, details?, requestId } }` with HTTP status. Validation errors → 400 with `ValidationError` message.
- Pagination: cursor-based `?limit=50&cursor=<opaque>`; response `{ items, nextCursor }`. Default limit 50, max 200.
- Idempotency: `Idempotency-Key` header on all mutations; server stores in `idempotency_keys` with `request_hash`; replay returns stored response; mismatched hash → 409.
- Request IDs: `X-Request-Id` header (generated if absent) propagated to `audit_log.request_id` and logs.
- Rate limits: per-tenant + per-IP, app-level (in-process), defaults 60 req/min for mutations, 300/min reads; 429 with `Retry-After`.
- Content-Type `application/json`; dates `YYYY-MM-DD` (UTC date); timestamps RFC3339.

---

## 6. Security and tenancy

- Tenant context established in `TenantGuard` (dev: headers; jwt: verified claims `custom:tenant_id`). `DatabaseService.withTenant` opens transaction and `set_config('app.tenant_id', ..., true)` (transaction-local). Every query goes through it.
- Worker establishes tenant context per job: reads `tenant_id` from job payload, calls `withTenant` for all DB writes. Platform jobs (provisioning, global packs) use `withPlatform` (owner role) and must not read tenant payroll data.
- Owner role (`hrms_owner`/postgres) never touches tenant data in normal operation; only migrations, provisioning, global pack seeding.
- RLS `FORCE ROW LEVEL SECURITY` on all tenant tables; app role `NOBYPASSRLS`; unset context → zero rows.
- Every index leads with `tenant_id`.
- **The SCOPE is in the SQL, not in the browser.** A user may be bound to one employee (self-service: their own payslips, attendance and leave) or to one legal entity (their own runs); the binding comes from the `memberships` row, and the headers that carry a scope are a development convenience that production ignores. A refusal is audited (ADR-015, ADR-016).
- **Every request is rate limited, and the limit is keyed by the verified identity.** The sign-in paths are limited by IP before the body is parsed; every other route is limited in the guard, after the identity is resolved. Deny by default: a route with no configured limit still has one, and a limiter that cannot reach its store refuses the request (ADR-016).
- **A retried mutation acts once.** The `Idempotency-Key` header plus a hash of the method, path and body: the same key replays the original response, a different body under the same key is a 409, and a claim left behind by a process that died is taken over after two minutes (ADR-016).

---

## 7. Local vs production topology

**Local:** Docker Compose Postgres on host port 55432 (see db/docker-compose.yml), API via `tsx` (port 3000), worker optional. Owner URL `postgres://postgres:...@localhost:55432/hrms`, app URL `postgres://hrms_app:...@localhost:55432/hrms`.

**Production:** ECS Fargate API + worker, internal PgBouncer (transaction mode), RDS Postgres 17, S3, CloudFront, ALB, WAF, Cognito.

**Must stay identical:** RLS policies, role privileges, migration set, PgBouncer transaction mode, money types, engine version, rule-pack versions, hash algorithms. Only infra differs.