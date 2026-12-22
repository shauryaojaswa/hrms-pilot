# UI/UX Findings — Live Product Review

**Date:** 2026-12-22  
**Product:** HRMS (Indian payroll/HR)  
**Environment tested:** https://d2fra7jilxrhj8.cloudfront.net (live CloudFront deployment)  
**Account used:** pilot admin account (signed in via "Continue with your work account" → Cognito hosted sign-in). Credentials were read at runtime from a local file and are not reproduced here.  
**Method:** Playwright (Chromium, headless) driving the live app. Read-only only (GETs/screenshots/UI interactions; no POST/PUT/DELETE, no record creation, no edits). Screenshots saved under `D:\code\cache\temp\opencode\uiux-shots\` (filenames referenced below).  
**Viewports:** 1280x800 (primary) and 768x900 (responsive pass).  
**Scope:** `/`, `/employees`, `/payroll`, `/payroll/runs/<id>` (November 2026 run), `/attendance`, `/leave`, `/manager`, `/validation`, `/reconciliation`, `/compliance`, `/devices`, `/audit`, `/self`, `/setup`, `/setup/branding`, `/admin`, plus a 404 route.  
**Reference:** `docs/UI-REVIEW.md` (21 Dec 2026) re-checked against the live build.

## How to read this

- **P0 blocker** — wrong/misleading in a way that can cause a bad payroll/HR decision or blocks a core task.
- **P1 bad** — confusing, trust-eroding, or a significant usability failure.
- **P2 polish** — inconsistent/rough; fix after P0/P1.
- **P3 nit** — small clarity/finish issue.

Evidence is given as screenshot filename(s) and/or exact on-screen text observed. I do not report anything I did not observe.

## Read-only journeys performed (evidence)

- Signed in via Cognito hosted form (screenshot `flow-login-page.png`, `flow-after-continue.png`, `flow-post-login.png`).
- Dashboard loaded; observed latest run status and recent activity (`1280-dashboard.png`).
- Payroll list: filtered month to November 2026 (month picker) and opened the November 2026 run (`1280-payroll-nov-filter.png`, `1280-payroll-run-nov.png`).
- Payroll run (November 2026, `run 1942b509…`, Computed): reviewed header/stepper/totals/warnings/table; expanded a row to see earnings/deductions/contributions trace (`1280-payroll-run-nov-expanded.png`, `768-payroll-run-nov.png`). Also opened the December 2026 run (`run 73dc9ed1…`, Computing) and observed its gated state (`1280-payroll-run-detail.png`).
- Employees: searched (`a`) and opened an employee detail (`journey-employees-search.png`, `journey-employee-detail.png`).
- Attendance: viewed month overview (`1280-attendance.png`, `768-attendance.png`).
- Audit: ran "Verify chain" (result: "Chain valid — 6 entries checked.") (`journey-audit-verify.png`).
- Compliance/validation/reconciliation/devices/leave/manager/self/setup/setup-branding/admin/404 visited and captured (`1280-*.png`, `768-*.png`, `extra-404.png`).
- Keyboard pass (Tab/visible focus) on dashboard, employees, payroll run; skip-link observed as first focus (`kb-dashboard.png`, `kb-employees.png`, `kb-payroll-run.png`).
- Fluctuation watch (5s, sampled): dashboard and payroll list — no URL change and no text change observed during the 5s window (see "Fluctuation" note below).

---

## Findings

### 1. [P0] Dashboard hides the real (November) computed run and frames the month as "nothing to do" while a run needs approval
- **Screen:** `/` (Dashboard)
- **What I saw:** Top bar shows `December 2026`. Dashboard shows `December 2026` with `HEADCOUNT 5`, `THIS MONTH GROSS ₹0` / `0 employees`, `THIS MONTH NET ₹0`, `PENDING APPROVALS 0` / `Nothing waiting`. "Latest run" card shows `Run 73dc9ed1` in `Computing` (stepper at Computed). "Needs attention" says `Nothing needs attention` / `The latest run has no blockers and no warnings`. (Screenshot `1280-dashboard.png`.)
- **Why it matters:** The only computed, reviewable run I found is **November 2026** (`run 1942b509`, Computed, Gross ₹7,416.66, Net ₹6,526.66, 5 employees, 0 blockers, 5 warnings) — found by filtering payroll to November (`1280-payroll-nov-filter.png`, `1280-payroll-run-nov.png`). A payroll manager landing on the dashboard is told nothing is pending and sees a ₹0/Computing December run, while November actually needs review/approval. This is a trust-and-action failure on the landing screen.
- **Fix:** Make "latest run / needs attention / pending approvals" aware of the most relevant actionable run (e.g., latest non-draft run needing approval, or show November explicitly) and/or clearly label metrics as "for December 2026". Show pending-approval count for runs in `PENDING_APPROVAL` (and surface COMPUTED runs awaiting approval) regardless of the month selector default.

### 2. [P1] Dashboard shows a stuck "Computing" run with ₹0 totals and no explanation
- **Screen:** `/` and `/payroll/runs/73dc9ed1-e79a-44fe-8ef1-b3c9352cd23b` (December 2026 run)
- **What I saw:** Dashboard latest run: `Run 73dc9ed1` `Computing`. Run detail: `December 2026` / `Computing` / `FY 2026-27` / `run 73dc9ed1 · engine 0.2.0`, stepper at "Computed" position, totals all `₹0.00`, `Employees 0`, table body `No employees in this run`. Actions disabled with reason: `Approve: This run is still being computed. · Lock: This run is still being computed.` (Screenshot `1280-payroll-run-detail.png`.)
- **Why it matters:** A run that sits in "Computing" with zero employees reads as broken/stuck, but the UI gives no "started at / still running / taking long / retry" guidance. Users cannot tell whether to wait, refresh, or re-run.
- **Fix:** Show compute start time and a "still computing" progress/state with a sensible timeout message ("taking longer than expected — refresh or contact support") and a safe recovery action. Don't present a ₹0/0-employee computing run as a normal completed-looking state.

### 3. [P1] Dashboard has two H1s and developer-facing SSR description leaks into the signed-in product
- **Screen:** `/` (Dashboard)
- **What I saw:** The page contains two `h1` elements: `HRMS - payroll and HR for Indian SMEs` and `Dashboard`. The first is followed by a long product description including "The dashboard below is loaded from the API with your session, so it needs JavaScript. Without it, the routes here are the product." (Screenshot `1280-dashboard.png`; observed in DOM/text.)
- **Why it matters:** Two H1s confuse screen-reader structure, and the "needs JavaScript / routes here are the product" copy reads like an internal/agent note, not signed-in payroll UI.
- **Fix:** Keep a single H1 (`Dashboard` or the tenant/dashboard title). Move the SSR/agent description to a no-JS-only fallback (or remove it for signed-in sessions).

### 4. [P1] Payroll run detail shows contradictory "vs previous" deltas when there is no previous run
- **Screen:** `/payroll/runs/1942b509-7bab-4218-a8cc-f3dad41c3ef8` (November 2026, Computed)
- **What I saw:** Stat cards show `Gross vs prev ▲ ₹7,416.66`, `Deductions vs prev ▲ ₹890.00`, `Net vs prev ▲ ₹6,526.66`, `Employer cost vs prev ▲ ₹2,401.56` (green/up arrows). Directly below, the variance block says `Variance vs previous run` / `No previous run` / `Variance is available once a previous run exists for this entity.` (Screenshot `1280-payroll-run-nov.png`.)
- **Why it matters:** The same screen asserts both "up by ₹X vs previous" and "no previous run". A manager can misread this as a real month-over-month increase.
- **Fix:** When there is no previous run, hide/suppress delta arrows and show a neutral "No previous run to compare" state in the stat cards (or make the cards and the variance block use the same condition).

### 5. [P1] Warnings are duplicated (top alert + bottom list) and the warning text is repeated verbatim 5 times
- **Screen:** `/payroll/runs/1942b509…` (November 2026)
- **What I saw:** Top banner: `5 warnings to acknowledge before approving` followed by the same TDS warning for DEMO-002/005/003/001/004. Below the table, a `Warnings` section repeats the same 5 warnings again with "WARNING / DEMO-xxx / TDS_INPUT_MISSING / Employee has taxable salary..." and a `View employee` button each. (Screenshot `1280-payroll-run-nov.png`.)
- **Why it matters:** Duplication makes the page long/noisy and makes it harder to see whether there are different issues. It also risks "banner blindness".
- **Fix:** Show one warning summary (grouped by warning type with affected employees) and one detailed list. E.g. "TDS_INPUT_MISSING for 5 employees (no TDS declaration) — tax not deducted this period" with an expandable employee list.

### 6. [P1] Payroll list overflows horizontally at 768px (table requires sideways scroll)
- **Screen:** `/payroll` (Payroll runs)
- **What I saw:** At 768x900 the page scroll width was 1024px vs 768px client width (horizontal overflow 256px). (Screenshot `768-payroll.png`; measured overflowX=256.)
- **Why it matters:** Payroll managers on tablets/phones cannot see Period/Status/Net/Actions without sideways scrolling; key columns are easy to miss.
- **Fix:** At small widths, switch to a stacked/card row layout (period + status + net prominent, secondary figures collapsible) or allow a responsive table with sticky first column and clear scroll affordance. Also consider hiding low-priority columns (hash) on small screens.

### 7. [P1] Two different month controls on Attendance (top-bar period + "Attendance month") create conflicting state risk
- **Screen:** `/attendance`
- **What I saw:** Two visible month inputs: top bar `Period selector` = `2026-12` and page control `Attendance month` = `2026-12` (plus a "Search employees" input). (Screenshot `1280-attendance.png`; DOM shows two `input[type=month]`.)
- **Why it matters:** Two controls that look independent invite the "which month am I looking at?" error. Even when they start in sync, they can diverge (the UI-REVIEW noted period scoping issues historically; the presence of two controls keeps that footgun alive).
- **Fix:** Use one month control (prefer the shared top-bar period context) or visually/technically bind them so there is a single source of truth and only one editable control.

### 8. [P1] Validation period is a free-text field separate from the top-bar month (format/error-prone)
- **Screen:** `/validation` (Pre-flight validation)
- **What I saw:** Top bar shows `December 2026` month picker; the page shows a `Period` text input with value `2026-12` and placeholder `YYYY-MM`, plus `Check this month` / `History`. (Screenshot `1280-validation.png`.)
- **Why it matters:** Free-text month entry accepts invalid formats and can disagree with the top-bar period. A pre-flight check run for the wrong month is a high-impact mistake.
- **Fix:** Use the same month picker component bound to the selected period; label the action with the selected month (e.g., "Check December 2026").

### 9. [P1] Reconciliation shows "No differences." before any comparison is run, and asks for a raw Run ID
- **Screen:** `/reconciliation`
- **What I saw:** Fields: `Run ID` (empty text), `File name` (`incumbent.csv`), `Incumbent CSV` (empty textarea). Buttons: `Import`, `Compare` (disabled), `Download report` (disabled). The table below shows headers (`Employee, Component, Ours, Theirs, Diff, Class`) and the body text `No differences.` even though no run/CSV was compared. (Screenshot `1280-reconciliation.png`.)
- **Why it matters:** "No differences" is a positive reconciliation result; showing it before input implies the comparison passed. Asking for a raw Run ID is error-prone.
- **Fix:** Replace the empty result with a neutral empty state ("Import a bank/statement CSV and select a run to compare"). Provide a run picker (month + run) instead of raw Run ID; only render results after a comparison completes.

### 10. [P1] Audit trail "Who" is an opaque truncated UUID and action/summary are raw internal strings
- **Screen:** `/audit` (Audit trail)
- **What I saw:** Rows show `Who` as `5173cdfa…` (truncated ID). Actions include `ACCESS_DENIED:self.principal` and `payroll.run.computed`. Summary shows raw diff-like text: `runHash: �?" �+' 1242766…; blockers: �?" �+' 0; employees: �?" �+' 5; engineVersion: �?" �+' 0.2.0` and `reason: �?" �+' NO_BINDING`. "Verify chain" worked and reported `Chain valid — 6 entries checked.` (Screenshots `1280-audit.png`, `journey-audit-verify.png`.)
- **Why it matters:** Auditors need to answer "who did what, when, and what changed" quickly. Truncated UUIDs and internal enum/string payloads force interpretation and make access-denied events look alarming without context.
- **Fix:** Resolve actor to a name/email (with ID on hover/copy). Render action as a human label ("Payroll run computed", "Self-service access denied (no employee binding)"). Format summary as key/value fields (before → after) instead of raw diff punctuation.

