# Feature matrix — evidence, not claims

Baseline commit: **fbda316** (main). Environment: Windows 11 Home, Docker Desktop WSL2, Postgres
17.12 container, Node 26, 8 GB RAM. Every status below was checked against that commit by the
commands in §Verification. A schema, a controller stub, a page or a summary is **not** `DONE`.

Status vocabulary: `DONE` (working journey with tests), `PARTIAL`, `MISSING`,
`BLOCKED_EXTERNAL` (needs a human: credentials, portal, bank, device, SME), `UNVERIFIED`
(implemented but never proven against the real thing).

---

## 1. The payroll wedge

| Capability | DB | Engine | API | Worker | Web | Tests | External validation | Status | Next action |
|---|---|---|---|---|---|---|---|---|---|
| Money model (bigint paise, named rounding) | n/a | ✔ | ✔ | ✔ | ✔ | 8 + property suite | n/a | **DONE** | — |
| Deterministic payroll engine + hashes | n/a | ✔ | ✔ | ✔ | ✔ | 3,000+ generated + golden | n/a | **DONE** | — |
| Wage base (Code on Wages s.2(y) 50% rule) | n/a | ✔ | ✔ | ✔ | — | ✔ incl. MoLE illustration | SME sign-off pending | **DONE** (law unverified by SME) | SME review |
| PF / EPS / EDLI / admin | n/a | ✔ | ✔ | ✔ | ✔ | ✔ incl. Sep-2026 split | EPFO portal not run | **UNVERIFIED** | Portal dry run |
| ESI | n/a | ✔ | ✔ | ✔ | ✔ | ✔ | portal reading differs (gross vs wages) | **UNVERIFIED** | SME decision |
| Professional tax - 36 states/UTs | n/a | ? | ? | ? | ? | 29 state vectors | 6 states deliberately unencoded | **PARTIAL** | Meghalaya, Sikkim, Manipur, Jharkhand, Puducherry and TN outside Greater Chennai have no verified rate set: each local body sets its own scale, so encoding one would be invention |
| Labour welfare fund - 16 charging states | n/a | ? | ? | ? | ? | 17 packs | Kerala Shops & CE fund not modelled | **PARTIAL** | Kerala LWF (Act 1975 s.15(1), as amended 2021) encoded at 45 + 45 rupees per half-year; the separate Kerala S&E fund needs a second pack per state |
| TDS (ITA 2025, both regimes, 87A relief) | n/a | ✔ | ✔ | ✔ | ✔ | ✔ | RPU/FVU never run | **UNVERIFIED** | SME + Form 138 spec |
| Gratuity / statutory bonus provisions | n/a | ✔ | ✔ | ✔ | ✔ | ✔ | — | **DONE** (provision only) | — |
| Rule-packs, effective-dated, tenant overrides | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ + cache-invalidation test | — | **DONE** | — |
| Salary versions (ChangeSet, effective-dated) | ✔ | n/a | ✔ | — | ✔ | ✔ | — | **DONE** | Mid-period split (see §6) |
| Payroll run: compute + persist + statements | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ incl. live HTTP flow | — | **DONE** | Worker-queued runs (Phase 2) |
| Payroll preview | n/a | yes | yes | - | yes | yes | - | **DONE** (bounded <=100) | the preview is bounded | - |
| Pre-flight validation report | yes | n/a | yes | - | yes | yes | - | **DONE** | before the month is run, the tool says what is wrong with the data: per employee, with the severity the RUN itself would use (what refuses a run is a BLOCKER, what the run warns about is a WARNING), what to do about it, and the report is kept so "this was wrong yesterday and is still wrong today" is answerable | - |
| Maker-checker approval | yes | n/a | yes | yes | - | yes | - | **DONE** | blockers, a negative net and an invalid state refuse the approval; the warnings must be acknowledged explicitly and the acknowledgement is audited | - |
| Payroll lock | yes | n/a | yes | - | yes | yes | - | **DONE** | Lock re-checks blockers and net pay; only an APPROVED run locks |
| Blockers as financial gates | - | yes | yes | yes | yes | yes | - | **DONE** | Approval and lock refuse blockers, negative net and invalid state; warnings need an audited acknowledgement |
| Duplicate-obligation prevention / idempotency | yes | n/a | yes | yes | - | yes | - | **DONE** | Request-hash idempotency, one active run per tenant/period/entity, supersession status, per-employee payment-obligation ledger, serialised bank batches |
| Complete snapshot (one-time, loans, TDS declarations) | yes | yes | yes | yes | - | yes | - | **DONE** | Saved TDS declarations and one-time entries enter the same computation path; missing salary or attendance is refused, never assumed |
| Frozen run manifest (packs, policy, hashes) | yes | n/a | yes | yes | - | yes | - | **DONE** | Period, entity, policy, resolved pack versions, engine version and input/result hashes persisted on the run; retries verify the frozen hash |
| Arrears / retro recomputation | yes | n/a | yes | yes | - | yes | - | **DONE** | a backdated revision produces traced ARREARS lines, paid exactly once (the key is the employee, the revision and the source period), and a locked run is never restated | - |
| Loans / advances / F&F / off-cycle runs | partial | n/a | yes | yes | - | yes | - | **PARTIAL** | a loan has an exact EMI schedule and its instalment is deducted once, committed by the approval; a full-and-final settlement is a distinct run kind with terminal dues from the last drawn wages; an off-cycle run uses the law of ITS period; **FBP is a per-day allowance** paid for the days in service and reduced by a LOP day; a reimbursement is a one-time earning OUTSIDE the wages add-back and outside the TDS projection; the leave balance and the notice period are not in the data model, so those dues warn instead of being assumed | the leave balance and the notice period |
| Variance attribution (run vs previous) | - | - | yes | - | yes | yes | - | **DONE** | the run page attributes the difference per employee AND per component against the previous run of the same entity: a component present in only one run is still a row (the missing side is zero, never a silence), every delta is current minus previous to the paisa, and each row can be classified DATA/RULE/BUG with a mandatory note that is audited. Unclassified rows are counted and shown, never hidden. The money columns are immutable; only the explanation can be attached later | - |
| Payslip HTML (print-ready, trace-backed) | ✔ | n/a | ✔ | — | ✔ | ✔ | — | **DONE** | — |
| Payslip PDF / bulk release / S3 artifacts | yes | n/a | yes | yes | - | yes | - | **PARTIAL** | the payslip renders as HTML/text/JSON **and as a real PDF** (PDFKit): the same `PayslipModel`, the same sections and the same paise, written to a file that is **byte-identical for the same model** (the creation date is pinned, the streams are uncompressed and the embedded font is fixed), so it can be hashed, archived and emailed as an attachment. `GET /v1/payroll/payslips/:employeeId/pdf` is tenant-scoped and RBAC-checked like every other route. **Releasing a LOCKED run** generates a payslip per employee, queues it for delivery (mail, file or no-op) and records the delivery status, so a failure on one employee never stops the rest and nothing is sent twice. The mail channel is **Nodemailer** (MIT): TLS (implicit on 465, STARTTLS on 587), SMTP AUTH, MIME and attachments - the raw-socket adapter that wrote SMTP verbs onto a plain socket is gone, and a server that refuses a message now fails the delivery instead of being counted as sent. `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS` and `MAIL_FROM` configure it; without `SMTP_HOST` the release writes the payslip and its PDF to the file store | the S3 artifact store and the SMTP server itself |
| Bank files (HDFC/SBI/ICICI/AXIS/CSV) | yes | n/a | yes | yes | - | yes | - | **UNVERIFIED, gated** | the layouts are coded but no bank has confirmed them: every export says so in its response, and sending a file is switched off for a tenant until the bank_payment feature is on. **Every IFSC is checked against the RBI-derived directory** (razorpay/ifsc, MIT, bundled offline) before a bank account is stored and before a file is built: the regex comes first, then the lookup, and a code that names no branch is refused while it can still be corrected - not by the bank, after the payroll is locked | a bank template and a validation contact |
| Disbursement state machine | ✔ | n/a | ✔ | — | ✔ | ✔ | — | **DONE** (logic) | Wire to real bank |
| Statutory exports (ECR/ESI/PT/LWF/TDS statement/register) | yes | n/a | yes | yes | - | yes | - | **UNVERIFIED** | ECR is in the published `#~#` layout; ESI is a real **spreadsheet** (`.xlsx`, the six columns the portal is said to want, with the money in numeric cells) as well as a CSV, and both are built from the same rows so they cannot disagree; the TDS statement names the form and the section of the run's own tax year (Form 24Q / s.192 for FY 2025-26 and earlier, Form 138 / s.392(1) of the Income-tax Act 2025 from FY 2026-27) in the file name, the header and the Section column, and the screen shows the same form - but it is still fixed-width + FVU away from a return, so every export response says its layout is unvalidated, and the workbook carries that truth in its headers too | portal logins and the exact templates |
| Compliance calendar / challan status | yes | n/a | yes | yes | - | yes | - | **DONE** | what is due, when and whether it has been filed; the amount comes from the run, never recomputed; a filing keeps its reference and a correction keeps the earlier record; a filing with a different amount shows the difference in paise; the file formats stay marked unverified | - |
| Parallel-run reconciliation workspace | yes | n/a | yes | yes | - | yes | - | **DONE** | the incumbent file is imported, compared per employee and component, classified DATA / RULE / BUG with a note, and the report is hashed; **rehearsed end to end** against a synthetic file | the client's own file |

