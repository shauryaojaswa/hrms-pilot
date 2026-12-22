# UX patterns

**Date:** 22 December 2026
**Scope:** the 14 patterns in `docs/COMPETITIVE-GAP-ANALYSIS.md` §4 (P-1 … P-14), specified against this repository.
**Companion documents:** `docs/design/UI-SYSTEM.md` (the system every screen must fit), `docs/design/COMPETITOR-UX-NOTES.md` (clean-room notes on the competitors), `docs/UI-REVIEW.md` (the current screen state these patterns replace).

This is a specification, not a mood board. Every pattern states the job, the route it lives on, the states it can be in, the API that answers it, what the screen does when the API cannot answer, a text sketch of our own expression, the accessibility contract, and assertions a journey can check. Nothing here licenses copying a competitor's wording, screen, icons or assets; the competitor evidence is in the companion notes and the gap analysis only.

**How to read the fields**

- **States** uses one vocabulary everywhere: *empty* (nothing exists yet), *loading* (the request is in flight), *partial* (some data arrived, some did not), *error* (the request failed), *complete* (all data arrived). `UI-SYSTEM.md` §2 applies to every state: no success tone on zero/empty/unknown, no delta without a named baseline, an empty state names the next action, a stepper shows the true state, async surfaces say when they started, no raw enums or UUIDs to humans, a disabled control says why, no dead links.
- **Data** names the endpoint that exists today, or says plainly that no endpoint exists and what the honest fallback is until one does. Endpoints are as declared in `apps/api/src/**/*.controller.ts` on 22 Dec 2026.
- **Our expression** is a text sketch in our words. Copy strings in quotes are proposals for this product, not text taken from anywhere else.
- **Acceptance** assertions are observable from a Playwright journey or a screenshot diff; they do not require reading the implementation.

---

## P-1. Financial-year month strip with lock state and a checklist gate

**Intent.** Let a payroll manager see at a glance where every month of the financial year stands, so they always know which month they are working on and what is still stopping it.

**Where it lives.** `apps/web/src/app/payroll/page.tsx` (the strip and per-month checklist) and `apps/web/src/app/payroll/runs/[id]/page.tsx` (the same month label in the header). Built from `MonthPicker`, `Badge`/`StatusBadge`, `Card`, `RunStatusStepper`.

**What it replaces.** The run list whose `Period` column prints `runId.slice(0, 8)` and whose filters are free-text year/month inputs (`docs/UI-REVIEW.md`, PR-1/PR-2), and the run header `Run be14e057 · COMPUTED · engine 0.2.0 · hash 1242…` with no month anywhere (PR-4).

**States**

- **Empty:** no runs exist for the selected financial year. Strip shows Apr–Mar with every month neutral and no padlock. Message under it: "No payroll runs yet this year. Create a run to start April 2026." Action: *Create run*.
- **Loading:** strip renders the month labels immediately with skeleton pills in place of states (the labels are known; only the states are loading). Never an empty-state flash.
- **Partial:** some months have runs and some do not. A month without a run is neutral ("No run"), not green and not locked. A month whose run list failed to load says "Couldn't load runs" with *Retry*, and the checklist for it is disabled with the reason "Month data didn't load".
- **Error:** the whole strip keeps the selected month and shows one `ErrorBanner` ("Payroll runs didn't load. Check your connection and try again.") with *Retry*. The selected month never changes because of an error.
- **Complete:** each month shows exactly one of: *No run*, *Draft*, *Computing* (with elapsed time when the API gives a start time), *Pending approval*, *Approved*, *Locked*, *Released*, *Failed* (danger tone, with the failure reason when available), *Voided* (stop). A padlock appears only on a truly locked month. An amber dot appears only on a month with a run in progress.

**Data**

- Month and run states: `GET /v1/payroll/runs` (list) and `GET /v1/payroll/runs/:id` (detail). A run's period must come from the API, not from the run id. If the list response still lacks the period or `failureReason` (known gap, `docs/CLAIM-AUDIT.md`), the strip must show "Month not returned by the API" rather than infer the month from the id or the creation date.
- Checklist items: run status from the same endpoints; blockers from the stored pre-flight report (`GET /v1/validation/reports`, `GET /v1/validation/report`); approval from the run's status and maker/checker identity; payslip release from `GET /v1/payroll/runs/:id/release`.
- **Honest fallback:** a checklist item whose data source is unavailable renders as "Not checked" (neutral, with the reason), never as a tick and never as a count of 0.

**Our expression**

A horizontal strip of twelve month cells under the page header: month abbreviation above, a small state word below (year shown once, e.g. "FY 2026-27"). The selected month has an accent border and `aria-current="true"`. Padlock icon on locked months, a small dot on in-progress months. Under the strip, one card for the selected month titled e.g. "November 2026 payroll", with a checklist of named rows: *Attendance locked · Run computed · Blockers clear · Approved by a second person · Locked · Payslips released*. Each row is one of Done / To do / Blocked / Not checked, with a one-line reason and a link to the screen that resolves it. The primary action is the first unfinished row ("Next: clear 2 blockers"), not a generic *Approve*.

**Accessibility**

- Keyboard path: the strip is a single tab stop with arrow-key movement between months (roving tabindex, `role="tablist"` with `role="tab"` per month and the checklist as the tab panel), or twelve plain links if the tab semantics cannot be implemented correctly. Enter/Space selects a month.
- Focus behaviour: selecting a month moves focus to the month heading of the checklist card; it never jumps into the table below.
- Screen reader: each month announces "November 2026, locked" (label, state); the padlock is `aria-hidden` because the state is in the label. The checklist is a list where each item announces its name, its state word and the reason.
- Text alternative: the strip's information is also available as a table in a collapsible "All months" block, because a horizontal strip can disappear at 360px.

**Acceptance**

1. With a computed November run, the November cell reads "November 2026" and "Pending approval", and no cell contains a run-id prefix.
2. A locked month shows a padlock and the word "Locked"; an unlocked month never shows one.
3. With the runs request forced to fail, the selected month is unchanged, an error banner with Retry is visible, and no month shows a success state.
4. The checklist's Approve row is disabled with a visible reason when blockers exist, and the blockers count matches the pre-flight report.
5. Keyboard: Tab reaches the strip once; Left/Right change the month; focus lands on the checklist heading, not in the table.

---

## P-2. Payroll input cards with counts and reminders

**Intent.** Show what is waiting before a run is calculated - and let the manager include or ignore each input deliberately, with the decision recorded.

**Where it lives.** `apps/web/src/app/payroll/page.tsx`, in the new-run flow (the modal today, a full wizard when the form grows). Cards are `Card` with `Stat` inside; the include/ignore control is `Button` plus a reason `Field`.

**What it replaces.** The new-run modal with free-text period, financial year and entity UUID inputs (`docs/UI-REVIEW.md`, PR-8) and no view of pending inputs.

