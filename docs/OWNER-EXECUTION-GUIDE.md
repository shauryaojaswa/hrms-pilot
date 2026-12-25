# Owner Execution & Evidence-Gathering Guide (what is left, how to do it end to end)

**What this document is.** A plain-English, step-by-step guide for the remaining things that require a human, a portal, a bank, a CA/SME or a lawyer — code cannot legally or safely replace those steps. Everything here is verified against the live deployment and the owner's real files read directly from `REAL_DATA_DIR` (`C:\Users\ojaswa\Downloads`).

**Privacy rule (absolute).** Real workbooks are never copied into the repo, prompts, fixtures or logs. Every reference below is `workbook :: sheet :: Excel row` or aggregate counts only. Never paste employee names, PAN, Aadhaar, UAN, ESIC or bank numbers into chat, tickets, screenshots you share publicly, or repository files.

**Live deployment base URL:** `https://d2fra7jilxrhj8.cloudfront.net`

**Your domain `hrlance.in` and brand `hrlance` (prepared, cutover run later by you):** site branding `hrlance` is built into CI-verified images on commit `9624f22`, and the Route 53 zone, ACM SSL certificate, and mirrored Google Workspace mail records (`amit@hrlance.in` mail stays intact) are already created on AWS. Live cutover has **not** run yet and prod stays on the URL above until you run it. Full `amit@hrlance.in` login steps, the 4 Route 53 nameservers, and the one-command runner are in **`tools/domain-cutover/README.md`**. Do not share your registrar/Google password or reset links with anyone — type them only on the official site in your browser.

---

## 1. What your 12 attached files actually are

| File(s) | What they are (measured) | How the product uses them |
|---|---|---|
| `Employee's onboarding.xlsx` | Blank onboarding template: 1 sheet, 16 canonical columns (`Emp Code`, `Employee's Name`, `Aadhaar No`, `Pan No`, `Bank Account no`, `IFSC Code`, `bank Name`, `UAN`, `ESIC`, `Mobile`, etc.), instruction rows only, 0 data rows | Import on **`/employees/import-v2`** (`POST /v1/employee-imports`) |
| `Eligibility Registers.xlsx` | Populated master register: 7 sheets, **311 rows** (308 `EMPLOYEE` across 5 sheets + 3 `APPRENTICE` across NAPS/NATS sheets) | Same v2 onboarding import, with per-sheet work location mapping (`mappings.bySheet`) |
| `Salary Structure.xlsx`, `Salary Structure (1).xlsx`, `Salary Structure (2).xlsx` | Three identical blank 21-column templates: `Emp_Code`, `Basic + DA`, `HRA`, `Mobile`, `TA`, `Washing Allowance`, `Statutory_ Bonus`, `Gross`, `Emp_PF`, `Emp_Esic`, `PT`, `LWF`, `TDS`, `Advance`, `Total`, `Net Salary`, `Co_PF`, `CO_ESIC`, `CO_LWF`, `Other`, `CTC`. Each has one `Value` instruction row | Import on **`/employees/import-salary`** (`POST /v1/salary-imports`) with an explicit `validFrom` effective date (never invented) |
| Seven payroll registers (`01-Core - Final`, `02-PR WB Nov`, `03-UH`, `04-Mee Mee`, `05-PR JH`, `UH Delhi`, `UH sonipat`) | **201 payroll rows** across 6 states (DL 95, WB 96, HR 4, UP 2, JH 3, TN 1) with 8 fixed slots, earned proration, incentives and manual PT/LWF | Used for parallel-payroll comparison and reconciliation (`/reconciliation`, `POST /v1/reconciliation/imports`) |

---

## 2. Measured data problems to fix in your source Excel BEFORE importing

Fixing these in Excel first makes import and parallel payroll clean. Every row reference below was re-verified on 2026-12-25:

### A. Payroll registers (201 rows)
1. **3 ESIC rows deviate from your own formula** (`0.75%` of `E_Basic+DA + E_Other + Incentive` when base ≤ ₹21,000, rounded half-up):
   - `01-Core - Final.xlsx :: Core- final :: row 9` — sheet ESIC deviates downward from rounded formula
   - `01-Core - Final.xlsx :: Core- final :: row 11` — sheet ESIC deviates downward from rounded formula
   - `03-UH.xlsx :: UH :: row 6` — sheet ESIC deviates downward from rounded formula
   - **What to do in Excel:** click each of those 3 `Emp_ESIC` cells, look at the formula bar. Check whether someone typed a hardcoded number, excluded `Incentive`, referenced the previous row, or applied a manual concession. Correct the formula or record SME-approved manual reason. (Other **198/201** rows match your formula exactly.)
