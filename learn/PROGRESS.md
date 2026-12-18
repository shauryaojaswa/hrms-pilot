# Progress

**Learner:** Ojaswa
**Course:** HRMS architecture, end to end (tech perspective → functional perspective)
**Started:** 18 Dec 2026
**Rule:** a lesson is only complete when its test is passed.

---

## Status

| # | Lesson | Status | Test | Notes |
|---|--------|--------|------|-------|
| L0 | Orientation — the one idea, the map, the rules | **DONE** | — | |
| L1 | High-level design — the map | **IN PROGRESS** | pending | teaching now |
| L2 | The stack & the "pattern vs product" discipline | not started | — | |
| L3 | Multi-tenancy — making leaks impossible | not started | — | |
| L4 | Money & time — the two hardest problems | not started | — | |
| L5 | The payroll engine (crown jewel) | not started | — | |
| L6 | Attendance → salary — the math | not started | — | |
| L7 | Statutory & TDS — law as data | not started | — | |
| L8 | Platform — API, events, worker, idempotency | not started | — | |
| L9 | Security, DPDP & privacy | not started | — | |
| L10 | Infra, cost & scaling triggers | not started | — | |
| L11 | Functional perspective — journeys + gates | not started | — | |

---

## Reference material filed for later lessons

| File | Used in |
|------|---------|
| `learn/research/MARKET-AND-MOAT.md` | L10 (pricing/unit economics), L11 (functional perspective) |
| `learn/research/STATUTORY-RULES-BRIEF.md` | L7 (statutory & TDS) |
| `hrms/docs/research/WORTH-IT-ASSESSMENT.md` | L10 (build vs buy, with the prices re-verified against the vendor pages) |
| `hrms/docs/research/COMPETITIVE-REVERSE-ENGINEERING.md` | L11 (what the incumbents actually do) |
| `hrms/docs/architecture/adr/ADR-015-competitive-adoption-and-scope.md` | L11 (what we copy, what we refuse) |
| `hrms/docs/architecture/adr/ADR-016-idempotency-and-rate-limits.md` | L8 (idempotency and quotas) |
| `hrms/docs/architecture/adr/ADR-017-growth-partitioning-and-replicas.md` | L10 (the scaling triggers: partition, rollup, replica) |
| `hrms/docs/performance/QUERY-PLANS.md` | L10 (what a plan is, and how a generic plan differs from a custom one) |
| `hrms/docs/PHASE-5-PLAN.md` | L11 (the repeatable tenant, and what "no engineering changes" means) |
| `hrms/tools/README.md` | L11 (the parallel-run kit: the gate) |

---

## What changed in the product since this course was written (18 Dec 2026)

Keep this table in step with the build. It exists so that a lesson never describes a
system that no longer exists.

| Was | Is now |
|-----|--------|
| "the employee can see their own payslip" (planned) | built, and it is a real screen: their own record, payslips, attendance, leave balance, salary versions - and nothing else |
| "a manager sees their team" (planned) | built: a reporting line, the team, and ONE inbox of everything awaiting them, with the scope enforced in the service |
| "tenant admin" (planned) | built: bind users to roles and scopes, deactivate them (which revokes their sessions), and read the feature flags |
| "the audit trail" (a hash chain and an endpoint) | a hash chain, a **searchable** viewer, and every money-changing write audited in the same transaction as the change - and the search is now **index-driven and measured**: the old query shape discarded 96 rows per search, the new one discards none, and a drill fails if that stops being true |
| "tenant #2 needs a developer" (planned) | the **onboarding kit**: a template of entities, locations, leave types and statutory registrations is applied to a new tenant and reports reconciliation counts and row-level errors - and the definition of "no engineering changes" was written down *before* it was built |
| "we will scale when we need to" (a mood) | **measured**: every hot path's plan is checked by a drill in a custom plan AND a generic plan, the write rates are projected, and the trigger for a partition, a rollup or a replica is a number with a reason behind it (ADR-017). At pilot scale none of them is crossed, and that is now evidence rather than optimism |
| "idempotency on payroll runs" | idempotency on **every** retryable mutation, plus a claim left behind by a crashed process is taken over after two minutes |
| "rate limits" | built, keyed by the VERIFIED identity (the sign-in paths by IP), deny by default |
| "the parallel run is the gate" | the **tool** is built (`tools/reconcile-incumbent.mjs`) and it profiles the incumbent's file before comparing anything. The client's file is still the missing piece |
| "the state is local" | remote and locked in S3 + DynamoDB; the infrastructure is applied by a separate, environment-gated role |
| six states unencoded | still six, still loudly. An unverified rate set is not encoded |

---

## Review list (things I skipped or you got wrong)

_(none yet)_

---

## Running log of your answers

_(appended after each test)_

---

## How to resume

Open `hrms/learn/START-HERE.md`, then this file. Say **"resume"** in chat and I will
re-anchor you in under a minute.
