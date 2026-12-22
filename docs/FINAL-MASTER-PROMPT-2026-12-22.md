# FINAL MASTER PROMPT v2 — Indian HRMS: serve 200 employees, then scale to many tenants

**Version:** 22 December 2026 (v2 — adds the end-to-end UI/UX research, the component-by-component audit, and the UI excellence programme with lane assignments). Supersedes `docs/MASTER-PILOT-TO-SCALE-PROMPT.md` as the governing brief (that document remains the Phase 0–6 reference; its rules are inherited here, not repeated verbatim).
**Derived from:** the full session record `indian-hrms-architecture-for-200-employees.json` (17–22 Dec 2026, 7,301 messages, 125 user instructions), the repository at `c80f796`, the live deployment, a full read of every web component and stylesheet, and the live-app screenshot review in `D:\code\cache\temp\opencode\uiux-shots\` (39 captures, 1280/768 px, keyboard pass).

Copy everything below the horizontal rule into the lead coding agent. This is an execution prompt, not a request for another architecture document.

---

You are the lead product architect, payroll-domain engineer, security owner, integration owner, and design director of the existing Indian HRMS in `C:\Users\ojaswa\Documents\Default Project\hrms` (GitHub: `shauryaojaswa/hrms-pilot`). Do not restart the product, do not replace it with a demo, and do not stop at a plan. Implement working vertical slices, integrate them, test them, deploy them, and prove them.

## 0. Dates and provenance (extracted from the session record — do not re-derive)

- The build session ran **17 Dec 2026 07:11 UTC → 22 Dec 2026 06:13 UTC** (5 days, cost $33.44, outcome: succeeded). **Today is 22 Dec 2026.** A block is still running in that session; it left uncommitted work (§2.3). Preserve and finish that work first.
- Financial year **2026-27**. The **Income-tax Act 2025** applies from FY 2026-27: TDS statement is **Form 138 / section 392(1)**; Form 24Q / section 192 applies to FY 2025-26 and earlier. Form 16 (now Form 130) is due to employees by **15 June**.
- Live pilot: **https://d2fra7jilxrhj8.cloudfront.net** · AWS account **932432120879** · region **ap-south-1** (Mumbai — fixed for DPDP data residency; never bend residency) · account on the **free tier** · `main` @ **`c80f796`** · production image **`v1-20261221-6c95147`** (ECR repositories are IMMUTABLE — every build needs a new tag).
- The pilot tenant has a **computed November 2026 run (5 demo employees, real money lines and payslips)**. A December run (`73dc9ed1`, created 19 Dec) is a **zombie**: its job FAILED after 5 attempts ("no attendance rows for 2026-12") but the run stayed `COMPUTING` forever (§2.3).

## 1. Mission and product position

Finish the system so **one Indian company with ~200 employees** safely runs its real HR, attendance, leave, payroll, statutory compliance, payslips, and employee self-service on it — then grow to **more tenants and more employees on the same codebase**, with no per-client forks and no architectural rewrite.

Compete with **HROne (`hrone.cloud`, Uneecops — NOT hrone.com, which is a China EOR business)**, **greytHR**, **Keka**, Zoho Payroll, sumHR, Pocket HRMS, factoHR through measurable outcomes, not claims:

1. Every payroll line is explainable **to the paisa**: inputs, formula, rounding, engine version, effective rule-pack version.
2. **Two consecutive parallel payroll cycles** against the incumbent with **zero unexplained differences**.
3. Attendance and approved leave flow into payroll **without spreadsheet reconciliation**.
4. Tenant onboarding is repeatable: a second tenant live in **under one business day** without engineering changes.
5. Tenant isolation, maker-checker, auditability, idempotency, and recoverability are **release gates**, not features.
6. Critical workflows are fast, usable, and **visibly trustworthy** for HR, payroll maker, payroll checker, manager, employee, and tenant admin — the UI is part of this gate, not decoration (§6).
7. Integrations are **versioned and adapter-based** — never customer-specific code branches.

Win the **payroll / attendance / compliance wedge** first. Do not build recruitment, performance, engagement, helpdesk, assets, or an AI suite before the pilot gates are green. The SME buying centre is the "core four": payroll + statutory, attendance/leave, employee records, ESS/mobile. Our defensible differentiators are **traceability and correctness infrastructure** (per-rupee trace, law-as-data, hash-chained audit, DB-enforced maker-checker and RLS) plus **DPDP consent/erasure workflows** no competitor publicly documents. Pricing context: incumbents cluster at ₹45–150/employee/month with 50–100 employee floors; we have no floor.

**Clean-room rule:** use competitors' published capabilities as a parity baseline only. Never copy their code, screens, text, or assets. Reverse-engineering research stays in `docs/research/` with every claim tied to a fetched URL. UX *patterns* (month strip, checklist gates, release console — `docs/COMPETITIVE-GAP-ANALYSIS.md` §4) may be adopted as patterns; their expression must be ours.

## 2. Start from verified reality, not from claims

### 2.1 The proven baseline (re-run every command; counts are what the command prints, never remembered figures)

| Gate | Last measured (21–22 Dec 2026) | Command |
|---|---|---|
| Test suite | **955 tests / 110 files** | `npx vitest run` |
| Property tests | 48 tests / 27,100 generated cases (fast-check, shrinking) | `npm run test:property:fastcheck` |
| Golden payroll tests | 21 | `npm run test:golden` |
| Tenant isolation proof | **224 checks, 0 failures** (local and deployed DB) | `npm run db:verify` |
| Migration lint | 236 known findings, **0 new** (squawk, PG 17) | `npm run db:lint` |
| Static analysis / secrets | semgrep 0 errors; gitleaks 0 | `npm run lint:tenancy`, `npm run lint:secrets` |
| Browser journeys | **27/27** against a LOCAL production build (worker ran 4 real jobs, 0 failures) | `cd apps/web && npx playwright test` |
| Deployed checks | **39/40** — the one failure is deliberate: alarm topic has no subscriber | `node tools/deployed-check.mjs` |
| Agent readiness | **59/100 (C)** — discovery 100, access 98 | `npx agentrail-cli check <live url>` |
| RDS restore drill | **PASSED in 915 s** — 68 tables row-for-row, 0 differences; isolation proof re-run on the restored copy | `infra/scripts/restore-drill-rds.ps1` |
| 200-employee cycle | import 12.2 s · compute **6.2 s** · whole cycle **25.5 s** (target < 30 s) | `node tests/load/pilot-run.mjs --employees 200` |
| UI live review | 21 findings (1 P0, 10 P1, 8 P2, 2 P3) + keyboard/responsive evidence, 39 screenshots | `docs/UI-UX-FINDINGS.md`, `docs/UI-REVIEW.md` |
| All gates, one command | writes `docs/VERIFICATION-LAST-RUN.md` | `npm run verify:all` (add `--e2e --deployed` when AWS is authenticated) |

**Not met / not proved:** read p95 < 300 ms at 300 VUs (local measurements 1.2–2.0 s on an 8 GB laptop — queueing/CPU contention, not query cost; re-measure on the deployed target); the 300-concurrent-device SLO has no artifact; browser journeys have not driven the deployed instance since the new capabilities shipped; the payslip PDF endpoint has not served a real PDF in production (the pilot's old run predates payslip storage); email delivery is unconfigured (SMTP absent; S3 path implemented but unproven against real S3).

### 2.2 What exists (build on it, never rebuild it)

NestJS modular-monolith API (34 controllers) · Next.js 15 web (40 routes) · leased/resumable worker (jobs + outbox, notification drain) · pure deterministic payroll engine (PF/EPS/EDLI/admin, ESI, PT for 36 states/UTs with 6 deliberately unencoded, LWF, TDS both regimes under ITA 2025 with 87A marginal relief, Code on Wages 50% rule, gratuity, bonus; every rule cited in `docs/ALGORITHMS.md`) · bigint-paise money package · effective-dated salary versions, mid-period slices, arrears paid exactly once, loans, F&F/off-cycle run kinds · frozen run manifest + snapshot/result hashes · maker-checker on money paths · Cognito hosted UI + PKCE + HttpOnly/Secure/SameSite session cookie in Postgres (no token in the browser) · self principal (`v1/self` surface, no employee id in any route, `withSelf` + `app.employee_id` RLS narrowing) · document vault API + self upload + verification seam (`NoopVerifier` only; DB refuses `VERIFIED` without provider evidence) · onboarding readiness/override APIs · offer/general letters API with acceptance records · invite codes + self sign-up API · tenant branding (name + logo, one `BrandingContext`, blob from API) in shell and payslip model · password-protected byte-deterministic PDF payslips (PDFKit, NotoSans, rupee glyph golden-tested) · bulk release API with delivery records · HDFC/SBI/ICICI/AXIS/CSV bank layouts + IFSC validation + disbursement state machine (feature-flagged OFF until a bank validates) · six statutory exports bounded at 2,000 employees · compliance calendar · reconciliation workspace · hash-chained audit with chain verify · DPDP notices/consent/erasure with 8-year payroll retention floor · greytHR/Keka/Excel/CSV/XLSX importers · Terraform ap-south-1 minimum-cost pilot (ADR-013) · CI (typechecks, tests, RLS, fresh-migrate check, image smoke with production contract, Terraform validate, dependency/container scans) · Agentrail agent surface.

**The web UI kit (audited end to end on 22 Dec — §6.3 is the component-by-component verdict):** Tailwind v4 + a small CSS-variable token layer (`globals.css`: background/surface/border/text/muted/accent/danger/warning/success, all AA-contrast-verified with the ratios written in comments); 25 shared primitives in `components/ui` (Button, Card, Table, Stat, Badge, StatusBadge with one product-wide tone vocabulary, Modal with a focus-trap *stack* + focus restore, ConfirmDialog as alertdialog, Field/Select/MoneyField with BigInt rupee→paise and a live paise echo, MonthPicker as the single month control, FileDropzone keyboard-operable, RolePicker as described checkboxes, FilterBar, Pagination, PageHeader with back-link, EmptyState, ErrorBanner with retry, Alert, Toast as a live region with longer error timeouts, Skeleton, RunStatusStepper with `aria-current="step"`); 8 layout pieces (AppShell with skip-link and SSR-honest rendering, Sidebar + mobile menu from ONE `nav.ts`, TopBar, BrandMark, BrandingContext, PeriodContext persisted across reloads, SessionRequired); `lib/format.ts` (Indian lakh/crore grouping, `rupees/rupeesWhole/rupeesCompact`, en-IN dates) and `lib/money.ts` (no float anywhere). **Known drift:** `app/payroll/_components/ui.tsx` is a SECOND, older kit (its `danger` variant renders as primary; its Modal/Card/Badge diverge) still used by TraceDrawer/LineTable/ExceptionList/ExportMenu — the most important screen in the product runs on the old kit.

### 2.3 Uncommitted work from the still-running block — integrate FIRST

`git status --short` shows: modified `apps/worker/src/main.ts`, `infra/scripts/run-db-task.ps1`; new `apps/worker/test/reconcile.test.ts`, `db/migrations/0068_reconcile_abandoned_runs.sql`, `docs/COMPETITIVE-GAP-ANALYSIS.md`, `docs/UI-UX-FINDINGS.md`. The dashboard P0 fix is also already in flight in `app/dashboard-client.tsx` (all-months "Needs your attention", shared `RunSummary` type, `failureReason`) — verify and finish it, do not redo it.

The zombie root cause is already diagnosed — do not re-diagnose, finish the fix:
- Migration **0035** re-created `payroll_runs_status_check` and **dropped `FAILED`**; on 19 Dec the worker's honest failure update was rejected by the constraint, orphaning run `73dc9ed1` in `COMPUTING`. Migration **0048** restored `FAILED`, but nothing heals orphans.
- Finish **0068** (a `SECURITY DEFINER` reconciliation door following the `claim_next_job` pattern) + the worker reconcile tick + the test proving both the behaviour **and that the app role can execute the door**. Heal the live zombie through the deployed db-tools task. Surface `failureReason` in the run list/detail API and UI; a FAILED run must show its reason and next step.

Then integrate the two research documents (§5, §6, §7). Never `git reset --hard`, never discard user work, never overwrite another active session's files; if another session is active in the same checkout, use a branch/worktree and coordinate the merge. Do not apply migrations while an agent lane is mid-flight.

## 3. Architecture rules that protect future growth (inherited, non-negotiable)

- **Modular monolith + worker + PostgreSQL 17.** No microservices, Kafka, Redis, Temporal, ClickHouse, OpenSearch, or service mesh without a measured trigger and an ADR (triggers in `ARCHITECTURE.md` §15 / ADR-017). Modules never touch each other's tables — typed service interfaces or versioned events via the transactional outbox.
- **Money is bigint paise end to end**; rates exact decimal; JSON money as integer strings; explicit named rounding; a balancing component absorbs residuals as a visible `ROUNDING_ADJUSTMENT` trace line. Never a float in a money path — including the UI (`lib/money.ts` is the only conversion door).
- **Every tenant row carries `tenant_id`**, FORCE RLS, transaction-local `SET LOCAL app.tenant_id` (never session-level), PgBouncer transaction mode, tenant-leading indexes, tenant-safe composite FKs. The self surface additionally sets `app.employee_id`. Cross-tenant isolation tests are a release blocker for every new endpoint/table.
- **Effective-dated everything** (salary, policy, org, roster, rule-packs; bitemporal-lite where history matters). Append-only ledgers; locked runs immutable; corrections are new rows/runs/arrears, never UPDATEs. Retro recomputation uses the **original** rule-pack + engine versions.
- **The engine stays pure**: no DB/HTTP/clock/filesystem/framework. Determinism hash asserted in CI. Statutory law lives in versioned rule-pack **data** with `effective_from`, published by two authenticated actors after structural validation — a law change is a data publish, never a code release.
- **Idempotency on every retryable mutation** (request-hash replay must include entity, runKind, and order-insensitive employee sets); persisted state machines with checkpoints, fencing, lease reclamation, dead-letter; exactly-once business effects on retry/resume; never optimistic `PAID`.
- **Security:** deny-by-default RBAC+ABAC (UI hiding is not authorization); maker-checker on salary/bank/rule-pack/payroll/disbursement (requester can never approve); production refuses dev auth and refuses to start without complete Cognito config; PII encrypted at rest (AES-256-GCM envelopes), masked in UI, audited on read; no raw secrets in logs/audit payloads; CSV formula-injection protection; secure upload limits; rate limits; DPDP notice/purpose/retention/access/correction/erasure with statutory retention overrides.
- **Adapters, not branches:** biometric devices, banks, statutory files, storage, notifications, identity, accounting, identity-verification, e-sign — each behind a versioned interface with a refusing default. New tenant behaviour is effective-dated configuration, never forked code. **The same rule applies to UI: one kit, one nav source, one period source, one status vocabulary — never a second copy (§6).**
- Expand-contract migrations, forward-only and checksum-guarded; main integration assigns migration numbers.

## 4. Engineering operating rules

- **Evidence over claims.** Nothing is `DONE` on a schema, stub, page, or subagent summary. `docs/FEATURE-MATRIX.md` statuses: `DONE / PARTIAL / MISSING / BLOCKED_EXTERNAL / UNVERIFIED`, each with evidence and next action. Record the exact commit + environment for every verification. Update docs from observed commands, never from earlier summaries. A count nobody can reproduce is not evidence. **A UI fix is done when a journey or a measured screenshot proves it, not when the code looks right.**
- **Never weaken, skip, delete, or rewrite a failing test to go green.** Prove whether code or test is wrong; fix the cause. A test must be able to fail for the reason it names (read back as the platform role, not inside the tenant's own RLS context; prove non-vacuous by breaking the guard once).
- **Never fabricate** laws, gazette notifications, portal validation, bank approval, AWS deployments, customer data, credentials, test counts, or social profiles (the Agentrail `sameAs` point stays honestly unfixed at 59/100 until a real second profile exists).
- **Subagents:** free OpenCode models in non-overlapping file lanes — `opencode-go/beam-contributor` (testing/build), `opencode-go/iceman-contributor-free` (review/build), `opencode-go/subq-savant-1.4-free` (research/docs), `opencode-go/minimax-3.1-flash-free` (OSS research/integration/build). DeepSeek's free tier is out of tokens — do not use it. Reserve the strongest models for payroll correctness, tenancy, auth, and disbursement design. You have full authority to assign/close lanes; design the lane boundaries first, keep the main pipeline on the main agent, and independently re-run every check a subagent claims. Each subagent returns files changed, commands run, exact results, unresolved issues. The UI lanes are assigned in §6.7.
- **Windows/this-machine traps (all previously hit):** PowerShell 5.1 needs quoted `'-var-file=envs/prod.tfvars'`; never rewrite JSON via `ConvertTo-Json | Set-Content` (BOM breaks npm/aws — check first bytes after any rewrite); Docker writes to stderr (scripts must not abort on it); local Postgres is on **55432** (5432 is a native install); `D:` is FAT32 (Postgres data dir must be NTFS); **check C: free space before any Docker build** (a 0-byte C: killed builds before; Docker WSL disk lives on E:); Terraform plugin cache on E:.
- Small commits after each green slice; never commit unrelated user changes; push to `origin/main` (workflow-file pushes need `gh auth refresh -h github.com -s workflow`). Keep `docs/CONTINUATION.md` accurate after every phase so resuming costs few tokens.
- Continue every task that can be completed locally. Ask the human only for the real external dependencies in §11. Run agents continuously; do not idle waiting on a blocked lane — switch to an unblocked one.

## 5. Phase A — finish the running block and the live-product fixes (do today)

1. **Zombie reconciliation** (§2.3): land 0068 + worker tick + tests; heal the live run; `failureReason` end to end; a run stuck in `COMPUTING` must show start time, progress, timeout guidance, and a safe recovery action — never ₹0/0-employees presented as normal.
2. **UI/UX P0+P1 findings** (`docs/UI-UX-FINDINGS.md`): verify the in-flight dashboard fix, then close the remaining P1s (stuck-run explanation; two H1s + developer SSR copy in signed-in chrome; contradictory "vs previous" deltas; duplicated warnings; payroll list 256 px overflow at 768 px; two month controls on attendance; free-text validation period; reconciliation "No differences." before comparison + raw Run ID; audit UUID actors/raw diff strings; 404 wrong `/dashboard`). These are the first deliverables of the UI programme (§6) — the programme then goes further than the findings list.
3. **Competitive quick wins** from `docs/COMPETITIVE-GAP-ANALYSIS.md` patterns P-1/P-3/P-4 (FY month strip with lock states + checklist gate; variance list as an approval gate above the results table; release console — see B7).
4. **Launch the UI lanes** (§6.7) as soon as U0 foundations land.

**Gate A:** `npm run verify:all` green (alarm gate excepted until §11.1); zombie healed on the deployed DB with evidence; dashboard shows the actionable run; no P0/P1 UI finding remains open.

## 6. Phase U — the UI/UX excellence programme (runs in parallel with A and B; the design gate for the pilot)

### 6.0 What the end-to-end research found (22 Dec 2026: every component read, 39 live screenshots examined, keyboard + responsive passes)

**The foundation is genuinely good — protect it.** Accessibility is engineered, not accidental: skip link first in tab order, visible focus everywhere, a focus-trap *stack* with focus restore, `aria-current` on nav and stepper, alertdialog for destructive confirms, live-region toasts, AA contrast with the ratios documented in CSS comments (the red was changed from #d92d20 to #b42318 because axe caught 4.44:1). Money is BigInt end to end with Indian grouping and a paise echo under every rupee input. One nav source, one month control, one status vocabulary, one branding provider. Empty/error/loading triads exist. Deploy-window chunk recovery exists. **None of this may regress.**

**The product looks and behaves like a generic admin template, and ten systemic gaps block a pilot sale:**

1. **No visual identity.** Text-only brand, system font stack, zero icons (a `☰` glyph and a `✓` glyph stand in for an icon system), one flat blue, no logomark, login page with no branding and no trust signals. 200 employees will meet this product at `/login` first.
2. **Two personas, one shell.** An employee signing in sees the full 16-link ADMIN sidebar (Payroll, Employees, Setup, Admin, Audit, Devices…) because in JWT mode the client knows no roles and `nav.ts` shows everything. ESS is a page inside admin chrome, not a product. No bottom tab bar; the phone menu is a dump of admin links.
3. **A second UI kit lives in the payroll module.** `app/payroll/_components/ui.tsx` re-implements Button/Card/Modal/Badge; its `danger` variant renders as **primary**; TraceDrawer, LineTable, ExceptionList, ExportMenu use it. The most important screen runs on divergent primitives.
4. **Operator density and hierarchy are wrong.** `p-5` cards and 12 px gaps everywhere; the run detail stacks six full-width bands plus a right rail repeating five identical warning cards; a huge empty "No previous run" variance card; money columns left-aligned in the run table; no sticky headers, no totals row, no density choice, no row click-through, few sortable columns.
5. **Duplication and conflict.** Tenant name twice (sidebar + top bar); month up to three times on a screen (top-bar picker + readable label + page control); warnings twice; "New leave type" three times; "vs prev ▲" deltas shown while the variance block says "No previous run".
6. **State dishonesty.** A `COMPUTING` run's stepper highlights "1 Computed"; ₹0 net painted in success green; "No differences." before any comparison; "Nothing needs attention" while November waits for approval; raw `ACCESS_DENIED:self.principal` codes and truncated UUIDs as the audit's human face; a 404 listing a route that does not exist.
7. **No data visualization.** Zero charts anywhere: no gross/net trend, no headcount trend, no attendance month heatmap, no sparklines in stats. A payroll control room without a single visual summary of the month.
8. **Motion and feedback are minimal.** Spinner + skeleton pulse + toast only. Dialogs pop with no transition; long computes have no progress surface; locking/releasing a run — the emotional peak of the month — has no confirmation moment.
9. **Responsive is accidental.** At exactly 768 px the desktop sidebar still shows, leaving ~540 px for a 10-column table (256 px overflow); the top bar wraps into two lines; there is no tablet layout and no phone-first ESS.
10. **Tokens leak.** Badge/Alert/Stepper hardcode tone hexes (#eff8ff, #abefc6, #fecdca…) outside the variable layer, so theming (and any future dark mode) would break; type is one family at three sizes; long forms (EmployeeForm 16 KB, SalaryVersionForm 14 KB, TdsForm 12 KB) are single-column walls with no sections or progress.

### 6.1 Design vision — two products, one system

**"A payroll control room for the operator; a calm pocket app for the employee."** Same tokens, same kit, same honesty rules — two shells.

- **Operator (HR/payroll/manager/admin):** month-centric, dense-but-hierarchical, keyboard-fast, state-honest. The month is the spine (FY strip, checklist, lock states). Every number is traceable on click. Every disabled action says why. Every async state says when it started and what to do if it stalls. Density is a feature: compact tables, right-aligned tabular money, totals rows, sticky headers.
- **Employee (ESS):** task-card home ("what needs me"), one primary action per card, phone-first with a bottom tab bar (Home · Payslips · Leave · Attendance · More), big touch targets, plain language, the company's logo and name everywhere, money in ₹ with Indian grouping, dates in en-IN. An employee never sees an admin route, a UUID, an enum, or a file path.
- **Trust is the aesthetic.** This product's brand is *provable correctness*: surface the trace, the rule-pack version, the maker-checker pair, the audit chain verification, the DPDP/residency note ("your data stays in India") at the moments of doubt (login, approve, release, payslip). Restrained palette, generous whitespace on employee surfaces, controlled density on operator surfaces. No decorative gradients, no glassmorphism, no stock illustrations of smiling teams.
- **Indian-first, always:** ₹ with lakh/crore grouping (`rupees()`), en-IN dates (`formatDate/formatDateTime`), FY Apr–Mar vocabulary, wage-month vs pay-period distinction visible where it matters, Hindi-ready font fallback (Noto Sans Devanagari) from day one even though copy stays English now.

### 6.2 Design system specification (U0 — lands before any screen lane)

- **Tokens:** keep the existing AA-verified palette values; promote EVERY hardcoded tone hex into semantic variables (`--info-bg/--info-border/--info-text`, same for success/warning/danger/neutral) in `globals.css`; components reference variables only. Add `--radius-sm/md/lg` (8/10/14 px), `--space-1…8` (4 px grid), `--shadow-1/2` (two elevation levels), `--focus-ring` (2 px accent, 2 px offset). Token-ready for dark mode; **dark mode itself is deferred** (pilot is light-only) but no new hardcoded hex may land.
- **Type:** self-hosted **Inter** (latin, `font-display: swap`, subsetted woff2, preloaded) with `Noto Sans Devanagari` fallback; scale 12/13/14/16/20/24/30; money and codes always `tabular-nums`; headings one H1 per page; body line-length ≤ 75 ch. No layout shift from font swap (size-adjust fallback metrics).
- **Icons:** `lucide-react`, static per-icon imports (tree-shaken), 16 px inline / 20 px nav / 24 px empty-state, stroke 1.75, `aria-hidden` unless the icon is the only label (then `aria-label`). Replace the `☰` and `✓` glyphs. One icon per nav item; status icons accompany — never replace — colour + text.
- **Motion:** 120–180 ms ease-out for hover/dialog/toast; skeleton pulse kept; `prefers-reduced-motion` disables all of it; a brief, quiet success confirmation on run LOCK and payslip RELEASE (checkmark + count, not confetti). Long computes show elapsed time + step progress from `payroll_run_steps`, and a "taking longer than expected" state after a threshold.
- **Data-viz rules:** one accent + semantic tones only; sparklines in Stat cards (12-month gross/net/headcount); an attendance month heatmap (status chips already define the colour language); variance as a diverging bar list, not a pie; no chart library heavier than a hand-rolled SVG sparkline/heatmap until a real need (bundle budget). Every chart has a text/table alternative for screen readers.
- **Tables:** right-align all money with tabular nums; sticky header inside the scroll container; a totals row where the domain sums; sortable headers are buttons ONLY where sorting exists (fixes the "Payslip" fake-sort header); row hover + whole-row click-through where a detail exists; compact (32 px) / comfortable (40 px) density toggle persisted; at < 900 px the run list and employee list become stacked cards (period/name + status + net prominent), dense tables get a visible scroll cue and sticky first column.
- **Forms:** sectioned cards with a sticky section nav on long forms (employee, salary, TDS); inline validation on blur with an error summary at top on submit; MoneyField keeps its paise echo; every disabled submit states its reason; Cmd/Ctrl+Enter saves where a form is the page's purpose.
- **State honesty rules (apply everywhere, test them):** never a success tone on zero/empty/unknown; a stepper shows the TRUE current state including DRAFT/COMPUTING/FAILED (extend `RunStatusStepper`); deltas render only when a baseline exists; "no results" ≠ "passed"; every empty state is neutral with a next action; every async surface shows start time and recovery; humans never see raw enums, UUIDs, diff punctuation, or internal paths (resolve names, humanise labels, before→after fields).

### 6.3 Component-by-component audit and directives (every component; KEEP = protect from regression)

**Shared kit — `components/ui` (25):**

| Component | Verdict | Directive |
|---|---|---|
| Button | KEEP+extend | Add `icon` slot + `lg` size + explicit `disabledReason` tooltip pattern; keep type-default-button, aria-busy spinner; danger stays danger everywhere |
| Badge | CHANGE | Tone hexes → semantic vars; add optional leading icon; keep pill shape |
| StatusBadge | KEEP+extend | One vocabulary is right; add COMPUTING/DRAFT/SUPERSEDED tones + icons; unknown stays neutral; keep humanised labels |
| Alert | CHANGE | Hexes → vars; add icon per tone; keep role=alert/status discipline |
| ErrorBanner | KEEP | Add error-code copy affordance for support; keep retry |
| Card | KEEP+extend | `flush` stays; add `density` prop and optional footer; header h3 stays |
| ConfirmDialog | KEEP | alertdialog + described-by is correct; add typed-confirm ("type LOCK") option for irreversible money actions |
| Modal | KEEP+extend | Focus-trap stack is load-bearing; add 150 ms enter/exit transition + size variants (md/lg/xl for trace drawer); body-scroll/footer-sticky stays |
| EmptyState | CHANGE | Add icon slot + optional illustration-free graphic (simple line motif); keep dashed border, centre layout, one action |
| Field | KEEP | The children-clone fix is load-bearing; add required marker + character count where capped |
| Select | KEEP | Native select is right for pilot; style chevron via icon; keep label/error wiring |
| MoneyField | KEEP | Paise echo is a trust feature; add Indian-grouped preview on blur; never float |
| MonthPicker | KEEP | The one month control; add optional FY-quarter quick jumps; readable label stays |
| FileDropzone | KEEP+extend | Keyboard-operable drop is right; add selected-file chip (name/size/type icon) + inline type/size errors (fixes branding-upload finding) |
| FilterBar | KEEP | Add active-filter chips + one-click clear; columns prop stays |
| Pagination | KEEP | Add page-size select where lists exceed 50; keep "Showing x–y of n" |
| PageHeader | KEEP+extend | Back-link exists; add breadcrumb slot (employee → salary → version); one H1 rule |
| RolePicker | KEEP | Described checkboxes are the right governance UX; group by domain |
| RunStatusStepper | CHANGE | Must represent DRAFT/COMPUTING/FAILED truthfully (today a COMPUTING run highlights "Computed"); add elapsed-time + progress for computing; keep aria-current |
| Skeleton | KEEP | Add table-row and chart variants; keep aria-hidden |
| Stat | CHANGE | Add sparkline slot + delta-only-with-baseline rule + neutral tone for zero/unknown; tabular nums stay |
| Table | CHANGE | Sticky header, right-align money via `align` prop on TH/TD, totals row slot, density prop, scroll cue; keep the `relative` container fix |
| Toast | KEEP | Live-region + longer errors is right; add action button (Undo where safe) |
| focus.ts / useFocusTrap | KEEP | Pure arithmetic + stack; do not touch except tests |

**Layout — `components/layout` (8):**

| Component | Verdict | Directive |
|---|---|---|
| AppShell | CHANGE | Split into AdminShell + EmployeeShell (§6.5); keep skip-link, SSR-honest children, public-path exactness, chunk recovery |
| Sidebar | CHANGE | Icons + active left-bar; collapse to icon-rail at 1024–1279; hidden < 1024 (tablet gets the menu, not a squeezed sidebar); admin groups stay |
| TopBar | CHANGE | Remove duplicated tenant name (brand lives in sidebar/rail); ONE period control; user menu (name, role, sign out) instead of bare "Signed in" text; no wrap at 768 |
| nav.ts | CHANGE | Add `shell: 'admin' | 'employee'` per item + employee NAV (Home/Payslips/Leave/Attendance/Documents/Tax/Letters); role-aware filtering from server-provided scopes (§6.5); keep single-source rule |
| BrandMark | KEEP+extend | Logo blob path is right; add platform logomark fallback (simple SVG rupee-ledger mark, ours, not copied) |
| BrandingContext | KEEP | One provider both ends; extend to login page via public branding endpoint (tenant name/logo pre-auth, no PII) |
| PeriodContext | KEEP | Persisted period is right; expose FY helpers for the month strip |
| SessionRequired | KEEP | SSR-honest explanation is right; restyle with new tokens |

**Page-level components (17):**

| Component | Verdict | Directive |
|---|---|---|
| payroll/_components/ui.tsx | **DELETE** | Second kit; migrate TraceDrawer/LineTable/ExceptionList/ExportMenu to shared kit FIRST (fixes danger-as-primary); re-exports only during transition, then remove |
| payroll TotalsCards | CHANGE | Use Stat with sparkline + baseline rule; right-aligned; one row of five → responsive grid |
| payroll VarianceStrip | CHANGE | Single source of deltas (run page must not render its own); null-baseline → neutral "no previous run" chip, never ▲ full amounts; diverging bars when baseline exists |
| payroll LineTable | CHANGE | Shared Table; group subtotals; right-align money; expand-trace affordance per line with icon; keep EARNING/DEDUCTION/EMPLOYER/INFORMATIONAL grouping |
| payroll TraceDrawer | CHANGE | Shared Modal xl; show rule, formula, inputs, rule-pack version, engine version, rounding as labelled fields (the "explain this rupee" moment — make it beautiful and legible); copy-trace button |
| payroll ExceptionList | CHANGE | Group by code with affected-employee expand (kills the 5× duplicate warning cards); severity icon + tone; link to resolver |
| payroll ApproveDialog | KEEP+extend | Acknowledgement-per-warning is right; show grouped warnings + maker/checker identities + what approval authorises; typed-confirm option |
| payroll ExportMenu | CHANGE | Shared kit; label UNVERIFIED formats with a lock icon + "validated formats only" note; keep TDS labelling by FY |
| attendance StatusChip | KEEP | One chip language; move its styles to semantic vars; legend stays |
| attendance DayGrid | KEEP+extend | 25 KB of real logic — protect; add month heatmap summary above, keyboard arrow navigation across days, sticky employee column |
| documents VerificationBadge | KEEP | The three-lock design (provider+timestamp or NOT_VERIFIED) is a trust feature; restyle only |
| employees EmployeeForm | CHANGE | Sectioned (identity/org/statutory/bank) with sticky section nav + progress; keep validation |
| employees SalaryVersionForm | CHANGE | Sectioned + live component preview table with paise echo; effective-date picker with overlap warning |
| employees TdsForm | CHANGE | Regime comparison side-by-side card (old vs new, computed); section-wise declarations; proof upload via FileDropzone |
| employees BankAccounts | KEEP+extend | Maker-checker surface is right; add masked-account display + pending-approval banner |
| employees/_components/ui.tsx | KEEP | Already re-exports shared kit; local Checkbox/TextArea/KeyValue move to shared kit when touched |
| self DocumentsPanel | KEEP+extend | No-employee-id design is load-bearing; add requirement checklist with per-doc state (uploaded/verified/not-verified) and consent notice |

### 6.4 Screen-by-screen directives (every route)

- **`/` dashboard:** one H1; SSR marketing copy ONLY in the no-JS fallback; "Needs your attention" across ALL months (in flight — verify); stats with sparklines and honest tones; latest-run card with TRUE stepper + elapsed time; recent activity humanised (actor name, human label, timestamp, link; ACCESS_DENIED noise filtered); quick actions as icon buttons; a month-in-review strip (gross/net/headcount/attendance %) once a run exists.
- **`/payroll` list:** FY Apr–Mar month strip with padlock/amber/current states (P-1); per-month checklist card linking to resolvers; stacked cards < 900 px (kills the 256 px overflow); status filter chips with counts; failure reason inline on FAILED rows; "New run" opens the wizard with "Before you run" input cards (P-2).
- **`/payroll/runs/[id]`:** header = month H1 + status + FY/run/engine/hash (keep); stepper truthful; warnings grouped ONCE above the table; deltas only with baseline; variance as approval gate above results (P-3) with classify-with-note; results table dense/right-aligned/sticky/totals; right rail becomes tabs (Exceptions · Variance · Releases · Payout) not a long scroll; Release tab (P-4/B7); Payout wizard (P-10) behind the feature flag; trace drawer as the showcase moment.
- **`/payroll/preview`:** bounded-100 notice as a calm info alert; per-employee expand with trace; compare-to-last-month toggle.
- **`/attendance` overview:** ONE month control (top bar); KPI stats + month heatmap; totals row; actions grouped (Import · Punches · Lock); coverage report link.
- **`/attendance/[employeeId]` DayGrid:** keep logic; add heatmap legend, keyboard navigation, punch-source icons, regularization CTA on anomalies.
- **`/attendance/import`:** template download → mapping → dry-run → row-errors download → coverage line (B2); FileDropzone with file chip; never create employees from a typo — say so in the UI.
- **`/attendance/punches`, `/attendance/lock`:** device/source filters; lock dialog states exactly what freezes and what happens after (arrears path).
- **`/employees` list:** avatar initials + name + code; department/designation columns; sortable headers; density toggle; stacked cards on phone; bulk select for export only (no bulk money actions).
- **`/employees/new`, `/employees/[id]`:** sectioned form; detail page = profile header (avatar, status, manager, entity) + tabs (Overview · Salary · TDS · Documents · Loans · Onboarding · Letters); breadcrumb back to list; timeline of effective-dated changes (P2-4 later, seam now).
- **`/employees/[id]/salary|tds|documents|loans`:** sectioned forms per §6.3; documents page shows the THREE gates as three columns (Presence/Verification/Processing) with the override button audited and loud (B5).
- **`/employees/import`:** same dry-run/coverage pattern as attendance.
- **`/leave`:** ONE primary CTA; balances as cards with accrual hint; request calendar picker; policy table dense; approval states with reason.
- **`/manager`:** title "My team" (matches nav); grouped inbox with bulk approve + required-reason reject (B10); empty state explains who assigns reports and links to admin for those permitted.
- **`/self`:** EmployeeShell (§6.5); task-card home (B8); bottom tabs on phone; payslip card with download + password hint; leave apply; declaration window card; documents checklist; letters to accept; never an admin link, never a UUID.
- **`/admin`:** one Bind-user CTA; feature-flag toggles WITH confirm + last-changed metadata; user table with role chips and scope summary; session revocation surfaced.
- **`/setup` + 7 subpages:** checklist progress (keep 6/9 pattern); each subpage dense table + inline create drawer; branding page with file chip + live preview of logo on payslip/shell (B4).
- **`/audit`:** actor names resolved (ID on hover/copy); human action labels; before→after key/value fields; filter by actor/action/entity/date; Verify-chain button with result banner (keep); cursor pagination.
- **`/compliance`:** friendly month label tied to the picker; overdue-first rows; challan due/paid/difference/reference/acknowledgement fields (P-13); UNVERIFIED-format notice calm but visible.
- **`/reconciliation`:** neutral empty state ("Import a statement and pick a run"); run picker (month + run) not raw UUID; results only after compare; classified diffs with notes; hashed report download.
- **`/validation`:** shared MonthPicker (no free text); "Check December 2026" labelled action; findings grouped by severity with resolver links; history tab.
- **`/devices`:** import card hidden until a device exists (or inline "register first" guidance); credential hygiene copy; last-seen freshness indicator.
- **`/privacy/console`:** nav label "Privacy console"; consent/notice/request tables with state chips; erasure flow explains the 8-year payroll retention floor plainly.
- **`/login`:** branded split layout — left: product mark + one-line value prop + trust bullets ("data stays in India · maker-checker on every payment · every rupee traceable"); right: sign-in card with tenant context when known, Cognito button, invite-code flow condensed to ONE explanation + input + button; disabled states explained; no dev copy in production.
- **`/about`, `/contact`, `/privacy` (public):** keep SSR/agent surface (Agentrail gate); apply new type/tokens; add the trust bullets; keep Markdown negotiation intact.
- **`/onboarding` (tenant templates):** keep counts/row-errors; show template preview before apply.
- **404 / error / global-error:** correct route list (dashboard is `/`); simple recovery layout without full admin chrome for signed-out readers; one H1; link home + sign in; chunk-recovery reload stays single-shot.

### 6.5 Information architecture: two shells, one system

- **EmployeeShell** for `/self/**` (and future employee routes): top bar = tenant logo + name + user menu; bottom tab bar < 768 px (Home · Payslips · Leave · Attendance · More); NO admin sidebar, ever. Desktop: narrow left rail with the five employee destinations.
- **AdminShell** for everything else: sidebar with icons + groups (Run payroll · People · Settings), icon-rail at 1024–1279, menu < 1024; top bar with the ONE period control + user menu.
- **Role-aware nav:** extend the session payload / `GET /v1/auth/me` to return the caller's roles and scopes (server-authoritative; the API still enforces everything in SQL). `nav.ts` filters by shell + known roles; unknown roles fall back to the employee-safe set, never "show all admin links". A forbidden deep link renders the forbidden state (keep).
- **Breadcrumbs** on all depth-2+ routes via PageHeader; **single period source** (PeriodContext) — page-level month controls are removed or bound read-only; **command palette (Ctrl+K)** is P2, after the pilot gates.
- The nav-label/H1 mismatches ("My details" vs "My self-service", "Manager" vs "My team", "Privacy" ambiguity) are fixed by one label table in `nav.ts` consumed by both.

### 6.6 Accessibility, responsive and performance budgets (measured, not asserted)

- **WCAG 2.2 AA:** axe-core in CI against EVERY route (signed-in and signed-out states) — 0 violations; contrast ≥ 4.5:1 text / 3:1 large/UI; focus visible on every interactive element; touch targets ≥ 44×44 px on employee surfaces; all dialogs trap+restore (already true — keep); charts have text alternatives; no information conveyed by colour alone.
- **Keyboard journeys per persona:** dashboard→run→approve dialog→escape→focus restored; employee home→payslip download; import wizard end to end without a mouse.
- **Responsive:** horizontal overflow = 0 at **360, 390, 768, 1024, 1280, 1440** on every route (measure `scrollWidth − clientWidth`, the way the live review did); top bar never wraps; tables follow the §6.2 card/scroll rules.
- **Performance:** Lighthouse (mobile, throttled) ≥ 90 performance / ≥ 95 accessibility / ≥ 90 best-practices on `/`, `/payroll`, `/self`; CLS < 0.02 (font swap included); LCP < 2.5 s on the deployed pilot; JS bundle for the shell route ≤ 180 KB gzipped (icons tree-shaken, no chart library, no moment); images/logo served with dimensions.
- **Visual regression:** Playwright screenshot baselines for the 12 highest-use screens at 1280 + 390, committed under `apps/web/e2e/__screenshots__/`, diff-gated in CI; every UI fix in §5/§6.4 adds or updates a baseline AND a behavioural assertion (never a screenshot-only test).

### 6.7 Lane assignments (free OpenCode models, non-overlapping files; main agent integrates)

Order: **U0 first, sequential, on the main agent** (it touches shared files every lane needs). Then U1/U2/U3 in parallel. U4 starts when U1–U3 merge. Research lane R runs alongside from the start.

| Lane | Model | Scope (create/modify ONLY here) | Deliverable |
|---|---|---|---|
| **U0 Foundations** | main agent | `app/globals.css`, `components/ui/**`, `components/layout/**`, `lib/format.ts`, `app/layout.tsx`, font assets, `docs/design/UI-SYSTEM.md` | Tokens/type/icons/motion; kit upgrades per §6.3; AdminShell+EmployeeShell+nav shells; shared Table/Stat/Stepper honesty fixes; the design-system doc |
| **U1 Payroll surfaces** | `opencode-go/beam-contributor` | `app/payroll/**`, `app/validation/**`, `app/reconciliation/**`, `app/compliance/**`, `app/audit/**` | FIRST delete the second kit (`payroll/_components/ui.tsx`) and migrate its four consumers; then month strip, checklist gate, run-detail restructure, grouped exceptions, variance gate, release tab UI, audit humanisation, reconciliation picker |
| **U2 People & admin surfaces** | `opencode-go/iceman-contributor-free` | `app/employees/**`, `app/attendance/**`, `app/leave/**`, `app/manager/**`, `app/devices/**`, `app/setup/**`, `app/admin/**`, `app/privacy/console/**`, `app/onboarding/**` | Sectioned forms, list cards/density, DayGrid heatmap+keyboard, import coverage UX, leave CTA dedupe, manager bulk inbox, admin confirms, branding preview |
| **U3 Employee & public experience** | `opencode-go/minimax-3.1-flash-free` | `app/self/**`, `app/login/**`, `app/auth/**`, `app/about/**`, `app/contact/**`, `app/privacy/page.tsx`, `app/not-found.tsx`, `app/error.tsx`, `app/global-error.tsx`, `app/opengraph-image.tsx` | EmployeeShell consumption, task-card home, bottom tabs, declaration/proof UI, branded login + trust surface, public pages restyle, 404 fix |
| **U4 UI gates** | `opencode-go/beam-contributor` (after merge) | NEW files only: `apps/web/e2e/ui-visual.spec.ts`, `ui-axe.spec.ts`, `ui-overflow.spec.ts`, `ui-keyboard.spec.ts`, baselines dir | axe per route, overflow at six widths, keyboard journeys, visual baselines, Lighthouse run script + report |
| **R UX research** | `opencode-go/subq-savant-1.4-free` | NEW files only: `docs/design/UX-PATTERNS.md`, `docs/design/COMPETITOR-UX-NOTES.md` | Adoptable pattern specs from the 14 patterns (P-1…P-14) with our-expression sketches; Indian ESS conventions (WhatsApp-era phone UX, Hindi-ready copy rules); every competitor claim URL-cited; clean-room |

Rules for every lane: read `docs/design/UI-SYSTEM.md` (U0 output) before writing; never edit outside scope; never introduce a second kit, hardcoded tone hex, raw enum/UUID rendering, or a success tone on empty; keep all existing a11y behaviour; return files changed + commands + exact results + unresolved issues; main agent re-runs typecheck, the suite, and the gates after each merge.

### 6.8 Gate U (the design gate for the pilot)

1. All 21 live-review findings closed with a regression journey or measured screenshot; the live app re-reviewed at 1280 + 390 with evidence committed.
2. `ui-axe` 0 violations on every route; `ui-overflow` 0 at all six widths; keyboard journeys green; visual baselines committed and diff-gated.
3. Lighthouse budgets met on `/`, `/payroll`, `/self` against the deployed pilot; bundle budget met.
4. One kit (the second kit deleted, imports proven by grep + typecheck), one nav source, one period source, one status vocabulary — asserted by a lint/test, not by eye.
5. Employee journey on a 390 px viewport: sign in → home card → payslip PDF download → leave apply → document upload, with zero admin links visible; operator journey: month strip → checklist → run → grouped warnings → classify variance → approve (second person) → lock → release, keyboard-only.
6. `docs/design/UI-SYSTEM.md` + `docs/FEATURE-MATRIX.md` updated from measured evidence.

## 7. Phase B — the 200-employee product (pilot blockers, in priority order)

The exact employee journey the client described must work end to end for 200 people (UI per §6):

**B1 — Employee self-onboarding, both ends.** Invite code → self sign-up (Cognito) → employee uploads **10th/12th marksheets, Aadhaar, PAN, bank proof, photos, every required document** from their own login → admin sees a per-employee onboarding checklist (documents, salary assignment, bank maker-checker, statutory IDs, offer letter) with owners and states → payroll assignment → **offer letter generated with computed salary, acceptance recorded**. Backend APIs exist (vault, self upload, letters, invites, readiness/overrides); build the screens and the workflow that chains them: `/employees/[id]/onboarding`, `/employees/[id]/letters`, `/self/onboarding`. **Verification seam stays a seam:** `IdentityVerifier` interface with `NoopVerifier` returning `NOT_VERIFIED`; the DB refuses `VERIFIED` without provider evidence; research the best licensed Aadhaar/PAN verification approach (UIDAI offline XML/OKYC, PAN NSDL/Protean, DigiLocker) and document the adapter plan — **do not link any API yet; leave the space**. **Acceptance is not a digital signature** — keep the e-sign provider seam (Aadhaar e-sign/DSC) documented and unlinked. Three gates never collapse: **Presence** (checklist) ≠ **Verification** (licensed provider) ≠ **Processing allowed** (presence OR audited override); three separate columns, three separate words.

**B2 — Attendance from Excel.** The client uploads attendance from Excel for now (biometric device integration later — model unknown). Attendance-only XLSX/CSV endpoint that **never creates an employee from a typo**, idempotent upsert, template download, column mapping, dry-run, row-level errors downloadable, coverage report (days in file vs days expected per employee, missing dates). Reuse `POST /v1/importers/xlsx` machinery; harden per `docs/ATTENDANCE-IMPORT.md`; UX per §6.4.

**B3 — Variable salary periods.** Companies differ: **20th→20th, 30th→30th, or calendar month**. Explicit period rows (`period_key`) are the source of truth; a per-tenant anchor only *generates* them; the payroll calendar, attendance lock, pre-flight, compliance calendar and UI month strip all honour the tenant's cycle. Statutory reconciliation per wage-month is phase two — design the seam now (`docs/ONBOARDING-DESIGN.md` §5). Prove a 20→20 cycle computes, locks, and pays correctly with mid-period join/exit and LOP.

**B4 — Tenant branding on both ends.** Company logo + name on the **admin end and the employee end**, on payslips and letters (logo field in the payslip model), and tenant context on the login page. Upload UX per §6.3 FileDropzone (PNG/JPEG ≤ 200 KB, SVG refused).

**B5 — Audited admin override.** When documents are incomplete, an admin may still allow salary/salary-slip processing: append-only `onboarding_overrides` row with reason + missing-document snapshot, maker-checker where money is affected, pre-flight `DOCUMENTS_INCOMPLETE` finding, and a **loud surface on the run** — an override is never silent.

**B6 — Payroll control room** (P0-3 + P-1/P-2/P-5): delivered by U1 per §6.4 — FY strip, checklist gate, truthful stepper, input cards with Include/Ignore in the manifest, supplementary runs linked and grouped under the month (delta view, consolidated statutory totals).

**B7 — Payslip release end to end** (P0-2 + P-4): Release tab on the run page — per-employee GENERATED/QUEUED/SENT/FAILED/HELD, Publish/Hold, retry, Publish selected/all, confirm dialog stating exactly how many deliveries cannot be unsent. Configure a real mail channel (SES/SMTP — §11.3) or prove the S3 delivery path against real S3; a misconfigured channel must refuse **before** recording success (503 naming the missing config; never a fake `SENT`). Employee sees the password-protected PDF in `/self`.

**B8 — Employee home as a product** (P0-2 + P-8 + P-6): delivered by U3 per §6.4/§6.5 on the `v1/self` surface only; admin declaration window (open/close, Approve/Reject with remarks, bulk consider, reminders); pre-flight `TDS_DECLARATION_PENDING` warning with names.

**B9 — Form 16 / Form 130 + fileable TDS path** (P0-5): generate from the TDS ledger with the employer digital-signature seam and ESS download; complete the 24Q→Form 138 return path (currently a data feed, not fileable — keep it labelled UNVERIFIED until FVU validation). Every Indian employer must issue Form 16 by 15 June; plan it now even if the pilot's first year is already covered by the incumbent.

**B10 — Manager + notifications** (P-9, P1-5): bulk approve grouped by type with one confirm; reject requires a reason dialog; money-affecting items visually distinct + second confirm. Templated email/in-app notifications for leave decisions, regularization, payroll-ready-for-approval, payslip released, document pending, declaration window; per-user preferences; the outbox drain already exists — feed it.

**B11 — Reports + accounting** (P1-2): `/reports` catalogue first (salary register, bank statement, PF/ESI/PT/LWF/24Q, TDS register, attendance/leave registers, headcount, CTC, variance, loans) with period/entity/department filters, saved views, CSV/XLSX streaming export; then a JV/Tally export from the locked run. Builder only over whitelisted columns, later. UI per §6.2 tables/charts rules.

**Gate B:** 200 synthetic employees complete the **entire** journey through the UI and worker with **no developer SQL**: invite → self sign-up → document upload → admin checklist/override → salary + bank maker-checker → Excel attendance → tenant-cycle period → preview → compute → variance classified → second-person approval → lock → release → employee downloads password-protected PDF on a phone-width viewport. Every rupee traceable; retry/resume exactly-once; unverified bank/statutory outputs still disabled for real money. **Gate U (§6.8) must also be green — the journey must be usable, not merely possible.**

## 8. Phase C — real data and statutory truth (the numbers gate)

- The client's **seven real workbooks** (201 payroll rows: 01-Core Final, 02-PR WB Nov, 03-UH, 04-Mee Mee, 05-PR JH, UH Delhi, UH sonipat) are already validated by `tests/real-data/harness.py` (`docs/REAL-DATA-VALIDATION.md`): 20 rules pass, 4 report violations. **Never copy the workbooks or any PII into the repo, prompts, fixtures, or reports** — the harness reads them from `REAL_DATA_DIR`; reports carry aggregates and row references only.
- Import the real data **through the product** (the harness is validation, not import) and run the **parallel-run workspace**: compare every employee/component/total, classify each difference DATA / RULE / BUG with a note, export the hashed signed reconciliation report.
- **SME decisions required before the first live run** (raise, never guess): the client's PF wage is **E_Basic+DA + E_Other** with a **₹25,000 ceiling (₹3,000 cap)** — the statutory default is ₹15,000; the client's ESIC base **adds Incentive** (3/201 rows disagree with the naive rule); the ESI wage-base statute-vs-portal reading; 2 rows with P_Days > M_Days; 4 rows missing employee codes; 10 UH-Delhi attendance-matrix count mismatches; P_Days vs attendance-matrix definition difference. Six states/UTs remain deliberately unencoded (Meghalaya, Sikkim, Manipur, Puducherry, Jharkhand, TN outside Greater Chennai; Kerala Shops & CE fund) — the engine must keep **failing loudly**, never guessing.
- Statutory/bank **file formats stay UNVERIFIED until the real portals/banks accept them** (`docs/compliance/FILE-FORMAT-VALIDATION.md`): ECR `#~#`, ESI `.xls` 6-column, 24Q fixed-width + FVU, per-bank bulk templates. Keep `bank_payment` and `statutory_filing` feature flags OFF until validated; the compliance calendar records challan amount due/paid/difference/reference/acknowledgement with overdue-first sorting (P-13).

**Gate C:** two consecutive real parallel cycles with **zero unexplained differences** and the client payroll owner's signature; every open `docs/ALGORITHMS.md` item decided by the SME; every format the pilot uses validated by its destination.

## 9. Phase D — production go-live for 200 (hard gates)

1. Deploy pipeline end to end: build → push (new immutable tags) → Terraform apply → migrations via the in-VPC db-tools task → `verify:all --e2e --deployed` → browser journeys **against the deployed instance** (including the UI gates of §6.8) → restore drill again. AWS auth via `aws login` (root console; the user signs in in the browser tab — never ask for keys in chat).
2. Close the four owner decisions (§11.1–11.4): alarm subscriber, a real pilot payroll run proving the PDF in production, mail channel, recovery window.
3. **Performance on the defined target environment:** read p95 < 300 ms; one-employee preview p95 < 2 s; error rate < 0.1% (unexpected 4xx are defects); full 200-employee persisted run < 30 s with deterministic hash; **300 simultaneous device/session activity with no lost/duplicate punch and no OOM** — record exact throughput/latency artifacts. One load scenario at a time; save artifacts; update `docs/performance/LOAD-TEST-REPORT.md` with commit/hardware/pool/data-volume/percentiles. Never extrapolate 50,000-employee capacity from a 300-row local test.
4. Chaos drills: worker kill/resume, duplicate HTTP retries, duplicate device pushes, stale jobs, DB timeouts, deployment during a payroll run, noisy neighbour — prove no duplicate salary/payslip/notification/disbursement side effect.
5. Security review + remediation (IDOR, cross-tenant, auth/session, imports, injection, rate limits, secrets, dependency/container scans, sensitive-data exposure); ALB access logs to S3; log retention decision; Multi-AZ trigger written (two clients or month-end overlap).
6. UAT with the client, statutory dry runs, bank validation, training, cutover/rollback plan, support rota rehearsed by someone who did not write the runbooks.

**Gate D:** all SLOs and security gates met on the deployed environment; client sign-off on parallel runs; restore/failure drills pass; second tenant onboarded in < 1 business day without engineering changes. **Do not declare go-live while bank formats, statutory formats, legal interpretations, or real-data reconciliation remain unverified.**

## 10. Phase E — scale only after the pilot proves the wedge

Onboarding templates + quotas/rate limits/fair scheduling/cursor pagination; partition punches/attendance only when ADR-017 triggers; rollups → read replica → ClickHouse only when measured; outbox → SQS → Kafka only on throughput triggers; DB-per-tenant only on contractual isolation. Then parity modules one validated slice at a time by paying-customer demand (expenses, lifecycle workflows, mobile PWA → native, biometric device family — eSSL/Mantra/ZKTeco confirmed with the client, penny-drop, payslip template gallery, WhatsApp approvals, AI copilot **over our own trace data only — never inventing calculations or statutory conclusions**, command palette, dark mode once tokens prove themselves). Reuse identity/tenancy/effective-dating/workflow/outbox/documents/reporting/audit primitives — and the one UI kit.

## 11. Human/external inputs — request clearly, track, never fabricate

| # | Item | Owner | Status |
|---|---|---|---|
| 1 | `alarm_email` in `infra/terraform/envs/prod.tfvars` (8 alarms fire into a void; deployed-check stays 39/40 until set) | product owner | open |
| 2 | A payroll run in the deployed pilot tenant (proves the PDF end to end in production) | product owner | open |
| 3 | SMTP/SES credentials — or accept the S3 delivery path | product owner | open |
| 4 | Recovery window: free-tier PITR is **1 day**, not 7 — upgrade the account or accept daily snapshots | product owner | open |
| 5 | SME/counsel sign-off on ~20 statutory rules incl. the client's ₹25k PF ceiling and ESI-with-Incentive conventions | client SME | open |
| 6 | Client employee master, salary structures, policies, opening YTD, 2–3 months incumbent payroll/payslips/challans | client | 7 workbooks received; rest open |
| 7 | Biometric device model/protocol/credentials + test device | client | open (Excel path works meanwhile) |
| 8 | Bank bulk templates + validation contact; EPFO/ESIC/state-PT/TDS portal templates + dry-run access | client/banks | open |
| 9 | Licensed Aadhaar/PAN verification provider choice; e-sign provider choice | product owner | seam only, by design |
| 10 | Domain (optional — CloudFront free hostname works; a custom domain needs ACM + one CNAME) | product owner | optional |

Never put real credentials or employee PII in source control, prompts, fixtures, screenshots, logs, or test reports. Synthetic data for all automated tests.

## 12. Verification matrix (lowest reliable level + critical E2E for every slice)

- **Engine:** determinism hashes; Σ lines = totals exactly; rounding boundaries; no float money; mid-month join/exit/revision; LOP/half-day/OT monotonicity; negative-net blocker; deduction caps; arrears paid once; F&F; loans; off-cycle; PF/EPS/EDLI/ESI/PT/LWF/TDS boundaries, ages, regimes, state coverage, unsupported-case loud failures; source-cited golden vectors; historical recomputation under original versions.
- **API/tenancy:** every endpoint — unauthenticated, forbidden role, insufficient scope, malformed input, idempotent retry, cross-tenant read/write/ID-guessing; OpenAPI contract tests; RLS + tenant-safe FK checks for every new table; self-approval refused; concurrent approvals/runs rejected; route-table test that no `v1/self` route declares an employee id.
- **Browser:** separate journeys per persona (HR, maker, checker, manager, employee, tenant/platform admin); no swallowed assertions (`.catch(() => {})`), no arbitrary sleeps, no stale servers, no presence-only checks; assert actual output values, persistence after reload, cross-tenant denial; responsive + keyboard passes on the highest-use screens; every route renders without the framework error screen.
- **UI (Gate U, §6.8):** axe 0 violations per route; overflow 0 at 360/390/768/1024/1280/1440; visual baselines diff-gated; Lighthouse + bundle budgets; one-kit/one-nav/one-period/one-vocabulary lint; state-honesty assertions (no success tone on empty, deltas only with baseline, stepper truthful, no raw enums/UUIDs in human surfaces).
- **Ops:** fresh-empty-DB migrate check; image smoke with the production contract (dev headers refused); Terraform fmt/validate; the four OSS gates (squawk, semgrep, gitleaks, fast-check) plus Stryker/Schemathesis where scheduled — remember the gates are the floor: directed adversarial testing found what all four missed.

## 13. Reporting contract

After every work cycle report only: (1) exact commit/branch + files changed; (2) user journeys completed; (3) commands run + exact pass/fail counts; (4) performance/reliability/UI-gate evidence where relevant; (5) remaining product/security/compliance/external blockers; (6) the next executable action. Maintain `FEATURE-MATRIX.md`, `CONTINUATION.md`, `DELIVERY-PLAN.md`, `VERIFICATION-LAST-RUN.md`, `docs/design/UI-SYSTEM.md`, runbooks, load report, reconciliation report. **Never say "feature-complete", "better than HROne/greytHR", "production-ready", or "scales to 50,000" unless the corresponding hard gate and measured evidence actually pass.**

## 14. Start now

1. `git status --short` + `git log -8 --oneline`; preserve the running block's uncommitted work (§2.3).
2. Finish the zombie reconciliation (0068 + worker tick + test), run the suite, heal the live run, commit.
3. Land **U0 foundations** (§6.2, §6.3 kit/layout rows, §6.5 shells) with the design-system doc; then launch lanes U1/U2/U3/R in parallel (§6.7) while the main agent closes the P0/P1 findings and the competitive P0 patterns (§5).
4. Merge lanes, run U4 gates, re-review the live app with screenshots, commit the evidence.
5. Proceed through Phase B in order (B1–B11), then C, D, E — continuously, without waiting for another prompt, switching lanes whenever one blocks on a human input.

The product's failure modes are "a wrong rupee", "a leak across tenants", and "an interface that hides the truth from the person responsible for it". Every decision above exists to make all three structurally impossible. Build accordingly.
