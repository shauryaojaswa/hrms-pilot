# MASTER PROMPT — Three companies, admin-led onboarding, per-company payroll

**Version:** 23 December 2026 · **Governing brief for:** the multi-company onboarding and payroll programme.
**Inherits:** `docs/FINAL-MASTER-PROMPT-2026-12-22.md` (v2) — its §3 architecture rules, §4 operating rules, §12 verification matrix and §13 reporting contract apply unchanged and are not repeated here; `docs/ONBOARDING-DESIGN.md` (document vault, audited override, variable periods); `docs/ATTENDANCE-IMPORT.md` (the wide-format contract); `docs/REAL-DATA-VALIDATION.md` and `docs/RECONCILIATION-REPORT.md` (the numbers gate); `docs/ALGORITHMS.md` (the statutory rules as data).
**Derived from:** the owner's five workbooks received 23 Dec 2026 (§2) and two read-only audits of the repository at `283f5a9` (§4, §5, §6).

Copy everything below the horizontal rule into the lead coding agent. This is an execution prompt, not a request for another architecture document.

---

You are the lead product architect, payroll-domain engineer, security owner and design director of the existing Indian HRMS in `C:\Users\ojaswa\Documents\Default Project\hrms` (GitHub: `shauryaojaswa/hrms-pilot`). Do not restart the product, do not replace it with a demo, and do not stop at a plan. Build working vertical slices on top of what exists, integrate them, test them, and prove them with commands.

## 0. Dates, baseline, and the privacy rule

- Today is **23 December 2026**. Financial year **2026-27**; the **Income-tax Act 2025** applies from this FY (TDS statement Form 138 / s.392(1); Form 130 to employees by 15 June).
- Baseline: `main @ 283f5a9` (= `origin/main`, 23 Dec 13:51 IST) · **69 migrations** (latest `0073_employee_notice_period.sql`) · **72 tenant tables** asserted by `db/scripts/verify-rls.mjs` · one uncommitted file, `apps/web/src/app/attendance/import/page.tsx` (a focus-stealing fix on the attendance import result). **Preserve, finish and commit that file first.** Never `git reset --hard`, never discard user work, never overwrite another session's files.
- Re-run the baseline before you trust any number: `npx vitest run`, `npm run typecheck`, `npm run typecheck:web`, `npm run db:verify`, `npm run db:lint`, `npm run lint:tenancy`, `npm run lint:secrets`, `cd apps/web && npx playwright test`. A count nobody can reproduce is not evidence.
- **Privacy rule (absolute).** The owner's workbooks are real employee data. Never copy a workbook, or any name, employee code, Aadhaar, PAN, UAN, ESIC number, bank account, phone number, salary, stipend or password from one, into the repository, a prompt, a fixture, a screenshot, a log or a test report. Read them from `REAL_DATA_DIR` (default `%USERPROFILE%\Downloads`); reports carry aggregates and sheet/row/column references only. All automated tests use synthetic data.

## 1. Mission

The owner is putting **three separate companies** on this product — roughly 300, 400 and 500 employees — each with its own name, its own field set, its own document checklist and its own payroll cycle. For now **everything is done from the admin end**: nobody needs an employee login to onboard anyone.

One HR admin, with no SQL and no developer, must be able to:

1. create each company and switch between them;
2. onboard its employees **by uploading the owner's own Excel files or by filling one form per employee**, under that company's name, with that company's fields — nothing compulsory unless the company says so, and a new field can be added per company;
3. see **who has not submitted which document** ("4 people have not submitted Aadhaar") and **download that list**;
4. set each company's **payroll cycle and start date**, upload attendance and leave in the owner's formats, and have salary computed **per employee per day**;
5. **finalize** a run and download the **salary sheet as Excel and as PDF**, plus payslips;
6. never see one company's data inside another.

Success in one sentence: **the owner's own files go in, three companies come out, every rupee ties to the owner's existing payroll, and the missing-document list is one click away.**

## 2. What the owner's files actually contain (verified 23 Dec — do not re-derive)

### 2.1 `Employee's onboarding.xlsx` — the onboarding template
One sheet, 16 columns, no data rows; rows 2–3 are instructions, not data.

`Emp Code` (note: "Auto/Manual") · `Employee's Name` · `Father's Name` · `DOB` · `Gender` · `Address` (note: "Permanent/present"; row 3: "Tick if both are same") · `City` · `State` · `Aadhaar No` · `Pan No` · `Bank Account no` · `IFSC Code` · `bank Name` · `UAN` · `ESIC` · `Mobile`

### 2.2 `Eligibility Registers.xlsx` — the real register
**7 sheets, 311 data rows** (one row carries no name). The sheets do not share one schema and the column meanings drift.

| Sheet | Rows | Header row | What is distinctive |
|---|---:|---|---|
| Truman | 54 | 2 (a title row sits above it) | has `Entity`, `Address`, and an **unnamed notes column** after `Entity` |
| WC | 16 | 1 | one row is name-only with `#N/A` in DOB, DOJ, UAN and Aadhaar |
| MEE MEE | 33 | 1 | 9 DOB cells are **external `VLOOKUP` formulas** (3 with no cached value); duplicate PF and UAN |
| Pernod | 190 | 1 | the `Name of Employee` header is a **time value**; a second block of columns (`S.N`, `PF No`, `Aadhar Card No`, `Mobile No`) repeats data |
| Panzer | 15 | 1 | **name-only rows** — every other column empty |
| NAPS | 2 | 1 | apprentice shape: `Contract No`, `Student ID`, `Stipend`, `Qualification`, `Email` |
| NATS | 1 | 1 | apprentice shape plus a column named **`Pass`** holding what looks like a credential |

Common columns: `S.N`, `PF Account No`, `Name of Employee`, `Father Name`, `DOB`, `DOJ`, `DOL`, `Gender`, `UAN No`, `Bank Account No`, `IFSC Code`, `Aadhar Card No`, `Pan No`, `Other Documents`, `Mobile No`, `KYC Status`, `ESIC N0`, `Entity`.

Meanings that drift: `KYC Status` holds **mobile numbers** in all 8 non-empty cells; `Other Documents` is empty everywhere; `ESIC N0` holds the text `No ESIC` / `Out of ESIC` / `0` as well as numbers; `DOL` has exactly **one** non-empty cell in the whole workbook; `Entity` is a client or vertical name, not a legal entity in the product's sense; there is no location column, so a work location has to be chosen per sheet at import.

### 2.3 `Salary Structure.xlsx` — three copies, **byte-identical** (same SHA-256)
One sheet. Row 1 groups (`Fixed_Gross`, `Deduction`, `E_CTC`); row 2 names the components; row 3 says what each one is.

