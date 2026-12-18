# L1 — High-Level Design: The Map

**Source:** `hrms/ARCHITECTURE.md` (§1–§4, §15, §19) · `hrms/docs/DELIVERY-PLAN.md`
**Time:** ~30 min · **Test:** 8 questions at the bottom

---

## 1. The one idea

> An HRMS is **not a database with screens**.
> It is **one deterministic function** that turns *facts about time* into *rupees*,
> wrapped in machinery that makes that function **correct, explainable, and irreversible**.

Everything else in this repo is plumbing around that function:

- the web app exists to *capture facts* and *render rupees*
- the mobile app exists to capture facts when there's no network
- the worker exists so the function doesn't block a human
- the database exists so facts survive
- RLS exists so tenant A's facts never touch tenant B's
- the audit log exists so rupees are defensible
- the rule-packs exist so the law changes without a code release

**✋ STOP — write this in your own words in one sentence. Not mine. Yours.**
_Yours:_

---

## 2. The four questions every HRMS must answer

Strip away all the features and an HRMS answers exactly four questions.

| # | Question | Where the answer lives | Failure if you get it wrong |
|---|----------|------------------------|----------------------------|
| **Q1** | **Who is this person, and what were they back then?** | `core-hr` module + `employee_versions` table | Salary history is wrong → wrong payslips → lawsuits |
| **Q2** | **Did they show up, and how much did they actually earn?** | `attendance` module + `attendance_day` / `attendance_summary` | Attendance wrong → salary wrong → employees don't trust it |
| **Q3** | **How much money, after what law?** | `payroll-engine` package + `rule_packs` table | Wrong deductions → wrong PF/ESI/TDS → regulatory penalty |
| **Q4** | **Did the money reach them, and can we prove it?** | `payroll` module + `bank_files`/`disbursements` + `audit_log` | Money not paid but marked paid → fraud, no recourse |

Now the punchline: **Q1 and Q2 are inputs. Q3 is the crown jewel. Q4 is the trust.**

Most Indian HRMS products are strong at Q1, mediocre at Q2, black-box at Q3, and weakest at Q4.
The entire design of this system is a bet that **winning Q3 and Q4 wins the market**.

> Incumbent weakness (from the source playbook): *"Payroll is a black box; HR re-verifies in Excel."*
> Our answer: every payslip line links to its rule, its inputs, and its rule-pack version.
> **Acceptance criterion: HR verifies 0 lines in Excel.**

---

## 3. The one-page decision (the whole architecture in 9 sentences)

From `ARCHITECTURE.md` §1:

1. Build a **modular monolith** in TypeScript (NestJS).
2. Back it with **one PostgreSQL database** with **Row-Level Security** for multi-tenancy.
3. Run a **separate worker tier** for attendance computation, payroll runs, PDFs and notifications.
4. Put **documents in S3**.
5. Make the **payroll engine a pure, dependency-free library** — deterministic, versioned,
   explainable to the paisa.
6. Make **statutory rules data** (rule-packs), not code.
7. Make **money `bigint` paise** — never floats.
8. Make **all HR facts effective-dated**, so retroactive revisions produce arrears automatically.
9. Feed attendance and leave into payroll through a **locked, immutable input snapshot**.

If you only remember one section of `ARCHITECTURE.md`, remember these 9. Everything else in the
file is evidence for them.

---

## 4. The five non-negotiables (and *why* they cannot wait)

This is the single most important table in the repo. Read the "why it cannot wait" column.