2. **4 rows missing `Emp Code`** in `01-Core - Final.xlsx :: Core- final`: **rows 8, 9, 10, 11**. Assign unique codes in source (or use company code convention on `/setup/employee-code` for manual entries — imports never invent codes).
3. **2 rows with `P_Days > M_Days`** in `UH Delhi.xlsx :: UH-DL`: **rows 53 and 64** — both show `P_Days = 31`, `M_Days = 30` (31 paid days in a 30-day month). Check day-by-day attendance cells on those rows: either one day is mis-marked, or an extra day should be entered as **overtime / special allowance**, not 31 payable days out of 30.
4. **10 attendance summary mismatches on 5 employee rows** in `UH Delhi.xlsx` (sheet `UH-DL`): **rows 11, 13, 14, 75, 80** (2 summary columns disagree with the day letters on each row). Fix either the day cells or the summary formula (`COUNTIF`) so they agree. Product's wide attendance importer (`/attendance/import`) reports these mismatches honestly rather than guessing.
5. **2 text cells in `LWF` column** in `05-PR JH.xlsx` (sheet `JH`): **rows 3 and 4**. Jharkhand has **no LWF Act**, so LWF is ₹0 — replace text with `0` or blank. (Our parser counted these as unparseable and disclosed them rather than hiding them.)
6. **Money formula precision:** 1 fixed-component cell had sub-paisa fractional rupees (>2 decimals from a formula). Wrap fixed amount formulas in `ROUND(..., 2)` so the sheet states exact paise.

### B. Master register (`Eligibility Registers.xlsx`, 311 rows)
From the real product import run (`docs/O-C-REGISTER-PRODUCT-IMPORT.md`):
- **287 rows `CREATE`:** commit 287/287 with 0 failures; retry commit idempotent (`alreadyCommitted`, 0 duplicates).
- **12 `NEEDS_DECISION` (held for a person, never auto-merged):**
  - 6 `DUPLICATE_UAN` (shared UAN across rows), 4 `DUPLICATE_CODE_IN_FILE` (repeated employee code), 2 `DUPLICATE_PF_ACCOUNT` (shared PF account).
  - Rows missing code/name cannot be resolved as new via API (`ROW_DATA_INCOMPLETE_CANNOT_APPLY`) — fix in Excel and re-preview. For valid decision rows use the **Rows needing your decision** panel on `/employees/import-v2` (`Resolve as new` / `Link to existing` / `Skip`).
- **12 `REJECT` (fix in Excel):**
  - 4 `BANK_ACCOUNT_FORMAT`, 3 `CODE_MISSING_APPRENTICE` (all 3 apprentice rows have no codes), 2 `CODE_MISSING`, 1 `AADHAAR_LENGTH` (11 digits — Excel ate a leading zero; the importer **refuses to pad a guess**), 1 `PAN_FORMAT`, 1 `NAME_MISSING`.
- **Columns deliberately ignored by design:**
  - `KYC Status` held mobile numbers (`UNMAPPED_COLUMN_WITH_DATA`) — verify KYC status belongs in a proper KYC column, not pasted into KYC Status.
  - A `Pass` header column was refused as `CREDENTIAL_COLUMN_IGNORED` — **passwords never belong in HR workbooks**.
  - Non-text name heading was repaired by position and flagged `HEADER_REPAIRED` — verify header text in source.

---

## 3. The 6 SME / CA statutory decisions — what each means and how to decide

**Important product principle:** `RULE` classification in reconciliation means "this difference comes from a named rule convention, not an arithmetic bug" — it does **not** mean your spreadsheet convention is lawful or your HRMS rule is approved for your company. Your CA/SME signs off the convention in writing.

### 3.1 PF wage base — statutory `s.2(88)` + 50% rule vs client `Basic+DA + Other`
- **What your sheets do:** `Emp_PF = ROUND(12% × (E_Basic+DA + E_Other), ₹1)` capped at ₹3,000 (base cap ₹25,000). Verified **201/201** rows match this formula.
- **What the statute says (encoded in `PF` rule packs and `WAGES` pack `2025.11.21`):**
  - `s.2(88)` Code on Social Security / `s.2(y)` Code on Wages: wages = all remuneration minus exclusions (a)–(k), **plus the 50% add-back** when exclusions exceed 50% of all remuneration (50% test is monthly — MoLE FAQ 24; overtime excluded from wages under (h) but counted in 50% numerator — MoLE FAQ 1a/8).
  - Ceiling raised from **₹15,000 to ₹25,000 effective 17 Sep 2026** (`S.O. 5109(E)`); **September 2026 is a SPLIT month** (1–16 Sep at ₹15,000, 17–30 Sep at ₹25,000, one ECR due 15 Oct 2026). EPS cap is no longer ₹1,250 after 17 Sep — EPS is 8.33% up to ₹25,000 (max ₹2,083), and above-ceiling employees get no EPS (full employer 12% to EPF). Ceiling is tested on `s.2(88)` wages, not gross (EPFO FAQ Q24–Q27). Rounding nearest rupee (`EPF Scheme 2026 para 18(5)`).
- **Measured impact on your files:** 70 of 201 rows differ between sheet PF base and statutory PF base (`RULE` difference).
- **What you need to gather:**
  1. Written opinion from your CA/SME on which PF base your company applies going forward (statutory `s.2(88)` is the legally safe default; reverting to client base requires explicit CA risk acceptance).
  2. Download one actual **EPFO ECR challan/return summary** from your EPFO Unified Employer Portal for a past month (PDF/screenshot of totals — hide member-level PII before sharing) so totals can be compared.