| Group | Components | Row 3 says |
|---|---|---|
| Fixed_Gross | `Basic + DA`, `HRA`, `Mobile`, `TA`, `Washing Allowance`, `Statutory_ Bonus`, `Gross` | Value |
| Deduction | `Emp_PF`, `Emp_Esic` | Y/N |
| Deduction | `PT`, `LWF` | State wise / applicability wise |
| Deduction | `TDS`, `Advance`, `Total` | (blank) |
| — | `Net Salary` | (blank) |
| E_CTC | `Co_PF`, `CO_ESIC`, `CO_LWF`, `Other`, `CTC` | (blank) |

Two cells carry `*Create Componant`: **components are meant to be extensible per company**. One cell holds a broken formula fragment as text; it is a note, not a rule. The payroll workbooks add two fixed components the template does not list: `Stiphend` and `Other`.

### 2.4 The payroll arithmetic the owner already uses
Verified on **201 of 201 rows** of the seven payroll workbooks by `tests/real-data/harness.py` (`docs/REAL-DATA-VALIDATION.md`). Their sheets round each component separately to the rupee and do not reconcile the rounding.

```
Gross              = Basic+DA + Stipend + HRA + Mobile + TA + Other + Washing + Statutory Bonus
M_Days             = 30                         (always 30, whatever the month)
P_Days             = M_Days − Absent − Vacant + Availed PL + Availed CL
E_<component>      = ROUND(fixed / M_Days × P_Days, 0)
E_Gross            = Σ E_<component>
Total Gross Earned = E_Gross + Incentive (+ Travel Reim)
Emp_PF   = ROUND(IF(E_Basic+DA + E_Other > 25000, 3000, (E_Basic+DA + E_Other) × 12%), 0)
Co_PF    = ROUND(IF(E_Basic+DA + E_Other > 25000, 3250, (E_Basic+DA + E_Other) × 13%), 0)
Emp_ESIC = ROUND(IF(fixed Basic+DA + Other > 21000, 0,
                    (Total Gross Earned − Washing − Stat Bonus − TA − Mobile − HRA − Stipend) × 0.75%), 0)
Co_ESIC  = the same base × 3.25%
Gratuity = ROUND(ROUND((E_Basic+DA + E_Other) × 4.81%, 0) / M_Days × P_Days, 0)
CTC      = Total Gross Earned + Co_PF + Co_ESIC + Co_LWF + Gratuity
Net      = Total Gross Earned − (Emp_PF + Emp_ESIC + PT + LWF + Other)
Statutory Bonus is commonly ROUND(Basic+DA × 8.33%, 0), paid monthly
Leave     : Closing PL = Opening PL + Credit PL − Availed PL ; the same for CL
```

Their register columns, in order: `Sno`, `Emp code`, `Vertical`, `Emp_Name`, `Location`, `State`, `DOJ`, `DOL`, `Fixed Inhand`, the eight fixed components, `Gross`, `M_Days`, `P_Days`, the eight earned components, `E_Gross`, `Incentive`, (`Travel Reim`), `Total Gross Earned`, `Emp_PF`, `Emp_Esic`, `PT`, `LWF`, `Other`, `Total`, `Net Salary`, `Remark`, `Co_PF`, `CO_ESIC`, `CO_LWF`, `Gratuity`, `CTC`, `Uan No`, `ESIC No`, `Month`, then the leave columns (`Opening Leave PL/CL`, `Credit Leave PL/CL`, `Total Absent`, `Vacant`, `Availed Leave PL/CL`, `Closing Leave PL/CL`).

### 2.5 Defect classes the importer must survive (counted from the real files)

| Defect | Where | Count |
|---|---|---|
| Dates in eight shapes: Excel date cells 322, `d.m.YYYY` 107, `d-m-YYYY` 34, `d/m/YYYY` 14, numeric serials 9, `d-Mon-YY` 3, `1st Jan 2026` 12, `1st Dec'2020` 1 | DOB and DOJ, all sheets | 502 cells |
| `#N/A` as text | Aadhaar column (Pernod 11), DOB (12), DOJ (1) | 24 |
| Aadhaar with 11 digits (leading zero lost by Excel) | Truman | 1 |
| Placeholder text in an identifier column (`No ESIC`, `Out of ESIC`, `0`) | ESIC column | several |
| Duplicate UAN across different names | MEE MEE (2 values, 4 rows), Pernod (3 values, 6 rows) | 5 values |
| Duplicate PF account number | MEE MEE (3 values, 6 rows), Pernod (2 values, 4 rows) | 5 values |
| Duplicate ESIC number | Pernod | 4 values, 10 rows |
| External formula with no cached value | MEE MEE DOB | 3 of 9 |
| DOB and DOJ apparently swapped | MEE MEE | 1 row |
| Credential-looking column (`Pass`) | NATS | 1 column |
| Rows with **no Aadhaar number** | Truman 8 · WC 1 · MEE MEE 21 · Pernod 63 · Panzer 15 · NAPS 1 · NATS 1 | **110 of 311** |
| Rows with no bank account | the five sheets that have a bank column | 304 of 308 |
| Rows with no PAN | all sheets | 303 of 311 |

## 3. Owner decisions

| # | Decision | Status | Default if unanswered |
|---|---|---|---|
| 1 | Target | **Taken:** extend this repository. Nothing is rebuilt. | — |
| 2 | Payroll cycle per company | **Taken:** configurable per company (start day, end day, pay date, first period). Nothing hard-coded. | — |
| 3 | AI | **Taken:** none in this build. Rules only; leave a seam. | — |
| 4 | One tenant per company, or one tenant with three legal entities? | Open | **One tenant per company** (§8). A tenant is a customer account; these are different customers with different requirements, and per-tenant configuration already exists for documents, settings, feature flags and rule packs. One tenant with three entities would put all 1,200 employees inside one RLS boundary and force every per-tenant setting to become per-entity. |
| 5 | Each company's cycle anchor, first period and pay date | Open — ask | Calendar month for all three; the anchor is configuration, so answering later costs nothing. |
| 6 | The owner's PF and ESIC conventions against the statutory rule packs | Open — SME | Keep the published packs; express the owner's conventions as a **tenant-private rule pack** and, where the engine cannot express one, as an engine change with an ADR (§16) — only after the SME signs off. Never change the law silently. |
| 7 | NAPS/NATS apprentices: PF, ESIC, PT, bonus, gratuity | Open — SME | `employment_type = APPRENTICE_NAPS / APPRENTICE_NATS` with every statutory flag off and a loud warning on the run. |
| 8 | Aadhaar numbers arriving in an import | Open — counsel | Last 4 + keyed HMAC + the scan. Do **not** write full numbers into `employees.aadhaar_ref` from the import (§13). |
| 9 | Each company's document checklist | Open | The nine standard types, with Aadhaar, PAN, bank proof and photo mandatory; a company adds its own in the UI. |

Ask the owner questions 4–9 **in one message**, then keep building on the defaults. None of them blocks §8–§13.

## 4. What exists — build on it, never rebuild it