| # | Decision | Why it cannot wait (the real reason) |
|---|----------|----------------------------------------|
| 1 | `tenant_id` + Postgres **RLS on every table from migration 1** | Retrofitting tenancy into payroll ledgers after client #1 is a **rewrite**, not a patch. It costs nothing at 200 users, so there is no tradeoff to weigh. |
| 2 | All money as **`bigint` paise**; rates as `numeric`; **explicit rounding policy per rule** | A float error in payroll is a lawsuit. `0.1 + 0.2 !== 0.3` becomes ₹1 wrong on 200 payslips. This is a **type-level decision on day one**, not a refactor. |
| 3 | **Effective-dated records** (`valid_from/valid_to`, `recorded_at/recorded_until`) on all HR facts | Arrears, "as-of" reporting and audit are **impossible to bolt on** once salary history has been overwritten. You cannot recover a fact you destroyed. |
| 4 | **Append-only ledgers** (leave, payroll lines, audit); runs become **immutable when locked** | Correctness provenance. Corrections are **new rows, never UPDATEs**. Once a run is editable, you can never prove what was paid. |
| 5 | **Deterministic engine + trace tree per rupee + golden dataset in CI** | "Zero mistakes" is a property you **prove on every commit**, not a promise in a sales deck. |

### The meta-lesson (this is the thing to actually learn)

All five share one shape:

> **Retrofit cost is superlinear.** Each decision is cheap at 200 employees and *catastrophic* at
> 20,000. The architect's job is to spend complexity where the cost of being wrong is lowest.

This is why the architecture is "boring" in places. Boring at the right moment is the whole point.

---

## 5. The system map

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
                                  │               └──────────────────────────┘
                     ┌────────────▼───────────┐
                     │  S3 (payslips, docs,   │
                     │  exports) SSE-KMS      │      Observability: OTel →
                     └────────────────────────┘      Grafana/Loki/Tempo + Sentry
```

**Read it as three tiers:**

| Tier | Job | Fails how |
|------|-----|-----------|
| **Edge** (Next.js, RN, device gateway) | Capture facts; render rupees | Cosmetic — people use the old Excel |
| **Core** (NestJS API) | Rules, authorization, orchestration | Wrong decisions get *written down* |
| **Data + Async** (Postgres, worker, S3) | Truth, durability, deferred work | Truth is lost / money computed twice |

> The **API never waits on long work**. Long work (payroll run, PDF, notifications) is a job.
> The API writes the job and returns. That is why there are two deployables and not one.

---

## 6. The monthly payroll flow — the flow that matters

If you understand this flow, you understand the entire system. Everything else is a side quest.

```
1. OPEN        create payroll_period + payroll_run (DRAFT)
2. GATES       attendance LOCKED for period?  leave ledger settled?  inputs complete?
3. SNAPSHOT    freeze inputs → snapshot_hash (sha256 of canonical form)
4. COMPUTE     engine.compute(snapshot) per employee, chunked & parallel (pure)
5. VALIDATE    variance vs prior month, negative net, missing bank/UAN, outlier TDS,
               statutory sanity, sum-reconciliation → exception list BLOCKS progress
6. APPROVE     maker-checker: CALCULATED → VALIDATED → APPROVED (second user)
7. LOCK        inputs + lines immutable (append-only enforced)
8. DISBURSE    bank file → upload → confirmation → reconciliation (saga w/ compensation)
9. STATUTORY   ECR / ESI / PT / LWF / Form 24Q exports, challan tracking
10. PUBLISH    payslip PDFs → ESS; notifications out; period CLOSED
```

### The four ideas hiding in this flow

**(a) The gate at step 2.** Payroll refuses to run until attendance is locked for the period.
Not a warning — a refusal. This is what makes the snapshot trustworthy.

**(b) The snapshot at step 3.** All inputs are frozen and hashed *before* any calculation.
`compute()` reads only the snapshot, never the live database. This is what makes the engine pure
and the run reproducible. **A payroll run is a function of a frozen artifact.** Read that twice.

**(c) The validation gate at step 5.** Exceptions *block* progress. A negative net is not shown
to the user with a shrug — it stops the run. This is the difference between a product that
*catches* mistakes and one that *prevents* them.

**(d) The maker-checker at step 6.** The person who computed cannot approve. A second human
must. This is not bureaucracy; it is the single cheapest control against insider fraud, and it
is built as a **platform primitive** reused by bank-detail changes, salary changes, rule-pack
publishing, and disbursement release.

### The run state machine

```
DRAFT → INPUTS_SNAPSHOT → CALCULATING → CALCULATED → VALIDATING → VALIDATED
      → APPROVAL_PENDING → APPROVED → LOCKED → DISBURSING → DISBURSED
      → RECONCILED → CLOSED