**States**

- **Empty:** every input source has no pending items. One card says "Nothing pending. You can create the run." with the *Create run* action; the individual cards collapse into a one-line list.
- **Loading:** card skeletons matching the final card grid, each labelled with the source name so the layout does not jump.
- **Partial:** some counts loaded, some did not. A source that failed says "Count unavailable" with *Retry* - it never shows 0, because 0 reads as "nothing pending".
- **Error:** one banner "Some payroll inputs couldn't be loaded." and the run creation stays available only with an explicit acknowledgement checkbox: "Create the run without checking [source]". The ignored source is written into the manifest.
- **Complete:** each card shows the source, the count, the oldest pending item's age where known, a link to the module, and an Include/Ignore choice with a required note on Ignore.

**Data**

- Pre-flight findings: `GET /v1/validation/report` (period-scoped) covers the blockers it knows.
- Leave regularizations: `GET /v1/attendance/regularizations`.
- Loans, reimbursements, FBP and TDS declarations exist per employee (`GET /v1/employees/:id/loans`, `/:id/reimbursements`, `/:id/fbp`, `/:id/tds-declaration`) but **no tenant-wide aggregate endpoint exists today**. Counts for those cards therefore require a proposed aggregate endpoint (e.g. `GET /v1/payroll/inputs?period=`), which does not exist yet.
- **Honest fallback:** until the aggregate exists, those cards show the source name and "Open module" with **no number** - never a made-up count. When the aggregate exists, the count is exactly what the run will include.
- The include/ignore decisions must be persisted in the run manifest (the run model already stores a frozen manifest); if the API cannot store them, the UI must not pretend it did.

**Our expression**

Section title "Before you run · November 2026". A responsive grid of cards: each has a source name, a big count (or the words "Count unavailable"), a short line ("2 loan EMIs waiting", "4 employees haven't declared tax"), and two buttons: *Include* (primary) and *Ignore* (secondary, opens a small dialog requiring a note). A summary line above the grid: "Included: 3 sources · Ignored: 1 · Not checked: 1". At the bottom, a review list of the choices and the *Create run* button, which is disabled until every card is decided, with the reason "Decide on 2 more sources".

**Accessibility**

- Keyboard path: cards are in DOM order; each card's Include/Ignore are the only tab stops inside it; the reason dialog traps focus and returns it to the Ignore button.
- Focus behaviour: after a decision, focus moves to the next undecided card's first button (announced), not back to the top.
- Screen reader: the count is announced with its source ("Loans pending: 2"); "Count unavailable" is announced as "Loans pending: count unavailable", not as zero. The Ignore dialog is an `alertdialog` with the source name in its accessible name.
- Text alternative: counts are text, not only badges; no colour-only meaning.

**Acceptance**

1. A source whose request fails reads "Count unavailable", never "0".
2. Ignoring a source opens a dialog that cannot be submitted without a note, and the note appears in the run manifest review.
3. Create run stays disabled with a visible reason while any card is undecided.
4. The summary counts ("Included / Ignored / Not checked") always add up to the number of cards.

---

## P-3. Pre-approval variance and error list

**Intent.** Put the month-over-month differences and errors above the approval button so a manager classifies or acknowledges every unexplained change before money is approved.

**Where it lives.** `apps/web/src/app/payroll/runs/[id]/page.tsx`, above the results table. Components: `VarianceStrip`, `ExceptionList` (both already exist under `app/payroll/_components/`), rebuilt on the shared kit.

**What it replaces.** The current variance area that fires classification on `select` change and uses `alert('note required')` (PR-11), and the blockers placed below the employee table (PR-6).

**States**

- **Empty:** no variance was computed (no previous run, or the run has no results). Message: "No comparison yet. Variance appears once there is a previous run for this entity." Neutral tone, and Approve is **not** blocked by an empty variance list - but the empty state must never read as "no differences" when nothing was compared (`UI-SYSTEM.md` §2 rule 3).
- **Loading:** a summary strip with skeletons and the label "Comparing with October 2026 payroll…" plus the time the comparison started. No numbers until they arrive.
- **Partial:** the variance list loaded but some rows lack a baseline or a classification. Those rows say "Baseline missing - can't show a change" and are sorted with the unexplained ones.
- **Error:** "Variance couldn't be loaded. Approval is blocked until you can see it." with *Retry* and, where policy allows, an explicit *Approve without variance* acknowledgement that is recorded in the audit trail. Never a silent approve.
- **Complete:** a summary line with a named baseline ("Net +₹1,24,560 vs November 2026 · 12 employees moved more than 10% · 9 unexplained"), a table sorted by absolute delta, and a per-row Classify action.

**Data**

- `GET /v1/payroll/runs/:id/variance` (per employee and component, attributed).
- `POST /v1/payroll/runs/:id/variance/:employeeId/:componentCode/classify` with a note.
- `POST /v1/payroll/runs/:id/approve` (the gate).
- **Honest fallback:** the summary delta renders only with the baseline run named in the same line (`Stat.delta` requires `baseline`); if the baseline is unknown, only the absolute values and the count of moved employees are shown, with "No baseline to compare".

**Our expression**

A card titled "Changes since November 2026". Top line: three figures (net change, employees moved more than 10%, unexplained). Below, a list: employee name and code, component name, before → after as two labelled fields, the delta with sign and ₹, a classification chip or "Unexplained", and a *Classify* button. Classifying opens an inline row expansion with a select of reasons and a required note; Save is disabled until a note exists. The Approve button at the bottom of the page carries the count: "Approve payroll · 3 unexplained changes".

**Accessibility**

- Keyboard path: the variance list is a table with focusable Classify buttons per row; the inline editor keeps focus in the row and returns it to the Classify button on save or cancel.
- Focus behaviour: on load, focus is not stolen; the summary is a `role="status"` region announced once ("Variance loaded: 9 unexplained changes").
- Screen reader: before → after is announced as "Basic: before 40,000, after 45,000, plus 5,000" - never as diff punctuation. The classification chip has a text label, not colour only.
- Text alternative: the summary strip's sparkline/bar has a table equivalent (the rules in `UI-SYSTEM.md` §7).

**Acceptance**

1. With no previous run, the card says no comparison exists and nowhere says "no differences".
2. Approve is disabled with the visible reason "3 unexplained changes" until each is classified or acknowledged.
3. Classify cannot save without a note; the note appears in the row after save.
4. Every delta shown has its baseline named on the same screen.
5. A forced variance error blocks approval or requires a recorded acknowledgement; it never shows an empty list.

---

## P-4. Payslip release console

**Intent.** Let an admin see every employee's payslip state and send, hold or retry delivery one by one or in bulk, knowing exactly what will be sent.