## 2. Attendance and leave

| Capability | DB | API | Web | Tests | External validation | Status | Next action |
|---|---|---|---|---|---|---|---|
| Attendance day rows + summary | ✔ | ✔ | ✔ | ✔ | — | **DONE** | — |
| Manual day entry / day grid | yes | n/a | yes | yes | - | yes | - | **DONE** | the day grid marks and saves days and the change survives a reload - the browser journey proves it | - |
| CSV import (idempotent) | yes | n/a | yes | yes | - | yes | - | **DONE** | the API imports employees, salary versions, attendance, bank accounts (pending approval) and tax declarations from a CSV **or from a real `.xlsx` workbook** (the workbook is read as a workbook - typed cells, dates, numbers - and reaches the same rows, the same column mappings and the same row-level errors as the CSV); the UI has an import page with the column reference and a template; a re-import is idempotent | - |
| Period lock | yes | n/a | yes | yes | - | yes | - | **DONE** | the lock is enforced in the database: a locked day may only be unlocked, never changed | - |
| Biometric device ingestion | yes | n/a | yes | yes | - | yes | - | **DONE** | devices are registered with a credential shown once and stored hashed; a batch is idempotent, a punch is deduped, a clock-skewed punch is refused with a reason, the device's local time is converted with its configured offset, and the raw payload is kept for 90 days; the UI registers a device and imports the device's CSV through the same gateway | the device model itself is still unknown |
| Shifts / rosters / holidays | yes | n/a | yes | yes | - | yes | - | **DONE** | the holiday calendar reaches the payroll (a public holiday the sheet does not carry is a HOLIDAY, not an absence) and the shift roster is effective-dated: the weekly off comes from the roster, a sheet that disagrees with it is reported as a warning and never resolved silently, and a cross-midnight punch belongs to the day the shift started | - |
| Leave types / ledger / accrual | yes | n/a | yes | yes | - | yes | - | **DONE** | leave types with accrual, eligibility, carry-forward and lapse; the ledger is append-only and the balance is the sum of it; an approved request makes the day PAID_LEAVE so the employee is paid for it; encashment is paid through the payroll and is NOT wages (it does not dilute the 50 % add-back) | - |
| Leave request -> approve -> payroll | yes | n/a | yes | yes | - | yes | - | **DONE** | the ledger is append-only, the balance is its sum, an approved request makes the day PAID_LEAVE so the employee is paid for it, and the carry-forward and lapse rules are enforced | - |
| Regularization with maker-checker | yes | n/a | yes | yes | - | yes | - | **DONE** | a manager raises a request with a reason; a SECOND person approves it; only the approval changes the day, unlocking the locked day and re-locking it in the same transaction with the original values kept; a PENDING request never changes what the payroll pays | - |
| Cross-midnight / timezone day computation | yes (library) | yes | yes | yes | yes | yes | - | **DONE** (for the India scope) | a punch is WALL-CLOCK local time at the work location and is assigned to the SHIFT day, honouring the roster's day boundary: the 02:00 out belongs to the 22:00 shift that started the previous evening, and the sheet proves no punch lands on the next day (`packages/attendance-sheet/test/sheet.test.ts`). The deliberate limitation: one sheet carries one wall clock, so a location in another time zone would need its own sheet - correct for an India-only pilot, not a general time-zone engine | - |