(void / reopen only pre-LOCK; post-LOCK corrections = new run + arrears)
```

Read that last line carefully: **after LOCK, nothing changes.** A correction is a *new run*
that references the old one, plus an arrears entry. This is the append-only principle applied
to the whole month.

---

## 7. v1 scope vs. deliberate deferral

### v1 (must ship — the 200-employee client runs payroll on this)

- **Core HR:** employee master (effective-dated), org (legal entity, location, department,
  designation, grade, cost centre, manager), onboarding, document vault, separation.
- **Attendance:** punch ingestion from biometric devices + web check-in + bulk import,
  shifts/rosters, holiday calendars, day-computation worker, overtime, regularization.
- **Leave:** configurable types, accrual/grant/carry-forward, double-entry ledger, multi-level
  approval, LOP mapping.
- **Payroll:** salary structures & component formula DAG, attendance-linked pay computation,
  LOP deduction, overtime pay, arrears, full & final settlement, advances/loans, reimbursements.
- **Statutory:** EPF, ESI, PT (multi-state), LWF, gratuity provision, statutory bonus,
  TDS (old + new regime, HRA/LTA exemptions, 80C/80D, marginal relief), ECR/challan exports, Form 16.
- **Money movement:** bank file generation per bank, disbursement reconciliation, payslip PDFs.
- **Workflow:** unified action inbox, configurable approval chains, maker-checker, notifications.
- **Reporting:** in-app report builder + standard reports + CSV/XLSX/PDF export.
- **Platform:** audit trail, RBAC+ABAC, tenant admin, feature flags, observability, backups.

### Deferred — and the trigger that un-defers each

| Deferred | Trigger to build it |
|-----------|--------------------|
| Native mobile app (offline-first) | v1.1. Field workforce is the second client segment. |
| Recruitment (ATS), Performance (PMS), Helpdesk, Engagement, Asset mgmt | v1.2+. Scope creep is risk #4. Payroll perfection first. |
| ClickHouse, OpenSearch, Temporal, Redis, Kafka | Explicit triggers in `ARCHITECTURE.md` §15. |
| SAML SSO + SCIM | When an enterprise prospect demands it. |
| Face-match attendance, liveness, Play Integrity | When blue-collar/selfie attendance is sold. |
| DB-per-tenant enterprise tier | When a client demands physical isolation. |
| AI assistant ("explain this rupee" chat) | The explainability **data** exists from day one; the chat UI is trivial later. |

> **The mindset:** every deferral has a **written trigger**. *Deferral is a strategy, not an
> oversight.* If you ever propose adding something without a trigger, that is a red flag in
> this codebase. It is also exactly the discipline that stops a 5-person team from becoming a
> 5-person team maintaining 25 services.

### Where v1 stands — 18 Dec 2026 (check the map against the build)

The list above is the **target**. This is the **state**, so you can see which promises the code
actually keeps. Read the third column as "what would prove it".

| v1 area | State now | What proves it |
|---|---|---|
| Employee master, effective-dated salary, org | **built** | `apps/api/src/employees` — versions are effective-dated, not overwritten |
| Attendance: punch ingestion, roster, holiday, regularization | **built** | the device gateway, the shift roster (the weekly off comes from the roster, not an assumption), the maker-checked regularization |
| Leave: types, accrual, ledger, approval | **built** | `apps/api/src/leave` — the ledger is append-only and the balance is its sum |
| Payroll: computation, LOP, arrears, F&F, loans, reimbursements | **built** | `packages/payroll-engine` is pure and deterministic; money is `bigint` paise end to end |
| Statutory: PF, ESI, PT, LWF, gratuity, bonus, TDS | **built, UNVERIFIED against the portals** | the rule packs carry citations; **six states are deliberately unencoded** because no verified rate set exists — inventing one is the failure mode to watch |
| Money movement: bank file, disbursement, payslips | **built, UNVERIFIED against the banks** | the file is behind a tenant feature flag, off by default, until a bank validates it |
| Workflow: action inbox, approval chains, maker-checker | **built** | the manager's one inbox; approvals are scoped in the service, never in the page |
| Reporting: report builder, exports | **partly** — standard exports and the audit trail are built; the safe report builder is not | `docs/FEATURE-MATRIX.md` is the honest ledger |
| Platform: audit trail, RBAC+scope, tenant admin, feature flags | **built** | the scope is in the SQL; the audit log is hash-chained; money-changing writes are audited in the same transaction |
| Observability | **partly** | structured logs with a request id; the CloudWatch dashboard exists; a request trace across services does not |
| **Tenant #2+ (repeatable onboarding)** | **the kit is built; the client's data is not** | `apps/api/src/onboarding` applies a template - entities, locations, leave types, statutory registrations - to a new tenant and reports **reconciliation counts and row-level errors**. The test of it is written down in `docs/PHASE-5-PLAN.md`: a new tenant is provisioned from a template, 200 employees are imported with row-level errors, the counts say how many rows were created, skipped and refused, every user's role is bound **through the product**, the bank payment flag starts **off**, and the second tenant's data never appears in the first tenant's queries. |
| **Scale: what happens when the data grows** | **measured, not guessed** | `tests/load/query-plans.mjs` plans every hot path as the app role with RLS on, in a custom plan *and* a generic plan; `tests/load/growth-projection.mjs` measures the write rates and projects them. At 200 employees x 10 tenants x 3 years the largest table reaches 7.2M rows against a 20M trigger, so **no partitioning, no rollup table, no replica** - and the trigger for each is written down in ADR-017 rather than left to a mood. |
| **Parallel run (the gate)** | **the tool exists, the data does not** | `tools/reconcile-incumbent.mjs` profiles the incumbent's own file, refuses an ambiguous unit, maps their column names onto ours, classifies every difference and signs the report. **What it cannot do is invent the client's file.** |

**The three things to notice.**

1. **"Built" and "unverified" are different words, and the second one is the honest one.** Everything
   statutory and every bank file is *computed* and *unverified against the portal that will
   receive it*. The feature flag exists precisely so that an unverified file cannot be used.
2. **The gate is not code.** The parallel run needs the client's own payroll file. No amount of
   engineering substitutes for it — and the tool that consumes it is ready and waiting.
3. **A trigger is a number with a reason, not a feeling.** "Partition when the table gets big" is
   not a decision; "partition `attendance_days` at 20M rows, because a month per partition keeps
   a partition's index small enough to stay in cache on a `db.t4g.micro`" is. The drill exits
   non-zero when a trigger is crossed, so the decision gets revisited by a number.

---

## 8. "Better than incumbents" — the contract

This table is the product strategy disguised as architecture.

| Incumbent weakness | Our architectural answer | Acceptance criterion |
|--------------------|--------------------------|----------------------|
| Payroll is a black box; HR re-verifies in Excel | Every payslip line links to its rule, inputs, versions; "explain this rupee" API | HR verifies **0 lines in Excel**; any rupee clickable |
| "Export to Excel and do it there" | In-app report builder over the live DB | All statutory + management reports render in-app |
| Slow, online-only mobile | Offline-first sync protocol | Punch + leave work with zero connectivity; no lost punches |
| Statutory panic (hardcoded law) | Rule-packs as versioned data with `effective_from` | A PF ceiling change ships as a **data publish, not a code release** |
| Weeks-long, vendor-dependent implementation | Self-service tenant provisioning + importers + config templates | New client live in **< 3 days** |
| APIs are an afterthought | OpenAPI-first, idempotent mutations, webhooks from day one | A third party can run payroll-read integrations without our help |

**Two things to notice:**

1. Every row is an **architectural** answer, not a feature answer. "Explain this rupee" is not
   a UI feature — it is the *trace tree that the engine emits anyway*. Because we built the
   engine to be explainable, the product feature was free.
2. The acceptance criteria are **measurable**. That is what makes this a contract instead of a
   wishlist.

---

## 9. "Never make mistakes" — the correctness machine

Correctness here is an **engineered pipeline**, not a QA phase that runs at the end.

```
1. Golden dataset (300+ scenarios) ......... hand-verified by a payroll expert/CA
2. Property-based tests .................... invariants (Σ lines == totals exactly)
3. Differential testing (parallel run) ..... ₹0 tolerance vs incumbent
4. Rule-pack test vectors ................. every published pack ships with its own cases
5. Cross-tenant isolation suite ........... release blocker in CI
6. Chaos / resume tests .................... kill workers mid-run, assert same output hash
7. Rounding harness ....................... boundary values (₹X.50, 0.5-day LOP, 0.4999h OT)
8. Migration tests ........................ expand-contract against production-shaped data
```

The two that matter most:

**(2) Property-based tests** are the reason the system scales to new rules. You can't write a
test for every possible statutory combination, but you *can* assert:

- no float ever reaches a money column
- `Σ payroll_lines == payroll_statements` **exactly** (0 paisa difference)
- more LOP never *increases* statutory wages
- net < 0 always raises an exception
- same snapshot ⇒ same output hash (determinism)

These hold for **all** inputs, including ones you never thought of. That is the difference
between testing and *proving*.

**(3) Differential testing** is the go-live gate. The first 3 clients run in **parallel** with
the incumbent for ≥ 2 cycles, tolerance **₹0**. Every difference is classified as
bug / rule interpretation / data issue *before* cutover. This is how you de-risk a payroll
product: you don't claim correctness, you *demonstrate* it against a known-good oracle.

---

## 10. Capacity math (why the architecture looks "boring")

```
Punches:            200 × 2 × 26   ≈ 10,000 rows / month
Attendance days:    200 × 30       =  6,000 rows / month
Payroll lines:      200 × ~15      =  3,000 rows / run
Full payroll run:   ≈ 6.3 seconds (measured, 200 employees, worker)
DB growth:          ≈ 50–100 MB / year
Peak concurrency:   ~150 users at 09:30 punch-in
```

**The v1 topology is at least 100× over-provisioned for one client.** That is intentional.

> **The platform shape is the investment. The hardware is not.**

This is *why* the design says "Postgres-native machinery first" instead of "Temporal +
ClickHouse + OpenSearch + Kafka + Redis". At 200 employees those tools give you a 4-second
payroll run that you already get in 6.3 seconds, in exchange for a cluster to operate, debug and
pay for. See L2.

---

## 11. Deviations from the source playbook (and why)

The source document was written for greytHR-scale (3.5M employees). At 200 employees, adopting
the full stack on day one is malpractice. The rule adopted here:

> **Keep every _pattern_ from the playbook. Implement it with Postgres-native machinery first.
> Write down the trigger that graduates it to the heavy tool.**

| Playbook prescribes | Decision here | Why | Revisit trigger |
|---------------------|---------------|-----|-----------------|
| Temporal for payroll orchestration | Postgres job queue + checkpointed state machine | A run is seconds; Temporal is a cluster to operate | Runs > 15 min / complex sagas |
| ClickHouse for analytics | Postgres views + nightly rollups | One store = fresher data, half the ops | OLTP p95 impact / 10+ clients |
| OpenSearch | Postgres FTS + `pg_trgm` | Documents are thousands, not millions | Fuzzy search at scale |
| Redis cache/locks | Advisory locks + in-process cache | 1–2 app tasks; Postgres is right there | > 2 tasks, shared sessions |
| SQS/EventBridge events | Transactional outbox + dispatcher | Correctness without a broker | Independent consumer SLAs |
| Keycloak/Cognito/Auth0 | **Cognito** behind an OIDC abstraction | Managed + free + AWS-native; app stays vendor-neutral | SAML/SCIM needs → any OIDC provider |
| Cerbos/OPA ABAC | In-app policy engine (catalog + scopes) | Simple, testable, no sidecar | Enterprise ABAC complexity |
| PG18 temporal tables | Four-column effective dating | Portable, works on managed PG17 | PG18 maturity on RDS |

**Everything else is adopted as written:** modular monolith, RLS tenancy, bigint paise,
rule-packs, golden dataset, outbox, offline-first sync, explainability, clean-room IP.

### And one legal note that matters to you as a builder

> **Clean-room process.** One person writes functional specs from *behavior* only; implementation
> is done from those specs with no competitor code/UI/assets in view. Do not copy greytHR / HROne /
> Keka screens, text, or code.

This is why `packages/importers` reads *export files* from competitors but the UI never copies
their screens. Reading a customer's export file is legitimate; copying their interface is not.

---

## 12. Resources for this lesson

### The three that matter most

1. **Designing Data-Intensive Applications** — Martin Kleppmann
   The best book in the world on *why* these choices hold. Read ch. 5 (replication),
   ch. 7 (transactions) and ch. 9 (consistency). Free O'Reilly access: <https://dataintensive.net/>
   → This single book is your best "too big" resource for L2, L3 and L8.

2. **Microservices — a definition of this new architectural term** — James Lewis & Robert C. Martin
   <https://martinfowler.com/articles/microservices.html> (free, ~30 min)
   → And its companion **"MonolithFirst"** <https://martinfowler.com/bliki/MonolithFirst.html>
   (free, 10 min). These two justify ADR-01 better than any blog.

3. **"Monolith Modularity"** — Robert C. Martin
   <https://www.cleancoder.com/2015/05/16/monolith-modularity.html> (free)
   → How to keep a monolith's boundaries hard. Directly relevant to §6's module layout rule.

### The rest of the map (used across the whole course)

| Topic | Best-in-world resource |
|-------|------------------------|
| **This project's own scaling decisions** | `hrms/docs/architecture/adr/ADR-017-growth-partitioning-and-replicas.md` — what triggers a partition, a rollup or a replica, and why each number is that number (L10) |
| **This project's own plan measurements** | `hrms/docs/performance/QUERY-PLANS.md` — how the hot paths are planned, what the old query shape cost, and how a generic plan differs from a custom one (L10) |
| **This project's own Phase 5 plan** | `hrms/docs/PHASE-5-PLAN.md` — what is buildable now, what is blocked on people, and what "no engineering changes" has to mean for a second tenant (L11) |
| Data systems, consistency, transactions | **DDIA** (Kleppmann) — <https://dataintensive.net/> |
| Postgres indexing & query performance | **Use The Index, Luke** — <https://use-the-index-luke.com/> (free, world-class) |
| Postgres row security | **PostgreSQL docs: Row Security Policies** — <https://www.postgresql.org/docs/current/ddl-rowsecurity.html> |
| SaaS tenant isolation patterns | **AWS Prescriptive Guidance: SaaS tenant isolation strategies** — <https://docs.aws.amazon.com/prescriptive-guidance/latest/saas-tenant-isolation-strategies/> |
| Money as integers | **Why you shouldn't use floating point for currency** — <https://increment.com/money/why-you-shouldnt-use-floating-point-for-currency/> |
| Bitemporal history | **Martin Fowler: Bitemporal History** — <https://martinfowler.com/articles/bitemporal-history.html> |
| Idempotency & safe retries | **AWS Builders' Library: Making retries safe with idempotent APIs** — <https://aws.amazon.com/builders-library/making-retries-safe-with-idempotent-APIs/> |
| Transactional outbox | **microservices.io: Transactional Outbox** — <https://microservices.io/patterns/data/transactional-outbox.html> |
| Idempotency keys in practice | **Stripe: Idempotent requests** — <https://docs.stripe.com/api/idempotent_requests> |
| Observability | **Honeycomb: The Observability Primer** — <https://www.honeycomb.io/resources/observability-primer> |
| SRE / production | **Google SRE Book** (free) — <https://sre.google/books/> |
| Terraform | **Gruntwork: Learn Terraform** (free) — <https://learngruntwork.com/> · **HashiCorp tutorials** — <https://developer.hashicorp.com/terraform/tutorials> |
| AWS architecture | **AWS Well-Architected Framework** — <https://docs.aws.amazon.com/wellarchitected/latest/framework/welcome.html> |
| NestJS | **Official docs** — <https://docs.nestjs.com/> (read *Modules* and *Custom Providers*) |
| Indian statutes (primary source) | **India Code** — <https://www.indiacode.nic.in/> · **EPFO** <https://www.epfindia.gov.in/> · **ESIC** <https://www.esic.gov.in/> · **Income Tax Dept** <https://www.incometaxindia.gov.in/> |
| Indian labour codes | **Ministry of Labour** — <https://labour.gov.in/> (OSH Code 2020, Code on Wages 2019 PDFs) |
| Indian payroll practice | **GreytHR Learning Center** <https://learn.greythr.com/> (free, India-specific) · **ClearTax payroll guides** <https://cleartax.in/s/payroll-compliance> |
| Learning *how to learn* | **Make It Stick** (Brown, Roediger, McDaniel) — the testing effect that makes these quizzes work · **A Mind for Numbers** (Oakley) — chunking · **Ultralearning** (Young) — for the deep phases |
| ADHD-specific executive function | **CHADD** <https://chadd.org/> — practical strategies, no hype |

> **This course is itself built on the retrieval principle from _Make It Stick_:** you will not
> be graded on what you read, only on what you can produce unaided. The quizzes are the study.

---

## 13. ✋ Your turn — the test

**Rules:** answer from memory, in your own words, in any order. Short answers. "I don't know" is a
valid answer and is more useful to me than a confident guess. Answer in chat — numbered 1–8.

---

**Q1.** In one sentence, your own words: what *is* an HRMS, according to this codebase?

**Q2.** The four questions every HRMS must answer. Name them.

**Q3.** The architecture has **five non-negotiables**. Name all five in any order.

**Q4.** Why is `tenant_id` + RLS on every table a *day-one* decision and not a later one?
(Answer with the underlying principle, not "security".)

**Q5.** In the monthly payroll flow, why is there a **snapshot** step, and why is it *before*
computation?

**Q6.** The run state machine says post-LOCK corrections are "a new run + arrears". Explain
*why* it is not allowed to reopen a locked run.

**Q7.** You need to add a feature that needs a full-text search over 50,000 employee documents
tomorrow. The architecture says "Postgres FTS + `pg_trgm`" today. Under what condition would
you graduate to OpenSearch, and where in `ARCHITECTURE.md` is that written?

**Q8.** (Hard) The project's stated goal is "correct to the paisa". The team has 3,212 passing
tests. **Name one thing the test suite still cannot prove**, and say what would close that gap.

---

### Scoring (I'll apply it)

| Score | Meaning |
|-------|---------|
| 7–8 | Move on. You have the architecture. |
| 5–6 | Move on, but I patch 1–2 specific holes first. |
| 3–4 | We do a focused re-teach of the weak blocks, then re-test. |
| 0–2 | We slow down and rebuild L1 together with more examples. |

**One more thing.** For Q8, the best answer in the world is: *the engine is only as correct as the
rule-packs, and the rule-packs are only as correct as the SME who signed off and the real portal
file that has never been submitted.* The golden dataset proves *consistency*, not *legal
correctness*. That gap is closed by a **parallel run against the client's incumbent payroll at ₹0
tolerance** — and by a human payroll expert, not by more tests.