### 11. [P1] 404 page keeps signed-in chrome and lists `/dashboard` (a non-existent route)
- **Screen:** `/this-page-does-not-exist-xyz` (404)
- **What I saw:** Signed-in sidebar/top bar (`Demo Company Pvt Ltd`, `December 2026`, `Signed in`, `Sign out`) rendered around `404 - that address does not exist`. The route list includes `/dashboard             the tenant dashboard` but omits some real routes (e.g. lists `/privacy/console`, not `/setup/branding` except in sidebar). (Screenshot `extra-404.png`.)
- **Why it matters:** A stale/wrong route list on a recovery page sends users to another dead end. Showing full signed-in chrome on an error route can also be confusing for broken sessions.
- **Fix:** Correct the route list (dashboard is `/`, not `/dashboard`) and keep it consistent with the real nav. Consider a simpler recovery layout; at minimum make route links accurate.

### 12. [P2] "Payslip" is rendered as a sortable-looking column header button but is an action column
- **Screen:** `/payroll/runs/1942b509…` (November 2026)
- **What I saw:** Table headers include `Code ▲` (button), `Gross` (button), `Net` (button) and `Payslip` (button). Each row also has a `Payslip` button. (Screenshot `1280-payroll-run-nov.png`; DOM button list shows Code/Gross/Net/Payslip as buttons plus per-row Payslip buttons.)
- **Why it matters:** A "Payslip" header that looks like a sort control but isn't (or sorts unpredictably) is a small affordance mismatch.
- **Fix:** Make only sortable columns buttons; render "Payslip" as a plain header label.

