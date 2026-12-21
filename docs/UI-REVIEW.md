# UI Review - HRMS/payroll web app

**Date:** 21 December 2026
**Scope:** `apps/web` (Next.js 15, Tailwind) - every sidebar page, the public pages and the 404.
**Running app:** `http://localhost:3001` (production build from commit `a371f4e`), API `http://localhost:3000`, tenant "Demo Company Pvt Ltd" (5 employees, a computed November 2026 run, one FAILED run).
**Method:** I read every page and shared component, fetched the server-rendered HTML over HTTP, and queried the live API with the dev headers. I could not drive a browser in this session (see [What I could not check](#what-i-could-not-check)), so findings about authenticated, client-rendered screens are from the JSX and CSS plus the live API payloads - not from screenshots.

Priority legend: **P0** broken/unusable, **P1** slow/confusing or actively misleading, **P2** polish, **P3** taste.

---

## The five things to change first

1. **Fix the payroll run results table** (`apps/web/src/app/payroll/runs/[id]/page.tsx`). The header says `Payslip` over the payable-days cell, `Payable days` over LOP and `LOP days` over the payslip button; the `Name` column repeats the employee code; the expanded row is `colSpan={7}` in an 8-column table. Pure display fix, no behaviour change, and it removes a way to misread LOP days. *(PR-3, P0)*
2. **Give the payroll list a real period and a usable filter** (`.../payroll/page.tsx`). The `Period` column currently prints `runId.slice(0, 8)`, and year/month are free-text inputs. Show the payroll month (or financial year) and use a month picker. *(PR-1, P0; PR-2, P1)*
3. **Put the month and the run state at the top of the run page, and gate the actions** (`.../payroll/runs/[id]/page.tsx`). Today the header is `Run be14e057 · COMPUTED · engine 0.2.0 · hash ...` - the month is nowhere. Add `November 2026 payroll`, a status badge and a short stepper (Computed -> Pending approval -> Approved -> Locked), show blockers in an alert above the table, and only enable Approve/Lock when the state allows it. *(PR-4, PR-5, PR-6, PR-7)*
4. **Rebuild `/self` as an employee page** (`.../app/self/page.tsx`). Today attendance, leave, TDS and salary are dumped as raw objects (`[object Object]`, snake_case keys, paise without ₹). Replace them with named cards: this month's attendance, leave balance per type, latest payslip, tax regime/declaration, salary structure. Also replace the bare red `not bound to an employee` banner with guidance. *(SF-1, P0; SF-2, P1)*
5. **Never ask a human for paise.** Use the existing `MoneyField` (rupees in, exact paise echoed) at `/compliance` ("Amount filed (paise)") and `/employees/[id]/loans` ("principal paise"). A payroll manager typing ₹89,000 into a paise field is a 100x error. *(X-6, P1)*

A natural sixth, larger job is to delete `app/payroll/_components/ui.tsx` and move the payroll module onto `components/ui` - it is the root cause of a third of the consistency findings below.

---

## Findings

### Shell, navigation and public pages

| Screen | What is wrong | Why it matters | Proposed change | Priority |
|---|---|---|---|---|
| Product shell / TopBar | In dev the tenant label is the raw tenant UUID and the user label is the user UUID; in `jwt` mode `AppShell` passes the literal strings `Tenant` and `User`/`Signed in`. | The product never shows the company's real name or the person's name. A UUID in the header looks like a debug build and destroys trust on a payroll system. | Pass `tenantName` from `BrandingContext` and the session user's display name (fall back to email, then a short id). | P1 |
| Product shell / TopBar | The period selector is a raw `YYYY-MM` `<select>` limited to ±2 months, resets on reload, and only some screens read it (payroll, compliance). Dashboard, attendance, self and manager keep their own month. | The shell's own contract says "a screen never shows a different month from the one you selected" - and four screens do. | One month-picker component, persisted (URL or storage), labelled `November 2026`, consumed by every month-scoped screen. | P1 |
| Product shell | No skip-to-content link; `#main` exists but nothing targets it. Every page starts with 16 sidebar links plus the top bar in the tab order. | WCAG 2.4.1 (A). Keyboard users tab ~20 times per page before reaching content. | Add a visually-hidden-until-focused `Skip to content` link as the first focusable element, pointing at `#main`. | P1 |
| Product shell | An unauthenticated visit to a product route renders the full signed-in chrome (sidebar, `Tenant`/`User`, period selector, Sign out) and only then redirects/replaces client-side. The 404 renders it too. | A visitor sees a fake signed-in frame with placeholder identity; on slow JS the redirect flashes. | Render `SessionRequired` (or a redirect to `/login`) without the signed-in chrome when there is no session. | P2 |
| Sidebar / nav | 16 flat items, no grouping or icons; `Setup` and `Company logo` are separate top-level items; labels disagree with page titles: Pre-flight check/Pre-flight validation, My team/Manager, My details/My self-service, Privacy/Privacy (DPDP Act 2023). | A 16-item flat list is hard to scan, and two names for one place means people can't build a map of the product. | Group: Run payroll (Payroll, Pre-flight, Reconciliation, Compliance) / People (Employees, Attendance, Leave, My team) / Me / Settings (Setup, Branding, Admin, Privacy, Audit). Use one label per place, matching the `h1`. | P2 |
| /login | No logo, company name, support link or explanation of the product; in the running build it shows developer copy ("Dev mode... Cognito replaces this in production") and a self-editable `Roles (comma separated)` field. | This is the first screen of a system of record. Self-assigning roles in a demo undermines the demo. | Brand it with the tenant mark, move dev fields behind a collapsed "Developer sign-in", fix the demo roles. | P2 |
| 404 (`not-found.tsx`) | Lists `/dashboard`, which does not exist (the dashboard is `/`); shows a Markdown route table inside the signed-in chrome; misses real routes such as `/setup/branding`. | Wrong directions on the one page whose job is directions. | Correct the route list, use plain prose for humans, keep the agent list in a collapsible block, render without the shell. | P2 |
| /about, /contact, /privacy | Plain unstyled HTML (browser default typography) with no shared header/footer; the only contact address is `support@hrhq.example` (reserved example domain). | These are buyer-facing pages; they currently look like a README, and the contact address cannot receive mail. | A small public layout with the brand mark and typography; a real address or an explicit "pilot placeholder". | P2 |
| Mobile menu button | `☰` button has an accessible name but no `aria-expanded`/`aria-controls`; the open menu has no active background. | Screen-reader users can't tell whether the menu is open. | Add `aria-expanded` and `aria-controls`, mirror the desktop active style. | P3 |

### Cross-cutting (components, states, money, dates)

| Screen | What is wrong | Why it matters | Proposed change | Priority |
|---|---|---|---|---|
| All screens | Two parallel UI kits: `components/ui` and `app/payroll/_components/ui.tsx` each implement Button, Badge, EmptyState, ErrorBanner, Modal, Skeleton and Toast with different markup and behaviour (the shared Button has variants/sizes/loading; the payroll one has three variants and ignores size; the shared EmptyState is a dashed bordered panel, the payroll one is plain centred text). | The same concept looks and behaves differently depending on which screen you are on, and every fix has to be made twice. | Keep `components/ui` as the only kit; migrate the payroll module and delete the duplicate. | P2 |
| Tables across /employees, /attendance, /payroll, /payroll/runs/[id] | Clickable rows (`tr onClick`) and sortable headers (`th onClick`) are mouse-only - no `tabIndex`, key handler, `role` or `aria-expanded`. | Keyboard and screen-reader users cannot open a run, a team member or a payroll line. | Use a real link/button in the first cell, or add `tabIndex=0`, `onKeyDown` (Enter/Space) and `aria-expanded` for expanders. | P1 |
| Money inputs: /compliance, /employees/[id]/loans | Fields ask for **paise** (`Amount filed (paise)`, `principal paise`) while the employee module uses a rupee `MoneyField`. | 100x data-entry errors in statutory amounts. | Use `MoneyField` everywhere: rupees in, `= N paise` echoed below. | P1 |
| `components/ui/Modal.tsx`, `ConfirmDialog.tsx` | No focus trap, no Escape handler, focus is not restored to the opener, every modal uses the fixed id `modal-title`, and `ConfirmDialog` is an `alertdialog` with no accessible name. `BankAccounts` has to add its own Escape listener. | Keyboard and screen-reader users get lost or trapped; two open modals produce duplicate ids. | Use native `<dialog>` (the payroll Modal already does and gets trap/Escape for free) or implement trap + Escape + restore, and `useId()` for the title. | P1 |
| `components/ui/Toast.tsx` | No `role="status"`/`aria-live`, no dismiss button, auto-dismiss after 4 s. | "Employee created", "Approved", "Locked" are never announced to screen readers and vanish before some users read them. | Add `role="status" aria-live="polite"` for success/info and `role="alert"` for errors; allow dismiss; longer timeout for errors. | P2 |
| Loading states on /leave, /self, /manager, /compliance, /validation | A single `Skeleton h-12` stands in for whole pages with three to six cards; /devices has no loading state at all and flashes "No device yet." | Empty states flash while data loads; each screen feels like a different product. | One page-level loading pattern (skeleton cards matching the final layout), never show an empty state while loading. | P2 |
| Error states on /self, /manager, /audit, /compliance | Some pages early-return on error and lose all context (/self shows only a red banner), some keep stale data with a banner, /audit turns an error into an `EmptyState` titled "Audit unavailable", and there is no `error.tsx`/`global-error.tsx` - a render exception shows Next's raw "Application error" screen. | A failure looks different everywhere, and a crashed page has no product-branded recovery. | One error pattern: context preserved, plain-language message, Retry, and a branded `error.tsx` + `global-error.tsx` with a way back. | P2 |
| Dates across /audit, /compliance, /leave, /privacy/console, /validation, /manager | Three formats: raw ISO (`2026-11-30T...`, `dueDate`), `formatDate` en-IN ("30 Nov 2026"), and `toLocaleString()` (browser-locale). | Users can't scan or compare; the same date looks different on two screens. | One formatter pair: `formatDate` for dates and `formatDateTime` (en-IN) for timestamps, applied everywhere. | P2 |
| All pages | Page padding is applied twice on 11 screens: `main` already has `p-4 md:p-6`, then payroll, run detail, preview, self, leave, manager, validation, reconciliation, compliance, audit and privacy console add `p-4`, and /devices adds `p-6`. | Content gutters vary from 16 to 48 px between pages; the layout visibly jumps when navigating. | Remove page-level padding; `main` owns the gutter. | P2 |

### Dashboard

| Screen | What is wrong | Why it matters | Proposed change | Priority |
|---|---|---|---|---|
| / (Dashboard) | The month is `new Date()` (December 2026), ignoring the top-bar period. The demo's only real run is November, so the dashboard says "No run yet" while a computed run exists. | The landing screen is wrong about the most important fact - the month - and hides the data. | Read `PeriodContext`; show the selected month and a "latest run" summary with its month. | P1 |
| / (Dashboard) | `Pending approvals` is `latestRun && latestRun.status !== 'LOCKED' ? 1 : 0`, with the raw status as the hint. A FAILED or DRAFT run counts as pending approval; an APPROVED-but-unlocked run also counts. | A fake metric in a big card erodes trust in every other number. | Count runs in `PENDING_APPROVAL` (and show a status badge, not a hint). | P1 |
| / (Dashboard) | "Needs attention" empty state says "Nothing needs attention" and "Run payroll to see blockers and warnings" even when a run exists; the header buttons duplicate the Quick actions card exactly; the headcount hint says "Active + draft employees" but the API total includes every status (e.g. exited). | Contradictory copy and duplicated actions make the screen feel unconsidered; the hint can be factually wrong. | Fix the copy, drop one of the duplicate action sets, make the hint match the query. | P2 |

### Payroll

| Screen | What is wrong | Why it matters | Proposed change | Priority |
|---|---|---|---|---|
| /payroll | The `Period` column renders `runId.slice(0, 8)`. | A payroll manager cannot tell which month a run belongs to - the column actively lies about its content. | Show `periodStart-periodEnd` or the financial year/month from the API; put the short run id in a secondary line or tooltip. | **P0** |
| /payroll | Year and Month are free-text inputs (month accepts `13` or `abc`), and the Status list is raw enums plus a blank `All` while omitting `FAILED` - although a FAILED run exists in the demo. | Bad filters fail silently, and a real run state cannot be selected. | Month picker, status options from the actual run states (including FAILED/VOIDED), and a friendly label for each. | P1 |
| /payroll/runs/[id] | Results table: header and body disagree - `Payslip` sits above payable days, `Payable days` above LOP, `LOP days` above the payslip button; the `Name` column repeats the employee code (the result type has no name); the expanded trace row is `colSpan={7}` in an 8-column table. | Money and LOP days are read under the wrong labels on the core payroll screen - a manager can mistake LOP for pay. | Fix the cell order and colSpan, carry `fullName` in `PayrollResult`, and make the headers real buttons. | **P0** |
| /payroll/runs/[id] | The run's period is not shown anywhere; the header is `Run be14e057 · COMPUTED · engine 0.2.0 · hash 1242...`. The list API does not return a period either (`financialYear` appears only in the detail). | An approver cannot confirm which month they are approving - the single most important fact is missing. | Headline `November 2026 payroll`, period dates as a subtitle, run id/hash in a collapsible "Audit details"; expose period in the list response. | P1 |
| /payroll/runs/[id] | Approve and Lock are always enabled regardless of status (COMPUTED, FAILED, already APPROVED/LOCKED); both render as secondary buttons; Lock is not danger-styled; a FAILED run offers Approve. | The screen invites actions that will fail on the server, and gives no sense of what is possible now. | Derive the action set from status + blockers; one primary next step; disable with a reason; style Lock as destructive. | P1 |
| /payroll/runs/[id] | No status stepper or "what's next"; Blockers/Warnings cards come after the employee table in DOM order (below the fold on a phone). | It does not answer "where is this month?" in five seconds, and on mobile the reason a run is stuck is the last thing you see. | Add a compact stepper and a top alert (`2 blockers - cannot approve`), and move the exception panel above the table on small screens. | P1 |
| /payroll/runs/[id] | The Approve dialog opens even when blockers exist or the current user is the maker; it explains that the server will reject the approval instead of preventing it, and the error banner then appears at the top of the page, off-screen. | Teaches by error, after the fact, in a place the user isn't looking. | Check blockers and maker/checker before opening; explain in place; show the failure inside the dialog. | P1 |
| /payroll/runs/[id] | A FAILED run has no reason shown anywhere - the demo FAILED run has zero totals and no message, and the API does not return `failureReason` (also recorded in `docs/CLAIM-AUDIT.md`). Its list badge is amber (warning), not red. | A failed payroll run is the most urgent state in the product and looks like a mild warning with no explanation. | Return `failureReason` in the API, render a red banner with the reason and next steps, and tone FAILED as danger. | P1 |
| /payroll/runs/[id] | Variance classification fires on `select` change and uses `alert('note required')`; a note is silently required. | A blocking browser alert in an otherwise polished screen; no inline guidance. | Inline validation (as the reconciliation page already does), disable the select until a note exists. | P2 |
| /payroll/runs/[id] | `openPayslip()` is async and is called without `await`/`catch` and with no loading state. | A payslip failure is silent (unhandled rejection); the user clicks and nothing happens. | Await/catch, show a per-row spinner and an error toast. | P2 |
| /payroll (New run modal) | Period start/end, financial year and entity are free-text inputs (ISO strings and a UUID). | A payroll manager has to type `2026-11-01` and an entity UUID correctly to create a run. | Date/month pickers derived from the selected period; entity as a select by name. | P2 |
| /payroll/runs/[id] | Both exception cards show "No exceptions." when empty, so the page shows the same sentence twice. | Noise; the cards look broken when everything is fine. | Show one combined "No blockers or warnings" state, or hide empty cards. | P3 |

### Employees

| Screen | What is wrong | Why it matters | Proposed change | Priority |
|---|---|---|---|---|
| /employees/new, /employees/[id] (edit) | If the reference lists fail, location/department/designation fall back to raw UUID text inputs with "paste the location UUID". | A payroll admin cannot complete the form, and a mistyped UUID creates bad master data. | Keep the select and offer Retry; if truly unavailable, say so and block the field rather than accept a UUID. | P2 |
| /employees/[id]/loans | The page is unreachable from the employee screen (no link), the loan list is a `<pre>{JSON.stringify(loans)}</pre>`, the inputs are unstyled with `principal paise` placeholders and the submit is a bare `Take loan` button. | Dead route or developer scratchpad; if it is a feature, it is unusable. | Either link it from the employee page and build it with `MoneyField` + a loan table, or remove the route. | P2 |
| /employees | `CTC` shows a paise-formatted number with `.00` and no "per annum"; the CTC column loads per-row for rows the API didn't seed. | CTC is unambiguously annual in India; the decimals add noise. | Label `Annual CTC`, drop the decimals for whole rupees, keep the batched lookup. | P3 |

### Attendance

| Screen | What is wrong | Why it matters | Proposed change | Priority |
|---|---|---|---|---|
| /attendance | The button says `Import CSV` (and the import dropzone says `Drop a CSV here`) while the import screen accepts `.csv` and `.xlsx` and has a dedicated workbook path. **Integrator report #2 - verified.** | A payroll manager holding an Excel register is told the product cannot take it, and may never open the import page that says "CSV or .xlsx". | Rename to `Import attendance` (and `Drop a CSV or Excel file here`). The import page's own copy ("Upload a CSV or an Excel workbook", "CSV or .xlsx") is already correct; the employee import is genuinely CSV-only, so leave its copy alone. | P2 |
| /attendance/[employeeId] | The day grid is a fixed 7-column layout; at 375 px each cell is ~45 px, while `StatusChip` is `white-space: nowrap`. This is the main attendance-correction surface. | HR staff cannot read or edit attendance on a phone, and the chip overflows the cell. | Below `md`, switch to a vertical day list (date + status + hours + edit); keep the calendar on wider screens, or give it a min-width with horizontal scroll. | P1 |
| /attendance/[employeeId] | One edit modal offers two commit paths: `Apply to sheet` (staged, saved later by `Save all` at the top) and `Submit regularization request` (immediate, maker-checker). The second is visually primary. | Easy to think a correction is saved when it is only staged, or to raise a formal request when you meant a direct edit. | Split into `Edit day` and `Request correction`, or make the staged path explicit with a sticky Save. | P2 |
| /attendance | **Integrator report #3 - not two controls.** The DOM and the code contain exactly one `<input type="month">` (`Attendance month`, value `2026-12`). The "December 2026" field, the Month/Year spinbuttons and "Show month picker" are the browser's shadow-DOM rendering of that single input; they edit the same value and cannot disagree. What *is* real: the control is browser-dependent (type=month degrades to text in Firefox/Safari), and it is independent of the top-bar period. | A user can set attendance to one month and the shell to another; and on some browsers there is no picker at all. | Use the shared month picker (same as SH-2) and bind it to `PeriodContext`. | P2 |
| /attendance/import | After a successful import the result cards render below the two large upload cards; the view does not scroll or focus them. | On a phone the user may not see that the import succeeded or what was rejected. | Scroll to / focus the result heading after upload. | P3 |

### Leave

| Screen | What is wrong | Why it matters | Proposed change | Priority |
|---|---|---|---|---|
| /leave | "Employee ID" is a hand-typed UUID in a raw unstyled input; the requests table shows raw `employee_id` and `leave_type_id` UUIDs; there is no apply/approve/reject action and no way to create a leave type. | An HR manager cannot use this page without copying UUIDs from somewhere, and cannot act on a request. | Employee picker (name + code), resolve names in the table, add request actions or a clear link to My team, manage types from Setup. | P1 |
| /leave | One skeleton line stands in for three cards; empty tables have no explanation or CTA. | Feels unfinished before any data arrives, and gives no next step when empty. | Card-shaped skeletons; empty states that say what to do (create a type, raise a request). | P2 |

### Manager ("My team")

| Screen | What is wrong | Why it matters | Proposed change | Priority |
|---|---|---|---|---|
| /manager | Rejecting a request hardcodes the note `Rejected by manager` with no reason field and no confirmation. | The audit trail gets a meaningless reason, and the employee is never told why. | A reject dialog with a required reason; confirm approval of money-affecting items. | P1 |
| /manager | The team attendance column dumps a raw map (`present: 3, absent: 1, ...`) into one cell; the page `h1` is `Manager` while the nav says `My team`; no bulk approval. | Hard to read at a glance and inconsistent with the rest of the product. | Labelled chips (`3 present · 1 absent`), `My team` as the title, select-all + bulk approve. | P2 |

### Pre-flight validation

| Screen | What is wrong | Why it matters | Proposed change | Priority |
|---|---|---|---|---|
| /validation | Period is a free-text `YYYY-MM` input independent of the top-bar period; the button says "Check this month" whatever the value; BLOCKER findings use a neutral badge; findings are not linked to the employee; stored reports show raw ISO `runAt` and cannot be reopened; the page is blank before the first run. | This is the gate before payroll - it should tell you what to fix and where, not just print codes. | Month picker bound to the period, severity tones, employee links, clickable history that loads a report, and an empty state explaining the check. | P1 |

### Reconciliation

| Screen | What is wrong | Why it matters | Proposed change | Priority |
|---|---|---|---|---|
| /reconciliation | A Run ID must be typed by hand; the incumbent statement is pasted into a textarea; "No differences." is shown before anything is imported; the report downloads as raw JSON. | No finance user can run this without an engineer, and the empty table reads as a successful reconciliation. | Run selector from `/v1/payroll/runs`, file upload, hide the table until a comparison exists, export CSV/XLSX. | P1 |

### Compliance

| Screen | What is wrong | Why it matters | Proposed change | Priority |
|---|---|---|---|---|
| /compliance | Due dates are raw ISO, statuses are all neutral badges (overdue and paid look the same), there is no days-until-due or overdue-first sort; the filing date is a plain text input. | A compliance calendar that doesn't shout about what is overdue is a table, not a calendar. | Status tones (overdue red, due soon amber, filed green), relative due text, overdue-first ordering, date input. | P2 |

### Devices

| Screen | What is wrong | Why it matters | Proposed change | Priority |
|---|---|---|---|---|
| /devices | The device credential is shown once in a `<pre>` with no Copy button; "I have stored it" dismisses it forever. | A one-time secret that has to be selected by hand is a secret people lose, then have to re-register the device. | Copy button (with confirmation), optional download, and a clearer warning before dismissing. | P1 |
| /devices | No loading state (the list says "No device yet." while loading), Revoke has no confirmation, and the time-offset field is in minutes (default 330). | A destructive action without confirmation and an empty state that lies; minutes are developer units. | Skeleton while loading, confirm before revoke, offer a timezone label with the offset as an advanced value. | P2 |

### Privacy console

| Screen | What is wrong | Why it matters | Proposed change | Priority |
|---|---|---|---|---|
| /privacy/console | Employee ID is typed as a UUID; notice text is dumped into a table cell; the resolution is `JSON.stringify`; there is no way to record a consent, withdraw one, or raise/resolve a request - the "console" is read-only. | A DPDP console that cannot act is a report, not a console, and the IDs make it unreadable. | Employee picker, structured notice/resolution rendering, action forms for consent and requests, formatted dates. | P2 |

### Admin

| Screen | What is wrong | Why it matters | Proposed change | Priority |
|---|---|---|---|---|
| /admin | Changing roles opens `window.prompt('New roles (comma separated)')`; binding a user requires pasting a Cognito sub, employee UUID and entity UUID; status is raw text; no search or pagination. | This is the most dangerous screen in the product (it grants access) and the least guided - and a typo in a role string silently changes permissions. | Role checkbox list with descriptions, user search, scope pickers (employee/entity by name), status badges, confirmation for deactivation. | P1 |
| /admin | Feature flags show `true/false` text with a Turn on/off button and no confirmation. | A tenant-wide switch flips on one click. | A real toggle with a confirm for risky flags, and a link to what the flag affects. | P2 |

### Audit trail

| Screen | What is wrong | Why it matters | Proposed change | Priority |
|---|---|---|---|---|
| /audit | The Who column shows an 8-character actor UUID, the filter asks for an actor id, and the Summary column is one long JSON diff (`k: "a" → "b"; ...`) with no expandable before/after. | An auditor cannot answer "who changed this and to what" from UUID prefixes and a wrapped line. | Resolve actor names, add a row expansion with a field-by-field before/after diff, and keep the chain-verification result. | P1 |
| /audit | Filter inputs are raw `<input className="w-full border rounded p-2">` instead of `.input`; the table has no horizontal overflow wrapper; timestamps use `toLocaleString()`. | Visual inconsistency with the rest of the product and layout risk on long summaries. | Use the shared `Field`/`Input` styling, wrap the table, use `formatDateTime`. | P2 |

### Self-service (/self)

| Screen | What is wrong | Why it matters | Proposed change | Priority |
|---|---|---|---|---|
| /self | The attendance, leave, TDS and salary cards dump raw API objects: snake_case keys, raw paise (`ctc_paisa`), and `[object Object]` for nested values (`String(v)` on objects); salary shows only a date and CTC. | This is what an employee sees of their own salary - the most trust-sensitive screen in the product. Raw JSON makes it look unsafe and unreadable. | Purpose-built cards: this month's attendance summary, leave balance per type, latest payslip with net pay, tax regime + declared investments, salary structure (earnings/deductions). Format money with `rupees()`, dates with `formatDate()`. | **P0** |
| /self | **Integrator report #1 - verified.** `/v1/employees/me` returns `403 {"message":"not bound to an employee"}`, and the page's catch sets that string as `error`, then early-returns `<ErrorBanner message={error} />`. So an administrator clicking "My details" sees exactly one red line - no explanation, no link, no empty state - inside the normal admin navigation. | An admin can't tell whether something is broken, whether they need to bind a user, or whether the page is simply not for them. | Render a real state instead: "This sign-in isn't linked to an employee record, so there are no payslips or personal details to show. If you're an administrator, use Employees, Payroll or Admin. If you're an employee, ask your payroll administrator to bind your login to your employee record in Admin." Keep the nav. | P1 |
| /self | "My attendance (this month)" always uses the browser's current month, not the selected period; the `h1` is "My self-service" while the nav says "My details"; the payslip actions wrap `<Button>` inside `<a>` (invalid nesting). | The page can show a different month from the shell, and nested interactive elements break keyboard/AT semantics. | Use `PeriodContext`; one name; make the link the styled element instead of nesting a button. | P2 |

### Documents

| Screen | What is wrong | Why it matters | Proposed change | Priority |
|---|---|---|---|---|
| /employees/[id]/documents | The upload controls are `<label className="btn-secondary">` wrapping a `display:none` file input; the label is not focusable, so keyboard users cannot upload. | Uploading a document is the whole point of the page, and it is mouse-only. | A real `Button` that clicks a visually-hidden (not `display:none`) input, or a labelled input kept in the tab order. | P2 |

---

## Component inventory

### Shared components - `apps/web/src/components`

| Component | What it does | Verdict |
|---|---|---|
| `layout/AppShell` | Decides public vs signed-in chrome, owns the period state, mounts Toast/Period/Branding providers, client-side auth redirect. | **Fix:** show no chrome without a session; pass real identity to TopBar. |
| `layout/Sidebar` | Desktop navigation from `nav.ts`. | **Fix:** grouping, active style is fine. |
| `layout/TopBar` | Mobile menu, tenant/user labels, period select, sign out. | **Fix:** identity (SH-1), period picker (SH-2), `aria-expanded` (SH-9). |
| `layout/nav.ts` | The single nav source and role filter. | **Keep** the single-source idea; rename items. |
| `layout/BrandMark` | One place that draws the tenant logo/name. | **Keep.** |
| `layout/BrandingContext` | Loads tenant name + logo once; falls back silently. | **Keep** - but TopBar does not use it. |
| `layout/PeriodContext` | Selected month, period start/end, financial year. | **Keep**; make every month-scoped screen consume it. |
| `layout/SessionRequired` | Server-rendered explanation for a product route without a session. | **Keep** the idea; it is the right no-JS answer. |
| `ui/Button` | Primary/secondary/danger/ghost, sm/md, loading spinner + `aria-busy`. | **Keep**; no default `type="button"` (a button inside a form defaults to submit) - set one. |
| `ui/Badge` | Five tones. | **Keep**; its tone classes duplicate `.badge-*` in `globals.css` (drift risk). |
| `ui/Card` | Surface with optional title/subtitle/actions. | **Keep.** |
| `ui/Table` | Overflow wrapper, TH/TD/TR, `EmptyTableRow`. | **Keep** - and make every table use it (many pages use raw `<table className="table">`). |
| `ui/EmptyState` | Dashed panel with title/description/action. | **Keep** - and delete the payroll copy. |
| `ui/ErrorBanner` | Red banner with optional Retry. | **Keep**; add `role="alert"`. |
| `ui/Field` | Labelled input or arbitrary child control, error/hint. | **Keep**; the always-on `mb-3` fights grid gaps - make spacing opt-in. |
| `ui/Select` | Labelled select with error. | **Keep.** |
| `ui/Modal` | Dialog with title/footer. | **Fix:** focus trap, Escape, restore focus, unique title id (X-7). |
| `ui/ConfirmDialog` | Destructive confirmation. | **Fix:** accessible name, reuse the fixed Modal. |
| `ui/Skeleton` / `SkeletonCard` | Loading placeholders. | **Keep**; apply consistently (X-3). |
| `ui/Stat` | KPI card. | **Keep**; verify the hint copy (DB-3). |
| `ui/Toast` | Transient messages. | **Fix:** `aria-live` + dismiss (X-8). |

### Feature-local components (and what should move up)

| Location | Components | Verdict |
|---|---|---|
| `app/payroll/_components/` | `ui.tsx` (duplicate kit), `LineTable`, `TotalsCards`, `VarianceStrip`, `ExceptionList`, `ExportMenu`, `ApproveDialog`, `TraceDrawer`, `payslip`, `tds-label`, `types` | `ui.tsx` should be **deleted**; `LineTable`, `TotalsCards`, `ExceptionList` and `ApproveDialog` are good payroll-specific pieces. |
| `app/employees/_components/` | `ui.tsx` (PageHeader, Pagination, StatusBadge, MoneyField, Checkbox, TextArea), `EmployeeForm`, `SalaryVersionForm`, `TdsForm`, `BankAccounts`, validation/options/errors/money | `PageHeader`, `Pagination` and `MoneyField` are **shared candidates** - `setup/_components/PageHeader.tsx` is a second copy of the same header. |
| `app/setup/_components/` | `PageHeader`, `hooks`, `reference` | Merge `PageHeader` with the employees one. |
| `app/attendance/_components/` | `data`, `hooks`, `StatusChip` | `StatusChip` is genuinely reusable (overview, grid, legend) - good. |
| `app/documents/_components/` | `VerificationBadge`, `verification-badge` | Good: display logic separated from presentation and unit-tested. |

### Missing shared components

- **PageHeader** - two copies exist; most pages hand-roll their `h1` block.
- **Pagination** - only the employees module has it.
- **MoneyField** - exists only under employees; needed by compliance, loans and any future money form.
- **MonthPicker** - three different month controls (`input type=month`, raw select, text input).
- **FilterBar / SearchInput** - every list page re-implements it with different styling.
- **StatusBadge with tones** - employee status, attendance day status, payroll run status, compliance status and document status are five different visual languages.
- **Alert/Callout** (info/warning/danger) - repeated as inline divs with different colours on nearly every page.
- **FileDropzone** - attendance import and employee import are near-identical copies.
- **RunStatusStepper** - no representation of the run lifecycle exists.
- **RolePicker** - admin uses a prompt.
- **Date/time formatters** - the format exists in `lib/format.ts` but is not used consistently.

---

## What is already good (do not flatten these)

- **Attendance overview** (`app/attendance/page.tsx`): month + search, KPI cards, a totals row, an inline failed-sheet marker, and a footnote that explains payable vs LOP days. One of the best screens in the app.
- **Attendance import** (`app/attendance/import/page.tsx`): keyboard-operable dropzone, header validation *before* upload, template download, result stats (inserted/corrected/duplicates/rejected) and per-row rejection messages. Keep it.
- **Attendance lock** (`app/attendance/lock/page.tsx`): it refuses to lock while rows are missing, names the employees and dates, and the confirm dialog spells out the consequences ("later corrections must go through the arrears path").
- **Setup checklist** (`app/setup/page.tsx`): a progress bar and per-item states with counts and reasons. Good information hierarchy.
- **Documents and verification** (`employees/[id]/documents`, `VerificationBadge`): the three gates (on file / identity / payroll processing) are never merged into a fake "Complete" badge, and the copy says plainly that a file on file is not a verified identity. This is exactly the honesty a payroll product needs.
- **Audit chain verification** (`app/audit/page.tsx`): the `Verify chain` action and the break report (expected vs actual hash) are a real differentiator - keep, and fix the table around it.
- **Bank accounts** (`employees/_components/BankAccounts.tsx`): always masked, primary badge, explicit pending status, real validation.
- **Payslip password card** on `/self`: explains, next to the download, that the PDF is protected and why - a thoughtful touch worth keeping.
- **Money formatting** (`lib/format.ts`): integer paise end to end with Indian digit grouping (`12,34,567.89`). Do not replace this with `Intl.NumberFormat` on floats.
- **Dense table typography** (`.table` in `globals.css`): 12px uppercase headers, 14px body, 10/12 padding - right for payroll.
- **The no-JS server-rendered explanations** (`SessionRequired`, the public pages, the Markdown content negotiation in `middleware.ts`): an agent or crawler gets a real answer instead of "Loading". Keep the idea even when the styling is improved.
- **Branding through one provider and one `BrandMark`**: the logo the admin sees is the logo the employee sees.
- **Employee form hints** that teach the statutory rules (PF wage basis, EPS, PT exemption reason, LWF supervisory) - domain knowledge in the UI, not jargon for its own sake.
- **Indian payroll vocabulary** (PF, ESI, PT, LWF, TDS, ECR, Form 138/24Q, UAN): appropriate for the audience - don't "simplify" these into generic payroll terms.

---

## The three reported observations - verdicts

1. **`/self` shows a bare red "not bound to an employee" - TRUE.** Verified against the running API: `GET /v1/employees/me` returns `403 {"message":"not bound to an employee"}` for the demo admin, and `SelfPage` early-returns only `<ErrorBanner message={error} />` on any error. There is no guidance, link or empty state, and the normal navigation is shown around it (that part is expected for a non-public route). It should explain what the page is for, that the login has no employee record, and who can bind it (Admin) - see SF-2.
2. **"Import CSV" while the product accepts workbooks - TRUE for attendance.** The `/attendance` button says `Import CSV`, and the import dropzone says `Drop a CSV here`, while the import page accepts `.csv,.xlsx` and posts workbooks to `/v1/attendance/import/xlsx`. The import page's own header copy already says "CSV or an Excel workbook". Other CSV mentions are accurate: employee import only accepts CSV (`accept=".csv,text/csv"`), the device file is the device's CSV, and reconciliation's incumbent file is CSV. See AT-1.
3. **Two month controls on /attendance - NOT AS DESCRIBED.** There is exactly one `<input type="month" aria-label="Attendance month">` in the rendered HTML and one in the source. The "December 2026" field, the Month/Year spinbuttons and the "Show month picker" button are the browser's shadow-DOM rendering of that single native control - they edit the same value and cannot disagree. The genuine issues are that the native control looks different in each browser (and degrades to text in Firefox/Safari), and that it is independent of the top-bar period (see AT-4 and SH-2).

---

## What I could not check

- **No browser tooling in this session.** I could not open the app, click through it or take screenshots. I fetched server-rendered HTML over HTTP and read the JSX/CSS instead. Authenticated screens are client-rendered and use `localStorage` dev auth, so I never saw them as a signed-in user; my findings on those screens are from the code plus live API payloads.
- **The Playwright/axe suites were not run.** The repo has `e2e/accessibility.spec.ts` (axe on 16 screens, phone overflow, focus visibility, keyboard save), but I could not execute it. I also could not measure colour contrast in situ; the CSS comments show axe has been used before, and I did not re-measure.
- **Screen-reader behaviour** was reasoned from markup (no AT available), including the toast and modal findings.
- **Mobile rendering** is inferred from fixed grid widths and CSS classes, not from a real 375 px render.
- **The PDF payslip and print styles** were not inspected.
- **The `jwt`/Cognito sign-in path** was not exercised - the running app is in dev mode. Findings that depend on it (e.g. EM-4) are code-level.
- **Data-dependent screens with no demo data**: `/leave` has no leave types or requests, `/manager` has no approval items for the demo user, `/validation` has no stored reports, `/reconciliation` has no import, and `/self` cannot show the employee view because the demo user is not bound to an employee. I could not judge those with real content.
- **`/employees/[id]/loans`, `/onboarding` and `/dashboard`** are not in the sidebar; `/dashboard` does not exist at all (404). I checked the pages that exist, but I did not verify every API endpoint behind every screen.
