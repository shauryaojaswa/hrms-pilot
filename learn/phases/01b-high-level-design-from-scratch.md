# L1b — High-Level Design, from scratch (intern edition)

**For:** someone smart, new to this codebase, new to this domain.
**How to use:** read Part 0–2 today. Parts 3–4 are your reference. Part 5 is the anchor example —
keep coming back to it. Part 6 tells you where to look in the repo. Part 7 is the test.
**Source:** `hrms/ARCHITECTURE.md`, `hrms/docs/ALGORITHMS.md`, `hrms/docs/DELIVERY-PLAN.md`,
`hrms/docs/research/*`

---

## PART 0 — What am I actually looking at?

A **directory of code** for a product that has not yet been sold to its first customer.

```
hrms/
├── ARCHITECTURE.md          ← the design document. The "why" of everything.
├── README.md                ← how to run it
├── packages/                ← the parts with no framework in them (the brain)
│   ├── money/               ← rupees as integers, rounding rules
│   ├── payroll-engine/      ← THE CROWN JEWEL. Computes salary. Pure. No I/O.
│   ├── payroll-runner/      ← how a run gets written to the database
│   ├── attendance-sheet/    ← punches → a monthly summary the engine can read
│   ├── payslip/             ← renders the payslip
│   └── importers/           ← reads greytHR/Keka/Excel export files
├── apps/                    ← the parts that talk to the outside world
│   ├── api/                 ← NestJS. HTTP endpoints, auth, tenancy, modules
│   ├── web/                 ← Next.js. The screens.
│   ├── worker/              ← background jobs. Payroll runs, PDFs, notifications.
│   └── (mobile/ planned v1.1)
├── db/
│   ├── migrations/          ← 47 numbered SQL files. The schema, in order.
│   └── scripts/             ← migrate.mjs, verify-rls.mjs, seed-demo.mjs
├── infra/terraform/         ← AWS, as code
├── docs/                    ← ADRs, research, delivery plan, algorithms
├── tests/                   ← load tests, drills
└── learn/                   ← this course
```

**Two facts to hold:**

1. **`packages/` has no framework in it.** `payroll-engine` does not import NestJS, does not
   touch a database, does not read the clock. It is a *function*. That is the single most
   important structural fact about this codebase, and L5 is entirely about it.
2. **`db/migrations/` is append-only, numbered, and checksum-guarded.** You never edit a
   migration. You add `0048_...`. That is how you know the schema's history.

### The domain in one paragraph

An HRMS serves a company with ~200 people. Every month that company must: know who works
there, what each person's job and pay were, whether they actually worked, how much to pay them
after Indian labour law and income tax, hand that money over via a bank, file the right
returns to the government on time, and prove all of it later to an auditor or a tax
inspector. **Failure at any of those steps is not a bug — it is a legal or financial event.**

---

## PART 1 — What actually happens every month (zero jargon)

Picture a 200-person company in Bengaluru called **Meridian Textiles**. On the 28th of every
month, one person — the payroll officer — has to get 200 people paid correctly.

### The ritual, in plain English

**Step A — The facts are collected (days 1–27).**
- 200 people have a job title, a department, a manager, a salary, a bank account, a UAN, a PAN
- Some joined last month. One resigned last Tuesday. One got a 12% raise effective 1st.
- Biometric devices at the gate recorded who came in and when. Some punches are missing.
  Some people applied for leave. Some need their attendance "regularised" (a manager says
  "he was there, the device was down").
- Everyone's tax declaration (HRA exemption, 80C, etc.) is collected in April, or updated later.

**Step B — The computation (28th).**
For each of the 200 people, the payroll officer's software answers:
- How many days was this person *payable*? (Absent without leave = **Loss of Pay**, LOP)
- If they worked 29 of 30 days, do I pay 29/30 of every component? Or something else?
- Is there overtime? At what rate?
- What is the "wages" figure under the Code on Wages? (This is *not* gross. This is where
  HRMS companies hide money.)