### 13. [P2] Leave page repeats "New leave type" three times and primary actions compete
- **Screen:** `/leave`
- **What I saw:** Buttons visible: `New leave type` (top right), `Raise a request` (disabled), `New` (card), `New leave type` (empty state), `Raise a request` (disabled), `New leave type` (empty state). (Screenshot `1280-leave.png`.)
- **Why it matters:** Repeating the same CTA three times adds noise and makes it unclear which is the "right" place to start.
- **Fix:** Keep one primary CTA in the header and one contextual CTA in the empty state; remove duplicates.

### 14. [P2] Manager page title/label mismatch ("Manager" vs "My team") and dead-end empty state
- **Screen:** `/manager` (nav label: My team)
- **What I saw:** H1 is `Manager`. Content: `You are not a manager` / `No direct reports are assigned to you.` (Screenshot `1280-manager.png`.)
- **Why it matters:** Nav says "My team" but page says "Manager"; the empty state doesn't tell an admin where to assign reports or what to expect.
- **Fix:** Use one name (recommend "My team" to match nav). Add guidance: "Direct reports are assigned by an administrator" and a link to the relevant admin/setup area if the user has permission.

### 15. [P2] Admin "Bind user" CTA duplicated; feature flags can be toggled with no confirmation
- **Screen:** `/admin` (Tenant administration)
- **What I saw:** `Bind user` appears twice (top area and empty state). Feature flags table shows `bank_payment false`, `statutory_filing false`, `rate_limits false` with `Turn on` buttons and no confirmation visible. (Screenshot `1280-admin.png`.)
- **Why it matters:** Duplicated CTAs are minor noise; unconfirmed tenant-wide flag toggles are risky.
- **Fix:** One "Bind user" CTA. For feature flags, use a toggle with a confirmation step (especially for bank/statutory/rate-limit flags) and show last-changed metadata.