## 3. Platform, security and operations

| Capability | Status | Evidence / gap | Next action |
|---|---|---|---|
| Tenant isolation (RLS + FORCE + tenant FKs) | yes | n/a | yes | yes | - | yes | - | **DONE** | 100 checks, 0 failures, live Postgres; the identity tables have their own isolation rules (ADR-014) |
| Append-only money and audit tables | **DONE** | triggers + revoked privileges | — |
| Audit log hash chain + verification | **DONE** | `/v1/audit/verify` walks the chain and reports the first break; `/v1/audit` is now searchable by entity, entity id, actor, action and date range with cursor pagination, and `/audit` renders it with a Verify chain action. **The changes that move money are audited too**: a salary version, a bank account (the account number masked), a loan, a reimbursement, a flexible-benefit allowance and every leave change write a row in the SAME transaction as the change - so the evidence cannot drift from the money. The search is **index-driven and measured**: the filter is a plain equality when it is present (the nullable-parameter shape discarded 96 rows per search), the list reads fifty rows from `(tenant_id, id DESC)` instead of sorting the tenant's whole trail, and `tests/load/query-plans.mjs` fails if any of that stops being true | - |
| Maker-checker (bank, payroll, rule-pack) | yes | n/a | yes | - | yes | yes | - | **DONE** | Rule packs, payroll runs, bank accounts and bank files are all two-actor: the approver and the sender must differ from the maker |
| Production login (Cognito OIDC + PKCE, HttpOnly session) | yes | n/a | yes | yes | - | yes | - | **DONE** | Hosted UI + PKCE S256, the browser holds no token, the session cookie is HttpOnly/Secure/SameSite=Lax; a production process refuses to start without SESSION_SECRET. **The path is now RUN, not assumed**: a local identity stand-in (tools/oidc-stand-in.mjs) speaks the protocol, the API's own verifier accepts its tokens and refuses a wrong audience, a wrong signature, an expired token and a bad PKCE verifier (10/10), and a browser drives the whole flow - hosted UI, code, PKCE, HttpOnly cookie on the shared parent domain, no token in web storage, and **a request carrying the dev headers refused with 401** (9/9, ADR-018) |
| Dev headers impossible in production | yes | n/a | yes | yes | - | yes | - | **DONE** | AUTH_MODE must be explicit; a production process refuses to start without complete Cognito configuration |
| Server-side authorization on every route | yes | n/a | yes | yes | - | yes | - | **DONE** | the roles are checked on the server and the SCOPE is in the SQL: a user may be bound to one employee (self-service: their own payslips, attendance and leave) or to one legal entity (their own runs). The binding comes from the `memberships` row and is cached for five seconds (a binding change takes effect within that window - strictly better than the eight-hour session); the headers that carry a scope are a development convenience and are NEVER used as a fallback in production, where a scope lookup that cannot answer REFUSES the request rather than granting unrestricted access. A refusal is audited | - |
| Sensitive-data masking / encryption | yes | n/a | yes | yes | - | yes | - | **DONE** | the bank and account numbers are masked in every response; the PAN, UAN, Aadhaar reference and ESI IP number are ENCRYPTED at rest with AES-256-GCM (a versioned, authenticated envelope) under a key from the environment - without it the process refuses to start - and the exports still carry the real values | - |
| DPDP workflows (notice/consent/retention/erasure) | yes | n/a | yes | yes | - | yes | - | **DONE** | the privacy notice is versioned and a consent records the version; a withdrawal is recorded, never deleted; an access request answers what is held; an erasure request erases the biometric punches and KEEPS the payroll records, with the 8-year books-and-records floor and the law written into the answer | - |
| Idempotency keys on mutations | yes | n/a | yes | yes | - | yes | - | **DONE** | every retryable mutation accepts an `Idempotency-Key` header: the same key with the same body replays the ORIGINAL response instead of acting twice (one employee, one salary version, one loan), the same key with a DIFFERENT body is a 409 that names the mistake, a request still in flight is a 409, and a claim left behind by a process that died is taken over after two minutes so the retry a client makes after a crash is not the one request that can never be retried. A replay is audited. The key is a tenant row, so one tenant's key cannot read another's response | - |
| Worker: leased, resumable jobs | **DONE** (logic) | end-to-end job test | Queue real runs (Phase 2) |
| Deployment env contract (Terraform and code) | yes | n/a | yes | yes | - | yes | - | **DONE** | DATABASE_URL (owner) and APP_DATABASE_URL (app role via PgBouncer) now match on both sides; CI checks it |
| Web hosting path in Terraform | yes | n/a | yes | yes | - | yes | - | **DONE** | The web app is containerised and deployed as an ECS service behind the ALB; CI builds and pushes all three images |
| CI (tests, RLS, builds, Terraform) | yes | n/a | n/a | n/a | yes | yes | - | **DONE** | Typecheck, unit tests, web typecheck/build, DB integration, RLS verification, both images + smoke test, Terraform fmt/init/validate |
| Remote Terraform state / OIDC deploy | **DONE** (the procedure AND the deploy) | `infra/scripts/bootstrap-backend.{sh,ps1}`, `terraform init -backend-config=backend.hcl` | **the pilot is DEPLOYED** (19 Dec 2026, account 932432120879, `ap-south-1`): 101 resources applied from a remote S3 state with a DynamoDB lock, and the stack answers at `https://d2fra7jilxrhj8.cloudfront.net` - the web app and the API on one CloudFront hostname, the ALB splitting them by path. **20 of 20 deployed checks pass** (`tools/deployed-check.mjs`): the edge, the origin, the four ECS services, 44 migrations on 68 tables, the app role, the hosted UI, the callback URL, and the three behaviours (Secure cookie, 401 on an unauthenticated request, CORS on the deployed origin). The code is on GitHub (`github.com/shauryaojaswa/hrms-pilot`) | a client domain instead of the CloudFront test hostname |
| Observability (structured logs, alerts) | yes | n/a | yes | - | yes | yes | - | **DONE** | One JSON object per line with a request id that is echoed and propagated to the worker; the CloudWatch dashboard and **eight** alarms exist (5xx, unhealthy target, API CPU, API memory, RDS CPU, free storage, web CPU, and the topic that carries them) - the memory alarm is the early warning for the OOM kill the export bound prevents. `docs/SUPPORT-OWNERSHIP.md` says who answers each alarm, what the month-end rules are, and what we never say | a request trace across services |
| Backup / PITR restore drill | yes | n/a | yes | yes | - | yes | - | **DONE** (the procedure) | the drill is rehearsed locally: dump, restore into a scratch database, run the isolation proof against the RESTORED copy (**121 checks, 0 failures** - a restore that loses the row-level security is not a restore), compare the row counts, drop the scratch. **Measured on 18 Dec 2026: the drill passed in 10 seconds** (2,885 employees). The AWS drill against a PITR snapshot still needs credentials, and it is the only thing standing between "the procedure exists" and a measured RTO - `docs/RPO-RTO.md` says exactly which number is a promise and which is a measurement | the AWS drill |
| Tenant-safe caching with explicit invalidation | yes | n/a | yes | - | - | yes (unit + integration) | - | **DONE** | there are exactly **two** caches over tenant data and both are keyed by the tenant: the effective rule packs (`Map<tenantId>`) and the scope bindings (`Map<tenantId|userId>`). Each has an explicit invalidation - a published pack drops the tenant's cached copy **immediately** (a new rule must not wait five seconds to apply), and a binding change drops that user's cached scope (so a revoked scope takes effect at once). Nothing else is cached: the payroll totals are read from the statements, never from a cached answer, and a payroll response is sent with `Cache-Control: no-store`. A cache without a tenant in its key would be a leak, so there is none | - |
| Bounded exports | yes | n/a | yes | - | - | yes (integration) | - | **DONE** | the statutory export is built in the API task - the statements, the money lines WITH their traces and the frozen snapshot - and its cost per employee is a constant (measured: 818,692 bytes of trace and 281,400 bytes of snapshot for a 200-employee run, ~30 KB per employee parsed). So the export is **bounded at 2,000 employees** and REFUSES above it with a message that names the headcount, the limit and the way out (the worker streams the file to disk, ADR-011) - a payroll officer gets a 413 they can act on, not a killed task. The limit is configuration, and the refusal is proved end to end | the worker path for a tenant larger than the bound |
| Rate limits / quotas | yes | n/a | yes | - | yes | yes | - | **DONE** | limits are counted per route class and per VERIFIED identity (tenant + user) for the ordinary routes, and per IP for the sign-in paths, which have no identity yet; a tenant's own limits can be overridden in its feature flags and take effect on the very next request. Deny by default: a route with no configured limit still has one, a limiter that cannot reach its store refuses the request rather than letting it through unlimited, and the readiness probe is never rate limited (a probe that can be throttled marks a healthy pod unready exactly when traffic is high). The counters live in Postgres, so two API tasks share them. The sign-in bucket is keyed by the **client's** address: the app trusts exactly one proxy hop, because the API is only reachable through the ALB and the socket's address would otherwise be the load balancer's - one client's flood would then throttle every client's sign-in. A test proves it: one client's flood is limited and **another** client's request is not | - |
| Measured query plans + growth triggers | yes | n/a | yes | - | - | yes (drills) | - | **DONE** (the measurement) | every hot path is planned by `tests/load/query-plans.mjs` as the app role with RLS on, in a custom plan AND in a generic plan, and the drill fails when a path stops being an index scan or the audit search starts discarding rows. `tests/load/growth-projection.mjs` measures the write rates and projects them: at 200 employees x 10 tenants x 3 years the largest table reaches 7.2M rows against a 20M trigger, so **no partitioning, no rollup table and no replica** - and the trigger for each of them is written down in ADR-017 rather than left to a mood | the AWS deploy, then the drill against the deployed database |