- PF? At ₹15,000/month ceiling until 16 Sep 2026, then ₹25,000. Split month.
- ESI? Only if wages ≤ ₹21,000. 0.75% / 3.25%.
- Professional Tax? Depends on **which state you work in**, not where the office is registered.
- Labour Welfare Fund? Depends on the state. Some states, some months only.
- TDS? Which regime did they pick? What exemptions did they declare?
- Loans? Advances? Reimbursements? One-time bonus?

**Step C — Money moves.**
- A file goes to the bank. The bank credits 200 accounts. Some credits fail (wrong IFSC,
  account closed). The software must know which ones actually landed.

**Step D — The government gets paid.**
- PF ECR file (a specific `#~#` text layout) uploaded to the EPFO portal by the 15th.
- ESI file to the ESIC portal. PT to the state. LWF to the state.
- TDS: deposit by the 7th, file Form 24Q (now **138**) quarterly, issue Form 16 (now **130**)
  by 15 June.

**Step E — The proof.**
- Everyone gets a payslip. HR wants to know "why is Priya's salary up ₹4,200 this month?"
- If a tax inspector arrives in 2029, you must show what you paid, why, under which version of
  which law, and who approved it.

### The four questions (from L1, now with meaning)

| # | Question | Meridian's failure if wrong |
|---|----------|----------------------------|
| **Q1** | Who is this person, and **what were they back then**? | Backdated raise applied wrongly → wrong arrears → employee grievances |
| **Q2** | Did they show up, **how much did they earn**? | Attendance wrong → salary wrong → "the system says I was absent, I wasn't" |
| **Q3** | How much money, **after what law**? | Wrong PF/ESI/PT/TDS → penalty, interest, notice |
| **Q4** | Did the money reach them, **can we prove it**? | "Paid" but not credited → fraud, no recourse, employee revolt |

---

## PART 2 — The naive build, and the 5 disasters that follow

**This is the heart of the lesson.** Every architectural decision in this repo exists to prevent
one of these five disasters. If you understand the disasters, the architecture becomes obvious
instead of arbitrary.

### The naive build (what a new developer would write)

```sql
CREATE TABLE employees (
  id          uuid PRIMARY KEY,
  name        text,
  salary      numeric,     -- current salary. one column. overwritten.
  bank_account text
);

-- every month:
UPDATE employees SET salary = 3000000 WHERE id = ...;  -- the 10% raise
SELECT compute_payroll(month);                        -- "a function" in SQL
```

Five things go wrong. All five are certain, not possible.

---

#### 💥 DISASTER 1 — "Backdated raise" destroys history

> Priya's manager approves a raise **effective 1 April**. But March's payroll **already ran and
> was paid**. The naive `UPDATE employees SET salary = ...` **overwrites** what March paid.

Now:
- You cannot tell what Priya was paid in March, or on what basis
- You cannot compute the ₹6,000 she is owed as **arrears**
- If an auditor asks "what was her March salary?", you have no answer
- And you have **no way to fix it** — the old value is gone

**The architectural answer → effective-dating (bitemporal-lite).**

Salary is not a column. It is a **row with a validity window**:

```sql
employee_versions(
  employee_id, valid_from, valid_to,      -- WHEN it was true (the world timeline)
  recorded_at, recorded_until,             -- WHEN we knew it (the knowledge timeline)
  ctc_paisa, components_json, ...
)
```

A raise doesn't `UPDATE`. It **inserts a new version and closes the previous one**:

```
version 1:  valid [2024-01-15 → 2026-03-31]   recorded [2024-01-15 → 2026-04-01]
version 2:  valid [2026-04-01 → ∞]            recorded [2026-04-01 → ∞]
```

Now March's payroll can be re-run *as of March*, and the difference is automatically arrears.
**You cannot destroy a fact that you stored as a fact.** This is non-negotiable #3.

---

#### 💥 DISASTER 2 — Float money is off by paise, always

```js
0.1 + 0.2 === 0.3   // false
```

Payroll is hundreds of thousands of additions and multiplications. IEEE-754 doubles cannot
represent 0.1 exactly. Error is not "possible" — it is **guaranteed**, and it accumulates.

On 200 employees you will be off by a few paise per person. That's ₹50–₹200 short per month.
Then: the bank file control total doesn't match your ledger. The ECR doesn't match the
challan. HR goes back to Excel. **You have re-created the entire problem this product exists
to solve.**