### 16. [P2] Devices page asks for a raw "Choose a device" when none exist; primary import action disabled without a clear next step
- **Screen:** `/devices`
- **What I saw:** `Register a device` form is visible. "Import a device file" shows `Device` = `Choose a device` (empty dropdown) and disabled `Import punches`. Empty state: `No device yet` with guidance. (Screenshot `1280-devices.png`.)
- **Why it matters:** The import card is visible but unusable until a device exists; the dependency is implied but not enforced in the flow.
- **Fix:** Hide/disable the import card until a device exists, or show an inline message "Register a device first, then import its CSV." Keep the empty state.

### 17. [P2] Compliance empty state is good, but the period context is easy to miss
- **Screen:** `/compliance`
- **What I saw:** H1 `Compliance calendar`; subtitle says `2026-12 — file formats are unverified against the portals; this records what the operator declares.` Shows `No obligations due` with explanation and CTAs `Run payroll` / `Pre-flight check`. (Screenshot `1280-compliance.png`.)
- **Why it matters:** The month is shown as `2026-12` in text but the page relies on the top-bar month selector; users may not notice they are looking at December.
- **Fix:** Show a friendly month label ("December 2026") consistent with other screens and keep it visually tied to the month picker.

### 18. [P2] Setup/branding uses a bare file input with no selected-file feedback in the main control
- **Screen:** `/setup/branding`
- **What I saw:** "Upload a logo" card with instructions (PNG/JPEG, max 200 KB, SVG refused). A file input is present; `Upload the logo` is disabled. (Screenshot `1280-setup-branding.png`.)
- **Why it matters:** Users need clear confirmation of which file is selected and why upload is disabled.
- **Fix:** Show selected filename/size and enable Upload only when a valid file is chosen; show inline validation for type/size.

