# Phase 5 — the repeatable tenant, and the drills that prove it

**Written:** 18 Dec 2026 · **Status:** the engineering half is **complete**; what is left is
blocked on people · **Parent:** `docs/DELIVERY-PLAN.md`,
`docs/MASTER-PILOT-TO-SCALE-PROMPT.md` (Phase 5)

**Where this stands (end of 18 Dec 2026):** every buildable item below is built and proved. The
master brief's item 2 (per-tenant quotas, fair scheduling, bounded exports, cursor pagination,
tenant-safe caching) is closed; item 3 (query plans, data growth, indexes, ADR) is closed;
items 4, 5 and 7 are closed; item 6 is closed for the procedure and open for the deployed
half; item 1 is closed. **Item 8 is the whole remaining risk of the programme**, and no amount
of engineering substitutes for it.

## Why this phase, and why now

Phases 1–4 built the product. The master brief's Phase 5 is the phase where the
product stops being a demonstration and becomes something a client can be asked
to run their salary on. It has eight items. Three of them are blocked on people
we do not control, and the rest are engineering.

**Blocked (and no amount of code changes that):**

| Item | Blocked on |
|---|---|
| 8. UAT, statutory dry runs, bank validation, two paid parallel cycles | the client's data, the bank, the SME, the portals |
| 6. The production half of restore/RPO/RTO, dashboards and alerts | AWS credentials and a domain |
| 7. The external half of the security review (scanning the deployed environment) | AWS credentials |

**Buildable now — and this is the whole plan:**

| # | Workstream | What it produces | How it is proved |
|---|---|---|---|
| A | **The onboarding kit** | a tenant template (entities, locations, salary structures, leave types, shifts, statutory registrations, users/roles, feature flags) and an importer that applies it to a new tenant and reports **reconciliation counts and row-level errors** | a test that provisions a second tenant from a template and proves the counts, the row-level errors, and that the template cannot touch the first tenant |
| B | **The drills** | the missing realistic load journeys (punch bursts, leave approval, preview, a full worker run, exports, **mixed tenant traffic with a noisy neighbour**) and the chaos cases (DB timeout, **deployment during a payroll run**) | scripts that print numbers and exit non-zero on a violation |
| C | **The security review** | a written review of tenant isolation, auth/session, IDOR, imports, injection, rate limiting, secrets and sensitive-data exposure, plus dependency and container scanning in CI | the review document, the scan job, and the RLS/IDOR suite that already runs |
| D | **The deploy path** | the one-command path from credentials to a running stack, and the runbooks (payroll resumption, rule-pack rollback, tenant onboarding, incident) | `terraform plan` that applies cleanly, and a drill run against it |
| E | **The brief's item 2** — per-tenant quotas, fair scheduling, bounded exports, cursor pagination, tenant-safe caching | the limiter is per **verified identity** (ADR-016); the payroll run **yields between employees** so one tenant's flood cannot slow another's (the noisy-neighbour drill went from a quiet-tenant p95 of 4,406 ms to 1,209 ms - `noisy-neighbour.json`, 18 Dec 2026); the export is **bounded at 2,000 employees** and refuses above it; the audit trail pages by **keyset**; the two caches over tenant data are **tenant-keyed with explicit invalidation** | the drills, the plan drill, and the export refusal proved end to end |
| F | **The brief's item 3** — query plans, data growth, indexes, ADR | the plans of every hot path measured twice (custom and generic), the two audit-query defects found and fixed, the growth projection, and the trigger for each partition/rollup/replica | `tests/load/query-plans.mjs`, `tests/load/growth-projection.mjs`, ADR-017 |

## The ordering that matters

**A before B before D.** A tenant that cannot be cloned cannot be load-tested
against a second tenant, and a second tenant is what makes the noisy-neighbour
test meaningful. So: build the kit, then let the drills use it, then deploy what
the drills have exercised.

**C runs alongside.** It touches no product code, so it does not wait.

## Gate 5, and the honest part

The brief's gate is: *the production environment meets all SLOs and security
gates; the first client signs off the parallel runs and statutory reconciliation;
restore and failure drills pass; a second tenant is onboarded in under one
business day without engineering changes.*

**We can close the engineering half of that gate. We cannot close the rest, and
nobody should pretend otherwise.** Specifically, these stay open until people
act, and they are the whole risk of the programme:

- the bank has not validated a single file format we produce;
- no statutory portal has run our output;
- the SME has not signed off the ~20 flagged rules;
- the client's own payroll has never been compared with ours.

The work in this phase makes the *engineering* ready for that moment. It does
not make the moment safe on its own.

## What "no engineering changes" has to mean for a second tenant

This is the sharpest test of the onboarding kit, so it is written down before it
is built:

1. a new tenant is provisioned from a template;
2. 200 employees are imported with **row-level errors**, not a single opaque
   failure;
3. the reconciliation counts say exactly how many rows were created, skipped and
   refused;
4. every user's role and scope is bound **through the product**, not SQL;
5. the bank payment flag starts **off**;
6. the second tenant's data never appears in the first tenant's queries, and the
   RLS suite proves it.

If any of those needs a developer, the kit is not finished.
