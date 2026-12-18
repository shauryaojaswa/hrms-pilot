# ADR-015: What we copy from the market, and what we refuse to build

- **Status:** accepted
- **Date:** 2026-12-18
- **Deciders:** main integration agent, on three research lanes
- **Evidence:** `docs/research/COMPETITIVE-REVERSE-ENGINEERING.md`,
  `docs/research/BEST-OF-SYNTHESIS.md`, `docs/research/WORTH-IT-ASSESSMENT.md`

## Context

We were asked to reverse-engineer at least three products that do the same job,
take the best of them, and decide honestly whether the work is worth it before
integrating anything.

Three lanes ran in parallel:

1. **Reverse engineering** — five India-statutory products (greytHR, Keka, Zoho
   Payroll, HROne, Saral PayPack), from public pages and public GitHub only.
2. **Best-of synthesis** — one ranked adoption list and an exact integration
   plan for the top five.
3. **Worth-it assessment** — buy-vs-run economics and a blunt verdict.

### What the reverse engineering actually found

Public GitHub surface is real but thin, and it is mostly *other people*
reverse-engineering the vendors, not the vendors publishing:

- `L0RD-ZER0/greytHR-payslip-downloader` (AGPL-3.0) — a cookie-authenticated ESS
  downloader that exposes greytHR's internal payslip endpoints.
- `airbytehq/airbyte` — community `source-greythr` and `source-keka` connectors,
  which reveal the official API base URLs and stream shapes.
- Several community Keka MCP servers and API skill files.
- **HROne and Saral PayPack: no public API or SDK found.** Recorded as
  UNVERIFIED, not invented.

The lesson is not "copy their code". There is no code to copy. The lesson is
that **every one of these products exports files; none of them proves the
computation.** That is the gap we already occupy.

### What the worth-it assessment concluded

- Running our pilot shape costs roughly **₹1.46 lakh/year**; buying greytHR
  Growth for 200 employees costs **₹2.19 lakh/year** pre-GST, and the closest
  functional match — **Zoho Payroll Premium — costs ₹1.92 lakh/year**. The
  economics favour building, but the margin over Zoho is only **~₹46,000/year**,
  which is less than one month of one engineer's salary. (Prices re-verified
  live by main integration on 18 Dec 2026; the assessment's first pass carried
  a stale greytHR price generation and is corrected in that document.)
- The remaining blockers are **overwhelmingly external**: AWS credentials and a
  domain, the client's employee master and 2–3 months of incumbent payroll,
  payroll SME sign-off, the biometric device model, bank/portal template
  validation, six unencoded PT states. **Writing more code does not close any of
  them.**
- **No bank and no government portal has validated a single one of our file
  formats.** Every export answers `verification.status = "UNVERIFIED"` and bank
  payment is feature-flagged off. This is the largest unquantified liability.
- Its recommendation is **HYBRID**: buy an incumbent for the client's live
  payroll for the first 2–3 months, keep our engine in shadow/parallel-run mode,
  and convert to BUILD only on two consecutive zero-difference cycles plus at
  least one validated bank/portal file.

We accept that recommendation as the honest reading of the evidence. It is a
commercial decision for the user, not an engineering one, so it is recorded here
rather than acted on unilaterally.

**The user decided on 18 Dec 2026: keep building to pilot.** The buy option is
retained as a fallback, not as the plan — if the parallel run against the
client's incumbent shows unexplained differences after two cycles, the HYBRID
recommendation is reopened with that evidence. Until then the master brief
stands: close the remaining engineering gates, run the parallel rehearsal, and
do not treat a competitor's feature list as a roadmap.

## Decision

### Integrate now (pure engineering, unblocked, closes a real gap)

**All five are now built and verified.** The variance attribution and the searchable audit trail were
the first two. The manager view (the reporting line, the team, and ONE inbox of everything awaiting
the manager) and the tenant administration (binding users to roles and scopes, deactivating them and
revoking their sessions, and the feature flags) closed the Phase 4 gaps the delivery plan named.

1. **Per-employee variance attribution** — migration `0043`, `GET
   /v1/payroll/runs/:id/variance`, classification reusing the reconciliation
   module's `DATA`/`RULE`/`BUG` taxonomy, and a Variance tab on the run page.
   This closes FEATURE-MATRIX row "Variance attribution (run vs previous)",
   which was **PARTIAL**: totals compared, but not attributed per employee or
   per component. The pilot gate is "every exception explained before
   approval"; this is the tool that makes it answerable.
2. **Searchable audit-trail viewer** — migration `0044` (indexes only, no new
   table), extended `GET /v1/audit` filters and cursor pagination, and an
   `/audit` page with a "Verify chain" action. The hash chain already exists;
   what was missing is a human being able to search it.

Both reuse modules we already built. Neither introduces a new subsystem, a new
paid service, or a new statutory claim.

### Defer (valuable, but not on the pilot's critical path)

- ESS payslip delivery notifications (email/WhatsApp) — needs a consent and
  channel decision from the user, and the release module already carries
  delivery status.
- Onboarding/separation statutory-ID gate — the pre-flight validation report
  already surfaces missing statutory IDs before a run; a hard blocking gate is
  a policy choice the client must make.
- Vendor-shaped CSV importer mappings — worth doing **when we know which
  incumbent the client is leaving**, not before. Guessing a column map is how
  bad data gets imported silently.
- Form 16/12BA generation — blocked on SME sign-off and the portal spec.

### Refuse to build (explicitly out of scope for the pilot)

Native mobile apps; the wider HRMS suite (recruitment, performance, helpdesk,
assets, engagement, AI assistants); SAML/SCIM enterprise SSO; multi-region;
per-tenant databases; and **any statutory number lifted from a competitor's
marketing page**. Every rate we encode comes from a rule pack with a citation,
or it is not encoded at all.

### The moat we keep and do not dilute

Cited effective-dated rule packs, a per-line trace tree, a frozen run manifest,
RLS tenant isolation, append-only money ledgers, maker-checker approval,
idempotent async runs, and signed parallel-run reconciliation. Competitors
export files. We prove the computation. Nothing in this ADR trades that away
for a feature.

## Consequences

- Two migrations (`0043`, `0044`) and two new web surfaces; the tenant-table
  count goes 61 → 62 (the audit migration is indexes only).
- The buy-vs-build question is now a **documented commercial decision with a
  cheap experiment attached**: run our engine in shadow mode against the
  client's next two real cycles and count unexplained differences. Zero after
  two cycles → build. Anything else → buy.
- The research docs are evidence, not authority: every competitor claim is
  tied to a fetched URL, and everything unfetchable is marked UNVERIFIED.
- We did not close a single external blocker by writing this ADR, and we do not
  pretend otherwise.
