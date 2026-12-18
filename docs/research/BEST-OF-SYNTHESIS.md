# Best-of synthesis — the pilot product we will actually build

**Date:** 18 December 2026 · **Author:** best-of-synthesis subagent
**Baseline:** `docs/FEATURE-MATRIX.md` (commit 721ef21 area), `docs/CONTINUATION.md`,
`docs/research/PRODUCT-RESEARCH-2026-12-17.md`, `docs/ALGORITHMS.md`, `docs/MASTER-PILOT-TO-SCALE-PROMPT.md`.
**Source of competitor facts:** `docs/research/PRODUCT-RESEARCH-2026-12-17.md` (vendor pricing pages read 17 Dec 2026) plus
primary fetches on 18 Dec 2026 of greytHR pricing (https://www.greythr.com/pricing) and Zoho Payroll pricing
(https://www.zoho.com/in/payroll/pricing). No separate `COMPETITIVE-REVERSE-ENGINEERING.md` existed at write time,
so every competitor claim below is traced to those two documents and their cited URLs; unconfirmed items are
marked UNVERIFIED.

**Scope guard:** this document proposes only changes that (a) do not weaken a hard gate in the master brief
(tenant isolation, maker-checker, append-only money ledgers, idempotency, no silent failures), (b) introduce no
new paid service or infra (Kafka/Redis/Temporal/ClickHouse) without a measured trigger, and (c) prefer reusing
modules already in `apps/api/src/**`, `apps/web/src/app/**`, `packages/**`. Money stays in bigint paise. Highest
existing migration is `0042_validation_reports.sql`; every migration number proposed below is the next free one.

---

## 1. The best-of product, in one page

**What the payroll manager sees (the daily driver).** A single screen per period: the run with totals, a
per-employee row, and a trace drawer (rule + formula + rule-pack version + inputs) on every line — already built
at `apps/web/src/app/payroll/runs/[id]`. Added from this synthesis: a **variance tab** that compares this run with
the previous one per employee and per component, classified DATA/RULE/BUG (reusing the reconciliation module's
taxonomy), so the manager stops re-verifying in Excel (greytHR G2 complaint, 61 "limited customisation" mentions;
Keka 35 "inflexible reports"). A **compliance calendar** panel (already built, `apps/web/src/app/compliance`)
shows what is due, when, filed status. Payslips release as PDF + email/WhatsApp on lock, with a delivery log per
employee (reusing `apps/api/src/release/**` and `apps/api/src/notifications/**`). Bank file stays gated behind the
`bank_payment` tenant feature flag until a bank confirms the layout.

**What the HR admin sees.** Employee master with statutory-ID completeness gating (UAN/ESIC IP/PAN/bank must be
present before an onboarding is marked complete — greytHR reviewers explicitly ask to block a run on missing UAN/
ESIC IP, G2 Dec 2026). CSV import for master + salary + attendance + bank (already built, `apps/api/src/importers`,
`apps/web/src/app/employees/import`). Leave/attendance day grid (built). A searchable **audit trail viewer**
(hash chain already exists at `/v1/audit/verify`) so every payroll-affecting change is traceable by actor/entity/
date — greytHR Capterra reviewers complain reports are rigid; our answer is "click any number, see its trace".

**What the employee sees.** A self-service page (`apps/web/src/app/self`) with their payslip (HTML + PDF download),
attendance summary, leave balance, and TDS declaration. WhatsApp/email payslip alert on release (opt-in consent
recorded, DPDP notice link in every message). No native app in pilot — mobile web (PWA) only, deferred to v1.1
per `PRODUCT-RESEARCH` §5 item 15.

**The moat we keep, not copy:** verified rule-packs with citations + per-line trace tree + frozen run manifest +
parallel-run reconciliation. Competitors export files; we prove the computation. Do not dilute this.

---

## 2. Ranked adoption list (pilot value order)

| Rank | Idea | Source (product/URL) | Why it matters for our 200-emp single-client pilot | Builds on (module/file/page) | Missing | Size | Risk if wrong |
|---|---|---|---|---|---|---|---|
| 1 | **Variance attribution + explain UI** (run vs previous, per employee, per component, classified DATA/RULE/BUG) | greytHR/Keka reviewer theme "re-verify register in Excel" (`PRODUCT-RESEARCH` §2.5, §5 #1) | Pilot gate is "every exception explained" before approval; manager currently has no per-employee diff | `apps/api/src/reconciliation/**`, `apps/web/src/app/reconciliation/**`, `apps/api/src/payroll/**` | Per-employee attribution (matrix row 39 PARTIAL) | M | False confidence in a wrong diff → wrong approval |
| 2 | **Searchable audit-trail viewer** | greytHR "rigid reports" (G2 61 mentions); our hash chain exists | Pilot auditor/SME asks "who changed what"; `/v1/audit/verify` proves chain but UI is missing | `apps/api/src/audit/**`, `apps/web/src/app` (no audit page yet) | Web page + filter API | S | Low — read-only over existing data |
| 3 | **Employee self-service payslip download + release notification** | Zoho WhatsApp from Standard; greytHR ESS in every plan | Employees expect payslip alerts; reduces month-end queries | `apps/web/src/app/self/**`, `apps/api/src/payslips/**`, `apps/api/src/release/**`, `apps/api/src/notifications/**` | Employee-facing payslip fetch, delivery log surfacing | M | Privacy: wrong scoping leaks another employee's payslip (tenant/employee scope must hold) |
| 4 | **Onboarding/separation statutory-ID gate** | greytHR G2 "block run when UAN/ESIC IP missing"; our importer already validates amounts | Top data-failure point in pilot onboarding (`PRODUCT-RESEARCH` §2.4 #3) | `apps/api/src/employees/**`, `apps/api/src/importers/**`, `apps/web/src/app/employees/new/**`, `apps/api/src/validation/**` | Checklist state + blocking rule | S | Blocks legitimate onboarding if a field is wrongly required; must be configurable per tenant |
| 5 | **greytHR/Keka-shaped CSV importer mappings** | Switching cost is why clients stay (`PRODUCT-RESEARCH` §5 #13) | Pilot client comes from an incumbent; import must reconcile to ₹0 | `packages/importers/**`, `apps/api/src/importers/**`, `apps/web/src/app/employees/import/**` | Vendor-specific column maps + YTD import | M | Wrong mapping silently imports bad data; importer already refuses unreadable amounts (keep that) |
| 6 | **Form 130 (16) generation + digital signature** | Table stakes; due 15 Jun 2027 (`PRODUCT-RESEARCH` R9) | Needed for first tax year; blocked on SME + Form 138 spec | `apps/api/src/exports/**`, `apps/api/src/tds/**` | Form 130 layout, signature provider | M | Legal: wrong form/number = filing rejection; UNVERIFIED until portal confirms |
| 7 | **Variance explain click-through (formula + rule-pack + inputs)** | `PRODUCT-RESEARCH` §5 #1 | Moat delivery; reuses trace drawer already built | `apps/web/src/app/payroll/runs/[id]/**`, trace drawer | Per-line drill-down wiring | S | Low |
| 8 | **Compliance calendar reminders (email/WhatsApp)** | Due dates state/form specific (`PRODUCT-RESEARCH` R8) | Compliance calendar is DONE; reminders reduce missed filings | `apps/api/src/compliance/**`, `apps/api/src/notifications/**` | Reminder scheduler | S | Low |
| 9 | **Document vault (encrypted, audited, retention)** | DPDP toolkit (`PRODUCT-RESEARCH` §5 #10, R21/R22) | DPDP core duties 13 May 2027; pilot needs notice/consent records | `apps/api/src/privacy/**`, `apps/api/src/common/**` | Vault tables + retention jobs | S | Retention period unverified (open question N9) |
| 10 | **Biometric device gateway (ZKTeco ADMS/PUSH) + CSV adapter** | Attendance is biggest go-live risk (`PRODUCT-RESEARCH` §5 #20) | Pilot device model unknown; CSV adapter already built | `apps/api/src/devices/**`, `apps/web/src/app/devices/**` | Device model/protocol | L | Blocked on external device; do not start until model known |
| 11 | **Multi-entity runs (entity-scoped)** | HROne includes in Basic; Zoho charges per entity | Only if pilot client has multiple legal entities (open question) | `apps/api/src/reference/**` (entities), `apps/web/src/app/setup/entities/**` | Entity-scoped run/bank/PT | M | Scope creep; single entity is the pilot assumption |
| 12 | **PWA mobile (offline punch + payslip view)** | Mobile performance complaint (`PRODUCT-RESEARCH` §5 #15) | Nice-to-have; defer to v1.1 | `apps/web/**` | Service worker, offline cache policy | M | DPDP: no data cached after logout (must enforce) |

---

## 3. Exact integration plan — top 5

Migration numbering: next free after 0042 is **0043**. Proposed: 0043, 0044, 0045, 0046, 0047. Do not reuse the
gaps (0017–0019, 0025) — keep forward-only sequential numbering per `db/README.md`.

### Top 1 — Variance attribution (migration 0043)

- **Migration `0043_payroll_run_variance.sql`**: table `payroll_run_variance` (tenant_id, run_id, previous_run_id,
  employee_id, component_code, current_paise bigint, previous_paise bigint, delta_paise bigint,
  classification text CHECK in ('DATA','RULE','BUG'), note text, created_at). RLS policy `tenant_id = current_setting('app.tenant_id')`,
  FORCE RLS. Index `(tenant_id, run_id)`. Append-only (no UPDATE/DELETE grants to app role) per hard gate.
- **API**: `GET /v1/payroll/runs/:id/variance` returns `{ runId, previousRunId, rows: [...] , totals: {current, previous, delta} }`.
  If no previous run for the same entity/period chain, return `{ previousRunId: null, rows: [] }` (no 404). Reuses the
  classification taxonomy from `apps/api/src/reconciliation/**`.
- **Web**: new tab/section in `apps/web/src/app/payroll/runs/[id]/page.tsx` ("Variance") rendering a table with
  per-employee expandable component rows; colour-code DATA/RULE/BUG.
- **Tests**: unit test in `apps/api/test` asserting delta = current − previous to the paisa and classification
  propagation; Playwright journey: open run → Variance tab → expand one employee → sees a non-zero delta line.
- **Acceptance evidence**: run the pilot 200-employee cycle twice with identical input → variance tab shows zero
  deltas for every employee/component; introduce one salary change → exactly that employee's lines show a RULE
  delta equal to the expected prorated amount.

### Top 2 — Audit-trail viewer (migration 0044)

- **Migration `0044_audit_search_index.sql`**: index on `audit_log (tenant_id, created_at DESC)` and
  `audit_log (tenant_id, entity_type, entity_id)` if not already present; no new table (audit log is append-only
  and already hash-chained). Verify with `db/scripts/verify-rls.mjs`.
- **API**: `GET /v1/audit?entityType=&entityId=&actorId=&from=&to=&limit=&cursor=` returning paginated entries with
  `{ id, createdAt, actorId, action, entityType, entityId, diff, chainHash }`. Tenant + role guard (`audit.view`).
  Reuses `apps/api/src/audit/**`.
- **Web**: new route `apps/web/src/app/audit/page.tsx` with filter bar and virtualised list; "Verify chain" button
  calls `/v1/audit/verify`.
- **Tests**: integration test asserting a cross-tenant read returns 403/empty and chain verification passes on
  restored DB (restore drill already covers RLS).
- **Acceptance evidence**: Playwright journey filters by an employee id and sees the salary-version change recorded
  by the maker and approved by the second actor.

### Top 3 — ESS payslip download + release notification (migration 0045)

- **Migration `0045_payslip_release_delivery.sql`**: table `payslip_deliveries` (tenant_id, run_id, employee_id,
  channel text CHECK in ('EMAIL','WHATSAPP','NONE'), status text CHECK in ('QUEUED','SENT','FAILED','SKIPPED'),
  attempt_count int, last_error text, created_at, updated_at). RLS + FORCE. Idempotency: unique (tenant_id, run_id,
  employee_id, channel) so a retry never sends twice (hard gate).
- **API**: `GET /v1/self/payslips` and `GET /v1/self/payslips/:runId` (employee scope only — server-side, no
  header trust in prod). Release flow in `apps/api/src/release/**` enqueues one delivery row per employee per
  channel; worker processes with at-least-once + idempotency key; failures are recorded, never swallowed.
  Notification templates live in `apps/api/src/notifications/**`; opt-in consent + DPDP notice link in every message.
- **Web**: `apps/web/src/app/self/page.tsx` gets a "Payslips" list with PDF download; delivery status visible to
  HR on the run page.
- **Tests**: unit test that a failed delivery for employee N does not stop employees N+1…200 (already the release
  contract); integration test that re-running release creates zero duplicate delivery rows.
- **Acceptance evidence**: lock a run → 200 delivery rows queued → worker drains → all SENT (or FAILED with a
  recorded reason); payslip PDF downloads for a self-scoped employee; another employee's id returns 403.

### Top 4 — Onboarding/separation statutory-ID gate (migration 0046)

- **Migration `0046_employee_onboarding_checklist.sql`**: table `employee_onboarding_tasks` (tenant_id, employee_id,
  task_code text, status text CHECK in ('OPEN','DONE','WAIVED'), completed_by uuid, completed_at timestamptz,
  waiver_reason text). RLS + FORCE. Required task codes seeded per tenant: `UAN`, `ESIC_IP`, `PAN`, `BANK_ACCOUNT`,
  `TDS_DECLARATION` (configurable via `tenants.feature_flags`/config, not hardcoded).
- **API**: `POST /v1/employees/:id/onboarding/:taskCode/complete` (maker) and `.../waive` (requires a reason +
  second actor for `WAIVED`). Gate: payroll run assembler refuses an employee whose required tasks are OPEN
  (returns the same 400 naming the employee and the missing task that the pre-flight report already uses). Reuses
  `apps/api/src/validation/**` pre-flight report.
- **Web**: checklist panel on `apps/web/src/app/employees/[id]/page.tsx`; onboarding page shows a progress badge.
- **Tests**: unit test that an employee with OPEN `UAN` task is listed in the pre-flight report as a BLOCKER and
  the run refuses; waive path requires reason + second actor.
- **Acceptance evidence**: create employee without UAN → pre-flight report lists them → run refuses → complete task
  → pre-flight clears → run proceeds.

### Top 5 — Vendor-shaped CSV importer mappings (migration 0047)

- **Migration `0047_importer_profiles.sql`**: table `importer_profiles` (tenant_id, vendor text CHECK in
  ('GREYTHR','KEKA','ZOHO','GENERIC'), name, column_map jsonb, created_by, created_at). RLS + FORCE. Column maps
  are data, not code (law-is-data rule extended to importer config).
- **API**: `POST /v1/importers/profiles` (maker) + `POST /v1/importers/profiles/:id/validate` (dry-run returns
  parsed rows + errors without writing). `POST /v1/importers/run` accepts `profileId` and reuses the existing
  idempotent import path. Amount handling: a column whose header says paise holds paise; every other money column
  converted rupees→paise exactly; unreadable amount refused (already shipped, keep it).
- **Web**: `apps/web/src/app/employees/import/page.tsx` gets a profile selector + "validate" step showing row
  counts and errors before commit.
- **Tests**: golden test per vendor with a 5-row fixture asserting employee count, salary version, attendance days
  and YTD TDS declaration match; re-import is idempotent (already tested, keep).
- **Acceptance evidence**: import a 200-row greytHR-shaped fixture → 200 employees, 200 salary versions, 6,000
  attendance days, YTD TDS; re-import → zero new rows; parallel-run reconciliation then shows ₹0 diff vs incumbent
  (or classified diffs).

---

## 4. What NOT to copy, and why

- **Enterprise SSO suites (SAML/SCIM), multi-country payroll, ATS, performance management, helpdesk, assets,
  engagement, accounting integrations, native mobile** — `FEATURE-MATRIX.md` §4 lists these as "deliberately not
  started" until payroll/attendance gates are green (Phase 6). `PRODUCT-RESEARCH` §5 says the same. Building them
  now spends the only engineer on non-pilot scope. Defer.
- **HROne's 50-user minimum / two-month exit notice** — anti-pattern; our pricing note says no lock-in, 30-day
  notice (`PRODUCT-RESEARCH` §4.5).
- **greytHR's "attendance only in Growth" packaging** — we already ship attendance in the core; do not gate it
  behind a higher tier for the pilot (it would block the parallel run).
- **Keka's "setup fee" ambiguity and add-on pricing for third-party connections** — keep our pricing simple:
  one implementation fee funds the parallel run (`PRODUCT-RESEARCH` §4.2).
- **Performance management as an add-on** (greytHR ₹35–45/user) — not pilot scope; defer to Phase 6.
- **Per-legal-entity licence like Zoho** — we allow multi-entity in Scale but include the second entity free
  (`PRODUCT-RESEARCH` §4.5); do not charge per entity in pilot.
- **Any competitor's statutory numbers** — see §5. Competitor marketing pages are not a source of law.
- **New infra (Kafka/Redis/Temporal/ClickHouse, paid services)** — forbidden without a measured trigger; our
  worker is already leased/resumable on Postgres (`CONTINUATION.md` §0.3).

---

## 5. Statutory honesty rule

Anything we copy that touches Indian law must come from a rule pack with a citation (`docs/ALGORITHMS.md`), never
from a competitor's marketing page. Concretely:

- **Never** encode a rate, slab, ceiling, due date or form number because a competitor's page shows it. Competitor
  pages disagree with each other (greytHR ₹2,495 vs ₹3,495; HROne two rate cards; Keka prices quote-only) and are
  not authoritative.
- Every statutory idea above that is not already in a rule pack is flagged for SME sign-off before it ships:
  - Top 3 (release notifications): only the *delivery* is new; no law change. No SME gate.
  - Top 4 (onboarding gate): only *data completeness*; no law change. No SME gate, but the required-task list must
    be configurable per tenant.
  - Top 6 (Form 130): **SME + Form 138 spec gate** — UNVERIFIED until portal confirms (R7, R9).
  - Any PT/LWF state we do not already encode (Meghalaya, Sikkim, Manipur, Jharkhand, Puducherry, TN outside GCC,
    Kerala S&E fund) stays "fails loudly"; do not copy a competitor's rate for them.
  - ESI wage base (s.2(88) vs gross) stays a pack switch with SME decision (ALGORITHMS §1, Q3).
- **Flagged for SME sign-off (from `PRODUCT-RESEARCH` §6.1):** Q1–Q4 (wage test denominator, bonus-as-wages, ESI
  base, s.18(3) cap), Q5–Q8 (Rule 280(3), senior-citizen slabs, gratuity exemption base, s.392(4)(b) floor),
  Q9–Q20 (state PT/LWF items). None of these are resolved by this document; none may be "fixed" by copying a
  competitor.

---

## 6. Open questions for the user (at most five)

1. **Does the pilot client have more than one legal entity?** This decides whether Top 5 (multi-entity) and the
   per-entity licence model are in pilot scope or deferred. (`PRODUCT-RESEARCH` N13-adjacent; `CONTINUATION.md` §7.)
2. **Which biometric device model/protocol will the pilot use?** Top 10 (device gateway) is blocked on this;
   without it we ship the CSV adapter only. (`CONTINUATION.md` §7.)
3. **Which bank(s) does the pilot client pay through, and will they validate our file layout?** Bank file stays
   gated behind `bank_payment` until a bank confirms. (`CONTINUATION.md` §2.1, `PRODUCT-RESEARCH` N12.)
4. **Which states does the pilot client operate in?** Determines which of the six unencoded PT states block
   go-live and whether we need the Kerala S&E fund pack. (`PRODUCT-RESEARCH` N13.)
5. **Should the pilot ship with WhatsApp notifications enabled, or email-only first?** WhatsApp needs per-message
   cost budgeting and opt-in consent capture; email is already wired. (`PRODUCT-RESEARCH` §4.4 lists WhatsApp/SMS
   costs as excluded from break-even.)

---

## 7. Report-back summary

- **File written:** `docs/research/BEST-OF-SYNTHESIS.md`.
- **Top 5 ranked ideas (with sizes):** (1) Variance attribution + explain UI — M; (2) Searchable audit-trail
  viewer — S; (3) ESS payslip download + release notification — M; (4) Onboarding/separation statutory-ID gate — S;
  (5) Vendor-shaped CSV importer mappings — M.
- **Migration numbers proposed:** 0043 (payroll variance), 0044 (audit search index), 0045 (payslip release
  delivery), 0046 (employee onboarding checklist), 0047 (importer profiles). Highest existing is 0042; no collision.
- **Deliberately excluded:** enterprise SSO/SCIM, ATS, performance management, helpdesk, assets, engagement,
  accounting integrations, native mobile, multi-country payroll, new infra/paid services, and any competitor's
  statutory numbers.
- **Open questions:** five, listed in §6.