## 3a. Pilot vertical slice (Phase 2)

| Capability | Status | Evidence / gap | Next action |
|---|---|---|---|
| 200 employees through the whole cycle with no developer SQL | yes | n/a | 200 employees, 200 salary versions, 6,000 attendance days imported through the API; the month run, approved by a second person, locked and turned into a bank file; the run takes 5.2 s and the whole cycle 19.4 s | `tests/load/pilot-run.mjs` |
| Every rupee traceable | yes | n/a | every statement has lines, every line has a trace, and the statement totals equal the run totals and the bank control total | the same run |
| Parallel-run reconciliation (import the incumbent, compare, classify, sign) | yes | n/a | one comparison row per employee per component, classified DATA / RULE / BUG with a note; the report is hashed so a later reader can tell it was not edited; **rehearsed end to end** with a synthetic incumbent file: exactly the difference we introduced, to the paisa | run it against the client's own file |
| Mid-period salary revision, split and traced | yes | n/a | a revision inside the period is paid in slices, each prorated, and the line trace shows which slice produced which amount | - |
| Arrears from a backdated revision, paid exactly once | yes | n/a | a backdated revision produces ARREARS lines with a trace to the version that caused them; the paid-once key makes a retry or a later period unable to pay them twice | - |
| The heavy run on the worker (resumable, chunked, per-tenant fair) | yes | n/a | the run is enqueued and computed on the worker in chunks of 25 employees; the progress is visible, a chunk can be re-claimed without duplicating a statement, and a half-finished run can never be approved; **measured**: killing the worker mid-month still finishes the month once, and three tenants queued together take turns | a worker under sustained load with many tenants |
| The import brings everything the pilot needs | yes | n/a | employees, salary versions, attendance, bank accounts (as PENDING_APPROVAL, so a second person still approves them) and TDS declarations; an amount in the file is converted from rupees to paise exactly, and an unreadable amount is refused rather than guessed | the pilot measurement used a file without bank or TDS columns, so those columns are covered by their own tests only |
| Off-cycle runs, mid-month exit, full-and-final | yes | n/a | a joiner is paid for the days in service and the rules see the shortened month; someone who leaves is paid up to that day and is not charged for the days after; a full-and-final settlement is a distinct run kind with terminal dues (gratuity, leave encashment, notice pay) computed from the last drawn wages; an off-cycle run uses the law and the rule packs of ITS period | the leave balance and the notice period are not in the data model, so those dues raise a warning instead of being assumed |
## 4. Wider HRMS suite (deliberately not started)