**The architectural answer → integers + explicit rounding.**

- Every money column is `bigint` named `*_paise`. ₹1 = 100 paise. No exceptions.
- Every rate/percentage is `numeric(12,6)` or a `Decimal` — **never** a JS `number`.
- Every rounding mode is **named** and belongs to a rule: `HALF_UP` to rupee for statutory
  (EPFO rounds 50 paise up), `HALF_UP` to paise for components.
- A lint rule and a type system make it **impossible to write a float into a money path**.
  (This lives in `packages/money` — a single file, `src/index.ts`, with the `Paise` type.)

This is non-negotiable #2. It's a *type decision on day one*. After the data exists, changing
it is a rewrite.

---

#### 💥 DISASTER 3 — One tenant's data leaks into another's

You're not building for one company. You're building for **Meridian Textiles** and, next year,
**Kalyan Exports** and **Bright Labs** — on the same database, same code, same instance.

The naive build: `SELECT * FROM employees WHERE id = :id`.

Now a bug. One line. In any endpoint. Someone in Kalyan requests employee `9f3a...` and gets
Meridian's salary, PAN, bank account and Aadhaar reference.

**In a real SaaS this is not "a bug". It's a company-ending event.** Under India's DPDP Act
a breach requires notifying affected people and the Data Protection Board, with penalties up to
**₹250 crore**. And you have 200 people's bank details.

**The architectural answer → Row-Level Security, enforced by the database.**

```sql
ALTER TABLE payroll_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE payroll_lines FORCE ROW LEVEL SECURITY;   -- even the owner can't bypass

CREATE POLICY tenant_isolation ON payroll_lines
  USING (tenant_id = current_setting('app.tenant_id', true)::uuid);
```

The application sets `app.tenant_id` inside every transaction. The **database** then refuses
to show tenant B anything belonging to tenant A — even if the application code has a bug.

Crucially: **this is defence in depth, not defence instead.** The app also checks scope. But
the app's check is the *first* line; RLS is the *net*. A net catches what the first line misses.

This is non-negotiable #1, and it's in **migration 0001** — the very first file.

---

#### 💥 DISASTER 4 — "I ran it twice" means paid twice

The payroll run takes 6.3 seconds for 200 employees. So it runs on the worker, in chunks.
Now imagine:
- The worker uploads the bank file. Then the connection drops. The worker doesn't know if it
  succeeded. It retries. **The file goes twice.**
- The user clicks "Run payroll" twice. **Two runs.**
- A network hiccup makes the client retry the POST. **Two runs.**

Now 400 bank lines for 200 employees, and ₹50 lakh sent twice.

**The architectural answer → idempotency, everywhere it matters.**

- The API accepts an `Idempotency-Key` on mutations. Same key + same body → **replays the
  original response**. Same key + different body → **409 that names the mistake**. In-flight
  → 409. An abandoned claim is taken over after 2 minutes. Every replay is audited.
- The worker **leases** jobs with `FOR UPDATE SKIP LOCKED`. A job can only be claimed by one
  worker. If a worker dies, the lease expires and another claims it — and because the write
  path is idempotent, it **finishes the month once**, not twice.
- A per-employee **payment-obligation ledger** means an employee can only be paid once per run.
- Punch ingestion dedupes on `(tenant_id, employee_id, device_punch_id)`.

**This is why the worker is a separate process** and why the run is a **persisted state
machine with checkpoints** rather than a function call.

---

#### 💥 DISASTER 5 — "Why is this number wrong?" has no answer

Priya calls HR: *"My PF went up by ₹350 this month. Why?"*

In the naive build, the answer is: you open the code, you add print statements, you run it
again, you hope. HR is stuck. So HR **exports to Excel** and re-does the math by hand. Which
means the software is not trusted, which means you have built a **faster way to be wrong**.

**The architectural answer → the trace tree.**

Every single line the engine produces carries a `trace` JSONB:

```json
{
  "component": "HRA",
  "formula": "0.40 * BASIC",
  "inputs": { "BASIC": 2500000, "payable_days": 29, "divisor": 30 },
  "rule_packs": { "WAGES": "2026.03.01" },
  "engine": "1.4.2",
  "rounding": "HALF_UP_PAISA",
  "result": 966667
}
```

Click any line on a payslip → you see the rule, the inputs, the **exact version of the law** that
was applied, the engine version, and the rounding. "Why is this number wrong?" becomes a
**lookup, not an investigation**.

> And notice: the trace is not a feature. It exists because the engine had to be *provably*
> deterministic anyway (non-negotiable #5). Making it visible was free.

---

### The pattern behind all five disasters

| Disaster | The naive mistake | The class of mistake |
|----------|-------------------|----------------------|
| 1 | Overwrote history | **Destroyed information** |
| 2 | Used floats for money | **Lost precision** |
| 3 | Trusted the app layer for isolation | **Trusted a single line of defence** |
| 4 | Assumed "once" | **Didn't handle at-least-once reality** |
| 5 | Didn't record *why* | **Didn't record provenance** |

> **Every one of these is a "rewrite later" mistake.** And the cost of rewriting payroll
> history is not proportional — it's *superlinear*, because you have to migrate live money data
> while people are waiting for their salary.

**This is the architect's core job: find the decisions that are cheap now and impossible later,
and make them now.** That's the whole philosophy of this codebase.

---

## PART 3 — The vocabulary (only what you need for L1)

| Term | Plain English | Why it's here |
|------|---------------|---------------|
| **Tenant** | One customer company on the shared platform | Every row has `tenant_id`; isolation is structural |
| **RLS** | Postgres feature: the *database* refuses rows from other tenants | The net under the app |
| **`FORCE RLS`** | Even the table owner is subject to the policy | Migrations run as a different role than the app |
| **`SET LOCAL app.tenant_id`** | Set a variable for *this transaction only* | `SET` (session-level) leaks between pooled connections |
| **PgBouncer (transaction mode)** | A connection pooler in front of Postgres | Cheap; but requires `SET LOCAL` discipline |
| **Effective-dated** | A fact with a validity window, not a mutable value | Arrears, as-of reporting, audit |
| **Bitemporal-lite** | Two timelines: *when it was true* + *when we knew it* | "What did we believe on 28 Feb?" is answerable |
| **Append-only** | You can INSERT, never UPDATE or DELETE | Provenance; enforced by DB trigger |
| **Ledger** | A log of entries; the balance is their *sum* | Leave balance, payroll lines, TDS |
| **Snapshot** | A frozen, hashed copy of all inputs for a run | Reproducibility; the run is a function of the snapshot |
| **`snapshot_hash`** | SHA-256 of the canonical snapshot | Detects "the inputs changed under us" |
| **Rule-pack** | A versioned JSON blob holding one law (PF, ESI, PT, TDS…) with `effective_from` | Law changes = data publish, not code release |
| **Pure function** | Same input ⇒ same output, always | The engine is testable and reproducible |
| **Determinism** | The engine never reads the clock or random | `inputHash` / `outputHash` prove it |
| **Trace** | The record of *how* a number was produced | "Explain this rupee" |
| **Golden dataset** | 300+ hand-verified payroll scenarios | The engine's correctness proof |
| **Property-based test** | A test that generates many inputs and asserts invariants | Proves things for inputs you never thought of |
| **Idempotency key** | A client-supplied token that makes a retry safe | "Did it already happen?" |
| **Outbox** | Events written in the *same transaction* as the data | No "wrote DB but forgot to publish" |
| **Maker-checker** | The person who made it can't approve it | Insider-fraud control, as a platform primitive |
| **Audit log (hash-chained)** | Every change, each row containing the hash of the previous | Tamper-evident |
| **Advisory lock** | A Postgres lock keyed by a number | One payroll run per tenant/period/entity |
| **`FOR UPDATE SKIP LOCKED`** | Claim a queued job without blocking other workers | Work distribution without a broker |
| **DAG / topological order** | Formula dependencies, evaluated in dependency order | `HRA = 0.4 × BASIC` must run after `BASIC` |
| **Paise / bigint** | Money as an integer count of paise (₹1 = 100) | No float errors |
| **`numeric` / Decimal** | Exact decimal, for rates and percentages | 12% must be exactly 12% |
| **LOP** | Loss of Pay — unpaid absence | Attendance → salary |
| **OT** | Overtime | `wages ÷ 26 ÷ 8 × multiplier` |
| **CTC** | Cost To Company — total annual package incl. employer costs | Must be *solved* into gross |
| **Gross / Net** | Before / after deductions | |
| **Wages (statutory)** | NOT gross. The Code-on-Wages definition with the 50% add-back | Where incumbents hide money |
| **Arrears** | Money owed for a period already paid | The payoff of effective-dating |
| **ESS** | Employee Self-Service | |
| **ECR** | The EPFO's employee-upload text file | `#~#` layout |
| **F&F** | Full & Final settlement on exit | |
| **DPDP** | India's Digital Personal Data Protection Act 2023 | Consent, erasure, 72-hour breach reporting |
| **PII vault** | Encrypted storage for PAN/Aadhaar/bank | Audited on every read |
| **Paise-rounded reconciliation** | Residual paisa goes to a visible `ROUNDING_ADJUSTMENT` line | Σ components == gross, exactly |
| **Expand-contract** | Migrations add first, remove much later | Zero-downtime deploys |
| **SLO** | A target for a business metric, not a CPU metric | "day-compute complete by 06:00" |

---

## PART 4 — The architecture in 4 layers

### Layer 1 — The one function

```
compute(InputSnapshot, RulePacks[], EngineVersion) → { lines, trace }
```

Same snapshot + same packs + same engine version ⇒ **byte-identical output**. CI asserts a hash.

Everything else in the system exists to (a) build a correct snapshot, (b) run this function
safely and repeatedly, (c) persist the result immutably, (d) show it to humans.

### Layer 2 — Three tiers

```
EDGE     Next.js web · React Native app · biometric device gateway
         job: capture facts in, render rupees out

CORE     NestJS API (apps/api)
         modules: identity · core-hr · attendance · leave · payroll · workflow · reports · documents
         platform: db · tenancy · audit · jobs · outbox · idempotency · money · config
         job: rules, authorization, orchestration

DATA+ASYNC  PostgreSQL 17 · worker (apps/worker) · S3
         job: truth, durability, deferred work
```

**Why two deployables (API + worker)?** Because the API must **never block on long work**. A
payroll run is 6.3 seconds for 200 people; PDF rendering and notifications are slower still.
The API writes a job row and returns; the worker picks it up.

**Why is the engine not in the API?** Because a pure function can be tested in isolation
against a golden dataset with no database, no HTTP, no mocks. That's why `packages/` has no
framework in it.

### Layer 3 — Nine decisions (the whole architecture in 9 sentences)

1. Modular monolith in TypeScript (NestJS) — not microservices
2. One PostgreSQL with RLS multi-tenancy — not DB-per-tenant
3. Separate worker tier for long/async work
4. S3 for documents, payslips, exports
5. Payroll engine = pure library
6. Statutory rules = versioned data (rule-packs)
7. Money = bigint paise
8. All HR facts effective-dated
9. Attendance + leave enter payroll through a locked, immutable snapshot

### Layer 4 — Five non-negotiables

1. `tenant_id` + RLS on every table from migration 1
2. Money as bigint paise; rates numeric; explicit rounding per rule
3. Effective-dated facts
4. Append-only ledgers; runs immutable when locked
5. Deterministic engine + trace tree + golden dataset in CI

### The flow that ties them together

```
OPEN → GATES → SNAPSHOT → COMPUTE → VALIDATE → APPROVE → LOCK → DISBURSE → STATUTORY → PUBLISH
```

- **GATES** refuse: attendance must be locked; inputs must be complete
- **SNAPSHOT** freezes + hashes every input → the run is now a function of a frozen artifact
- **COMPUTE** runs the pure engine, chunked, in parallel
- **VALIDATE** produces an exception list that **blocks** approval (negative net, missing UAN,
  variance > threshold, sum mismatch)
- **APPROVE** requires a **second person**
- **LOCK** makes it immutable — corrections become a new run + arrears
- **DISBURSE** is a saga: file → upload → response → match → mark only confirmed credits
- **PUBLISH** releases payslips and closes the period

Every stage writes a row to `payroll_run_steps` with status and checksums, so **a crashed
worker resumes from the last completed step**.

---

## PART 5 — The anchor: one employee, one month, real numbers

**This is the example to remember. Everything above is machinery to make this correct.**

### The person

**Riya Sharma**, Software Engineer, Meridian Textiles, Bengaluru (Karnataka).
Joined 15 Jan 2024. Monthly CTC ₹50,000. New regime (default). No HRA claim, no 80C, no loans.

**Salary structure** (monthly, in paise):

| Component | Rupees | Paise | Flags |
|---|---|---|---|
| BASIC | 25,000 | 2,500,000 | `is_pf_wage`, `is_esi_wage` |
| HRA | 10,000 | 1,000,000 | `exempt_under: HRA` (blocked in new regime) |
| SPECIAL_ALLOWANCE | 15,000 | 1,500,000 | `is_pf_wage` (it's wages — this is the CoW change) |

### The month: March 2026 (31 days)

**Attendance:**

| Days | Status |
|---|---|
| 28 | PRESENT |
| 1 | PAID_LEAVE (approved) |
| 2 | ABSENT_UNAUTH → **LOP** |

```
lop_days      = 2
payable_days  = 31 − 2 = 29
divisor       = 30   (house policy: FIXED_DIVISOR)
```

### Step 1 — Gross earnings (prorated)

```
component_pay = round_paisa( component_monthly_paisa × payable_days / divisor )
```

| Component | Calculation | Result |
|---|---|---|
| BASIC | 2,500,000 × 29/30 = 2,416,666.67 | **2,416,667 paise** (₹24,166.67) |
| HRA | 1,000,000 × 29/30 = 966,666.67 | **966,667 paise** (₹9,666.67) |
| SPECIAL | 1,500,000 × 29/30 = 1,450,000 | **1,500,000... → 1,450,000 paise** (₹14,500.00) |
| | **Σ = 4,833,334 paise** | **₹48,333.34** |

**Target** (prorate the whole): 5,000,000 × 29/30 = 4,833,333.33 → **4,833,333 paise** (₹48,333.33)

**Residual: +1 paisa.**

> **Look at what just happened.** Three components, each rounded correctly to the paisa, sum to
> **one paisa more** than the prorated target. This is not a bug — it's arithmetic. And it is
> exactly why the architecture has the *rounding reconciliation* rule: a designated balancing
> component absorbs the residual, **and the residual is always shown as a visible
> `ROUNDING_ADJUSTMENT` trace line — never silently absorbed.**
>
> Now multiply that by 200 employees and 15 components: without this rule, your ledger never ties
> to your bank file, and HR is back in Excel forever.

### Step 2 — The statutory wage base (Code on Wages s.2(y), live since 21 Nov 2025)

This is the step incumbents hide. It runs **monthly**, on full-month remuneration.

```
wages = all_remuneration − excluded(a..k) + max(0, excluded(a..i) − 50% × all_remuneration)
```

```
all_remuneration      = 50,000
excluded (a)–(i):     HRA 10,000   (conveyance 0, reimbursements 0, OT 0)
50% of remuneration   = 25,000
add_back              = max(0, 10,000 − 25,000) = 0        ← HRA is NOT added back
statutory_wages       = 50,000 − 10,000 + 0 = 40,000
```

> **Why is HRA not added back?** Because the 50% ceiling (₹25,000) already exceeds the excluded
> amount (₹10,000). The add-back only gives you the *excess*. If you don't know this rule, you'd
> compute statutory wages as ₹50,000 and over-charge PF by ₹600/month.
>
> Note the direction of the change: **"Special Allowance" is now wages** (it isn't in the
> excluded list), whereas in the old world only Basic+DA mattered. This single change moved
> every company's PF base.

### Step 3 — Statutory deductions

**EPF** — ceiling is ₹15,000 in March 2026 (it becomes ₹25,000 on **17 Sep 2026**):

```
pf_wages   = min(statutory_wages 40,000, ceiling 15,000) = 15,000
employee PF  12% of 15,000 = 1,800
employer PF  12% of 15,000 = 1,800
EPS          8.33% of 15,000 = 1,249.50 → 1,250   (nearest rupee, 50p rounds up)
EDLI         0.5% of 15,000 = 75
admin        0.5% of 15,000 = 75 → but minimum ₹500 → 500
```

**Deducted from Riya: ₹1,800**

> **Imagine this were September 2026.** The ceiling changed mid-month (₹15,000 → ₹25,000 on the
> 17th). The engine resolves rule-packs **per segment**: 1–16 Sep at ₹15,000, 17–30 Sep at
> ₹25,000, each segment rounded separately, one ECR file due 15 Oct. **Most competitors' September
> 2026 runs were wrong.** This is the "segmented rule resolution" guard, and it's why the
> snapshot must be **day-level**, not month-level.

**ESI** — wage limit ₹21,000. Riya's statutory wages are ₹40,000 → **not applicable**.
(Also: ESI applicability is an *upstream flag*, never re-derived from one month's wages.)

**PT (Karnataka)** — nil below ₹25,000; ₹200 above → **₹200**
(And in **February** it would be ₹300, under Act 33 of 2025.)

**LWF (Karnataka)** — ₹50/year employee, deducted in **December** → **₹0** in March.

### Step 4 — TDS

```
annual gross        = 50,000 × 12              = 6,00,000
standard deduction  (new regime, s.202)        =   75,000
taxable income                                = 5,25,000
new regime slab: 4–8L @ 5%
tax = (5,25,000 − 4,00,000) × 5%              =   6,250
rebate u/s 156: total income ≤ 12,00,000 → full rebate (cap 60,000) → tax = 0
cess 4% of 0                                  =       0
────────────────────────────────────────────────────────────────────
TDS for March                                    =       0
```

> **Surprise, right?** A ₹6 L/month salary has **zero TDS**. The rebate wipes it out.
> And HRA can't help — **the new regime blocks HRA entirely** (s.11 + Sch. III Sl. 11, Rule 279).
>
> If Riya opted for the **old regime**: taxable = 6,00,000 − 50,000 SD − 1,20,000 HRA = 4,30,000
> → tax = (4,30,000 − 2,50,000) × 5% = 9,000 + 4% cess = **₹9,360/yr = ₹780/month**.
> The engine computes **both regimes side by side** and applies the employee's declared choice.
> **And the choice is locked for the year** (s.392 ITA 2025) — you cannot flip it in November
> because you'd like more take-home.

### Step 5 — Net pay

```
gross earnings       48,333.34
− PF                   1,800.00
− ESI                       0.00
− PT                     200.00
− LWF                      0.00
− TDS                      0.00
─────────────────────────────
NET PAY              46,333.34
```

### Step 6 — What the trace looks like

Every one of those lines can be opened:

```json
{
  "component": "PF",
  "inputs": { "pf_wages_paise": 1500000, "statutory_wages_paise": 4000000,
              "ceiling_paise": 1500000, "rate": "0.12" },
  "rule_packs": { "PF": "2026.03.01", "WAGES": "2026.03.01" },
  "engine": "1.4.2",
  "rounding": "HALF_UP_RUPEE",
  "result": 180000
}
```

Riya asks "why is my PF ₹1,800 when my Basic is ₹25,000?" →
**"Because the statutory wage base is ₹40,000 (Special Allowance is wages under CoW s.2(y)),
capped at the ₹15,000 monthly ceiling, at 12%. Here's the law version. Here's your payslip."**

**No Excel. No investigation. Answered in two clicks.** That is the whole product.

---

## PART 6 — How to read this repo (a 30-minute tour)

| You want to understand… | Read this | In this order |
|---|---|---|
| Why the whole thing looks like this | `ARCHITECTURE.md` | §1 (one-page decision) → §3 (ADRs) → §5 (tenancy) → §9 (engine) |
| How a decision was made | `docs/architecture/adr/ADR-*.md` | ADR-006 (payroll orchestration), ADR-007 (money in JSON), ADR-013 (infra cost) |
| What the actual law is | `docs/ALGORITHMS.md` | §1 wage base → §2 PF → §6 TDS → §9 the 16 correctness guards |
| What the API looks like | `docs/architecture/API-CONTRACT.md` | Start at the endpoint list |
| What the events look like | `docs/architecture/events/*.schema.json` | `common-envelope` → `payroll.run.computed` |
| The system design | `docs/architecture/ECOSYSTEM-DESIGN.md` | |
| How to run it | `README.md` → `docs/CONTINUATION.md` | `npm run db:up` → `db:migrate` → `db:verify` → `db:seed:demo` |
| The engine | `packages/payroll-engine/src/` | `types.ts` → `rules.ts` → `dag.ts` → `formula.ts` → `compute.ts` → `statutory.ts` → `tds.ts` → `arrears.ts` |
| Money handling | `packages/money/src/index.ts` | One file. The `Paise` type + rounding policies. |
| The API | `apps/api/src/` | `tenancy/` → `employees/` → `attendance/` → `payroll/` → `bank/` → `rule-packs/` |
| The schema | `db/migrations/` | `0001_platform` → `0002_workforce` → `0003_attendance` → `0004_payroll` → then the feature ones |
| How a run is written | `packages/payroll-runner/src/assembler.ts` | This is the "snapshot builder" |

### The commands that matter

```powershell
npm run db:up          # Postgres 17 in Docker
npm run db:migrate     # apply migrations
npm run db:verify      # 120 tenant-isolation checks against the LIVE database
npm run db:seed:demo   # a demo company: 5 employees, salary versions, a month of attendance
npm test               # 3,322 tests
npm run test:golden    # the hand-verified payroll scenarios
npm run test:property  # the invariant generators
```

> **`npm run db:verify` is the single most important command in the repo.** It proves, against a
> live database, that tenant A cannot read tenant B's data. That is a *runtime* proof, not a
> claim.

---

## PART 7 — The test (you still owe me L1's 8 questions, plus these)

**Part A — the original L1 questions** (see `01-high-level-design.md`):

```
Q1. In one sentence, your own words: what IS an HRMS, according to this codebase?
Q2. The four questions every HRMS must answer. Name them.
Q3. The five non-negotiables. Name all five.
Q4. Why is tenant_id + RLS a DAY-ONE decision, not a later one?
Q5. Why a SNAPSHOT step in the payroll flow, and why BEFORE computation?
Q6. Post-LOCK corrections = "new run + arrears". Why is reopening a locked run forbidden?
Q7. Fuzzy search over 50,000 documents. Postgres FTS + pg_trgm today.
    Under what condition do you graduate to OpenSearch, and where is it written?
Q8. (Hard) 3,322 tests pass, goal is "correct to the paisa".
    Name ONE thing the test suite still cannot prove, and what would close that gap.
```

**Part B — the from-scratch questions (new):**

```
Q9.  The naive build does `UPDATE employees SET salary = ...` for a raise effective
     1 April. March was already paid. Explain exactly what information is destroyed,
     and what the effective-dated fix looks like at the row level.

Q10. Riya's three prorated components sum to 4,833,334 paise. The prorated target is
     4,833,333 paise. What is the +1 paisa, what does the architecture DO with it,
     and why does it insist on making it visible?

Q11. Riya's statutory wage base is ₹40,000, not ₹50,000. Which single rule caused
     that, and what would the base have been if you applied the rule wrongly?

Q12. (Hard) Rewrite the PF calculation for Riya as it would be for SEPTEMBER 2026,
     given the ceiling moved from ₹15,000 to ₹25,000 on the 17th.
     Show the two segments and say which architectural guard makes this possible.

Q13. Why is the payroll engine in `packages/` with no framework imports, instead of
     inside `apps/api`? Give the one reason that actually matters.
```

**Scoring:** 11–13 → you're an architect now; move on. 7–10 → we patch specific holes.
4–6 → we re-teach the weak blocks with more worked examples. 0–3 → we slow down and rebuild
together, and that's completely fine.

> **Hint for Q13:** it's not "cleanliness" and it's not "performance". Think about what you
> *cannot* do if the engine needs a database connection to be tested.