- **How to apply in HRMS:** statutory base is the default house policy (already live). Never switch to a client PF base without CA's written sign-off; if CA explicitly chooses an overlay, it is set via effective-dated `PayrollPolicy` (`PUT /v1/payroll/policy`, `payroll.run` role) — never hidden in formulas.

### 3.2 ESIC rounding (`RUPEE_CEIL` vs `ROUND`) and ESIC base conflict
- **Encoded ESIC rule (`ESI` pack `2019.07.01`):** employee `0.75%` / employer `3.25%` (Rule 19, Social Security (Central) Rules 2026); wage limit ₹21,000 (₹25,000 for persons with disability); each share **rounded UP to next higher rupee (`RUPEE_CEIL`)**; coverage tested at start of contribution period (Apr–Sep / Oct–Mar) and once covered continues to period end (`ESI_LIMIT_CROSSED` warning).
- **Documented conflict in pack notes (quoted honestly):** *ESIC portal still describes the legacy (repealed ESI Act) wage base including HRA/OT/conveyance, while MoLE says `s.2(88)` governs from 21 Nov 2025. Base is configurable for exactly this reason.* Pack note also instructs: *"reconcile against the portal challan before locking."*
- **Measured impact on your files:** 100 ESIC line differences (`RULE`: `RUPEE_CEIL` vs sheet `ROUND` + configured base).
- **What you gather:** CA confirmation on (a) `RUPEE_CEIL` vs `ROUND` against one real ESIC portal challan preview (ESIC employer portal → Monthly Contribution → upload/preview without paying), and (b) which ESIC wage base your establishment files on the portal today.

### 3.3 The 3 ESIC variance rows
Covered in §2A.1 (`Core- final` rows 9 & 11, `UH` row 6). These are **not** rounding-mode differences — 198 other rows match your formula with `ROUND`; these 3 don't match your own formula. Check the formula bar in Excel and ask your accountant why those 3 were entered differently. Until explained, product refuses to silently force-match them (`DATA`/`RULE` classification, never silent override).

### 3.4 PT and LWF manual amounts (state by state)
**Verified rule-pack facts + measured counts in your sheets:**

| State | Your sheet counts | Verified PT rule pack | Verified LWF rule pack | What SME must decide / gather |
|---|---|---|---|---|
| **DL (Delhi)** | 95 rows: PT ₹0, LWF ₹0 | `none` — Delhi levies no PT (`PT follows work location, not registered office`) | Half-yearly months **[6, 12]**: ₹0.75 employee + ₹2.25 employer **per six months** (excludes managerial & supervisory above ₹2,500/mo; 5+ persons) | Nothing for November — ₹0 is correct in Nov. Confirm establishment size & exclusions for June/Dec LWF. |
| **WB (West Bengal)** | 96 rows: PT ₹0 on 87, ₹100 on 9; LWF ₹0 | `2026.10.01` (eff. 1 Oct 2026): **nil ≤ ₹20,000; ₹100; ₹140; ₹170; ₹208 above ₹1,00,000** (WB Finance Act 2026, Notif. 1607-F.T. 16 Sep 2026). *Caveat in pack: final PDF could not be downloaded from `comtax.wb.gov.in`; amounts read from official draft + govt reports.* | Half-yearly months **[6, 12]**: ₹3 employee + **₹30** employer per half-year since 1 Jan 2024 (many vendor tables still show ₹15). Excludes managerial & supervisory above ₹1,600/mo (2023 Act raising to ₹10,000 has no traced commencement). | LWF ₹0 in Nov is correct (deducts in June/Dec). For PT: confirm gross pay bands of your WB staff — if all ≤ ₹20,000 then ₹0 is right under revised slabs; if some exceed ₹20,000 verify why 87 rows are ₹0. Have CA verify final `1607-F.T.` slab table on `comtax.wb.gov.in`. |
| **JH (Jharkhand)** | 3 rows: PT ₹0, LWF text/₹0 | **Jharkhand PT deliberately unencoded** in rule packs | `none` — no LWF Act in Jharkhand | JH PT must be manual (`ptManualOverridePaise` + mandatory reason). Gather JH Professional Tax Act slab notification from CA (or confirm no PT deducted) + clean text in LWF rows 3 & 4 to `0`. |
| **HR (Haryana)** | 4 rows: PT ₹0, LWF ₹0 | `none` — Haryana levies no PT | **MONTHLY** (all 12 months): `0.2%` capped at **₹35/month** w.e.f. 1 Jan 2026 (`HLWB/REV/2026/3436`); employer 2× (max ₹70). Coverage note: 10+ employees (**secondary source caveat, not re-verified**). | **Potential real gap:** if these HR establishments have **10+ employees**, ₹0 LWF in November needs explanation. Gather establishment employee headcount + Haryana LWB registration status from CA. If establishment is below 10-person coverage threshold, SME records `lwfExempt` with reason. |
| **UP (Uttar Pradesh)** | 2 rows: PT ₹0, LWF ₹0 | `none` — UP levies no PT | `none` — UP LWF Act has **no charging/contribution section** (fund built from fines/grants) | ₹0 is correct for both. |
| **TN (Tamil Nadu)** | 1 row: PT ₹208, LWF ₹0 | `gcc-2024.10.01` — Greater Chennai Corporation slabs on average half-yearly income; max ₹1,250/half-year; remit before 15 Sep / 15 Feb; monthly instalments are employer practice (`Aug / Jan` encoded). *CRITICAL pack note: every corporation/municipality/panchayat sets its own slab within ₹1,250 ceiling — pack is GCC ONLY, other local bodies not encoded.* | ANNUAL month **[12]** only: ₹20 employee + ₹40 employer deducted **only from December wages** (supervisory above ₹15,000 excluded). LWF ₹0 in Nov is correct. | Confirm employee's work location local body (Chennai Corp vs other municipality) + CA confirm ₹208 monthly instalment slab (`₹1,250 / 6 ≈ ₹208.33`). |