Onboarding workflows, confirmation/transfer/separation, document vault, letters,
standard reports, expenses,

**Tenant administration is NOT in that list any more.** A client administrator can list the
tenant's users, bind a user to roles and to a scope (an employee, a legal entity, or neither -
which is what makes someone a tenant administrator), change a role, deactivate a user (which
REVOKES their sessions - a deactivated employee must not keep reading their own payslip on an
old cookie), and read and change the tenant's feature flags, including the ones the rate
limiter and the bank payment read. Every one of those changes is audited in the same
transaction as the change itself.

**Manager self-service and the action inbox are NOT in that list any more.** A user bound to an
employee is the manager of everyone whose `manager_id` is that employee: they see their team with
its attendance and pending items, and ONE inbox of everything awaiting them (leave requests and
regularizations). The scope is enforced in the SERVICE - a manager may approve only their own
reports, and an attempt on another manager's report is refused with a 403 and audited. A cycle in
the reporting line is refused. An unrestricted administrator still approves anything, exactly as
before.
recruitment, performance, helpdesk, assets, engagement, accounting integrations, native mobile,
SAML/SCIM, advanced analytics, AI assistance — all **MISSING** by design until the
payroll/attendance gates are green (Phase 6).

**Employee self-service is NOT in that list any more**: an employee bound to an employee record
can see their own record, their own payslips (with the gross, the deductions and the net), their
own attendance for the period, their own leave balance and their own salary versions, and nothing
else — asking for another employee's id is refused with a 403 by the API, not hidden by the page.