### 19. [P2] Dense data tables rely on horizontal scrolling patterns; employee/attendance tables are manageable but payroll is not at 768px
- **Screen:** `/payroll` (problem), `/employees` and `/attendance` (acceptable in this data set)
- **What I saw:** At 768px, employees overflowX=0, attendance overflowX=0, audit overflowX=0, but payroll list overflowed (256px). The payroll run detail at 768px measured overflowX=0 in the captured state but the table is dense. (Screenshots `768-payroll.png`, `768-payroll-run-nov.png`, `768-employees.png`, `768-attendance.png`.)
- **Why it matters:** Table-heavy HR/payroll screens must remain readable on smaller laptops/tablets.
- **Fix:** Apply a consistent responsive-table pattern (stacked cards for key flows like run list; horizontal scroll container with visible cue for dense audit/run-detail tables).

### 20. [P3] Sidebar "Privacy" goes to `/privacy/console` but the product also has public `/privacy`; naming is slightly ambiguous
- **Screen:** Sidebar / `/privacy/console` (nav observed), 404 lists `/privacy/console`
- **What I saw:** Sidebar label is `Privacy` linking to `/privacy/console`. 404 text lists `/privacy/console       the tenant's notices, consents and data-subject requests`. (Screenshots `1280-dashboard.png`, `extra-404.png`.)
- **Why it matters:** "Privacy" could mean the public notice or the tenant console.
- **Fix:** Label the nav item "Privacy console" (or "Data privacy") to distinguish from the public privacy notice.

### 21. [P3] Recent activity on dashboard shows raw event names and missing actor/time context
- **Screen:** `/` (Dashboard)
- **What I saw:** "Recent activity" lists `payroll.run.computed •` / `�?"` and repeated `ACCESS_DENIED:self.principal •` / `�?"`. (Screenshot `1280-dashboard.png`.)
- **Why it matters:** Raw event codes and blank-looking metadata don't help an admin understand what happened.
- **Fix:** Humanize event labels, show actor and timestamp, and link to audit/detail where possible. Consider hiding low-signal access-denied noise from the dashboard summary.

---

## Fluctuation / stability note

- **Observed (no fluctuation):** During a 5-second watch on `/` and `/payroll` (1280x800), URL did not change and visible text did not change (samples at ~2s/5s). No re-navigation or flashing observed in that window.
- **Observed (live state, not a flicker):** The December 2026 run (`73dc9ed1`) was in `Computing` state with 0 employees/₹0 totals when viewed on dashboard and run detail. I did not observe it transition during the test window; this may indicate a stuck/background compute rather than UI fluctuation. Evidence: `1280-dashboard.png`, `1280-payroll-run-detail.png`.

## Keyboard / focus notes (evidence)

- **Skip link works:** First Tab focus on dashboard/employees/payroll run was `Skip to content` (`href="#main"`) and it was visibly focused (blue outline). (Keyboard JSON capture; `kb-dashboard.png`.)
- **Focus visible:** The first 15 tab stops (skip link + sidebar links) showed visible focus (2px blue outline / box shadow on skip link). (Keyboard JSON capture.)
- **Tab order cost:** Tabbing from the top moves through all sidebar items before main content (expected given layout) — skip link mitigates this. I did not complete a full tab-through of large tables to the footer on every screen.
- **Dialogs/Escape:** Not fully exercised on a live dialog in this run (the November run Approve button was enabled, but the automated dialog-escape check in the script targeted the wrong path; I did not manually trigger Approve to avoid side effects beyond opening a dialog). No dialog Escape defect is claimed.