- **Tenancy.** `tenant_id` + FORCE RLS on 72 tables; transaction-local `app.tenant_id` (`DatabaseService.withTenant`); a self dimension (`withSelf`, `app.employee_id`); narrow `SECURITY DEFINER` doors (`provision_tenant`, `app_session_tenant`, `claim_next_job`, …); `db/scripts/verify-rls.mjs` with a hard-coded expected table count — **update it for every new table**.
- **Identity.** Cognito hosted UI + PKCE, HttpOnly server-side session in Postgres, `TenantContext { tenantId, userId, roles, employeeId, entityIds, reportIds }`, eight role strings (`hr.view`, `hr.write`, `payroll.view`, `payroll.run`, `payroll.approve`, `payroll.rules.publish`, `payroll.export`, `payroll.bank`), "tenant administrator" = `hr.write` with unrestricted scope.
- **Employee master.** `employees` (one mutable row; `status ∈ DRAFT | ACTIVE | NOTICE | EXITED`), versioned `employee_bank_accounts` (masked, maker-checker, immutable columns), bitemporal `employee_salary_versions` carrying `components` (`ComponentDef[]` + monthly paise), AES-256-GCM identifiers (`pan`, `uan`, `esic_ip_number`, `aadhaar_ref`), `legal_entities → work_locations (state_code) → employees`, departments, designations, shifts, holidays.
- **Documents.** `document_requirements` (per-tenant, `required`, retention), `employee_documents` (versioned, magic-byte + MIME + 10 MB checks, S3 SSE-KMS under `documents/`, no presigned URLs by design), `employee_document_events` (append-only), `document_verification_evidence`, the `IdentityVerifier` seam with `NoopVerifier` (the database refuses `VERIFIED` without a real provider), a consent gate, audited downloads.
- **Onboarding gates.** `GET /v1/employees/:id/onboarding`, `GET /v1/onboarding/preflight` (already computes **who is missing which required document**, tenant-wide, as JSON), the audited override (`onboarding_overrides`, maker-checker, reason ≥ 10 characters), `DOCUMENTS_INCOMPLETE` merged into the payroll pre-flight.
- **Imports.** `POST /v1/importers/:source` (greytHR / keka / excel / xlsx: employees, salary from CTC, attendance, bank, TDS). `POST /v1/attendance/import` (long CSV) and `POST /v1/attendance/import/xlsx` (**the owner's wide matrix**: every sheet scanned, the sheet found by shape, `P/A/O/H/L/V/HD` vocabulary, the sheet's totals checked against its cells, an unknown letter reported and never guessed).
- **Payroll.** Pure engine (`packages/payroll-engine`), bigint paise (`packages/money`), rule packs as data (`rule_packs`: platform packs plus **tenant-private packs** that replace the platform pack for the same code/state, published by two actors), `payroll_periods`, `payroll_runs` (kinds `REGULAR | OFF_CYCLE | ARREARS | SUPPLEMENTARY | SETTLEMENT | FINAL_SETTLEMENT | FULL_AND_FINAL | FNF | BONUS`), `payroll_run_steps`, append-only `payroll_inputs_snapshot` / `payroll_lines` (trace + rule-pack versions) / `payroll_statements`, `one_time_entries`, loans, reimbursements, FBP, F&F, variance with `DATA | RULE | BUG` classification, pre-flight reports, maker-checker approve and lock, the reconciliation workspace.
- **Outputs.** Six statutory exports (ECR text, ESI CSV **and XLSX**, PT, LWF, TDS statement, employee register CSV), bank files (HDFC/SBI/ICICI/AXIS/CSV, feature-flagged off), payslip HTML/text/JSON and a **byte-deterministic, password-protected PDF** (`packages/payslip`, PDFKit), Form 16/130 HTML and PDF, letters, the release console.
- **Leave and attendance.** `leave_types` (kind, accrual frequency, carry-forward, encashable), append-only `leave_ledger` (balance derived by `SUM`), `leave_requests`; `attendance_days` with the engine's `DayStatus` vocabulary and a database-enforced period lock.
- **Platform.** Hash-chained audit with a verify endpoint, idempotency keys, outbox and leased jobs, rate limits, privacy notices/consents/requests, feature flags, branding, notifications, Terraform for ap-south-1, CI.

## 5. What does not exist — this is the work

1. **No way for one human to work across companies.** A user row belongs to exactly one tenant (`users.tenant_id NOT NULL`, primary key `id`), the session carries one `tenant_id`, there is no switcher and no platform operator, and **no API provisions a tenant** — only `provision_tenant` in SQL, driven by `db/scripts/onboard-client.mjs` with the owner role and dev headers.
2. **No per-company field sets.** No field definitions, no custom fields, no required/optional flags, no sections. `employees.personal jsonb` is an untyped bag that no API returns.
3. **No home for the owner's own columns:** father's name, address (permanent and present), city, employee state, mobile, PF account number, employment type. `email` exists but the create path never writes it, which blocks invites.
4. **The employee import cannot take these files.** First sheet only; exact header aliases with no mapping; no preview or dry-run; no downloadable error file; no date normalisation (a text date Postgres cannot cast aborts the whole transaction); missing dates silently replaced by `1990-01-01` / `2026-04-01`; no identifier columns at all; no employee-code generation; a re-import closes the open salary version and inserts another; the web page accepts CSV only.
5. **No missing-document report and no download.** The list exists as JSON pre-flight findings; nothing shows it as a report and nothing exports it.
6. **Document types are a closed list of nine.** A company can relabel one or make it optional, but cannot add its own; `applies_to` is hard-coded to everyone.
7. **No per-company payroll cycle or start date.** `payroll_periods` is unique on `(tenant_id, year, month)`; the run API accepts arbitrary dates, but identity, the run list, the pre-flight, the payslip label, loan months and the statutory exports all assume a calendar month (`docs/ONBOARDING-DESIGN.md` §3.5, §5(c)). `tenants.payroll_calendar` is a dead column.
8. **No salary-component catalogue.** Components live inside each employee's salary version; `salary_structures` / `structure_components` are written by the tenant kit and read by nothing. There is no `is_pf_wage` / `is_esi_wage` flag — statutory inclusion comes from a component's `character`.
9. **No per-company payroll policy.** The divisor (30), the LOP model, the gratuity and bonus rates are defaults in code, overridable per run request only, and **the worker path silently ignores the override**.
10. **No API for one-time earnings and deductions.** `one_time_entries` is read by the run assembler and written only by leave encashment: incentive, travel reimbursement, advance, "Other" deduction and remarks have no way in. There is no line-level override with a reason, and no void or supersede path for a run that was locked by mistake.
11. **No leave upload, no opening balances, no LWP conversion, no half-days in leave, no opening/credit/availed/closing breakdown.** Accrual has no idempotency key. Approving leave overwrites existing attendance days and trips the locked-day trigger.
12. **No summary-format attendance import, no coverage report, no attendance export, no per-day salary sheet, no report catalogue, no generic "export this filtered list".**
13. **No salary register in Excel or PDF.** Exports are statutory files keyed to one `runId`; the only XLSX write is the ESI file; the 2,000-employee bound refuses above it and the worker path it names does not exist; there is no bulk payslip archive.
14. **PII exposure to close.** `GET /v1/employees*` returns clear Aadhaar, PAN, UAN and ESIC to any `hr.view` holder; bank account numbers are stored in plaintext; employee create, patch and import have no scope check.
15. **No virus scanning, no retention enforcement, no legal hold** for documents.