**How manual PT/LWF works in the product (verified end-to-end):**
- Set per-employee `statutoryFlags.ptManualOverridePaise` / `lwfManualOverridePaise` via employee update (`PATCH /v1/employees/:id`).
- **A reason is mandatory** — passing an override paise value without `ptManualOverrideReason` / `lwfManualOverrideReason` is refused with HTTP **400**.
- The run emits `PT_MANUAL_OVERRIDE` / `LWF_MANUAL_OVERRIDE` exception codes on the statement and the manual amount replaces the pack's PT/LWF decision for that employee.

### 3.5 Incentive gross-up
- **What it means:** If you promise an employee "₹10,000 in-hand incentive", and ESIC/PF/TDS applies on that incentive, paying ₹10,000 gross leaves them less than ₹10,000 after deductions. Gross-up adds an extra earning (`INCENTIVE_GROSS_UP`) so net rises closer to the promised amount, and applies statutory deductions on the grossed-up incentive.
- **Product behaviour (verified):** by default **gross-up is OFF** — a default policy run emits no `INCENTIVE_GROSS_UP` line. When policy `incentiveGrossUpRate` is configured (e.g. `'0.0075'` in the reference test, producing ₹75 gross-up on ₹10,000 incentive and charging ESIC on ₹10,075 base with `RUPEE_CEIL`), the engine emits `INCENTIVE_GROSS_UP` and records `incentiveGrossUpRate` in the run manifest.
- **What you gather:** CA's written rule for incentive payouts — are incentives in your `Salary Structure` sheets **gross** (employee bears tax) or **guaranteed net** (company bears tax)? If guaranteed net, CA gives the gross-up formula/rate including TDS bracket, PF/ESIC treatment (gross-up should usually consider full marginal tax + statutory share rate, not just 0.75% — SME decides exact rate per policy).

### 3.6 Apprentice flags (NAPS / NATS vs regular employees)
- **Current product rule (`Owner decision 7` in `compute.ts`):** for `APPRENTICE_NAPS` / `APPRENTICE_NATS` employment types, PF, ESI, PT, LWF and gratuity are **OFF by policy** and the engine emits a loud `APPRENTICE_STATUTORY_OFF` **WARNING** on the statement that an approver **must explicitly acknowledge by warning code** — never a silent zero.
- **Why SME sign-off matters:** state LWF rules disagree on apprentices (e.g. Maharashtra expressly excludes apprentices; Chhattisgarh pack notes apprentices are *not* excluded), and NAPS vs NATS vs Apprentices Act vs contractual trainee status changes PF/ESI treatment. Product refuses to guess this.
- **What you gather:**
  1. List of apprentices with their **scheme**: `NAPS` (National Apprenticeship Promotion Scheme) vs `NATS` (National Apprenticeship Training Scheme) vs other trainees.
  2. Contract number & duration, stipend register from NAPS/NATS portal, and engagement start/end dates.
  3. Assigned **employee codes** for the 3 codeless apprentice rows (product never invents codes).
  4. CA written confirmation on PF/ESI/LWF treatment for your specific NAPS vs NATS contracts.
- **End-to-end onboarding once codes are supplied:** put `Emp Code` on NAPS/NATS rows (keep `Student ID`, `Contract Number`, `Stipend` headers so parser classifies sheet `APPRENTICE`) → preview on `/employees/import-v2` mapping sheet to work location → commit → verify `employment_type` shows `APPRENTICE_NAPS` / `APPRENTICE_NATS` → before running apprentice payroll, review and acknowledge `APPRENTICE_STATUTORY_OFF` warnings only with CA sign-off.

---

## 4. Email delivery for login invites (SES) — how you get email working

**What works TODAY without SES:** employee **sign-up verification codes** via Cognito's built-in mailer (`COGNITO_DEFAULT`, email auto-verification enabled, password policy min 12 with upper/lower/number/symbol). What does **not** send today: automatic invite emails (`sendEmail` returns honest `FAILED` and still shows one-time code to copy manually).