## 5. Verification (what was run at the baseline commit)

| Check | Command | Result |
|---|---|---|
| Unit + integration | `npm test` | **3,355 passed**, 57 files |
| Type check (api/worker/packages) | `npx tsc -p tsconfig.json --noEmit` | clean |
| Type check (web) | `npm run typecheck:web` | clean |
| Type check (e2e) | `npm run typecheck:e2e` | clean |
| Tenant isolation | `node db/scripts/verify-rls.mjs` | **121 checks, 0 failures** |
| Migrations | `node db/scripts/migrate.mjs --status` | 20 applied (0022 identity sessions) |
| Web production build | `npm run build -w @hrms/web` | 20 routes (incl. /auth/callback) |
| Containers | `docker build --build-arg APP=api|worker .` + `apps/web/Dockerfile` | all three build |
| Terraform | `terraform fmt -check` / `validate` | clean / valid |
| Browser journeys | `npx playwright test` (apps/web) | **21 passed, 0 failed** - every journey runs against a production build, with the payroll worker running, and the suite runs in CI too |
| Load (300 VU read) | `tests/load/load.mjs` | 169 rps, p95 1.2 s (target 300 ms) — see report |
| Query plans | `node tests/load/query-plans.mjs` | **9 hot-path plans hold** (custom and generic) |
| Growth | `node tests/load/growth-projection.mjs` | no ADR-017 trigger crossed |