## Responsive notes (evidence)

- **768x900, no horizontal overflow measured:** dashboard (0), employees (0), attendance (0), leave (0), manager (0), audit (0), self (0), admin (0), payroll run detail (0). (Responsive JSON; `768-*.png`.)
- **768x900 overflow observed:** payroll list overflowX=256px (scrollWidth 1024 / clientWidth 768). (`768-payroll.png`.)

## Status of earlier UI-REVIEW.md findings (verified on live build)

| UI-REVIEW item | Status on live build | Evidence |
|---|---|---|
| SH-1 Top bar shows raw tenant/user UUIDs | **Fixed** | Top bar shows `Demo Company Pvt Ltd` and `Signed in` (all screenshots). |
| SH-2 Period selector limited/ambiguous across screens | **Partially fixed** | Top bar uses a month picker (`December 2026`, type=month). But Attendance still has a separate "Attendance month" control; Validation uses a free-text period field. (`1280-attendance.png`, `1280-validation.png`) |
| SH-3 No skip-to-content link | **Fixed** | Skip link is first Tab focus and visible. (`kb-dashboard.png`, keyboard capture) |
| SH-5 Flat nav / label mismatches | **Mostly fixed** | Sidebar grouped (RUN PAYROLL/PEOPLE/ME/SETTINGS); labels match better (Pre-flight validation, My team, My details, Audit trail). "Manager" page title still mismatches "My team". |
| SH-6 Login dev copy / self-assign roles | **Fixed (live JWT mode)** | Login shows "Continue with your work account" (Cognito flow). No dev role field. (`flow-login-page.png`) |
| SH-8 404 lists `/dashboard` | **Still present** | 404 route list includes `/dashboard`. (`extra-404.png`) |
| PR-1 Payroll period column shows runId slice | **Fixed** | Period shows `December 2026` / `November 2026` with run id below. (`1280-payroll.png`, `1280-payroll-nov-filter.png`) |
| PR-2 Year/month free-text; missing FAILED | **Fixed** | Month picker used; status includes Draft/Computing/Computed/Pending approval/Approved/Locked/Failed/Voided/Superseded. (`1280-payroll.png`) |
| PR-3 Run results table header/body mismatch, name=code, colSpan wrong | **Fixed** | Headers `Code, Name, Gross, Deductions, Net, Payable days, LOP days, Payslip` match rows; names shown; expanded row colspan=8. (`1280-payroll-run-nov.png`, expanded capture) |
| PR-4 Run period missing in header | **Fixed** | H1 `November 2026`, FY, run id, engine, hash shown. (`1280-payroll-run-nov.png`) |
| PR-5 Approve/Lock always enabled | **Fixed** | November: Approve enabled, Lock disabled with "Approve the run before locking it." December computing: both disabled with reason. (`1280-payroll-run-nov.png`, `1280-payroll-run-detail.png`) |
| PR-6 No status stepper | **Fixed** | Stepper shown. (`1280-payroll-run-nov.png`) |
| SF-1 `/self` raw JSON dump | **Not re-testable (unbound account)** | Current account is not bound to an employee record; unbound state shown instead. (`1280-self.png`) |
| SF-2 `/self` bare "not bound to an employee" error | **Fixed** | Clear explanation + "Go to the sign-in page" CTA. (`1280-self.png`) |
| AT-1 "Import CSV" while XLSX supported | **Fixed** | Button reads `Import attendance`. (`1280-attendance.png`) |
| AT-4 Two month controls on attendance | **Still present (different form)** | Two real month inputs now exist (top-bar Period selector + Attendance month). (`1280-attendance.png`) |
| DB-1 Dashboard month ignores top bar | **Appears aligned by default** | Both show December 2026; did not change selector to confirm binding. (`1280-dashboard.png`) |
| DB-2 Pending approvals fake metric | **Still misleading** | Shows `PENDING APPROVALS 0` while November run is Computed and awaiting approval. (`1280-dashboard.png`, `1280-payroll-run-nov.png`) |