**Where it lives.** `apps/web/src/app/payroll/runs/[id]/page.tsx`, a new *Release* tab. `Table`, `StatusBadge`, `ConfirmDialog` (with `confirmWord` for the irreversible send).

**What it replaces.** No release console exists; release is API-only (`docs/COMPETITIVE-GAP-ANALYSIS.md` §1.1) and `/self` has no released payslip to show reliably.

**States**

- **Empty:** the run is not locked yet. "Release opens after the run is locked." with the lock state and a link to the run's main tab. No publish buttons.
- **Loading:** table skeleton with the header already visible; a line "Loading delivery status… started 10:42".
- **Partial:** some deliveries have a status and some don't (e.g. an employee without an email address). Those rows show "Can't send - no email on file" and are excluded from the bulk count. A delivery stuck in QUEUED shows its queued-since time and *Retry check*.
- **Error:** per-row FAILED keeps its error text (e.g. the provider's plain-language reason) and a *Retry* button; a page-level error keeps the last known table and adds a banner with Retry. The send action is disabled while status is unknown, with the reason.
- **Complete:** every row is GENERATED, SENT, HELD or FAILED with a timestamp; the summary line reads "38 of 40 sent · 1 failed · 1 held".

**Data**

- `GET /v1/payroll/runs/:id/release` (status per delivery), `POST /v1/payroll/runs/:id/release`, `POST /v1/payroll/runs/:id/release/retry`, `POST /v1/payroll/runs/:id/release/deliveries/:deliveryId/retry`.
- Payslip artefacts: `GET /v1/payroll/payslips`, `GET /v1/payroll/payslips/:employeeId/pdf`, password `GET /v1/payroll/payslip-password/:employeeId`.
- **Honest fallback:** if the mail channel is not configured (SMTP not configured on the deployed stack, per §1.1), the console must say "Email delivery isn't configured for this company. Payslips can be generated but not sent yet." and the send button is disabled with that reason. It must never show "Sent" for a delivery that never left.

**Our expression**

Header "Release payslips · November 2026" with a summary of counts. A table: employee (name, code), department, payslip state chip, channel, last event time, action. A row expands to show the password-handling note ("The PDF password is shown to the employee in their portal, never in this email") and the error text for failures. Bulk actions at the top: *Publish selected (12)* and *Hold selected*. The confirm dialog: "Send 12 payslips by email? This can't be unsent." with a typed confirmation word (`SEND`) for the bulk action.

**Accessibility**

- Keyboard path: checkboxes per row with a header select-all that is a real checkbox with an indeterminate state; the expanded row is reachable by Enter on the row's action button.
- Focus behaviour: after a bulk send, focus returns to the summary line and the summary is announced; after a row retry, focus stays on that row's Retry.
- Screen reader: the summary is a polite live region, updated once per action, not per row. Delivery state is text ("Sent 22 Dec, 9:14 am"), tone is not the only signal.
- Text alternative: the counts are in text, not only in chips.

**Acceptance**

1. On a run that is not locked, the Release tab shows the lock state and no publish control.
2. With mail unconfigured, no row can be marked sent and the reason is visible on the disabled control.
3. Bulk publish states the exact number that will be sent, and the number matches the selected, sendable rows.
4. A FAILED row keeps its error text after retry until a new status arrives.
5. Every state chip has a human label, never a raw enum.

---

## P-5. Supplementary payroll (pre-regular / post-regular)

**Intent.** Pay corrections and late inputs as a controlled extra run that belongs to the same month, while the monthly statutory totals stay whole.

**Where it lives.** `apps/web/src/app/payroll/page.tsx` (the run grouped under its month) and `apps/web/src/app/payroll/runs/[id]/page.tsx` (a delta view). `RunStatusStepper`, `Badge`.

**What it replaces.** Off-cycle runs that exist but appear as unrelated rows, with no link and no consolidated month view.

**States**

- **Empty:** the month has only the regular run. The action "Supplementary run" is present with the hint "For corrections after the regular run is processed." If the regular run is not processed, the action is disabled with "Available after the regular run is processed".
- **Loading:** the month group shows the regular run and a skeleton row "Checking for supplementary runs…".
- **Partial:** a supplementary run exists but the API does not return its parent link. The row is labelled "Off-cycle run · link not available" and is not merged into the month totals; a note says why. It must not be presented as part of the regular run's statutory totals.
- **Error:** the group keeps the regular run and adds "Supplementary runs couldn't be loaded" with Retry.
- **Complete:** the month group lists the regular run first, then supplementary runs indented with their kind (pre-regular / post-regular) and status, and one consolidated line "Month totals include 2 supplementary runs".

**Data**

- `GET /v1/payroll/runs` and `GET /v1/payroll/runs/:id`; run kinds exist in the payroll service.
- The parent/child link is a **proposed model change** (a link field on the run) - it does not exist today.
- **Honest fallback:** until the link exists, supplementary runs are shown in a separate "Off-cycle and F&F runs" group under the month with no consolidated totals and the note "These runs are not yet linked to the regular run".

**Our expression**

Month group header "November 2026 · Locked". Regular run row (state, net total, employees). Under it, a quiet line "Supplementary runs: 1 · net +₹42,300" when linked; otherwise "Supplementary runs are listed separately until linking is enabled". The run detail's delta view shows only the changed lines with a banner "This run pays only the difference. The month's statutory reports include the regular and supplementary runs together." - only when that is actually true.

**Accessibility**

- Keyboard path: the group is a list; each run row is a link; the expand/collapse control is a button with `aria-expanded`.
- Focus behaviour: expanding does not move focus; the new rows are announced as a list update.
- Screen reader: the group heading announces "November 2026, locked, 3 runs"; a supplementary run announces its kind in words.
- Text alternative: indentation is backed by a text label ("Supplementary"), not by position alone.

**Acceptance**

1. A supplementary run without a parent link is never counted into the regular month totals.
2. With a processed regular run, the supplementary action is enabled; without one, it is disabled with a reason.
3. The consolidated line only appears when the API returns links for all runs it counts.
4. The delta view shows changed lines only and states in text that the month totals are consolidated - or does not make that claim.

---

## P-6. Tax declaration window

**Intent.** Give employees a guided place to declare investments and proofs for the year, and give payroll a reviewed, locked set of declarations before the TDS projection runs.

**Where it lives.** Employee: `apps/web/src/app/self/page.tsx` (declaration card and a detail route under `/self`). Admin: `apps/web/src/app/employees/[id]/tds/page.tsx` plus a window control in `apps/web/src/app/setup/` or the payroll month card.

**What it replaces.** API-only declarations with no self UI (`docs/COMPETITIVE-GAP-ANALYSIS.md` §1.1), and the admin TDS page that is a per-employee form with no window, no review and no reminders.

**States**

- **Empty (window closed):** "Tax declarations for FY 2026-27 are closed. Your payroll team opens them before the next payroll." with the last window's dates if known. No editable fields.
- **Empty (window open, nothing declared):** "You haven't declared anything yet." with *Start declaration* and the deadline.
- **Loading:** card skeleton "Loading your declaration…".
- **Partial:** declared sections with proof status per section: DECLARED / PROOF PENDING / PROOF UPLOADED / REVIEWED / REJECTED (with the admin's remark). The regime choice is shown as the current value or "Not chosen - your employer's default applies", never pre-selected as the employee's own choice.
- **Error:** "Your declaration couldn't be loaded." with Retry; editing is disabled until it loads (a save on stale data could overwrite the employee's work).
- **Complete:** the declaration summary: regime, total declared, expected tax impact if the product actually computes it (never an estimate presented as final), status of the whole declaration, and the submission date.

**Data**

- Admin: `GET /v1/employees/:id/tds-declaration`, `POST /v1/employees/:id/tds-declaration`.
- Employee: **no `/v1/self/tds-declaration` endpoint exists today.** The employee shell must not call the admin-addressed endpoint with an employee id - the self surface rule is that no `/v1/self` route carries an employee id and the database enforces a self predicate. Proposed: `GET`/`POST /v1/self/tds-declaration` plus a proof-upload path through the existing self documents surface (`GET/POST /v1/self/documents`).
- The declaration window (open/close dates) has no endpoint today; it needs one (proposed: part of a payroll-period settings endpoint).
- **Honest fallback:** without the self endpoint, the card shows "Tax declaration isn't available in self-service yet. Ask your payroll team." - it does not link to an admin URL.
- The payroll pre-flight warning `TDS_DECLARATION_PENDING` (proposed) lists names only after the declaration data is loaded.

**Our expression**

Employee card: "Tax declaration · FY 2026-27", a status chip, "Declared: ₹1,50,000 across 3 sections", deadline line "Open until 15 January 2027", and one action. The detail page is sectioned (regime first, then 80C, 80D, HRA, home loan, LTA, other) with a sticky summary showing the running total and a *Submit declaration* that becomes *Update declaration* after submission. The admin side: a window card (open/close), a table of employees with status and declared total, checkboxes for bulk review, and an Approve/Reject row action requiring a remark on Reject.

**Accessibility**

- Keyboard path: sections are fieldsets with legends; the sticky summary is reachable but not a tab trap; submit is the last tab stop.
- Focus behaviour: after submit, focus moves to the status summary and the confirmation is announced.
- Screen reader: money fields announce rupees; a rejected section announces its remark with the section name.
- Text alternative: the proof status is text plus icon, never icon only.

**Acceptance**

1. With the window closed, no declaration field is editable.
2. An employee never sees an admin URL or an employee id in any self route.
3. A rejected section shows the admin's remark verbatim and can be resubmitted.
4. The regime is never shown as the employee's choice unless the employee chose it.
5. The pre-flight TDS warning names the pending employees and no one else.

---

## P-7. Onboarding portal with owners, pre-boarding and offer acceptance

**Intent.** Move a new hire from accepted offer to payroll-ready without a spreadsheet: every document, account and owner visible on both sides.

**Where it lives.** Admin: `apps/web/src/app/employees/[id]/onboarding/page.tsx` (new) beside `employees/[id]/documents/page.tsx`. Templates already live at `apps/web/src/app/onboarding/page.tsx`. Candidate/employee: `apps/web/src/app/self/onboarding/page.tsx` (new) reached by an invite token, and the join pages behind `POST /v1/auth/join`.

**What it replaces.** The onboarding readiness/overrides API with no UI, the documents page whose upload control is mouse-only (`docs/UI-REVIEW.md`), and letters that exist only as API records.

**States**

- **Empty (admin):** no checklist applied. "No onboarding checklist for this employee yet." with *Apply a template* linking to `/onboarding`. The employee sees "Your joining checklist isn't ready. Your HR team will share it soon."
- **Empty (employee, invited):** checklist exists but nothing submitted: "3 steps to finish before your first day." with the first step as the primary action.
- **Loading:** checklist skeleton with section names; the employee side says "Loading your checklist…".
- **Partial:** some items done, some pending, some blocked. Each item has a state word and an owner (HR / IT / finance / manager / employee). A blocked item says why ("Waiting for the offer letter to be accepted").
- **Error:** admin sees the checklist with a banner "Some items couldn't be loaded" and Retry; the employee sees "We couldn't load your checklist. Try again or contact your HR team."
- **Complete:** a progress line "8 of 10 done · 2 waiting on IT", a completion date, and the override control (admin only) with a required reason.

**Data**

- Admin checklist: `GET /v1/employees/:id/onboarding`, overrides `GET/POST /v1/employees/:id/onboarding/overrides`, revoke `POST /v1/employees/:id/onboarding/overrides/:overrideId/revoke`.
- Templates: `GET /v1/onboarding/templates`, `POST /v1/onboarding/apply`.
- Documents: `GET/POST /v1/employees/:id/documents`, self upload `GET/POST /v1/self/documents`.
- Letters: `POST /v1/employees/:id/letters`, `GET /v1/employees/:id/letters`, download `GET /v1/letters/:id/download`, acceptances `GET /v1/letters/:id/acceptances`.
- Invites and join: `POST /v1/employees/:id/invites`, `POST /v1/auth/join`.
- **Honest fallback:** no endpoint exists for the employee-side checklist view; proposed `GET /v1/self/onboarding` (token-scoped before joining). Until it exists, the employee side shows only what the self routes already answer (documents, letters) and says "More steps will appear here as they're made available" - never a fabricated checklist.

**Our expression**

Admin page: a header "Onboarding · [employee name]" with a progress line, then sections (Documents, Payroll and bank, Statutory IDs, Offer letter, Assets and access) each a card of items: item name, owner, state, state reason, and an action. A right-hand "Waiting on" summary groups by owner. The employee page is a short vertical checklist with a big primary action per step, upload via `FileDropzone`, and a closing "Welcome" card after completion. Every item completed by an override carries a visible "Override" chip with the reason on expand.

**Accessibility**

- Keyboard path: each item's action is a button; upload is the keyboard-operable `FileDropzone`; the checklist is an ordered list with a progress element that has an accessible name.
- Focus behaviour: after an upload, focus moves to that item's status text and it is announced.
- Screen reader: owner and state are read with the item ("Bank account, owner finance, pending approval").
- Text alternative: the progress bar has text ("8 of 10 done") and the chips are not colour-only.

**Acceptance**

1. Applying a template creates the checklist and the employee page shows its items with owners.
2. An override cannot be created without a reason, and the item shows an Override chip afterwards.
3. An employee without a session can open an invited checklist link and sees no admin navigation.
4. A blocked item names its blocker in text.
5. Uploading a document is possible with the keyboard alone.

---

## P-8. ESS home as task cards, not a data dump

**Intent.** On opening the app, an employee sees what needs them now and where their money stands - never a raw object.

**Where it lives.** `apps/web/src/app/self/page.tsx`, `EmployeeShell`, the bottom tab bar under 768px (already in the layout).

**What it replaces.** The current `/self`, which dumps attendance, leave, TDS and salary as raw objects (`[object Object]`, snake_case keys, paise without ₹) and early-returns a bare red banner when the login is not bound to an employee (`docs/UI-REVIEW.md`, SF-1/SF-2).

**States**

- **Empty (not bound):** replace the red banner with a real state: "This sign-in isn't linked to an employee record, so there are no payslips or personal details to show. If you're an administrator, use Employees, Payroll or Admin. If you're an employee, ask your payroll administrator to link your login to your employee record." with a *Contact your HR team* action if a contact exists. Neutral tone.
- **Empty (bound, no data):** each card says what it will show and what to do ("No payslip yet. Your first payslip appears after your first payroll run.").
- **Loading:** card-shaped skeletons matching each card; the header shows the employee's name as soon as the profile arrives, even if the rest is loading.
- **Partial:** cards load independently. A card that fails shows "Couldn't load" with Retry, and the other cards stay usable. Never a whole-page failure for one card.
- **Error:** if the profile fails, "We couldn't load your details." with Retry; the shell stays.
- **Complete:** the cards below, in this order: next action, payslip, leave, attendance, tax, documents, letters.

**Data**

- Existing self surface: `GET /v1/self/profile`, `GET /v1/self/salary-versions`, `GET /v1/self/payslips`, `GET /v1/self/leave-requests`, `GET /v1/self/documents`, `GET /v1/self/letters`.
- **Not on the self surface today:** this month's attendance summary, leave balances per type, and the tax declaration. Proposed: `GET /v1/self/attendance-summary`, `GET /v1/self/leave-balances`, `GET /v1/self/tds-declaration` (see P-6). Leave application needs `POST /v1/self/leave-requests` (only admin-addressed leave endpoints exist today).
- **Honest fallback:** a card without an endpoint is not rendered as a number. It shows "Not available yet" with the reason, or is hidden with the rest of the layout intact. The page must stop calling admin-addressed endpoints for its own data (`docs/COMPETITIVE-GAP-ANALYSIS.md` §4 P-8).

**Our expression**

Header: "Good morning, [first name]" (time-of-day optional), employee code and month as a subtitle. Card 1, "Needs you": the single highest-priority item (a letter to accept, a document to upload, a declaration to submit), with one action. Card 2, "Payslip": "Net pay ₹42,310 · November 2026", the credited date if known, *View payslip* and the PDF password note. Card 3, "Leave": one row per type ("Casual leave 4 of 12 left") and *Apply*. Card 4, "Attendance": "18 present · 1 absent · 2 leave this month" and *See days*. Card 5, "Tax": regime and declaration status. Card 6, "Documents": count on file and pending. Card 7, "Letters": unread count. Every amount through `rupees()`, every date through `formatDate()`. Bottom tab bar: Home, Attendance, Leave, Payslips, More.

**Accessibility**

- Keyboard path: cards in DOM order, one primary action each; the tab bar is a `nav` with `aria-current="page"`.
- Focus behaviour: a card retry keeps focus on the card; navigation replaces focus at the page heading.
- Screen reader: each card is a section with a heading; money is read as "rupees forty-two thousand three hundred ten" via the visible ₹ text, not an SVG.
- Text alternative: no chart on the home; any sparkline has a text value beside it.

**Acceptance**

1. No card ever renders `[object Object]`, a snake_case key, or paise without ₹.
2. An unbound login sees the explanatory state, not only a red banner, and no admin links.
3. One failing card does not blank the other cards.
4. A card with no endpoint says "Not available yet" instead of showing 0 or a placeholder amount.
5. At 360px the tab bar targets are at least 44px and nothing overflows horizontally.

---

## P-9. Bulk approval inbox

**Intent.** Let a manager clear many small decisions quickly, with a reason on every rejection and a second look on anything touching money.

**Where it lives.** `apps/web/src/app/manager/page.tsx`.

**What it replaces.** The current inbox with no bulk actions and a reject that hardcodes the note `Rejected by manager` (`docs/UI-REVIEW.md`, MT-1).

**States**

- **Empty:** "Nothing waiting on you." and the team summary remains visible. Neutral tone, no green celebration.
- **Loading:** grouped skeletons by type; the group headers are visible so the layout is stable.
- **Partial:** some groups loaded and some failed; a failed group says "Couldn't load leave requests" with Retry while the others are usable.
- **Error:** a banner with Retry; selections are kept but the bulk button is disabled with "Approvals didn't load".
- **Complete:** groups by type with counts, per-group and per-item selection, and a result line after an action: "Approved 5 · Failed 1" with the failure reason kept on the item.

**Data**

- `GET /v1/manager/approvals`, `GET /v1/manager/team`.
- Decisions use the domain endpoints: `POST /v1/leave/requests/:id/approve|reject`, `POST /v1/attendance/regularizations/:id/approve|reject`.
- **There is no bulk endpoint.** Proposed: `POST /v1/manager/approvals/bulk` with a per-item result, or the client loops over single-item requests and the item is only marked decided after its own response. A partial failure must never be shown as full success.
- **Honest fallback:** if an item's type has no decision endpoint wired, it is listed read-only with "Can't act here yet" and a link to the module.

**Our expression**

Page title "My team". Group cards: "Leave (4)", "Attendance corrections (2)". Each item: employee name and code, the request summary in plain words ("Casual leave, 2 days, 12–13 Dec"), the raised date, and a checkbox. Group header has select-all. Sticky action bar at the bottom on mobile: "Approve 5 selected" and "Reject…". Reject opens a dialog with a required reason and a suggested list of common reasons. Money-affecting items (loan, reimbursement, overtime) carry a "Money" chip and skip the bulk path: they open one confirm dialog each.

**Accessibility**

- Keyboard path: checkboxes per item, select-all per group with indeterminate state, the sticky bar is reachable after the list in DOM order.
- Focus behaviour: after a bulk action, focus moves to the result line and it is announced; after a reject dialog, focus returns to the item.
- Screen reader: selection counts are announced once per change; the result line is `role="status"`.
- Text alternative: the "Money" chip has text, and the item summary never relies on icons.

**Acceptance**

1. Rejecting requires a reason and the reason is visible on the item afterwards.
2. A bulk approve shows a per-item result; a failed item stays in the list with its error.
3. Money-affecting items cannot be approved through the bulk path.
4. Select-all shows an indeterminate state when only some items are selected.
5. The manager sees only their own reports (the API enforces this; the UI does not widen the list).

---

## P-10. Bank transfer batch wizard

**Intent.** Turn a locked run into a checked bank file, approved by a second person, with the pre-checks that prevent a failed salary credit.

**Where it lives.** `apps/web/src/app/payroll/runs/[id]/page.tsx`, a *Payout* tab (or a `/payout` route if it grows past a tab). `Table`, `MoneyField` for any amount input, `ConfirmDialog`.

**What it replaces.** The bank-file API with no UI (`docs/COMPETITIVE-GAP-ANALYSIS.md` §1.1) and the "5 layouts, unverified" limit stated honestly in the README.

**States**

- **Empty (run not locked):** "Payout opens after the run is locked." with the lock state.
- **Empty (locked, no file yet):** step 1 of the wizard: entity bank account, layout select, and a *Check details* action.
- **Loading:** a step indicator plus "Checking 40 employees' bank details…" with elapsed time; no Next until the check finishes.
- **Partial:** some employees are missing IFSC/account, have a duplicate account, or are already in another batch. The pre-check panel lists them by name with the exact problem, and Next is blocked with "Fix 3 employees' bank details or exclude them" - exclusion is an explicit per-row choice, recorded.
- **Error:** the file generation failed: the error text, the step, and *Retry*; the run state is unchanged and no file is claimed to exist.
- **Complete:** the generated batch with a control total, row count, file name, maker, then the checker's *Approve* and the *Mark sent* step that requires the bank reference.

**Data**

- `POST /v1/bank-files`, `GET /v1/bank-files/:id`, `POST /v1/bank-files/:id/send`, `POST /v1/bank-files/:id/confirm`, `POST /v1/bank-files/:id/return`.
- Employee bank details are entered and approved per employee (`POST /v1/employees/:id/bank-accounts`, `POST /v1/employees/:id/bank-accounts/:accountId/approve`).
- **Honest fallback:** if the API cannot return bank details for the whole run for the pre-check, the wizard must block generation with "Bank details can't be checked yet" and name the missing capability - it must not generate a file on the assumption that details are fine. The control total is the sum of the run's net pay lines as returned by the run endpoint; if the lines are not loaded, no total is shown.

**Our expression**

A three-step wizard in a card: *1. Details* (entity bank account, layout, file name), *2. Check* (the pre-check panel and the exclusion list), *3. Generate and approve* (preview table of rows, control total, then maker/checker). The preview table is the real file rows with a monospace account column masked to the last four digits. The confirm dialog before send: "Mark this batch sent? This records the payment outside the product and can't be undone here." with the bank reference field required.

**Accessibility**

- Keyboard path: a stepper with `aria-current="step"`, Back/Next as buttons, the file preview table keyboard-scrollable.
- Focus behaviour: on step change, focus moves to the new step's heading; errors move focus to the error summary.
- Screen reader: the control total is announced with its label and currency; the stepper announces "Step 2 of 3, check details".
- Text alternative: account numbers are masked in text; the row count and total are text.

**Acceptance**

1. Without a locked run, no generation control exists.
2. Next is blocked while the pre-check lists problems, and the list names every employee with a problem.
3. The control total equals the sum of the included rows' net pay and changes when rows are excluded.
4. The maker cannot approve their own batch (the second-person step is disabled with the reason).
5. Mark sent without a bank reference is impossible.

---

## P-11. Payslip template gallery

**Intent.** Let an admin choose the payslip layout and header fields their organisation needs, with a live preview of a real payslip, without touching code.

**Where it lives.** `apps/web/src/app/setup/page.tsx` (a payslip section) with the rendering in `packages/payslip` (`model.ts`, `html.ts`, `pdf.ts`). Preview component on the setup page.

**What it replaces.** One fixed payslip model; no template choice.

**States**

- **Empty:** no template chosen yet: the default is preselected and labelled "Default (Statutory)". No blank gallery.
- **Loading:** four template cards as skeletons with their names visible.
- **Partial:** the gallery loaded but the preview employee's payslip data did not: the template can be viewed as a wireframe, but *Save* is disabled with "Preview uses a real employee - payslip data didn't load".
- **Error:** "Templates couldn't be saved." with Retry, and the previous choice remains shown as active.
- **Complete:** the chosen template is marked active; the preview shows the actual rendered payslip for one real employee from the latest run, with the header fields the admin enabled.

**Data**

- There is **no payslip-template API today**. Proposed: `GET/PUT /v1/payroll/payslip-templates` (tenant-level choice and header fields). The PDF stays byte-deterministic per template.
- Preview data: `GET /v1/payroll/payslips` and `GET /v1/payroll/payslips/:employeeId/pdf` (the preview can reuse the HTML renderer).
- **Honest fallback:** until the API exists, the gallery is preview-only: templates can be browsed, but *Save* is disabled with "Template choice isn't saved yet - this needs the settings endpoint". No local-only setting pretending to persist.

**Our expression**

A grid of four cards named by job, not by competitor: *Statutory* (full compliance header: PAN, UAN, PF, ESI, PT, bank), *Simple* (net pay and the main components), *CTC* (employer contributions and annual view), *Reimbursement* (reimbursements separated). Each card shows a miniature plus one sentence ("Header carries PAN, UAN, PF and ESI numbers"). Below, a live preview panel with a heading "Preview · [employee name] · November 2026" and a *Download PDF* link. Header-field checkboxes are grouped: Identity numbers, Bank, YTD, Employer contribution, Amount in words, Footer text.

**Accessibility**

- Keyboard path: template cards are radio buttons in a fieldset with a legend; the preview is reachable and the PDF link is a normal link.
- Focus behaviour: choosing a template updates the preview without stealing focus; the preview region is `aria-live="polite"` with a short announcement ("Preview updated: Simple template").
- Screen reader: each card's description is read with its name; the preview has an accessible name and the PDF link states it opens a PDF.
- Text alternative: the miniature is decorative (`aria-hidden`) because the description carries the meaning.

**Acceptance**

1. The gallery always has exactly one active template, and the default is active before any choice.
2. Changing a header checkbox changes the preview and the downloaded PDF for the same template and employee.
3. Save is disabled with a visible reason when the preview data or the settings endpoint is missing.
4. The PDF for the same template, employee and data is byte-identical on repeat download.

---

## P-12. Report catalogue with saved filters and scheduling

**Intent.** Give payroll and finance a single place to find, filter, save and schedule the reports they ask for every month, with only reports that actually exist.

**Where it lives.** `apps/web/src/app/reports/page.tsx` (new) plus the nav entry in `components/layout/nav.ts` (`ready: true` only when the route exists - `UI-SYSTEM.md` §2 rule 8). API: new `apps/api/src/reports/` reusing the export builders in `apps/api/src/exports/`.

**What it replaces.** No reports route; statutory exports exist only as endpoints (`/v1/exports/*`) with no catalogue.

**States**

- **Empty:** the catalogue lists the available reports and none has been run: "Choose a report to preview it." Each card shows what it contains and its filters.
- **Loading:** the report preview area shows a table skeleton with the period label.
- **Partial:** a report's data loaded but one filter's options failed: the filter shows "Options couldn't load" with Retry and the report runs without that filter, stated.
- **Error:** "This report couldn't be generated." with the reason from the API and Retry; the previous successful preview stays visible but is labelled with its period ("Still showing October 2026").
- **Complete:** preview table with a totals row where the domain sums, row count, export buttons (CSV / XLSX) and *Save view* / *Schedule*.

**Data**

- Existing statutory exports: `GET /v1/exports/ecr`, `esi`, `esi.xlsx`, `pt`, `lwf`, `24q`, `employee-register`.
- Attendance/leave/employee data come from their modules; a general reports API does not exist.
- **Honest fallback:** the catalogue lists only reports backed by a real endpoint. A planned report is shown as "Not available yet" as plain text, not a link (no dead links). Exports stay bounded (the 2,000-employee limit must surface as an actionable message, not a crash).

**Our expression**

Two-column layout: a left index of report names grouped (Payroll, Statutory, Attendance, Leave, People, Cost), a right pane for the selected report: filter bar (period from `PeriodContext`, entity, department), *Run*, preview, export, save-view name, and a schedule control ("Email me on the 1st of every month"). Saved views appear under their report with the filter chips they contain. Every table uses the shared `Table` with sticky header and a totals row.

**Accessibility**

- Keyboard path: the index is a list of links; filters are native controls; the preview table is scrollable and reachable.
- Focus behaviour: Run keeps focus on the button and announces "Report ready, 143 rows" in the status region; a filter error moves focus to that filter.
- Screen reader: the preview announces its period and row count on change; totals row cells are associated with their columns.
- Text alternative: the export buttons say their format; anything charted has a table.

**Acceptance**

1. No catalogue entry links to a route or endpoint that doesn't exist.
2. The preview always states its period, and an old preview is labelled as old after an error.
3. Saved views restore exactly their filter chips.
4. CSV and XLSX export the same rows as the preview.
5. A report over the export bound shows the actionable limit message and no partial file.

---

## P-13. Compliance checklist with challan recording

**Intent.** Turn the compliance calendar into an obligation tracker: what is due, what was paid, what differs, and what evidence exists.

**Where it lives.** `apps/web/src/app/compliance/page.tsx`.

**What it replaces.** The current calendar with raw ISO due dates, all-neutral status badges (overdue and paid look the same), no days-until-due and no overdue-first sort (`docs/UI-REVIEW.md`, CO-1); the "Amount filed (paise)" field that asks a human for paise (X-6).

**States**

- **Empty:** "No compliance obligations for November 2026." with the entity filter and a note if no payroll run exists ("Amounts appear after the month's payroll run is computed").
- **Loading:** table skeleton with the header (Obligation, Due, Amount due, Paid, Difference, Status, Evidence).
- **Partial:** a row with a due date but no amount (run not computed): Amount due reads "Not calculated", Difference reads "Not comparable", never ₹0.
- **Error:** the calendar failed: banner with Retry; the last known table stays but is labelled with its fetched time.
- **Complete:** rows sorted overdue first, then due soon, then filed; each row shows amount due, amount paid, difference, status tone (overdue danger, due soon warning, filed success), payment reference and the filing acknowledgement with a receipt download when attached.

**Data**

- `GET /v1/compliance/calendar`, `GET /v1/compliance/summary`, `POST /v1/compliance/items/:id/filings`.
- Amounts paid/challan details may not all be in the calendar payload today; if a field is missing, the row says "Not recorded" and the recording action is the one available.
- **Honest fallback:** a difference is rendered only when both amounts are real (`Stat.delta` needs a baseline). No estimated amount is ever filled in from a previous month.

**Our expression**

Top summary: "3 overdue · 2 due in 7 days · 5 filed this month" with tones. Filter chips: entity, obligation type, status, month. The table: obligation (e.g. "PF ECR · November 2026"), due date as "15 Dec 2026 · 3 days overdue", amount due, amount paid, difference, status, evidence. Row expands to a recording form: amount paid (`MoneyField`, rupees in, paise echoed), payment reference, filing acknowledgement, attach receipt. The confirm line: "Record PF for November as paid? Amount ₹1,24,560 · Reference required."

**Accessibility**

- Keyboard path: rows expand by a button in the first cell with `aria-expanded`; the recording form is inside the expanded row and focus moves to its first field.
- Focus behaviour: after save, focus returns to the row's status cell, which is announced.
- Screen reader: due dates announce the relative phrase ("3 days overdue"); tone is not the only signal.
- Text alternative: the summary counts are text; no colour-only statuses.

**Acceptance**

1. Overdue rows are sorted first and have the danger tone.
2. A row without a computed amount says "Not calculated" and shows no ₹0.
3. Recording a payment requires an amount and a reference; the difference updates and is only shown when both amounts exist.
4. The amount input is in rupees with the paise echo; typing 89000 records ₹89,000.00, not 890×.
5. After recording, the row status changes and the evidence link downloads the attached receipt.

---

## P-14. Import with a coverage report

**Intent.** Make every import safe and reviewable: validate before upload, show exactly what happened per row, and prove what was missing afterwards.

**Where it lives.** `apps/web/src/app/attendance/import/page.tsx` (the good existing example) and `apps/web/src/app/employees/import/page.tsx`; API `POST /v1/attendance/import`, `POST /v1/attendance/import/xlsx`, `POST /v1/importers/:source`.

**What it replaces.** The attendance import's good pattern applied everywhere; the employee import that is CSV-only with less feedback. The attendance import's post-upload results that render below the fold and don't get focus (`docs/UI-REVIEW.md`, AT-8) are fixed here.

**States**

- **Empty:** the dropzone with the template download and the column list. "Drop a CSV or Excel file. Need the format? Download the template."
- **Loading:** upload progress with file name and size, then "Reading 2,431 rows…", with the elapsed time.
- **Partial (dry run):** "2,380 rows ready · 31 rejected · 20 duplicates". Rejections listed per row (row number, employee code if present, column, reason) and downloadable as a file. The *Import* button is enabled for the valid rows or blocked if rejections are structural.
- **Error:** header validation fails before upload: "This file is missing 2 columns: Employee code, PF number." with the found columns listed. If the upload failed: error text, Retry, and the file kept.
- **Complete:** result cards focused and announced: inserted / corrected / duplicates / rejected, each with a count and a link to the affected rows; plus the coverage line.

**Data**

- `POST /v1/attendance/import`, `POST /v1/attendance/import/xlsx`, `POST /v1/importers/:source`.
- Coverage for attendance: the sheet `GET /v1/attendance/sheet` gives the expected days per employee, so the coverage line can be "days in file vs days expected per employee; missing dates".
- **Honest fallback for employee/salary imports:** there is no "expected" set, so the coverage line is "rows in file vs rows created vs rows updated vs rows rejected". If the API doesn't return per-row rejection reasons, the UI says "Rejected rows: the API didn't return reasons" and offers the row numbers it has - it never says "All rows imported" unless the counts prove it.
- Never create an employee from a typo in an attendance file: unmatched employee codes are rejected rows, not auto-created employees.

**Our expression**

One screen, three regions: upload (dropzone + template), review (counts, rejection table with a filter, download errors), result (four count cards + coverage card). The coverage card for attendance: a small per-employee list "Employee code · 26 of 26 days in file" with the missing dates listed. The primary button changes with state: *Check file* → *Import 2,380 rows* → *Import another file*.

**Accessibility**

- Keyboard path: the dropzone is a button opening a file picker; the review table is reachable; after upload, focus moves to the result heading.
- Focus behaviour: the result region gets focus and is announced once ("Import finished. 2,380 inserted, 31 rejected.").
- Screen reader: counts are read as label + number; the rejection table announces the row number with the reason.
- Text alternative: count cards are text, not icon-only.

**Acceptance**

1. A file with a missing required column is refused before any rows are sent, naming the missing columns.
2. The review step shows inserted/corrected/duplicates/rejected counts and per-row reasons, with a downloadable error file.
3. After import, focus lands on the result heading and the counts are announced.
4. The attendance coverage line names employees with missing dates, or says "Coverage not checked" when expected days are unavailable.
5. No employee record is created from an unmatched code in an attendance file.

---

## Indian ESS conventions

The context for the employee shell (`/self`, `/manager` on a phone). Sources: `docs/INDIAN-HRMS-CONVENTIONS.md` (payslip and ESS observations from Indian products), `docs/design/UI-SYSTEM.md` §4 and §9 (fonts, formatting, shells), and the fetched competitor pages recorded in `COMPETITOR-UX-NOTES.md`. These are conventions to meet, not a template to copy.

### Phone-first habits (WhatsApp-era expectations)

- **The phone is the primary device for most employees, not the second screen.** Deskless staff (shops, factories, clinics, logistics) may never see the admin app. Every ESS task must be completable at 360px: view payslip, apply leave, accept a letter, upload a proof.
- **A notification beats a dashboard.** People expect a message that something happened ("Your November payslip is ready") with a link straight to it. Until a notification engine exists, the home card is the notification - so it must show the newest event first.
- **Low bandwidth and old Android are the baseline.** Pages should render useful text before JS-heavy widgets; no auto-playing media; uploads must survive a flaky connection (retry keeps the chosen file).
- **Sessions survive app switching.** Re-asking for a login when someone returns from WhatsApp loses them.
- **WhatsApp is a delivery channel, not the product.** Several competitors deliver documents over WhatsApp (sumHR/Zoho/Pocket ESS notes in the companion file). We may deliver links there later, but the document itself must live behind our authenticated self surface; a channel never replaces the portal.

### One-thumb reach

- Primary actions sit in the bottom third on a phone: bottom tab bar under 768px with 44px targets (`UI-SYSTEM.md` §9), sticky primary button on long forms.
- Destructive or irreversible actions are never adjacent to the primary flow - they need their own confirm.
- Long lists (leave history, payslips) keep the most recent first, with the count of older items visible.
- One decision per screen: a leave application is type → dates → reason → submit, not a form with eight fields.

### Plain-language copy rules

- Short sentences, active voice, no jargon where a common word exists: "Your salary for November" before "Payroll run period".
- Terms that must stay because employees know them (PF, ESI, TDS, LOP, Form 16) are kept but explained once, in place: "TDS (tax deducted from your salary)".
- Numbers always carry units and context: "₹42,310 net pay", "18 of 26 days present", never a bare paise integer.
- No error code alone. An error says what happened, what it means for the person, and what to do next.
- No exclamation marks in errors; no "Oops"; no blame ("You entered invalid data" → "The date doesn't look right. Use DD MMM YYYY, e.g. 12 Dec 2026").
- Hindi and English are the two languages to design for; copy in both must be written by a speaker, not machine-translated into legalistic Hindi. Technical terms can stay English inside Hindi sentences, as people actually speak them.

### Hindi-ready text expansion

- Devanagari (Noto Sans Devanagari is loaded, `UI-SYSTEM.md` §4) needs vertical room: line-height one step looser than latin, and buttons/table cells sized for two lines.
- Reserve horizontal space for longer translations (a 30% reserve is the planning rule; measure the real strings once translated). Avoid fixed-width chips for words that are labels.
- Never put essential meaning in an English-only abbreviation without an expansion available (tooltip is not enough on touch; use a second line or a help sheet).
- Mixing scripts in one sentence is normal in Indian workplaces; keep numerals latin (₹ amounts and dates as en-IN) for scannability, and let the prose be Hindi.
- Test the payslip with the longest section names in both scripts; the PDF template (P-11) must not clip.

### Rupee and en-IN formatting

- Money is integer paise in the engine and rendered with `rupees()` / `rupeesCompact()` - Indian grouping (`12,34,567.89`), never a float, never western grouping (`1,234,567`).
- ₹ before the amount with no space; negative amounts as `−₹1,240` with a real minus; deltas always carry a sign, a baseline and a direction word ("+₹5,000 vs November 2026").
- Tabular numerals for every money column (`.mono` / `.num`), right-aligned in tables.
- Dates are en-IN and unambiguous: "15 Dec 2026", not `12/15/26` or raw ISO. Times are 12-hour with am/pm in the employee shell and include the time zone only when it differs.
- Indian payroll nouns are capitalised consistently (Net pay, Gross, PF, ESI, PT, LWF, TDS) and match the payslip's labels, so an employee can match the app to the PDF.

### Pay day: what an employee opens first

On the salary credit day, an employee opens the app to answer, in this order: **did the money arrive, how much, and why is it different from last month.**

- **First, the net pay**: the latest payslip card with the credited amount, the month, and the credit date - above everything else. If the bank credit isn't known to us, say "Net pay" and don't claim it was credited.
- **Second, the payslip**: one tap to view and one to download the PDF, with the password explained where it's shown (the existing `/self` password card is worth keeping, per `docs/UI-REVIEW.md`).
- **Third, the "why different" answer**: a plain line of the biggest changes ("TDS is ₹1,200 lower; 2 leave days deducted") with a link to the detail. If variance attribution isn't available for the employee's own payslip, say "Details aren't available yet - ask your payroll team" rather than guessing.
- **Fourth, what's left**: leave balance and any pending reimbursement or loan EMI.
- Pay day is also a stress day for HR: the same card should carry a "Something looks wrong" path that opens a helpdesk request with the payslip attached - not a mailto with no context.

---

*End of document.*