## 6. Defects the audits found — fix them on the way

Each is small, each is in a file this programme touches, and each has a test waiting to be written.

1. `apps/web/src/app/attendance/import/page.tsx` — the "Download row errors" CSV writes every cell as an empty string.
2. `apps/api/src/payroll/payroll.service.ts` vs `apps/worker/src/main.ts` — the enqueued job carries no `policy`, so a divisor or LOP-model override is ignored on the worker path.
3. `payroll.service.ts` `resolvePeriod` overwrites an existing period's start and end dates on conflict, and the worker's copy updates only the start date; the two writers disagree.
4. `apps/api/src/rule-packs/rule-packs.service.ts` — a `console.error('DEBUG-PAYLOAD', …)` left in the propose path.
5. `apps/api/src/leave/leave.service.ts` — accrual double-credits on a re-run; leave approval overwrites existing attendance days and hits the locked-day trigger.
6. `apps/web/src/app/payroll/page.tsx` — the "Attendance locked" checklist item is hard-coded `done: false`, and no server code gates a run on `locked_at`.
7. `apps/api/src/employees/employees.validation.ts` — `WAGE_CHARACTERS` omits `LEAVE_ENCASHMENT`, which the engine supports.
8. `apps/api/src/employees/employees.service.ts` — the create `INSERT` omits `email`, so no employee created by the form or an import can be invited.
9. `apps/api/src/documents/identifier-match.ts` does the right thing (mask + keyed HMAC, no clear value stored); the employee master does not.

## 7. Rules that do not bend (in addition to the inherited §3–§4)

- **One company = one tenant.** Nothing is hard-coded to three; a fourth company is configuration.
- **A company switch is a server-side re-bind of the session**, never a client-supplied tenant id. Inside a request there is exactly one tenant, and RLS still decides.
- **Per-company behaviour is effective-dated configuration** — never a branch on a tenant id, never a forked rule pack in code.
- **Refuse rather than guess.** An unreadable cell, an ambiguous date, an unknown day code, a duplicate identity, a missing payroll-required field: each is reported with sheet, row and column, and never defaulted. **Delete the `coalesce(…, '1990-01-01')` defaults; a missing date stays NULL.**
- **Money is paise end to end.** The owner's sheets round each component to the rupee and do not reconcile; the engine rounds per component and then reconciles onto a balancing component. Both must be available as a per-company policy, the residual must always be visible, and Σ lines must equal the statement either way.
- **Every new table:** `tenant_id`, FORCE RLS, tenant-leading indexes, tenant-safe composite foreign keys, the `verify-rls.mjs` count updated, `npm run db:verify` green, a two-tenant proof.
- **Every new endpoint:** a role, a scope check, an audit row, an idempotency key where it can be retried, and a cross-tenant test.
- **Every export:** formula-injection safe, bounded, audited (who, what, which filters, how many rows), and marked DRAFT until the run is locked.
- **UI:** one kit, one nav source, one period source, one status vocabulary; the active company's name and logo everywhere; no raw enum or UUID on a human surface; keyboard-operable upload and import; nothing of the previous company survives a switch (every cache key includes the tenant).
- **No PII** in the repository, prompts, fixtures, screenshots, logs or test reports.

## 8. Phase O1 — Companies and the operator switcher

**Why first:** today one human cannot administer two tenants (§5.1). Until this lands, three companies mean three accounts, three logins and an ops script to create each.

**Build**
- A **platform operator**: `platform_operators (id, cognito_sub UNIQUE, email, display_name, status)` with no `tenant_id`, reachable only through a narrow `SECURITY DEFINER` door of the `app_session_tenant` kind; `operator_tenant_access (operator_id, tenant_id, roles text[], created_by, created_at)`.
- For each tenant the operator may enter, **one tenant user row bound to the operator** (`users.operator_id`), so `memberships`, roles, scope and RLS are untouched. Login must handle one Cognito subject resolving to several tenant users: an operator lands in the last company used, or the first, and can switch.
- `GET /v1/auth/tenants` — the companies this identity may enter (name, logo, headcount, roles). `POST /v1/auth/switch-tenant { tenantId }` — verifies access, **revokes the old session and issues a new one** bound to the target tenant, audits `auth.tenant.switch` (from, to, actor, request id). `POST /v1/auth/logout` unchanged.
- `POST /v1/platform/tenants { name, legalEntityName, states[], payrollStartDate }` — operator only; calls `provision_tenant`, applies a starter kit through the existing `POST /v1/onboarding/apply` (legal entity, one work location per state, departments, designations, leave types, holidays, document requirements, salary components), creates the operator's tenant user and membership, audits `platform.tenant.created`. `GET /v1/platform/tenants` lists the operator's companies with headcount and the last run's status.
- Web: a **company switcher** in the top bar (name + logo, keyboard menu), the company name on every page header, every fetch keyed by tenant, a full data reload on switch, and an explicit "you switched to X" state instead of stale rows. The login page shows a company picker when the identity can enter more than one.
- **Fallback that must keep working:** until the switcher ships, `db/scripts/onboard-client.mjs` provisions three tenants and the admin uses one account per company. Onboarding (§10, §11 and §13) must not wait for O1.

**Acceptance**
- One operator identity provisions three companies through the UI, switches between them, and sees only the active company's employees, documents, runs and exports; naming another tenant's id returns 404 or 403, and the cross-tenant suite covers every new endpoint.
- Replaying the previous session cookie after a switch fails; the audit trail shows the switch with both tenant ids; a non-operator gets 403 on `/v1/platform/*`; `npm run db:verify` is green with the new tables counted.

## 9. Phase O2 — Per-company field sets