## What is already good

- **Skip link + visible focus:** "Skip to content" is present, first in tab order, and visibly focused; keyboard focus outline is visible on tested controls. (`kb-dashboard.png`)
- **Payroll run detail (November) is much clearer than the earlier review:** month as H1, status badge, FY/run/engine/hash, stepper, clear approve/lock gating reason, warnings surfaced above the table, and real employee names. (`1280-payroll-run-nov.png`)
- **Payroll list improvements:** human period label, month picker, status filter includes real states (including Failed/Voided/Superseded). (`1280-payroll-nov-filter.png`)
- **Unbound self-service state is handled well:** `/self` explains the situation plainly and gives a next step instead of a bare error. (`1280-self.png`)
- **Attendance overview is information-dense but readable:** clear KPIs, totals row, payable/LOP explanation, and sensible actions (Import attendance / Punch log / Lock period). (`1280-attendance.png`)
- **Audit chain verification works and is surfaced:** "Verify chain" returned `Chain valid — 6 entries checked.` (`journey-audit-verify.png`)
- **Setup checklist is actionable:** progress (6/9) with per-item status/count and direct "Open" links. (`1280-setup.png`)
- **Empty states are mostly helpful:** Leave/Devices/Compliance/Manager give plain-language explanations and next actions. (`1280-leave.png`, `1280-devices.png`, `1280-compliance.png`, `1280-manager.png`)
- **No horizontal overflow on most screens at 768px** (employees/attendance/audit/self/admin/leave/manager/dashboard/run detail measured 0).

## Top 10 (ordered by user impact)

1. **P0 — Dashboard hides/misframes actionable payroll state** (November computed run needing attention vs December "Computing" ₹0 / "Nothing waiting"). Fix dashboard to surface actionable runs and correct pending-approval logic.
2. **P1 — "Computing" run looks stuck with no recovery guidance** (December run: 0 employees, ₹0, no timing/retry). Add compute status transparency and recovery path.
3. **P1 — Contradictory "vs previous" deltas when no previous run** (run detail shows ▲ deltas and also "No previous run"). Suppress deltas when no baseline exists.
4. **P1 — Audit trail not human-readable** (UUID actor, raw action codes, raw diff strings). Resolve names and format actions/changes for auditors.
5. **P1 — Reconciliation shows "No differences" before comparison** (false positive signal) and requires raw Run ID. Use neutral empty state + run picker.
6. **P1 — Payroll list horizontal overflow at 768px** (256px). Make the list responsive.
7. **P1 — Duplicate/conflicting period controls** (Attendance has two month inputs; Validation uses free-text month). Single source of truth for period.
8. **P1 — Warnings duplicated/noisy on run detail** (same 5 TDS warnings shown twice). Group/dedupe warnings.
9. **P2/P1 — 404 has wrong `/dashboard` route and signed-in chrome**. Fix route list and recovery UX.
10. **P1 — Dashboard structure/copy leaks SSR/agent text and uses two H1s**. Clean up signed-in dashboard semantics.

## Evidence index (screenshots)

- Flow: `flow-login-page.png`, `flow-after-continue.png`, `flow-post-login.png`
- 1280px: `1280-dashboard.png`, `1280-employees.png`, `1280-payroll.png`, `1280-payroll-nov-filter.png`, `1280-payroll-run-detail.png`, `1280-payroll-run-nov.png`, `1280-payroll-run-nov-expanded.png`, `1280-attendance.png`, `1280-leave.png`, `1280-manager.png`, `1280-validation.png`, `1280-reconciliation.png`, `1280-compliance.png`, `1280-devices.png`, `1280-audit.png`, `1280-self.png`, `1280-setup.png`, `1280-setup-branding.png`, `1280-admin.png`, `extra-404.png`
- 768px: `768-dashboard.png`, `768-employees.png`, `768-payroll.png`, `768-payroll-run-nov.png`, `768-attendance.png`, `768-leave.png`, `768-manager.png`, `768-audit.png`, `768-self.png`, `768-admin.png`
- Keyboard: `kb-dashboard.png`, `kb-employees.png`, `kb-payroll-run.png`
- Journeys: `journey-employees-search.png`, `journey-employee-detail.png`, `journey-audit-verify.png`, `journey-attendance-month.png`