## 6. Known defects carried into Phase 0

1. ~~Payroll lock endpoint missing~~ ? **closed**: POST /v1/payroll/runs/:id/lock with gates.
2. ~~Blockers do not gate approval~~ ? **closed** (agent lane).
3. ~~Duplicate salary obligations~~ ? **closed** (agent lane).
4. ~~Snapshot hard-codes empty one-time/loans/TDS~~ ? **closed** (agent lane).
5. ~~TDS annual-exemption sign error~~ ? **closed**: verified real, fixed, regression test added.
6. ~~Attendance lock not enforced in SQL~~ ? **closed**: a locked day can only be unlocked, never changed.
7. ~~Mid-period salary revision~~ - **closed**: the period is paid in slices, each prorated, and the trace shows which slice produced which amount; a backdated revision produces arrears that are paid exactly once.
8. ~~Rule-pack approver is a caller-supplied UUID~~ ? **closed**: propose ? a different authenticated user approves; structural validation before storage.
9. ~~Playwright journeys fail; some specs swallow assertion failures~~ - **closed**: the specs assert real outcomes, with no swallowed assertions and no arbitrary sleeps; the suite result is in the continuation log.
10. ~~Deployment env contract mismatch~~ ? **closed** (agent lane); dev auth now fails closed outside development.
11. ~~Session store lived in process memory~~ - **closed**: an in-process map signs users out at random as soon as the API runs more than one task. Sessions and pending authorisation requests now live in Postgres, the database enforces who may read them (ADR-014), and the signing secret has no default in production.
12. ~~The browser held a bearer token in localStorage~~ - **closed**: the browser holds no token at all; the session lives in an HttpOnly cookie and the API is the only authority.
13. **The web app and the API need a shared cookie domain** (`COOKIE_DOMAIN`): without it the web app never sees the session cookie and the sign-in loop never ends. Terraform sets it to the parent of the two hosts.
14. **Roles are frozen for the life of a session** (8 hours): a role change or an offboarding takes effect when the session is destroyed, not immediately.
15. **A run refuses to start when one employee is not ready** (no salary version, no attendance sheet, or a sheet that does not cover the days in service): the API answers with a 400 that names the employee and what is missing - and the pre-flight report now tells the manager every one of them at once, with what to do, before the month is run. The run itself still refuses: nothing is assumed.
16. **The worker never started on a path with a space in it** (`file:///${argv[1]}` does not match `import.meta.url` when the path is percent-encoded): the queue was never drained and every run sat at COMPUTING. The check now uses `pathToFileURL`.
17. **An imported amount was read as paise when the file stated rupees**: 50,000 rupees of declared rent became 500 rupees, and the HRA exemption collapsed a hundredfold. A column whose header says paise holds paise; every other money column is converted exactly, and an unreadable amount is refused.
18. **A worker that died stranded the month**: the job stayed LEASED, the claim only ever took a PENDING job, so the payroll of 200 employees stopped silently with no error anywhere. The claim now takes a job whose lease has expired, and the drill in `tests/load/worker-drill.mjs` kills the worker mid-month to prove it: the month finishes with exactly one statement, one obligation and one set of lines per employee.
19. ~~The browser cached the API's answers~~ - **closed**: a `304 Not Modified` with no body left the page empty, so a journey failed for a reason that had nothing to do with the product. A payroll response is now `no-store`.
20. ~~The CSV fallback demanded the device's secret~~ - **closed**: the operator uploading a device's export has no reason to hold the device's credential, so the pilot's manual path was closed.
21. ~~The devices page read the locations as an array~~ - **closed**: the API answers `{ items }`, so the select was empty and registration was impossible.
22. ~~A shared form component crashed three screens~~ - **closed**: the component rendered its own `<input>` and spread any child element onto it, which React rejects - so the audit trail, the compliance calendar and the reconciliation workspace all failed with "a client-side exception has occurred". Nothing caught it, because no journey opened those screens. `e2e/pages.spec.ts` now visits every route and fails if any of them renders the error screen.
23. ~~Four screens parsed money with a bare `BigInt`~~ - **closed**: `BigInt` throws on anything that is not an integer string, and a money display that throws is a blank page. One shared, safe parser now serves every screen.
24. ~~Eight built pages had no link in the navigation~~ - **closed**: a page nobody can reach is not a feature. The two duplicated navigation lists are now one, and the audit trail, pre-flight report, compliance calendar, reconciliation workspace, devices, privacy, leave and self-service are all reachable.
25. ~~The payroll worker died a few seconds after starting~~ - **closed**: the browser suite spawned it DETACHED with its output on a FILE handle, and on Windows that combination exits at once - measured, not guessed (the worker died at t+7s; detached-with-a-pipe, plain-with-a-pipe and plain-with-a-file all survive). The suite then timed out on every journey that needed a run, with a PENDING job nobody had claimed and no error anywhere. The worker is spawned plainly, writes a liveness line every fifteen seconds, and the suite waits for that line before it starts.
26. ~~A pool error could kill the worker or the API~~ - **closed**: a `pg.Pool` with no `error` listener turns an idle-connection error into an unhandled event, and the process exits. Both pools now log the error instead of dying.
27. ~~A database outage signed every user out~~ - **closed**: the guard resolved the session cookie inside a `try` whose `catch` turned ANY failure into a 401 - but resolving a cookie is a DATABASE READ, so an unreachable database was reported to the browser as "you are not signed in", and the web app then sent the user to the identity provider. The deployed logs have it to the second: `/health/ready` answered 503 `database unreachable` at 08:52:56 and 08:53:02, and the burst of 401s that threw every signed-in user out began at 08:53:21. A store that cannot be REACHED is now a **503** (retry); a caller with no credential is still a 401, and it says `no_session` rather than `missing_header` - a browser holds no token, and blaming an `Authorization` header the caller was never supposed to send sent the diagnosis in the wrong direction. Four tests pin it (`apps/api/test/unit/tenant-guard.test.ts`), and `tools/session-probe/` is the tool that proved the cookie, the key and the expiry were all sound.

## 7. External blockers (human input required)

- **Pilot data**: employee master, structures, policies, opening YTD, 2–3 months of incumbent payroll.
- **Payroll SME/counsel**: every open item in `docs/ALGORITHMS.md`; the states the client uses.
- **Biometric device**: model, protocol, credentials, a test device.
- **Bank templates** and a validation contact; **EPFO/ESIC/state/TDS** templates and portal access.
- **AWS**: credentials or OIDC permission, domain/DNS/ACM, notification provider.
- **The alarm subscriber** (the product owner): the eight alarms publish to a topic with no
  subscriber, so an alarm would fire into a void. `tools/deployed-check.mjs` fails until an
  address is subscribed - the gap is deliberately visible.
- **A wider database recovery window** (the product owner): PITR is one day, not seven, because
  RDS refuses more on the free tier. Either upgrade the account and set
  `db_backup_retention_days = 7`, or schedule a daily snapshot and keep a fortnight.