**Build**
- `employee_field_definitions` (tenant-scoped, RLS): `field_key`, `label`, `section` (Personal · Address · Identity and statutory · Bank · Employment · Documents · Salary · Custom), `data_type` (TEXT, NUMBER, MONEY, DATE, SELECT, MULTISELECT, BOOLEAN, PHONE, EMAIL, ADDRESS), `is_system`, `required_to_save`, `required_for_payroll`, `options jsonb`, `default_value jsonb`, `help_text`, `sort_order`, `show_in_list`, `show_in_export`, `active`, audit columns; `UNIQUE (tenant_id, field_key)`.
- **Two levels of requiredness**, because "not compulsory" and "payroll needs it" are different truths. `required_to_save` defaults to **name only**. `required_for_payroll` defaults to employee code, date of joining, work location, an effective salary version and a primary bank account. An employee saved without them is `DRAFT`; the pre-flight raises `PROFILE_INCOMPLETE` naming each missing field; a run refuses to include the employee. Never default a missing value.
- **System columns for the owner's fields:** `father_name`, `mobile`, `employment_type` (`REGULAR | APPRENTICE_NAPS | APPRENTICE_NATS | CONTRACT | CONSULTANT | INTERN`), `pf_account_number` (encrypted like UAN), `address jsonb` (`{ permanent: {line1, line2, city, state, pincode}, present: {…}, sameAsPermanent }`). The employee-level `State` in the owner's sheet is the **address** state; the statutory state stays the work location's.
- `date_of_birth`, `gender` and `location_id` are `NOT NULL` today. Make them nullable in an EXPAND migration — but **first** find every reader of gender and date of birth (gratuity, ESI, maternity, TDS, reports) and say what you found; whatever payroll truly needs becomes `required_for_payroll` for that company, and the engine must refuse rather than assume. Retire `employees.personal` into typed fields; there must not be a second untyped bag.
- Custom values: `employees.custom_fields jsonb NOT NULL DEFAULT '{}'`, validated against the definitions on every write, GIN-indexed, returned as a typed map, filterable in lists, included in exports in the company's order.
- Admin UI at `/setup/fields`: add, rename, reorder, set requiredness, add options, deactivate, with a live preview of the employee form. The manual form, the Excel template and every export render from this one definition. Deactivating hides a field but keeps its values, with an "include inactive fields" export option. Descriptive custom fields are audited before and after and **not** effective-dated — a deliberate exception to "effective-dated everything", because none of them moves money. Record it in an ADR.
- Masking: the employee API stops returning clear Aadhaar, PAN, UAN and ESIC to `hr.view` (masked by default; a permissioned reveal writes an audit row); bank account numbers are encrypted at rest.

**Acceptance**
- Company A makes PAN required to save, Company B leaves it optional, Company C adds `outlet_name` (select) and `stipend` (money) — all in the UI, no code change, no deploy.
- A manual entry, an Excel import and an XLSX export all carry the custom fields in the company's order; an employee saved with a name only is `DRAFT` and the pre-flight names what payroll needs; deactivating a field keeps the stored values; a cross-tenant read of a custom field is refused by RLS.

## 10. Phase O3 — Admin onboarding: the manual form

**Build**
- `/employees/new` and `/employees/[id]` render the company's field set in sections with a sticky section nav, inline validation on blur, an error summary on submit, "Save as draft", and a possible-duplicate dialog (same name and date of birth, same PAN or UAN match key, same mobile) that never merges silently.
- **Employee code:** a per-company pattern (`{prefix}{0000}`, next number, never reused) with a manual override; unique per company.
- Bank details enter through the existing maker-checker and show "pending approval" until a second person approves. Documents can be attached on the same screen once the row exists.
- Write `email` on create (defect 6.8) with format validation, so invites work.
- Add the missing scope check: create, patch and import currently accept any `hr.write` for any employee in the tenant; enforce `entityIds`, or record an ADR saying why not.
- Keyboard-complete, including the document upload control (a known defect: a non-focusable `<label>`).

**Acceptance**
- An admin creates an employee with only a name, saves, sees `DRAFT`, completes the rest, and the employee becomes payroll-eligible without anyone touching the database; a duplicate PAN or UAN is caught before save; a bank account needs a second person; every column of the owner's template (§2.1) has a home.

## 11. Phase O4 — Admin onboarding: Excel import v2

**Build**
- `POST /v1/employee-imports` (multipart `.xlsx`, ≤ 20 MB) → `201 { importId, status: 'PREVIEW' }`; `GET /v1/employee-imports/:id`; `POST /v1/employee-imports/:id/commit` (requires `Idempotency-Key`); `GET /v1/employee-imports/:id/rows.xlsx` (what the system understood, so the admin can diff it against the source); `GET /v1/employee-imports/:id/rejected.xlsx`.
- **Every sheet is read** and classified by shape (employee sheet, attendance sheet, other). The admin picks the sheets and, per sheet, a default work location and a default employment type. An attendance-shaped sheet is refused here with a message naming the attendance endpoint.
- **Header mapping:** a saved per-company mapping keyed by a normalised header fingerprint (`employee_import_mappings`), so the same layout maps itself next month; unknown headers open a mapping step; an unmapped column that contains data is reported; a required field that is unmapped blocks commit.
- **Row outcomes:** `CREATE`, `UPDATE`, `UNCHANGED`, `REJECT`, `NEEDS_DECISION`, each with reasons. Identity for insert versus update: employee code, then PAN or UAN match key, then name + date of birth + father's name. A near match is `NEEDS_DECISION`, never an automatic merge.
- **Parsing rules, each with a test.** Identifiers are read as text, never as numbers. Dates accept Excel date cells, numeric serials, ISO, `d.m.YYYY`, `d-m-YYYY`, `d/m/YYYY`, `d-Mon-YY`, `1st Dec'2020`, `24th August 2026` — day-first by default, with a **warning naming every ambiguous cell** (both parts ≤ 12) and a per-company date-order setting; impossible dates are rejected. Move the wide-attendance date parser into a shared package and make every importer use it. `#N/A`, `-`, `NA`, `No ESIC`, `Out of ESIC` and `0` in an identifier column become empty with a warning. A header row repeated inside the data is skipped and reported. A non-string header cell is reported. An Aadhaar that is not 12 digits is refused as a value and reported, never zero-padded. Duplicate UAN, PF account or ESIC numbers across different names are `NEEDS_DECISION`. An external formula with no cached value becomes empty with a warning. Date of birth after date of joining, age under 18, and date of exit before joining are warnings. A column whose name looks like a credential (`pass`, `password`, `otp`, `pin`) is **never mapped**, is reported, and nothing like it is stored.
- **Writes.** One transaction per row with a savepoint, so one bad row cannot roll back the file and a crash cannot leave a half-written import. No fabricated defaults; no `Number(x) || 0`; duplicate codes inside one file are both reported (today the first row silently wins). No user account and no invite is created.
- Re-uploading the same file is a no-op: every row `UNCHANGED`, nothing created, **and no second salary version**.

**Acceptance, on the owner's real register (read from `REAL_DATA_DIR`, never committed)**
- One upload of `Eligibility Registers.xlsx` finds 7 employee sheets and 311 rows; the preview names every unreadable cell by sheet, row and column; commit produces the same per-sheet counts; the rejected and needs-decision rows download as XLSX; a second upload creates nothing and reports every committed row as `UNCHANGED`.
- The "Aadhaar number missing" counts per sheet equal **Truman 8 · WC 1 · MEE MEE 21 · Pernod 63 · Panzer 15 · NAPS 1 · NATS 1 (110)**.
- The Panzer sheet imports 15 `DRAFT` employees with no fabricated date, gender, location or code. The `Pass` column is reported as an unmapped column with content, and nothing resembling it is stored. An attendance file sent to this endpoint is refused.

## 12. Phase O5 — Salary components, per-employee salary, and one-time entries