**Current AWS blockers (verified):** SES `ProductionAccessEnabled = false` and the prior production access request has `ReviewDetails.Status = DENIED`; SES verified identity count is **0**.

### Stage A — Prove real inbox email TODAY (sandbox mode, ~20 minutes of your time)
In SES sandbox, AWS allows sending **only from verified identities to verified identities**. So for a real end-to-end inbox test you verify **two** email addresses (or one email domain + two addresses):

**What you need:**
1. One real sender email address you can open (e.g. `hr@yourcompany.com` — or your own Gmail for proof).
2. One real recipient email address you can open (your second inbox, or a trusted colleague's inbox who agrees to click the test link).
3. Access to AWS console (you already have root login). **Never share your inbox password with anyone — you only click links inside your own inbox.**

**Steps you do in AWS console (region `ap-south-1` — Mumbai):**
1. Go to **Amazon SES → Configuration → Identities → Create identity**.
2. Choose **Email address**, enter your sender email, click **Create identity**.
3. Open that inbox → find email from `Amazon Web Services` (`no-reply-aws@amazon.com` or similar) → click **"Verify Your Email Address"** link. (Check Spam / Promotions tab.)
4. Repeat steps 1–3 for your **recipient** email address.
5. Confirm on the Identities list that both rows show **Verification Status = Verified**.

**Then tell me only the two verified email addresses** (just the addresses — never passwords). I will then (automated, end to end):
- Write the already-created IAM user `hrms-prod-ses-smtp` credentials into the pre-staged Secrets Manager containers (`hrms-prod/smtp-user`, `hrms-prod/smtp-password`) via out-of-band secret write (never in Terraform state or command-line args — the derived official SMTP password already passed `235` STARTTLS `AUTH LOGIN` verification to `email-smtp.ap-south-1.amazonaws.com:587` with 0 emails sent).
- Set `notification_provider = "ses"` (and attach SES configuration set `hrms-prod-transactional` so bounces/complaints flow into SNS → SQS `hrms-prod-ses-events` and account suppression list `BOUNCE,COMPLAINT` — already enabled).
- Apply the targeted `api` task definition/service update (zero-downtime rolling).
- Run one real invite through live UI to your verified recipient inbox with `sendEmail` checked → you confirm email arrived in inbox (not spam) → you click the invite link → `/join` → Cognito sign-up → employee lands on `/self` seeing only their own data. That is complete real email + login proof.

### Stage B — Send invites to ALL employees (SES production access)
SES denied the earlier request; sending to unverified employee emails requires production access. **What you gather to re-apply successfully:**
1. **A real domain you own** (e.g. `yourcompany.com` or subdomain `mail.yourcompany.com`) and **login to its DNS provider** (GoDaddy / Cloudflare / Hostinger / etc.).
2. **A real company website URL** describing your business (AWS reviewers check the website when reviewing prior denials — a placeholder or blank site is a common denial reason).
3. **A real contact email address** (not `.example`) that AWS support can reply to.
4. **How you handle bounces/complaints and opt-in** — you already have this built (SNS bounce/complaint pipeline live, account suppression on `BOUNCE,COMPLAINT`; invite emails are transactional to employees of your company, not marketing).

**Steps you do:**
1. SES console (`ap-south-1`) → Identities → Create identity → **Domain** → enter your domain → enable **Easy DKIM** (RSA 2048) → click Create.
2. Open your DNS provider's DNS management page. I can fetch the **3 DKIM CNAME records** (`describe_email_identity` `DkimAttributes.Tokens` → `<token>._domainkey` CNAME to `<token>.dkim.amazonses.com`) and give you exact `Host` and `Value` fields to paste — 3 CNAMEs, plus recommended SPF TXT (`v=spf1 include:amazonses.com ~all`) and DMARC TXT on `_dmarc`.
3. Back in SES Identities wait until **DKIM / Identity status = Verified** (usually 5–30 minutes once DNS is right; tell me when done or I poll once on your instruction).
4. Open **SES → Account dashboard → Request production access** (or follow the link on the denied request to appeal/re-apply) and fill in:
   - **Mail type:** Transactional.
   - **Website URL:** your real company website URL.
   - **Contact email:** your real contact email.
   - **Use case description** (adapt truthfully to your company — never paste false claims):
     > We operate an internal HR and payroll platform for our own companies and group entities. This system sends transactional employee onboarding login invites and payslip availability notifications only to employees whose email addresses are recorded in our HR onboarding records by HR. There is no marketing or bulk promotional email. Recipients are employees with an existing employment relationship. Bounce and complaint events are processed automatically via Amazon SNS into SQS and AWS SES account-level suppression (BOUNCE and COMPLAINT suppression enabled), and addresses that bounce hard or complain are suppressed and deactivated for further automated email. We handle unsubscribes/opt-outs by disabling email notifications for that employee and using the manual one-time code flow instead. Our domain has Easy DKIM configured and SPF/DMARC records published.
5. AWS review typically takes 1–7 days (no guaranteed timeline — AWS decides). Once approved (`ProductionAccessEnabled = true`), tell me and I verify production sending to an unverified synthetic-role test employee email only with your confirmation (never bulk email real employees without owner confirmation).

---

## 5. Bank payout files & statutory templates — how to turn `UNVERIFIED` into proven

**Why they are labelled `UNVERIFIED`:** our statutory export files (`/v1/exports/ecr`, `/esi`, `/pt`, `/lwf`, `/24q`, `/employee-register`) return `verification.status = "UNVERIFIED"` in metadata, and bank files are self-consistent CSV/layouts (`employee_code,beneficiary_name,account_number,ifsc,amount_paisa,amount_rupees,narration,batch_id`) that have **not yet been accepted by your specific bank's corporate portal**. Never pay salaries from an unverified bank file — a wrong layout is a money-movement incident.

**Built-in safeguards already proven:**
- Bank file generation **refuses with 400** (`no ACTIVE primary bank account for: ...`) if any net-positive employee in the run lacks an ACTIVE approved primary bank account — it never silently drops employees.
- Account approval is maker–checker (second user approves to `ACTIVE`); summary `lines` are masked; full account numbers only appear in `fileContent` CSV which cross-foots to run net pay.
- **Sending is blocked (`403`) before bank layout is confirmed** — `bank_payment` feature flag stays off until your bank confirms the format.

### 5.1 Bank files — what you gather and how to test safely
**What you need to give me:**
1. Which banks your companies use to pay salaries (e.g. HDFC Corporate, ICICI CIB, SBI CMP, Axis CIB, Kotak).
2. Official **salary/bulk NEFT upload file format** from that bank: log in to corporate net banking → Payments / Salary Upload / Bulk NEFT → "Download format / Sample file" (or ask your bank relationship manager for the current salary upload template + specification PDF).
3. Once I match our export to that template: upload a **test file** on your corporate banking portal's **file upload → validation/preview screen** (use real employees or 2 test accounts on a **non-final** draft — **never click Final Authorise / Execute / Confirm Payment**) and download/screenshot the **bank validation result** (accept/reject errors by row/field).

**What I do with it:** implement an exact bank-specific formatter (or map our format 1:1 to the bank's exact columns), unit-test it against the bank's official sample byte structure, you run the portal preview validation, and when the bank portal reports **0 format errors**, your finance head + bank RM confirm approval. Only then do we enable `bank_payment` flag in a controlled, human-approved step.

### 5.2 PF ECR — portal validation without paying
1. Download HRMS ECR (`GET /v1/exports/ecr?runId=...` — button on `/payroll/runs/[id]`).
2. Log in to **EPFO Unified Employer Portal** → Payments / ECR Upload → upload ECR file for the matching wage month.
3. Review the **ECR summary / preview screen** (member count, gross/EPF/ESIC wages, employee share, employer share, EPS, EDLI, admin charges, NCP days). **STOP before clicking Verify/Approve to generate challan for payment** — note that on EPFO, uploading ECR creates a draft challan that can be left unpaid/deleted; do not pay from an unverified test file. Your CA/EPFO operator should drive this step.
4. Share the summary totals (numbers only — member totals, not UAN lists) with me → I verify member count and statutory totals match HRMS run to the rupee. Only your CA/authorised signatory approves and pays on EPFO.

### 5.3 ESIC — portal validation without paying
1. Download `/v1/exports/esi` (or `esi.xlsx` workbook).
2. ESIC employer portal → Monthly Contributions / File Upload → upload → review portal validation messages and **employee/employer contribution totals and wage ceiling (₹21,000) checks**. Do not proceed to challan payment from a test run.
3. Give me the portal's validation report / error count and total numbers (numbers only) → I reconcile to HRMS ESI lines to the paisa.

### 5.4 TDS Form 24Q / Form 16 — official free FVU validation
1. Download **official NSDL/Protean RPU & FVU utility** (from Protean e-Gov / TRACES official site — free government filing utility).
2. Generate HRMS Form 24Q (`/v1/exports/24q?runId=...`).
3. Load the file in RPU / run **FVU (File Validation Utility)** on it → FVU outputs a `.fvu` / validation report.
4. If FVU reports errors, share the FVU report file (error codes/record counts) with me → I fix format until FVU reports **0 errors**. This is a local software validation — zero tax payment needed to prove format validity.
5. **Form 16 honesty:** TRACES issues Form 16 Part A only after actual TDS payment and TRACES download; HRMS Form 16 (`/employees/[id]/tds` or `/v1/employees/:id/tds-form16`) reflects payroll data and does not claim TRACES Part A was issued.

---

## 6. Parallel payroll on real company + maker–checker sign-off (end to end)

**What "parallel payroll" means:** you run one real historical month (for example the month in `02-PR WB Nov.xlsx` or a recent month) inside HRMS using the same employees, salary structures and attendance, **without releasing payments**, and compare HRMS results row-by-row with your existing payroll sheet. Then owner + a **second person** approve/lock in HRMS so maker–checker is genuinely exercised by humans.

### Step 1 — Prepare company structure in HRMS (10–20 min)
1. Log in at `https://d2fra7jilxrhj8.cloudfront.net` with your owner account.
2. Go to **`/companies`** and **`/setup/entities`** — create your real legal entities (companies) if not already present.
3. Go to **`/setup/locations`** — create work locations with correct **state codes** (DL, WB, JH, HR, UP, TN, MH etc.) for each entity. **State code on work location drives PT/LWF rules** (`PT follows work location, not registered office`).
4. Go to **`/setup/employee-code`** — choose your employee code rule (manual codes vs auto pattern).
5. Go to **`/setup/documents`** — configure which documents are required (Aadhaar/PAN only after counsel clearance in §8; Passport photo, bank proof, offer letter can be required now).

### Step 2 — Import cleaned employees and salaries
1. Clean the source workbook per §2 (fix codeless rows, apprentice codes, 11-digit Aadhaar, bad PAN/bank formats, duplicate UANs/codes).
2. Go to **`/employees/import-v2`** → upload workbook → assign **work location per sheet** (this is critical so WB staff sit in WB locations and DL staff in DL locations) → Preview.
3. Review the counts box (`create`, `update`, `unchanged`, `needsDecision`, `rejected` — must sum to total data rows). Open **Rows needing your decision** to `Resolve as new` / `Link to existing` / `Skip` each decision row. Download `rejected.xlsx` for any rejects and fix them in source.
4. Click **Commit** once. Then download `rows.xlsx` and check `employees` count matches expected. A second Commit click is safe (returns `alreadyCommitted`, never duplicates).
5. Fill one of your `Salary Structure.xlsx` templates (keep the exact 21 headers, replace the `Value` row with one row per employee `Emp_Code` and monthly component rupees). Go to **`/employees/import-salary`** → enter effective date `validFrom` (e.g. `2026-10-01` for Nov payroll) → Preview → Commit. Open one employee on `/employees/[id]/salary` and confirm salary version amounts match the sheet.
6. Add and approve employee bank accounts (`/employees/[id]` — bank account section; second user approves to `ACTIVE`) if testing bank file generation.

### Step 3 — Attendance and leave input
1. Go to **`/attendance/import`** — upload your wide attendance matrix (the `Attendence` / date-column shape) for the period month. Fix any reported `summaryMismatches` / unreadable cells before proceeding.
2. Alternatively manage regularizations on `/attendance` and approve leave requests on `/leave` (approved leave writes `PAID_LEAVE` into attendance automatically).
3. Enter hand-entered PT/LWF where SME required manual amounts (`statutoryFlags` overrides on `/employees/[id]` with mandatory reason).

### Step 4 — Compute parallel payroll (no money movement)
1. Go to **`/payroll/preview`** or **`/payroll`** to create run for period `YYYY-MM-01` to month-end → Compute.
2. Open **`/payroll/runs/[id]`**: review gross, deductions, net per employee and any warnings (you must review warnings; lock is blocked before approval and self-approval by run creator is blocked).

### Step 5 — Second approver login (real second human, no password sharing)
Product enforces maker–checker by `userId` — the person who created the run **cannot** approve it (HTTP 400).
**How to set up the second approver in ~5 minutes (I do steps A–C on your instruction once you give me their work email):**
- I create a user in the production Cognito user pool (`hrms-prod-users`) for the second approver's real email (using `SUPPRESS` message action so no AWS-generated temporary password email confusion) and bind their membership to your tenant with `payroll.approve` role via `/v1/admin/users` (or `/admin` UI).
- The second approver opens `https://d2fra7jilxrhj8.cloudfront.net/login` → clicks through to Cognito Hosted UI → clicks **"Forgot your password?"** → enters their email → receives a password-reset code **by email via Cognito's mailer (works today without SES!)** → sets their own private password.
- They log in, open `/payroll/runs/[id]`, review and click **Approve** then **Lock**.
- **You never see or share their password, and I never type passwords into logs.**

### Step 6 — Side-by-side comparison and human sign-off
1. Download final `register.xlsx` / `register.pdf` / payslips ZIP from the locked run on `/payroll/runs/[id]`, or go to **`/reconciliation`** to compare the run against your incumbent register CSV.
2. I can also run an automated comparison locally on your PC (reading your real register only from `REAL_DATA_DIR` and the downloaded HRMS `register.xlsx`): produces aggregate variance counts and per-employee-code variance rows **in a private local file on your PC (outside the repo)** that you and your CA review. I never upload that file anywhere.
3. Resolve/explain every variance (DATA vs RULE from §3). **Only when you and your second approver are satisfied do you sign a dated sign-off note** (keep the signed PDF in your records; tell me its reference/date to log in continuation notes — I never write "signed off" on your behalf without your explicit confirmation).
4. **Do not click `/release`** (payslip/bank release delivery) or enable `bank_payment` until you intentionally go live.

---

## 7. HR using `/reports/documents` themselves (with Aadhaar s.29(3) consent gate)

**What this gate requires:** a real HR user logging in themselves and confirming the missing-document report works operationally — not an automated test claiming a human used it.

**Steps for your HR person (15–30 minutes):**
1. Create an HR login (same Cognito + membership flow as §6 Step 5, roles `hr.view` and `hr.write` for uploading) — HR sets own password via "Forgot password" email code.
2. HR logs in and opens **`/reports/documents`**.
3. Filter by `documentType` (e.g. `BANK_PROOF`, `PASSPORT_PHOTO`, `PAN`) and entity/location → check on-screen missing count and download `CSV` / `XLSX` / `PDF` (buttons verified on live deployment).
4. Open an employee's `/employees/[id]/documents` (or `/documents/bulk-upload` for bulk files) and upload a clean PDF/photo:
   - Every upload is scanned by **ClamAV** on production (`VIRUS_SCAN_REQUIRED=true` — live service `HEALTHY`; clean PDF returns `201` and EICAR test file was refused `400` with zero rows stored).
   - New uploads start with **`verificationStatus = NOT_VERIFIED`** — the product never pretends an upload is verified by government databases unless an actual verification provider responds.
5. For **Aadhaar or PAN documents**, the vault enforces two extra rules (verified in code and tests):
   - It requires `identifier` (the number on the card, so it can be masked and match-checked via HMAC — the clear number is never stored on the document or returned in responses).
   - It requires a recorded **consent for purpose `EMPLOYEE_DOCUMENT_COLLECTION`** (Aadhaar Act s.29(3) written purpose requirement). Consent for a *different* purpose (e.g. marketing) or no consent is refused with **403**. Record consent on **`/privacy/console`** (or privacy notice + consent flow) before uploading Aadhaar documents.
6. HR refreshes `/reports/documents` and confirms uploaded items leave the missing list per report rules. **HR reports back to you that they did this themselves** — that is the human gate.

---

## 8. Aadhaar legal review (counsel) and upload-only stance

**Current state (honoured):** Aadhaar is **upload-only option** — no auto-linking, no OTP/UIDAI verification claimed, no silent padding of 11-digit numbers, and full Aadhaar is reduced to masked identifier + keyed match HMAC on documents (`identifierMasked`, `identifierMatchKey` — clear value goes out of scope and is never stored on document rows, verified in code) while onboarding identifiers are encrypted at rest (`aadhaarLast4` + HMAC in staging; encrypted columns on `employees`, never clear 12-digit values — verified in tests and in this pass).

**What to ask your lawyer / company counsel (one 30-minute consult):**
1. Under **Aadhaar Act (s.2, s.29)** and **DPDP Act 2023** (consent, purpose limitation, data minimisation, notice in plain language, retention and erasure), what is the lawful basis for your company collecting Aadhaar copies — and do you actually need to store Aadhaar copies in HRMS at all, given PF/ESI KYC seeding happens on EPFO/ESIC portals?
2. Whether **masked Aadhaar** or alternative identity documents (passport, voter ID, driving licence) suffice for internal HR records, and where counsel allows collection.
3. Approved **written notice + consent text** (for `/privacy` notices and `/privacy/console` records), retention period, and who in HR is authorised to view masked identifiers.
4. Retention vs erasure: product already enforces statutory retention — DPDP erasure requests (`POST /v1/privacy/requests` → `resolve`) erase personal items like punches while **keeping payroll records under statutory retention and stating the law/reason in the resolution** (proven in tests).

**How to tell me the counsel outcome:** give me the decision in one sentence (e.g. "Counsel says keep Aadhaar upload-only optional with purpose-specific consent text v3" or "Counsel says disable Aadhaar document type and remove Aadhaar onboarding column from default template"). I configure the document requirement / template / consent notice version accordingly — never overriding counsel's rule with code guesses.

---

## 9. Quick checklist of what to send me (and what NEVER to send me)

**Safe to send me:**
- Which banks you pay from + official bank upload format/sample template (structure only).
- CA's one-line decisions on PF base, ESIC rounding/base, JH PT & manual PT/LWF rules, incentive gross-up yes/no & rate, apprentice scheme treatment.
- The two verified SES email addresses (addresses only) after you click AWS verification links, and later your domain name once added to SES so I can give you the 3 DKIM CNAME records to paste.
- Portal preview / FVU validation **summary numbers or error codes** (no UAN/account lists) from bank/EPFO/ESIC/FVU test uploads (never final payment confirmation).
- Real work email addresses for your second approver and HR user(s) so I can create Cognito users + tenant memberships (they set their own passwords via email reset).
- Counsel's one-line Aadhaar policy decision.

**NEVER send me:**
- Inbox passwords, AWS root passwords, bank login passwords or OTPs (I never ask for these).
- Employee Aadhaar numbers, PAN lists, UAN lists or bank account lists in chat/repo — keep those inside the product or inside your local files (`REAL_DATA_DIR` for local checks only).