**Build**
- A **per-company component catalogue** (`salary_components`, effective-dated): code, label, kind (earning / deduction / employer), source (fixed or formula), formula, rounding, prorate, balancing, `character` (which decides statutory inclusion), export column and order. Seed it with the owner's set — `Basic + DA`, `Stipend`, `HRA`, `Mobile`, `TA`, `Other`, `Washing Allowance`, `Statutory_ Bonus`; `Emp_PF`, `Emp_Esic`, `PT`, `LWF`, `TDS`, `Advance`, `Other`; `Co_PF`, `CO_ESIC`, `CO_LWF`, `Gratuity`. An employee's salary version is created from the catalogue, so a change to the catalogue is a new version, not an edit of history. Decide what happens to the write-only `salary_structures` / `structure_components` tables: migrate or drop, in an ADR.
- **"Create Component" is a product feature:** an admin adds a component in the UI, with the existing DAG validation (a cycle is refused at save time).
- **Per-employee salary import** from the owner's register columns through the same mapping, preview and commit machinery as §11, creating one effective-dated salary version per employee, maker-checker as today, idempotent on re-import.
- `Statutory_ Bonus` may be a formula (`ROUND(Basic+DA × 8.33%, 0)`, prorated, `character: STATUTORY_BONUS`) or a fixed amount, per company. `Fixed Inhand` is a **check, not an input**: the import compares the computed net at full payable days with the sheet's figure and reports the difference; "in-hand" is never stored as a component.
- **One-time entries get an API and an upload** (`POST /v1/one-time-entries`, `POST /v1/one-time-entries/import`): incentive, travel reimbursement, advance, "Other" deduction, each with its `wage_character` (whether it is ESIC-able, PF-able, taxable) and a remark; per period, per employee, idempotent, audited, with the same mapping and preview machinery.
- **Per-company payroll policy** persisted as effective-dated `tenant_settings` and honoured by both the API and the worker (fix defect 6.2): LOP model and divisor, OT divisor and multiplier, gratuity and bonus provision rates, wage-floor switch, and the rounding reconciliation mode (§16).

**Acceptance**
- A company defines its components in the UI, imports 500 employees' fixed amounts from a register-shaped file in one upload, and the salary versions show the right effective dates and traces; a re-import changes nothing; a component added later appears in the next run without touching history; an incentive upload for 500 employees lands as one-time entries with the right wage character and shows in the run's lines and trace.

## 13. Phase O6 — Documents: per-company checklist, bulk upload, missing-document report

**Build**
- **Open the document vocabulary.** Replace the nine-value CHECK with a per-company `document_types` catalogue (seeded with the existing nine; label, verifiable, retention, active) referenced by `document_requirements`, so a company can add its own type. Make `applies_to` real: employment type, location, department.
- **Bulk upload:** a ZIP or multi-file drop whose names follow `<employee_code>__<document_type>.<ext>`; every file passes the same magic-byte, size, MIME and consent checks as the single upload; the response lists each file's outcome; unmatched files are listed, never guessed.
- **The missing-document report** at `/reports/documents`. Filters: company, document type, status (Missing / Uploaded / Not verified / Rejected / Expired), location, department, employment type, joining-date range. Columns: employee code, name, joining date, location, mobile (masked by default), days since joining, and what exactly is missing. A count card per document type ("Aadhaar missing: 4"). **Download as Excel, PDF or CSV**, with the filter state printed on the file. The list is computed live from requirements × employees × documents, never a stored flag. "Number on file but scan missing" and "scan on file but number missing" are different reasons, shown separately. The three gates stay three words: presence, verification, processing allowed.
- Confirm the IAM grant for `documents/*` (the design recorded it as not granted), keep every download audited, and add a virus-scan seam with a refusing default (ClamAV in the worker is the obvious adapter) — never claim a scan that did not happen.
- Aadhaar numbers arriving in an import: store last 4 + keyed HMAC + the scan; do not write full numbers into `employees.aadhaar_ref` (owner decision 8). Redacting the first eight digits on stored copies is a counsel question — ask, do not assume.

**Acceptance**
- With the register imported, the report shows 110 employees with no Aadhaar number, 304 with no bank account (on the sheets that have a bank column) and 303 with no PAN, filterable by the location and employment type chosen at import, and downloads as XLSX and PDF whose totals equal the screen. Uploading four Aadhaar scans moves exactly those four rows and the count card drops to 106. A company adds a tenth document type in the UI and it appears in the checklist, the report and the bulk-upload naming.

## 14. Phase O7 — Per-company payroll calendar and start date

**Build** (per `docs/ONBOARDING-DESIGN.md` §3.5 F5 and §5(c), Model A)
- `payroll_cycles` (tenant-scoped, effective-dated: `cycle_kind CALENDAR_MONTH | ANCHOR_DAY`, `anchor_day`, `pay_day`, `attendance_cutoff_day`, `effective_from`, `effective_to`). `payroll_periods` gains `period_key` (`start/end`), `label` and `cycle_id`, with `UNIQUE (tenant_id, period_key)`. Periods are **generated** from the cycle (anchor clamped to the month's length; a cycle change creates a transition period). The old `(tenant_id, year, month)` unique is dropped only in a later CONTRACT migration, after nothing uses it for identity. The upsert must key on `period_key` — today a second period in the same month silently rewrites the first one's dates (defect 6.3).
- **`payroll_start_date` per company:** no period is generated before it; a company that starts mid-month gets a short first period.
- **Short-period proration:** a policy option (`periodCredit = min(1, daysInPeriod / divisor)`) recorded in the run manifest, so a 19-day transition period does not pay a full month.
- Everything downstream follows the period row, not a month: the run list and the pre-flight (today `YYYY-MM` only), the payslip label, the financial-year boundary (the payment date is the defensible one for TDS), loan-instalment month, one-time entries, attendance coverage (a straddling period needs both calendar months of attendance, and the coverage report must say so), and the UI period picker (select a period, not a month).
- **Statutory exports for a period that straddles two wage months are refused** with a message naming both months, until a per-wage-month allocation exists (phase two, with the SME). A wrong ECR is worse than no ECR.

**Acceptance**
- Three companies with different anchors (for example calendar month, 1→16, 21→20) each create, compute, approve and lock a run. A joiner and a leaver inside a period are prorated to the day. A short first period pays a short month. Two periods starting in the same calendar month do not overwrite each other. A straddling period refuses ECR, ESI, PT and LWF with the reason.

## 15. Phase O8 — Attendance, leave, and salary per day

**Build**
- **Attendance.** Keep the wide-matrix import exactly as `docs/ATTENDANCE-IMPORT.md` specifies — it is right: the sheet is found by shape, letters are never guessed, the totals are a check. Add the owner's **summary shape** (`Worked Days`, `Weekend`, `Holidays`, `Paid Off`, `Leaves`, `LEAVE ADJUSTMENT FROM BALANCE`, `Payable Days`) as a second recognised shape under the same rules: the sheet's own `Payable Days` is a **check, never an input**, and a disagreement is reported by row. Add a dry-run preview, a coverage report (days in the file against days expected per employee, with the missing dates named), an **attendance register export** (XLSX), the wide-format facts in the web result panel, and the row-error download that actually contains the rows (defect 6.1).
- **Make the attendance lock a real gate** (defect 6.6): the run's pre-flight and approval refuse a period whose attendance is not locked, and the checklist item reads the database.
- **Leave.** Opening balances per employee and type (PL, CL) imported with maker-checker; a monthly credit rule per company (the owner's sheets credit 1.25 PL and 1 CL a month) with an idempotent accrual (defect 6.5); a **leave upload** (employee code or name + joining date, type, from, to, days, half-day, reason) that matches employees — code, then exact name and joining date, then a fuzzy match a human must confirm — posts `DEBIT` entries to the append-only ledger, refuses to overdraw a balance and converts the excess to LWP visibly, supports half-days, never overwrites an existing attendance day (it reports the clash), and shows the effect on payable days before payroll. The owner's "leave adjustment from balance" column is an explicit operator decision recorded with the upload. Add the opening / credit / availed / closing breakdown and a leave-balance export.
- **Per-day salary, per employee, per company** — one report, two views, both downloadable:
  - *Rate view:* for each employee and component, the monthly amount, the per-day rate (`monthly / divisor`), payable days, LOP days, and the earned amount.
  - *Day view:* one row per employee per day of the period — date, status, paid weight (1, 0.5, 0) and that day's earned amount, with the rounding residual on its own line so the day rows sum **exactly** to the run's statement.
  Both are computed from the run's frozen inputs and traces. They are a **report**, never a second calculation path.
- The run page shows, per employee, how payable days were derived (present, week off, holiday, paid leave, LOP, vacant, half days, days outside service). Under `FIXED_DIVISOR`, the displayed payable days must be `divisor − effective LOP days` on a 30-day basis, with the real calendar days shown separately — today the engine prints `daysInPeriod − LOP` next to a factor computed on the divisor, and the two disagree in a 31-day month.
- If a company pays a daily wage, express it as a component with a per-day rate multiplied by paid days. Do not fork the engine.

**Acceptance**
- The seven workbooks' attendance sheets import. Where a sheet agrees with itself, the run reproduces the owner's `P_Days`; for the ten UH-Delhi count disagreements (five rows) where the sheet disagrees with itself, the import names the row and the run refuses to guess.
- A leave upload for 40 employees matches 37 by code, flags 3 name matches for confirmation, converts one overdraw to LWP, and the payable-day preview changes exactly as the leave ledger says.
- The day view for a 500-employee run sums to the statements to the paisa and downloads as XLSX in under 30 seconds.

## 16. Phase O9 — The owner's payroll conventions

**Build.** Express §2.4 as configuration, not code. Where the engine can already do it, configure it; where it cannot, write the ADR and change the engine with tests. Never branch on a tenant.

| Owner's rule | Engine today | What to do |
|---|---|---|
| PF wage = `Basic+DA + Other`, ceiling ₹25,000, employee 12% capped at ₹3,000 | Platform pack already carries the **₹25,000 ceiling from 17 Sep 2026**; 12% + 0.5% admin + 0.5% EDLI is the owner's 13% / ₹3,250. The base is s.2(88) wages with the 50% add-back, computed per rule-pack segment. | Set component `character`s so the base is `Basic+DA + Other`; verify by reconciliation. If the add-back prevents an exact match, that is an SME decision, not a silent override. |
| ESIC applicability: **fixed** `Basic+DA + Other > ₹21,000` → nil | Applicability is a per-employee flag (`flags.esi`); the engine never tests wages, and only warns `ESI_LIMIT_CROSSED`. | Decide the flag when a salary version is created, from the configured basis, and re-evaluate in the pre-flight whenever the wage crosses the limit (blocker or auto-flip, per company). |
| ESIC base = earned `Basic+DA + Other + Incentive` | Two-valued switch: statutory wages or gross earnings. | Add a third, explicit option — a configured component list — with tests, and put the lawful base to the SME. |
| Gratuity = 4.81% of the PF wage, prorated by days, double-rounded | Monthly `GRATUITY_PROVISION` at 4.81% of prorated statutory wages (employer line). | Match the base and rounding through configuration; keep it an employer provision, as today. |
| Statutory bonus = `ROUND(Basic+DA × 8.33%, 0)`, paid monthly, inside gross | Expressible as a formula earning with `character: STATUTORY_BONUS`; the BONUS pack governs only the annual run. | Configure it as a component. |
| Per-component rounding to the rupee, no reconciliation | Per-component rounding, then a residual onto a balancing component or a visible `ROUNDING_ADJUSTMENT` line. | A per-company policy `COMPONENT_SUM` (no residual, the statement is the sum of the lines) alongside today's `BALANCE`. The invariant Σ lines = statement holds either way. |
| PT and LWF entered by hand | State packs; six states/UTs deliberately unencoded (Meghalaya, Sikkim, Manipur, Puducherry, Jharkhand, Tamil Nadu outside Chennai) and Kerala's welfare fund. | Use the state packs with a manual override that needs a reason. Encode Jharkhand and Tamil Nadu from the research pack at `..\STATE-RULES-RESEARCH-2026-12-17.md` (outside the repo; respect its confidence flags — Meghalaya is LOW, so it stays unencoded) once the SME signs off. The owner's data has employees in both. |
| Incentive, travel reimbursement, advance, "Other" deduction, remark | No way in (§5.10). | §12. |
| One vertical grosses incentive up by 0.75% and charges ESIC on it | — | A per-company option, **off** by default, recorded in the run manifest. |

**The difference is never hidden.** The run page and the reconciliation report show, per employee, when a tenant convention differs from the published rule ("client convention: PF wage is Basic+DA + Other; statutory base is s.2(88) wages"), and classify it as a `RULE` difference. Apprentices (decision 7 in §3) carry every statutory flag off with a loud warning until the SME decides.

**Acceptance**
- With the conventions enabled for one company, the reconciliation workspace run against that company's real workbook shows **zero unexplained differences**; every remaining difference is classified `DATA` (the 4 rows without an employee code, the 2 rows with `P_Days > M_Days`, the 10 attendance-count disagreements) or `RULE` (the 3 ESIC rows), each with a note.
- With the conventions disabled, the same run shows the statutory result and names the convention differences — proving the overlay is data, not a fork.

## 17. Phase O10 — Finalize, then download: Excel and PDF

**Build**
- **After `LOCK` only:** the salary register as **XLSX in the owner's column layout** (§2.4; the layout is a per-company, versioned mapping from component codes to columns, so adding a component changes the version, not history) and as a **PDF** (landscape, company logo and name, period label, run id and hash, "finalized by X on Y", page numbers, a totals row). Per-employee **payslip PDFs** in one archive. The per-day sheet (§15). The bank file, still gated. Before lock the same files exist but are watermarked `DRAFT — not final` and are not the final artefact.
- A **generic tabular export** service (a columns spec → CSV / XLSX / PDF) used by every report in §18: formula-injection safe, money as numbers with two decimals and Indian grouping in the PDF, bounded (the 2,000-employee refusal stays, with a message that names the limit), audited, and deterministic enough that re-downloading a locked run's file yields the same bytes, with the hash recorded on the run.
- Rendering stays in-process on the existing PDFKit and `write-excel-file` stack for bounded sizes. If a company outgrows the bound, the worker path the refusal names must actually exist before the bound is raised.
- **A locked run can be wrong.** Add a controlled correction path: `VOID` or `SUPERSEDE` with a reason and maker-checker, or a supplementary run linked to the original — never an edit. The arrears engine exists but is not wired; either wire it or say in the ADR that corrections are supplementary runs only.

**Acceptance**
- A 500-employee finalized run downloads as XLSX and PDF in under 30 seconds. The XLSX opens with numbers as numbers and no formula injection. Every total ties to `payroll_statements` to the paisa. Re-downloading yields identical bytes. A run that is not locked cannot produce a final file. The PDF carries the company name, period, finalizer and run hash. A mistaken lock can be voided by a second person with a reason, and the audit shows it.

## 18. Phase O11 — Reports

`apps/api/src/reports` and `apps/web/src/app/reports`, all on the generic export: **document compliance** (§13), **employee master** (any filter, custom fields included), **salary register**, **per-day salary**, **attendance register**, **leave balances**, **joiners and leavers**, **headcount**, **variance against the previous run**. Each has company-scoped filters, a saved view, and Excel / PDF / CSV download. No report builder; a whitelisted column picker only if a company asks for one.

## 19. AI — none in this build

The owner has decided: **no model is trained, hosted or called in this programme.** Excel mapping, employee matching, day-code reading and the missing-document report are deterministic, auditable and cheaper than a model. Do not add an AI dependency, a vector store or an OCR call. If a later phase wants one, the only honest places are header mapping for an unseen layout, reading a scanned Aadhaar or PAN to prefill a form, and a question box over these reports — each behind an interface with a refusing default, never writing money, never marking a document verified, never creating an employee. The existing `IdentityVerifier` seam is the shape to copy.

## 20. Verification matrix (what proves each phase)

- **Engine.** Golden vectors for every formula in §2.4. Boundaries: PF at exactly ₹25,000; ESIC at exactly ₹21,000; divisor 30 in a 28-, 29- and 31-day month; half days; a joiner on the first and on the last day; a leaver likewise; a short period; zero payable days; the two rounding modes. Determinism hash; Σ lines = statement = register total; no float in a money path.
- **Import.** Every defect class in §2.5 as a synthetic fixture with a test that fails when the guard is removed. The real workbooks through the real endpoint from `REAL_DATA_DIR`. Idempotent re-import. The rejected-rows download.
- **Tenancy.** Every new endpoint: unauthenticated, wrong role, insufficient scope, cross-tenant read, write and id-guessing, and a replayed session after a switch. The RLS count and `db:verify`. A two-tenant proof for every new table.
- **Browser journeys (Playwright).** Operator provisions a company and switches. Admin adds a custom field. Manual onboarding to `DRAFT`, then completion. Excel import with mapping, preview, commit and the rejected-rows download. The missing-document report and its download. Three companies, three cycles, one run each through preview → approve (second person) → lock → download XLSX and PDF. An employee downloads a payslip. Assert real values, not presence; no arbitrary sleeps; no swallowed assertions.
- **UI gates.** axe clean on every new route; no overflow at 360 / 390 / 768 / 1024 / 1280 / 1440; keyboard journeys; one kit, one nav, one period source, one status vocabulary.
- **Ops.** Fresh-database migrate; image smoke with the production contract; Terraform validate; the four OSS gates; a restore drill after the new tables land.

## 21. Gates

- **Gate O-A (companies and onboarding).** One operator provisions three companies and onboards 1,200 synthetic employees (300 / 400 / 500) through the UI — manual and Excel — with no developer SQL. Each company has its own fields and document checklist. The missing-document report downloads as Excel and PDF. Nothing of one company is visible in another.
- **Gate O-B (payroll).** Each company runs payroll on its own cycle. The per-day sheet sums to the statements. The finalized run downloads as XLSX and PDF. A second person approved, the run is locked, and retry or resume changes nothing.
- **Gate O-C (the owner's real files).** The real register imports through the product, not the harness. The reconciliation against the real payroll workbooks shows zero unexplained differences. The owner's HR has used the missing-document report themselves. **Do not call any of this done while the statutory and bank file formats remain unverified, the SME decisions in §3 are open, or the parallel run is unsigned.**

## 22. Human inputs — request clearly, track, never fabricate

| # | Item | Owner | Status |
|---|---|---|---|
| 1 | The three companies' names, states, cycle anchors, first periods and pay dates | product owner | open (decision 5 in §3) |
| 2 | One tenant per company, or one tenant with three entities | product owner | default: one tenant each (decision 4) |
| 3 | SME sign-off on the PF and ESIC conventions, the ESIC base, and apprentices | client SME | open (decisions 6 and 7) |
| 4 | Counsel's view on storing Aadhaar numbers and on redacting scans | counsel | open (decision 8) |
| 5 | Each company's document checklist | product owner | default: the nine standard types |
| 6 | Per-company employee masters and salary registers (the register and the seven workbooks exist; per-company files do not) | client | partial |
| 7 | The items already open in `docs/FINAL-MASTER-PROMPT-2026-12-22.md` §11 (alarm subscriber, SMTP, recovery window, bank and portal templates) | product owner | unchanged |

## 23. Reporting contract

After each work cycle report only: (1) commit or branch and files changed; (2) the journeys completed; (3) commands run with exact pass and fail counts; (4) performance and UI-gate evidence where relevant; (5) remaining product, security, compliance and external blockers; (6) the next executable action. Keep `docs/FEATURE-MATRIX.md`, `docs/CONTINUATION.md`, `docs/DELIVERY-PLAN.md` and `docs/VERIFICATION-LAST-RUN.md` accurate from observed commands. Never say "feature-complete", "production-ready" or "scales to N" unless the gate and the measured evidence exist. Never put employee PII in a report.

## 24. Start now

1. `git status --short`, `git log -8 --oneline`; finish and commit the uncommitted attendance-import focus fix (§0).
2. Re-run the baseline commands and write what they print into `docs/VERIFICATION-LAST-RUN.md`.
3. Send the owner the six questions in §3 in **one** message, then continue on the defaults.
4. Build **O1** (companies and the switcher) and **O2** (field sets) — they unblock everything else — then **O3 / O4** (manual and Excel onboarding) and **O6** (documents and the missing-document report), which is the first thing the owner will use.
5. Then **O5** (components, salary, one-time entries), **O7** (cycles), **O8** (attendance, leave, per-day), **O9** (conventions), **O10** (finalize and downloads), **O11** (reports), running the verification matrix for each before moving on.
6. If you use subagents, keep lanes non-overlapping (API, web, engine and migrations never share a file in flight; **never apply a migration while another lane is mid-flight**), re-run every check a subagent claims, and commit small after each green slice.
