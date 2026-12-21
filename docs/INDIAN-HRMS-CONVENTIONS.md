# Indian HRMS/Payroll Conventions: greytHR vs HROne (India)

**Research date:** 21 December 2026  
**Purpose:** Establish, from verifiable public sources, how two established Indian HRMS/payroll products present the end-to-end payroll journey, so a competing Indian product can deliberately match user expectations.  
**Products in scope:** greytHR (Greytip Software, Bengaluru) and HROne (Uneecops Workplace Solutions Pvt. Ltd.).

> **Evidence rule:** No product or statutory claim is made from memory or inference. Each statement carries a source code that resolves in the [Source register](#source-register) at the end of this report. Where a fact could not be established from a public source it is marked **COULD NOT VERIFY**, together with what source would settle it.

> **HROne scope warning:** This report uses **`hrone.cloud`** as the HROne India product because the site footer identifies Uneecops Workplace Solutions Pvt. Ltd. [H31]. It deliberately **excludes** `hrone.tech` and `hrone.com`: those are different properties (a generic HRMS and a China payroll/EOR portal respectively) and mixing their features into HROne-India claims would contaminate the evidence. HROne's public knowledge-base hosts `employee-help.hrone.cloud` and `knowledge.hrone.cloud` returned **HTTP 401** during research, while `help.hrone.cloud`, `support.hrone.cloud` and `docs.hrone.cloud` returned **404** [H29][H30]. HROne evidence below is therefore mostly vendor-presented marketing, editorial pages and official marketing illustrations, not product documentation.

### Evidence labels used

- **Product-observed** - an official greytHR help/helpdesk procedure or an official UI screenshot/embedded product image.
- **Vendor-presented** - official marketing, feature page, FAQ, guide or blog; it describes a claimed capability, not necessarily the exact UI.
- **Statutory authority** - a government or regulator source (EPFO, ESIC, Income Tax Department, RBI, NPCI, state government).
- **Illustrative** - an official tool or article sample that is not evidence of what the product actually generates.

---

## 1. Payroll run workflow, stage by stage

### 1.1 greytHR - observed stage sequence (product-observed)

greytHR's own help documentation shows the run passing through these named stages in this order.

1. **Open or create the payroll month.** On the Payroll Overview, month tabs represent the current financial year, the current month is active, and locked months show a lock icon. The operator can create a new payroll month, set cutoff dates, lock or unlock previous months, process payroll, lock or unlock payroll inputs, and release or hold the IT statement and payroll. Creating a month offers "Enable autolock IT Declaration on 5th day of the month" and "Release I.T. Declaration for employees without declaration". The cutoff popup sets **Number Of Work Days** plus **Cutoff From/To** [G3].
2. **Collect and approve inputs.** IT declarations are released or locked by the admin, who can "Consider" (approve) declarations, export the considered list and send reminders [G9]. Salary revisions are approved or rejected with mandatory remarks [G16]. Locking payroll can automatically lock reimbursement claim submission from a set date [G15].
3. **Lock payroll inputs.** The run locks IT declarations, leave/attendance inputs and FPP declarations before processing [G10].
4. **Process payroll against a checklist.** Checklist items are **Create Payroll, Payroll Cutoff, Payroll Input Lock, Payroll Lock, Payroll Process, Post Payroll**. Items must be moved to Completed Tasks before **Process Payroll** can run. Quick Process skips the checklist. Payroll can be re-processed several times in the same month until it is locked [G1][G4].
5. **Review the run.** The operator validates with **View Salary Statement** and compares the summary against the previous month before payout [G1][G10].
6. **Payout.** Bank transfer batches are built from the processed payroll (see Section 4) [G25].
7. **Lock the payroll.** The previous month's payroll must already be locked before the current month can be processed [G2]. The Lock popup states "On locking payroll below activities will be done", and the Unlock popup offers selectable options plus Confirm [G3]. The official walkthrough says locking prevents further processing and can automate post-payroll release of payslips, reimbursements and the IT statement, optionally creating the next month [G10]. Automation toggles sit under "On Locking of Payroll", "On Creation of Payroll" and "Payroll Input Lock Events" [G11].
8. **Release or hold payslips.** Payroll > Admin > Payroll Release provides per-employee Lock/Unlock and Publish/Unpublish, plus Lock Selected, Lock All, Publish Selected and Publish All [G5]. On the Overview, Employee View Release is set to Release or Hold [G6], and Release/Lock has a confirmation popup with options [G7].
9. **Post-payroll outputs.** Statutory reports, Form 138 (Form 24Q) and Form 16 are generated after the run (Section 3) [G32][G36][G35].
10. **Corrections through a supplementary run.** Supplementary payroll is a separate controlled run: **Pre-Regular** (before the Regular run is locked, e.g. advances) or **Post-Regular** (after lock, for corrections and late inputs). Regular plus Supplementary equals the Consolidated payroll; only the difference is calculated; statutory reports, TDS and registers still show full monthly values; every action lands in the Audit Log; only one open Supplementary run exists at a time; it is limited to the latest payroll month; and a Post-Regular run is blocked while the Regular run has unprocessed inputs [G8].

**Gates observed in greytHR:** prior-month payroll lock before the next run [G2]; checklist completion before Process Payroll [G1]; incomplete employee bank details excluded from a bank batch [G25]; only employees whose Payment Type is Bank Transfer appear in the bank statement [G27]; payroll lock before further processing [G10].

**Who approves what (verified):** access is controlled by User Roles with per-feature Read/Write rights, so HR and finance roles can be restricted [G14]; salary revisions are approved or rejected by an admin [G16]; IT declarations are considered by an admin [G9]; payroll release/lock is an admin action [G5][G7]. Whether greytHR enforces a strict two-person maker-checker (a separate approver who cannot be the maker) is **COULD NOT VERIFY**; greytHR's User Roles documentation would settle it [G14].

### 1.2 greytHR - payroll calendar for professional payroll providers

greytHR PRO adds a pay policy with pay frequency (weekly, biweekly or monthly), off days and payday, plus a scheduler whose milestones are relative to the Salary Disbursement date, each with an owner (PSP or Client), client approval and then "Mark as complete" leading to "Signed off", tracked by role in a Workcenter [G12]. This is the only verified greytHR statement about non-monthly frequencies; direct product support for weekly/biweekly in the core product is **COULD NOT VERIFY**.

### 1.3 HROne - presented stage sequence (vendor-presented)

HROne's public pages describe the following sequence. None of it is product documentation; the overlaid step labels on its screenshots are marketing framing.

1. **Assign salary structure.** Configure pay groups, assign a structure to a new joiner and use the automated CTC calculator. An official screenshot overlay reads "STEP 1 Assign salary structure (Non mandatory)" over a component table with Component Name, Nature of Component, Formula and Monthly Rate [H1].
2. **Process salary.** Run from "View recurring cycles" / "Process Payroll"; input cards cover correction arrear, overtime and similar inputs with Ready to calculate / Ready to process / Ignored counts; reminders list payments on hold, pending proposed and confirmed investment declarations, pending loan approvals, pending reimbursement and pending FBP approvals. The screenshot overlay reads "STEP 2 Process Salary (Non mandatory)" [H1].
3. **Verify with reconciliation and error list.** Salary verification checks the run, detects differences in pay components against the previous month and highlights them in an error list; a reconciliation report is emailed after processing for review [H1][H2].
4. **Publish payslips.** Payslips and tax slips are published to employees "with one click" and are password-protected [H1][H2].
5. **Generate statutory challans.** PF/ESI deductions are automatic, and challans are produced in government-prescribed formats with a compliance checklist for TDS, LWF, Professional Tax, ESI and Income Tax [H1][H3].
6. **Payout.** Bank transfer files and challans generate automatically after payroll processing [H8]; the editorial output list names the bank file (NEFT/RTGS) [H9]; a Paytm account-transfer integration is described [H4].
7. **Approval.** For payroll outsourcing HROne states: "Maker-checker review on every run. You approve before a rupee goes out." and "Payslips and bank file delivered in T+4 days" [H5]. A comparison article claims "127 pre-built workflows enforce maker-checker on every approval step by default" [H6]; this is marketing copy, not product documentation.
8. **Automation.** The payroll scheduler processes salaries on a specified day each month after being set once [H1][H2], and a YouTube video title presents "Zero Delays in Disbursing Salary with Payroll Processing Scheduler" [H20].

**HROne gates, lock/freeze rules and reopening conditions are COULD NOT VERIFY:** HROne's public knowledge base is 401-gated [H29][H30], and no public HROne page documents them.

## 2. Payslip anatomy

Payslips are the most-templated artefact in Indian payroll, so this section separates (a) an actually observed product payslip, (b) illustrative vendor samples, and (c) editorial descriptions. Neither product publishes a canonical, immutable template.

### 2.1 greytHR - observed official payslip screenshot (product-observed)

Source: greytHR help article "View/Download Employee Payslip", embedded image `datocms-assets.com/48179/1770727197-payslip-published-info.jpg` [G24]. Field order as rendered in the header block:

| # | Header field | Observed value |
|---|---|---|
| 1 | Name | employee name |
| 2 | EMP EFFECTIVE WORKDAYS | attendance days |
| 3 | Designation | e.g. Lead - Operations |
| 4 | LOP DAYS | loss-of-pay days |
| 5 | Department | department |
| 6 | Bank Branch Name | bank branch |
| 7 | Joining Date | date |
| 8 | TAX REGIME(1-OLD, 2-NEW) | numeric regime code |
| 9 | LWF Number | statutory number |
| 10 | Employee Tax Regime (New) | label form |
| 11 | Location | work location |

Body of the same sample:

- Two side-by-side tables labelled **Earnings (INR)** and **Deductions (INR)**.
- Earnings sample rows: BASIC, HRA, SPECIAL ALLOWANCE, FOOD ALLOWANCE, then **Total Earnings** (sample: 75,833).
- Deductions sample rows: PROF TAX, ESI, INCOME TAX, then **Total Deductions** (sample: 8,809).
- **Net Pay** rendered as `INR67,024.00`.
- **Amount in words:** "Rupees Sixty Seven Thousand Twenty Four Only".

Important limits of this evidence: the specific template shown has **no PAN, PF or ESIC block and no visible footer**, and greytHR lets admins reorder fields and customise header/footer through Page Layouts [G19] and swap designs through the Payslip Gallery [G20]. The screenshot is therefore one configured template, not a fixed greytHR format. greytHR also publishes multiple payslip types: tabs Regular, CTC, Reimb. and Overtime in ESS [G17]; Payslip, Reimbursement Payslip, Overtime Payslip, Settlement Payslip and Re-Settlement Payslip on the admin Payslips page [G18]. greytHR's own payslip explanation says the payslip includes days worked, LOP, total days in the month, bank details, PF number, department, cost center and optionally leave and loan balances [G22]. Payslip PDFs can be password-protected, generated individually or consolidated, and the filename prefix/context/suffix configured [G11]; greytHR branding in the payslip email cannot be hidden [G19].

### 2.2 HROne - illustrative payslip sample in the official payroll guide (illustrative, not product output)

Source: HROne's payroll guide [H12]. Ordered sections of the published sample:

1. Title line: `Payslip for November 2021`.
2. Employee/statutory header fields, in order: Name, PAN, Employee Code, Sex, Designation, Account Number, Location, PF Account Number, Joining Date, PF UAN, Leaving Date, ESI Number.
3. Attendance line: Pay Days, Arrear Days, Deduction Days.
4. `EARNINGS (Rs.)` table with columns Components | Rate | Monthly | Arrear | Total.
5. `DEDUCTIONS (Rs.)` table.
6. Net Pay, then Net Pay in Words.
7. Leave Balance (Opening / Availed / Closing).
8. Income Under Salary Heads (Earning YTD, Projected Annual Earning, Exempted Income, Taxable Income).
9. Tax Calculation (Professional Tax, Net Taxable Income, Tax on Total Income, Surcharge, CESS, Marginal Relief, Total Tax, TDS to be deducted, Net Tax).
10. Month Wise TDS.
11. HRA Exemption.

This sample is **internally inconsistent** (for example, PF Employer is listed under Deductions, and the net-pay arithmetic does not reconcile), so it must be quoted only as a vendor-published illustrative format. It is not evidence of what HROne produces.

### 2.3 HROne - other official payslip presentations

- **Salary-slip generator tool (illustrative).** Form fields: Company Details (logo, company name, address, pay slip month); Employee Details (name, ID, department, designation, joining date, location, Account Number required, PF Account Number optional); Earnings (Basic Salary, HRA, Other Allowances, Add Inputs); Deductions (Tax Deducted, Provident Fund, Other Deductions, Add Inputs); preview and PDF download. Its footer reads "This is a system generated payslip and does not require signature." Its layout has no PAN, ESI, attendance or amount-in-words [H16].
- **Editorial payslip-format article.** The current page shows the simple format Company Name, Address, Month & Year, `PARTICULARS / AMOUNT`, Basic Salary, HRA, LTA, Bonus, PF, Professional Tax, TDS, Total, Stamp & Signature [H14]. An older, fuller sample is the one preserved in the guide [H12].
- **Glossary "must-have" components:** company name and address, employee name/ID, total working days, days attended, ESI No., PF No., Net Pay, Gross Pay, Allowances, Deductions, employer signature [H15].
- **Official product screenshot (Payslip Report).** The embedded image on HROne's payroll page shows a financial-year selector (2018-2019), month columns April-March, component rows (Basic, DA, HRA, Child education allowance, Special Allowance), Total Earnings, PF, Salary/Reimbursement tabs, and buttons "DOWNLOAD PAYSLIPS" and "DOWNLOAD FORM 12 BB" [H1]. This is a report-generation screen, not a rendered payslip.

### 2.4 Comparison of payslip elements

| Element | greytHR | HROne |
|---|---|---|
| Amount in words | Observed in official payslip screenshot [G24] | Present in illustrative guide sample [H12]; absent from generator tool [H16] |
| PAN block | Not in the observed template; layout is configurable [G19][G24] | PAN in illustrative sample [H12]; absent from generator [H16] |
| PF/EPF numbers | PF number cited by greytHR's payslip explanation [G22]; LWF number observed [G24] | PF Account Number, PF UAN, ESI Number in illustrative sample [H12]; PF number listed as must-have [H15] |
| ESIC number | ESI deduction row observed [G24]; ESIC number not observed | ESI Number in illustrative sample [H12] |
| Attendance days | EMP EFFECTIVE WORKDAYS, LOP DAYS observed [G24] | Pay Days, Arrear Days, Deduction Days in illustrative sample [H12]; working/attended days as must-have [H15] |
| Employer contributions | Not observed as a separate section [G24] | No separate section; PF Employer appears under Deductions in the illustrative sample [H12] |
| Footer | None visible in the observed template [G24] | "This is a system generated payslip and does not require signature." in the generator tool [H16] |

Whether either product ships a default template containing an explicit **Employer Contributions** or **Statutory Summary** section is **COULD NOT VERIFY**; a configured demo tenant or the product's template gallery would settle it (greytHR: [G20]; HROne: gated help [H29]).

## 3. Statutory output catalogue

### 3.1 What the two products generate

| Output | greytHR evidence | HROne evidence | Cadence | Destination portal | Authority source |
|---|---|---|---|---|---|
| PF ECR (Electronic Challan cum Return) | "PF ECR Format" report in Reports Gallery [G32] | ECR files "ready for EPFO upload" [H1] | Monthly | EPFO Unified Portal [S4] | ECR is uploaded as a return and paid as a challan [S1][S3]; due by the 15th of the month per EPFO employer booklet [S6] |
| ESI challan / return | ESI Challan Report, ESI Monthly Report Upload Format, ESI Monthly Statement, ESI Monthly Summary, ESI Form 7 half-yearly [G32] | ESI monthly contribution files [H1] | Monthly | ESIC employer portal e-Challan [S11] | Contribution paid online within 15 days of the last day of the calendar month [S9][S10] |
| Professional Tax | "Profession Tax Monthly Statement (Any State)" [G32] | PT challans [H1][H3] | Monthly (state-dependent) | State PT portal, e.g. Karnataka [S24], Maharashtra [S25] | State statutes/rules prescribe the return periods and dates [S25][S26][S24] |
| LWF | LWF is named among statutory reports (PF, LWF, ESI, PT) [G32] | Challans for LWF [H1]; statutory set listed [H3] | State-dependent, commonly half-yearly | State Labour Welfare Board portal, e.g. Delhi [S27] | Maharashtra LWF is six-monthly on June 30 / December 31 registers [S28]; Delhi time-frame page describes six-monthly contributions [S27] |
| TDS salary statement (Form 138 / earlier Form 24Q) | Form 138 (Form 24Q) page with quarters, challan allocation, CSI file and FVU generation [G36] | TDS/24Q named as an output [H9]; TDS computed with regime and Form 16 [H1] | Quarterly | Income Tax e-Filing portal [S14] | Due 31 Jul, 31 Oct, 31 Jan, 31 May [S14]; TDS deposited within 7 days of month end, March by 30 April [S30] |
| Form 16 (now Form 130 under ITA 2025) | Form 16 generated by uploading TRACES Part A/Part B, verifying, signing with greytHR Digital Signer + eToken, then Publish to ESS or Email [G35] | Form 16 generation listed [H1][H7]; Form 16 downloadable in ESS/mobile [H18] | Annual | TRACES for Part A/B download [G35][S16]; issued to employee | Due by 15 June of the following year [S17][S18][S19] |
| Form 16A | Income Tax Form 16A report [G34] | Not specifically verified | Quarterly | TRACES | Due within 15 days of the TDS statement due date [S17] |
| Form 12BB / investment proof | Form 12BB - IT Savings report [G34]; employee investment declaration [G9] | "DOWNLOAD FORM 12 BB" button on the Payslip Report screenshot [H1]; investment declaration with proof upload [H1] | Annual / as declared | Internal to employer | The governing rule text was not verified in this research |
| TDS challan ITNS 281 | Remittances page records monthly ESI/PF/PT challan details [G37] | Not specifically verified | Monthly | Income Tax e-Payment | Deposit within 7 days of month end [S30] |
| Salary register / payment register | Salary Register (month-wise FY with DOJ), Payment Register, Bank Transfer Statement/Advice [G33] | 27+/50 reports claimed [H1] | Monthly | Internal / audit | - |
| JV / GL file | JV generated after payroll is processed and locked and delivered to customer-owned SFTP [G31] | "bank challan and JV/GL code integration" listed [H7] | Monthly | Customer SFTP [G31] | - |
| Bonus, Maternity, CLRA registers | Payment of Bonus Act Form C, Maternity Benefit Act Form A, CLRA and state Minimum Wages forms [G32] | Not specifically verified | Annual/as prescribed | Respective authority | - |
| EPF member forms | Form 10C, 10, 12A, 19, 3A, 5, 6A [G32] | Not specifically verified | Event-based | EPFO portal [S4] | ECR 2.0 consolidated Form 5/10/12A monthly and 3A annual [S7] |

### 3.2 Verified product-specific details

- **greytHR** records monthly ESI/PF/PT challan details (bank, filing location, amount, date) on its Remittances page [G37]. Its Form 16 flow depends on the employer first downloading Part A (tax deduction/deposit details) and Part B (income details) from TRACES, because the certificate is generated against the processed TDS statement [G35][S16].
- **EPFO** introduced a revamped ECR for wage month September 2025 onwards, separating Return and Payment, adding validations and damages/interest handling, ECR revision, and explicitly stating there is **no change in the existing ECR format**; the return is a `.txt` upload with Return Type "Regular Return" [S1][S2][S3]. ECR 2.0 has 25 fields, consolidating Form 5/10/12A monthly and 3A annual [S7].
- **ESIC** accepts the monthly contribution online through the employer portal and generates an e-Challan [S10][S11]; the older half-yearly return provision is historical [S32].
- **Income Tax** has moved salary TDS to section 392(1) of the Income-tax Act 2025 for tax year 2026-27 from 1 April 2026; FY 2025-26 remains under section 192, and the portal supports both old and new formats [S15]. Under the 2025 Act, Form 16 becomes **Form 130** and Form 24Q becomes **Form 138** [S19][S20]. The e-filing portal and TRACES remain the filing and certificate systems [S14][S15].
- **Professional Tax and LWF are state-specific, so there is no single national cadence.** Karnataka's employer FAQ describes registering with PAN or TAN, selecting the month, filing the return, e-paying, submitting and downloading Form 5-A, and says payment is due within the 20th of the succeeding month [S24]. Maharashtra employers with tax liability of ₹1,00,000 or more file a monthly return by the last date of the month to which the return relates [S25]. LWF is six-monthly in Maharashtra (contribution keyed to the 30 June / 31 December registers) [S28] and is described in six-monthly terms for Delhi [S27].

## 4. Bank transfer file

### 4.1 greytHR (product-observed)

The bank-transfer workflow is Payroll > Payout > Bank Transfer, with Regular and Supplementary tabs and a three-step batch wizard [G25]:

- **Step 1:** Batch Name, Component, Transfer Type (**By Employer Bank** = employees across banks; **By Employee Bank** = a single bank) and a **Bank Template** dropdown whose options depend on the transfer type.
- **Step 2:** select employees. An error panel lists employees with incomplete bank details (missing IFSC or account number); employees already in another batch are excluded; a payroll allows one batch per employee.
- **Step 3:** file name and extension/format (any extension, e.g. `.csv`, `.txt`, `.xml`, or the bank-specific one), then the remaining fields are those of the chosen bank template (required fields marked `*`, entered as plain text and **not validated** by greytHR). There is a "Make this Public" checkbox for shared batches.
- Batches can be previewed, downloaded, exported to Excel and deleted. The batch shows employee name, bank name, IFSC, account number and amount. greytHR **does not connect to the bank**; the operator uploads the file to the bank. Deleting a batch is irreversible and returns employees to pending.

Related verified capabilities:

- The legacy help flow auto-populated Entity Name, ACH User Name, Customer ID, Entity bank account number, file-name start and file extension, then showed a statement preview [G26]. Only employees whose Payment Type is Bank Transfer appear in the statement [G27].
- The HSBC PayNow / ICICI integration registers Profile ID, Client ID, Client Secret, Customer ID, Account Holder Name, Account Number and Mobile Number, creates a batch (split if it exceeds the bank's per-batch limit, e.g. 500 for HSBC), verifies with OTP, and sends ≥ ₹2 lakh by RTGS else NEFT. Non-PayNow banks use manual templates [G28].
- Bank accounts can be verified with a Penny Drop API (₹1 test credit, ₹15 per attempt, India only) with statuses Not Verified / Verified by penny drop / Verification Failed, and must be re-verified after an account or IFSC update [G29].
- HSBC Direct Debit and ICICI Direct Debit templates exist [G30].
- JV generation requires payroll to be processed and locked, and the file is delivered to a customer-owned SFTP [G31].

There is **no single universal greytHR bank-file format**: the columns are those of the chosen bank template, and greytHR does not validate them [G25].

### 4.2 HROne (vendor-presented)

HROne states that bank transfer files and challans generate automatically after payroll processing [H8]; its editorial output list names the bank file (NEFT/RTGS) [H9]. A Paytm account-transfer integration is described [H4]. Editorial pages say the salary bank advice carries employee ID, wages amount and bank account number [H10], and that salary distribution requires Employee ID, account holder name, bank account details and wages amount [H11]. The **exact HROne bank-file templates, column layouts and mandatory fields are COULD NOT VERIFY**; only HROne's gated help or a demo tenant would settle it [H29].

### 4.3 What Indian payment rails require (statutory authority)

| Field | NEFT [S21] | RTGS [S22] | NACH credit [S23] |
|---|---|---|---|
| Beneficiary name | Required | Required | In file layout (not verified field-level) |
| Bank / branch name | Required | Required | In file layout (not verified) |
| IFSC | Required | Required | In file layout (not verified) |
| Account number | Required | Required | In file layout (not verified) |
| Account type | Required | Not stated | - |
| Amount | Per transaction | Minimum ₹2,00,000, no upper limit | Bulk credits |
| Remitter / debit account | Remitter authorises debit | Debit account required | Single debit to user institution |

- **NEFT** operates 24x7 and needs the beneficiary name, bank branch, IFSC, account type and account number; the remitter authorises the debit [S21].
- **RTGS** is for high-value, individual transactions with a ₹2,00,000 minimum and no ceiling, 24x7x365 [S22].
- **NACH Credit** is the bulk credit rail used for salary: NPCI offers a 156-character format (similar to NECS) and a 306-character format, raised against a single debit to the user institution's account [S23][S33].
- **NACH field-level layout** (record types, positions, mandatory fields) is **COULD NOT VERIFY** here: the NPCI specification pages returned 403, so the NPCI Bank Specification Document would be needed.
- **ISO 20022 pain.001** for Indian salary disbursement is **COULD NOT VERIFY**; no authority source establishing Indian bank acceptance was found in this research.

## 5. Employee self-service

### 5.1 greytHR (product-observed)

| Capability | What the employee can do | Source |
|---|---|---|
| View payslips | Salary > Payslips; tabs Regular, CTC, Reimb., Overtime; month dropdown shows Earnings, Deductions, Employee details and Net Pay | [G17] |
| Download payslips | Export a single or multiple payslips for Current Month, Last 3 months, Last 6 months or a selected period; the admin must enable the export option first | [G17] |
| Receive payslips by email | Email the payslip to the official or personal email address | [G17] |
| View/download a published payslip | Payroll > Published Info > Payslip lets the employee view, download or receive the published payslip | [G21] |
| Submit tax declaration | The admin releases the IT declaration window; employees declare investments and regime choices | [G9] |
| Submit reimbursement claims | Claim submission exists and can be auto-locked from a configured date when payroll locks | [G15] |
| See leave/loan balances | Optionally printed on the payslip | [G22] |

Download experience: PDF, either individual or consolidated, with optional password protection and a configurable filename prefix/context/suffix [G11]; layout and header/footer are admin-customisable [G19]. greytHR branding in the payslip email cannot be removed [G19]. greytHR mobile-app capabilities were not verified in this research.

### 5.2 HROne (vendor-presented)

| Capability | Claim | Source |
|---|---|---|
| View/download payslips and tax slips | Password-protected salary slips and tax slips for previous and current months | [H1] |
| View CTC | CTC structure and breakdown | [H1][H3] |
| Tax declaration and proof upload | Self-investment declaration with proof upload; proposed declarations auto-approved; previous year's plan copied | [H1][H4] |
| Reimbursement requests | Raise reimbursement requests | [H1] |
| Loan EMI | Automatic EMI deduction; loan approval visibility | [H1][H3] |
| Form 16 | Download Form 16 through ESS / the mobile app | [H18] |
| Mobile app | "Exact replica of web", payslips/tax slips, offline attendance, 20+/110+ HR actions | [H18] |
| Profile and letters | Self-service profile, letters and HR handbook | [H18] |

HROne says payslips are published/sent to all employees in one click [H2] and are password-protected [H1][H2]. The **exact download channel (email attachment vs app-only), password scheme, and whether leave application or loan balance viewing are included are COULD NOT VERIFY**; HROne's gated help or app store listing would settle them [H29].

---

## 6. Payroll period conventions

### 6.1 greytHR

- Payroll is organised as **month tabs within the current financial year**, with the current month active and locked months showing a lock icon [G3]. The April-March framing is visible in the Income Tax TDS due dates (Q4 covers January-March and is due 31 May) [S14] and in the month columns of HROne's report screenshot [H1]; greytHR's fetched text says "current financial year" without spelling out the start month, so a greytHR-specific April start is **COULD NOT VERIFY**.
- A payroll month is created explicitly, and its **Number of Work Days** and **Cutoff From/To** dates are configured per month [G3]; cutoff dates can also be automatic per month/category [G13].
- greytHR PRO supports a pay policy with **weekly, biweekly or monthly** pay frequency, off days and payday, plus scheduler milestones relative to the disbursement date [G12].

### 6.2 HROne

- HROne's payroll report screen uses a **financial-year selector with April to March month columns** [H1].
- Payroll runs on a **recurring cycle**: the scheduler processes salaries on a specified day every month once configured [H1][H2].
- The salary credit date and reimbursement credit cycle are configurable [H4].
- HROne's editorial setup article mentions pay periods (weekly, bi-weekly, monthly), payday dates and cut-off dates [H13], but that is generic advice, not evidence that the product supports weekly or bi-weekly cycles. **HROne product support for non-monthly cycles is COULD NOT VERIFY**; its help documentation would settle it [H29].

### 6.3 Convention summary

Both products present payroll as **calendar-month runs framed inside an April-March financial year**, with a configured cutoff inside the month. Configurable non-monthly cycles are verified for greytHR only through its PRO pay policy [G12]; for HROne they are unverified.

---

## 7. Approvals, maker-checker, lock/freeze and reopening

### 7.1 greytHR (product-observed)

- **Role-based access instead of a documented maker-checker:** User Roles carry per-feature Read Access and Write Access, so HR and finance roles can be separated [G14]. greytHR does **not** publicly document a rule that the approver must differ from the operator; strict maker-checker is **COULD NOT VERIFY** [G14].
- **Named approvals:** salary revisions are Approved/Rejected by an admin with mandatory remarks [G16]; employee IT declarations are "Consider"ed (approved) by an admin [G9]; managers/admins release or hold payslips [G5][G6].
- **Sequential gate:** the previous month's payroll must be locked before the current month is processed [G2].
- **Lock semantics:** the Lock popup lists the activities that locking performs; the Unlock popup presents selectable options and a Confirm action [G3]. Locking can automate payslip release, reimbursement release and IT-statement release, and optionally create the next month [G10][G11].
- **Automatic locks:** a category can auto-lock at its cutoff date [G13], and reimbursement claim submission can lock from a configured date when payroll locks [G15].
- **Correction path:** a supplementary run (Pre-Regular or Post-Regular) is the documented way to correct a locked or in-progress month; only one supplementary run can be open, it is limited to the latest payroll month, and a Post-Regular run is blocked while unprocessed Regular inputs exist. Every supplementary action is recorded in the Audit Log [G8].
- **Payout dependency:** JV files require payroll to be processed and locked [G31].

What is not public: whether a payslip can be unpublished after release, whether a locked month can be reopened after the bank file is generated, and who may unlock. The Unlock popup's selectable options [G3] and the User Roles page [G14] are the documents that would settle these.

### 7.2 HROne (vendor-presented)

- **Maker-checker is claimed:** "Maker-checker review on every run. You approve before a rupee goes out." on HROne's payroll-outsourcing page [H5], and "127 pre-built workflows enforce maker-checker on every approval step by default" in a comparison article [H6]. The first is an official service claim; the second is marketing copy without product documentation behind it.
- **Approval roles are described at a high level:** managers perform bulk approvals for team CTC, incentives, loans, reimbursements and bonuses [H1][H3]; the mobile app supports bulk approvals [H18].
- **Lock/freeze/reopen rules, the approval matrix, and whether a run can be reopened after payout are COULD NOT VERIFY.** HROne's public knowledge base is 401-gated [H29][H30], and no public page documents these mechanics.

---

## 8. COULD NOT VERIFY

Everything below could not be established from a public source in this research. Nothing here has been filled in by inference.

| # | Unverified item | Product | What source would settle it |
|---|---|---|---|
| 1 | Exact HROne in-product stage labels, gates and their order (the "STEP 1 / STEP 2" overlays are marketing framing) | HROne | HROne product documentation / demo tenant; the gated help at `employee-help.hrone.cloud` [H29] |
| 2 | HROne lock/freeze rules, reopening conditions, and who may reopen | HROne | HROne help documentation [H29] |
| 3 | HROne maker-checker configuration (roles, whether maker and checker must differ) beyond the marketing claims | HROne | HROne help/administration guides [H29]; [H5][H6] are claims only |
| 4 | HROne bank-file templates, columns and mandatory fields | HROne | HROne help or an export from a demo tenant [H29] |
| 5 | HROne payroll-period configuration and whether weekly/bi-weekly cycles are supported in-product | HROne | HROne help [H29]; [H13] is editorial |
| 6 | HROne's actual generated payslip (sections, labels, amount in words, footer, password scheme) | HROne | A real HROne payslip or the payslip template docs [H29]; [H12] and [H16] are illustrative |
| 7 | HROne leave application and loan-balance viewing by employees | HROne | HROne ESS documentation [H18][H29] |
| 8 | HROne exact statutory export names and formats (ECR text layout, ESIC upload file, 24Q FVU, Form 16) | HROne | HROne help [H29]; [H1] and [H9] only name the outputs |
| 9 | greytHR strict maker-checker (separate approver) and four-eyes control on bank files | greytHR | greytHR User Roles docs [G14] and Payroll Release help [G5] |
| 10 | greytHR reopening restrictions after bank-file generation or payout | greytHR | greytHR Unlock options [G3] and Payroll Release help [G5] |
| 11 | greytHR fixed payslip template (whether PAN/PF/ESIC and a footer are present by default) | greytHR | A greytHR demo tenant or template gallery [G19][G20]; the observed screenshot [G24] is one customisable layout |
| 12 | greytHR mobile-app self-service capabilities | greytHR | greytHR ESS/mobile documentation [G17] |
| 13 | Whether either product has a standard "Employer Contributions" or "Statutory Summary" payslip section | Both | Demo tenant or template docs [G20][H29] |
| 14 | NACH 306-character file field layout and mandatory fields | Statutory | NPCI Bank Specification Document (NPCI pages returned 403) [S23] |
| 15 | ISO 20022 pain.001 acceptance by Indian salary banks | Statutory | RBI/bank payment specifications [S21][S22] |
| 16 | Professional Tax portal, cadence and due date for each state | Statutory | Each state's PT portal; Karnataka [S24] and Maharashtra [S25] are examples only |
| 17 | Labour Welfare Fund due dates and portal for each state | Statutory | Each state Labour Welfare Board; Delhi [S27] and Maharashtra [S28] are examples |
| 18 | EFPO ECR due date exactly as currently enforced (the 15th is from the employer booklet and pension manual) | Statutory | EPFO unified portal circulars [S1][S6][S8] |
| 19 | Form 16A due date specifics and Form 12BB rule text for the current year | Statutory | Income Tax India rules [S17] |

---

## 9. Universal conventions vs product differences

### 9.1 Conventions that appear universal across both products

These are the behaviours both products present, each with the source that shows it. They are the safest expectations for a competing Indian HRMS.

1. **Monthly payroll inside an April-March financial year.** Both organise runs by FY month tabs/columns [G3][H1].
2. **A month has an explicit cutoff and work-day count.** greytHR configures Number of Work Days and Cutoff From/To per month [G3][G13]; HROne describes cut-off dates in payroll setup [H13].
3. **Payslip splits Earnings and Deductions and ends at Net Pay.** Observed for greytHR [G24]; illustrative for HROne [H12].
4. **The statutory deduction set is PF, ESI, Professional Tax, LWF and TDS.** greytHR generates reports for PF/ESI/PT/LWF and income tax [G32][G34]; HROne lists the same set [H1][H3].
5. **The product prepares a bank-transfer file; the employer/bank executes the payment.** greytHR explicitly does not connect to the bank [G25]; HROne generates bank files [H8][H9].
6. **Payslips are distributed electronically and protected.** greytHR offers password protection and ESS download [G11][G17]; HROne advertises password-protected slips in ESS/mobile [H1][H2][H18].
7. **A validation or reconciliation step precedes release.** greytHR uses View Salary Statement and comparison with the previous month [G1][G10]; HROne emails a reconciliation report and error list [H1][H2].
8. **Arrears and corrections are processed inside payroll.** greytHR through supplementary payroll [G8]; HROne through a correction/arrear input card [H1].
9. **Processing can be automated on a schedule.** greytHR has payroll automation toggles [G11]; HROne has a recurring payroll scheduler [H1][H2].
10. **Employees declare tax investments and receive Form 16.** greytHR releases IT declarations and generates Form 16 [G9][G35]; HROne supports declarations and Form 16 in ESS [H1][H18].
11. **Payslips are released only after an approval/release action.** greytHR has Payroll Release with publish/hold [G5][G6]; HROne claims approval before money goes out [H5].

### 9.2 Where the two products differ

| Dimension | greytHR | HROne |
|---|---|---|
| Public process documentation | Detailed help centre and helpdesk steps [G1][G2][G3] | Knowledge base 401-gated; marketing/editorial only [H29][H30] |
| Workflow emphasis | Checklist-gated processing, explicit lock/unlock, supplementary runs [G1][G3][G8] | One-click processing, reconciliation e-mail, maker-checker claim [H1][H2][H5] |
| Maker-checker | Role-based Read/Write rights documented; strict two-person control not documented [G14] | Claimed "on every run" for outsourcing [H5]; "127 workflows" claimed [H6] |
| Payslip observed | Amount in words, LWF number, effective workdays, LOP days [G24] | Illustrative sample has PAN, PF UAN, ESI Number and tax computation [H12]; generator has none [H16] |
| Bank file | Configurable bank templates, no fixed format, no validation [G25] | Automatic generation claimed [H8]; format unverified [H29] |
| Direct bank integration | HSBC PayNow / ICICI PayNow [G28] | Paytm account transfer [H4] |
| Bank account verification | Penny-drop verification [G29] | Not verified |
| Pay frequency | Weekly/biweekly/monthly via PRO pay policy [G12] | Unverified [H29]; editorial mentions only [H13] |
| Payslip release | Per-employee lock/unlock and publish/unpublish [G5] | One-click publish [H2] |
| Form 16 mechanics | TRACES Part A/B + digital signer/eToken [G35] | Form 16 available to employees in ESS/mobile [H18] |

A difference is information: a competitor should not average these. For example, greytHR validates nothing in a custom bank file [G25] while HROne claims automatic generation [H8]; the right choice is a deliberate one, not a compromise.

---

## Source register

Every code used above resolves here with its exact URL. Some government PDFs were read through search-engine snippets of the official document rather than a full fetch; that is noted where it matters.

### greytHR - official help centre and helpdesk

- **[G1]** Process Employee Payroll - https://www.greythr.com/help-admin/payroll/process-employee-payroll/
- **[G2]** How can admin process payroll for the current month - https://greythr.freshdesk.com/support/solutions/articles/1060000048653-how-can-admin-process-payroll-for-the-current-month-
- **[G3]** View Payroll Summary at a Glance - https://www.greythr.com/help-admin/payroll/view-payroll-summary-glance/
- **[G4]** What are configurable payroll checklist items - https://greythr.freshdesk.com/support/solutions/articles/1060000049901-what-are-configurable-payroll-checklist-items-
- **[G5]** Lock Payroll and Release Payslips - https://www.greythr.com/help-admin/payroll/lock-payroll-release-payslips/
- **[G6]** How can admin release payslips to employees - https://greythr.freshdesk.com/support/solutions/articles/1060000056430-how-can-admin-release-payslips-to-employees-
- **[G7]** How can I release/lock the payroll for employees - https://greythr.freshdesk.com/support/solutions/articles/1060000051181-how-can-i-release-lock-the-payroll-for-employees-
- **[G8]** Supplementary Payroll - https://www.greythr.com/help-admin/payroll/supplementary-payroll-greythr/
- **[G9]** Manage IT Declarations - https://www.greythr.com/help-admin/payroll/manage-it-declarations/
- **[G10]** Get Started with greytHR Payroll (official video) - https://www.youtube.com/watch?v=BvWds_XM5a4
- **[G11]** Customize Payroll Preferences - https://www.greythr.com/help-admin/payroll-settings/customize-payroll-preferences/
- **[G12]** Set up and Track Payroll Calendar (greytHR PRO) - https://www.greythr.com/help-admin/greytHR-pro/setup-track-payroll-calendar/
- **[G13]** Configure Automatic Cut-off Date - https://www.greythr.com/help-admin-datashare-hub/configure-automatic-cut-off-date
- **[G14]** Configure Access Rights Control (User Roles) - https://www.greythr.com/help-admin/leave-settings/configure-access-rights-control
- **[G15]** Lock Reimbursement Claim Date - https://www.greythr.com/help-admin/payroll/lock-reimbursement-claim-date
- **[G16]** Approve/Reject Salary Revisions - https://www.greythr.com/help-admin/payroll/approve-reject-salary-revisions
- **[G17]** View/Download Payslips in ESS - https://www.greythr.com/help-ess-web/salary-activities/view-download-payslips-greythr/
- **[G18]** Generate and Send Employee Payslips - https://www.greythr.com/help-admin/payroll/generate-send-employee-payslips/
- **[G19]** Customize Payslip Page Layout - https://www.greythr.com/help-admin/payroll-settings/customize-payslip-page-layout/
- **[G20]** Payslip Template Gallery Access - https://www.greythr.com/help-admin/payroll/payslip-template-gallery-access/
- **[G21]** View/Download Employee Payslip - https://www.greythr.com/help-admin/payroll/view-download-employee-payslip/
- **[G22]** What is a Payslip - https://www.greythr.com/hr-garden/payslip/ and https://greythr.freshdesk.com/support/solutions/articles/1060000050941-what-is-payslip-
- **[G23]** Download Quick Salary Statement - https://www.greythr.com/help-admin/payroll/download-quick-salary-statement/
- **[G24]** Observed payslip image embedded in [G21] - https://www.datocms-assets.com/48179/1770727197-payslip-published-info.jpg
- **[G25]** Manage Employee Salary Transfer - https://www.greythr.com/help-admin/payroll/manage-employee-salary-transfer/
- **[G26]** How can admin create bank transfer - https://greythr.freshdesk.com/support/solutions/articles/1060000049094-how-can-admin-create-bank-transfer-
- **[G27]** How can admin generate bank transfer statement - https://greythr.freshdesk.com/support/solutions/articles/1060000051077-how-can-admin-generate-bank-transfer-statement-
- **[G28]** HSBC PayNow Salary Dispersion - https://www.greythr.com/help-admin/payroll/hsbc-paynow-salary-dispersion/
- **[G29]** Verify Employee Bank Accounts - https://www.greythr.com/help-admin/payroll/verify-employee-bank-accounts/
- **[G30]** greytHR Admin Help answers (HSBC/ICICI Direct Debit templates) - https://admin-help.greythr.com/admin/answers/122961285 and https://admin-help.greythr.com/admin/answers/143578005
- **[G31]** Deliver JV Files via SFTP - https://www.greythr.com/help-admin/greythr-integrations/deliver-jv-files-sftp-greythr
- **[G32]** Generate Statutory Compliance Reports - https://www.greythr.com/help-admin/statutory-compliance-reports/generate-statutory-compliance-reports/
- **[G33]** Payroll Reports - https://www.greythr.com/help-admin/payroll-reports/payroll-reports/
- **[G34]** Income Tax Reports Access - https://www.greythr.com/help-admin/payroll-reports/income-tax-reports-access/
- **[G35]** Generate Form 16 - https://www.greythr.com/help-admin/payroll/generate-form-16-greytHR/
- **[G36]** Generate Form 24Q Guide - https://www.greythr.com/help-admin/payroll/generate-form-24q-guide/
- **[G37]** Record Remittance Details - https://www.greythr.com/help-admin/payroll/record-remittance-details/
- **[G38]** Community post (unofficial) - https://community.greythr.com/t/how-can-i-set-up-payroll-for-my-company-using-greythr-for-the-first-time/21346
- **[G39]** Manage Employee Bank/PF/ESI Details - https://www.greythr.com/help-admin/core-hr/manage-employee-financial-details
- **[G40]** EPF Wage Ceiling Increase - https://www.greythr.com/help-admin/payroll/epf-wage-ceiling-increase

### HROne - official `hrone.cloud` properties (Uneecops Workplace Solutions Pvt. Ltd.)

- **[H1]** HROne Payroll Software - https://hrone.cloud/hr-software/payroll/ (content mirror https://content.hrone.cloud/hr-software/payroll). The embedded official illustrations cited in Sections 1 and 2 are on this page.
- **[H2]** Payroll features - https://hrone.cloud/features/payroll
- **[H3]** Payroll solution - https://hrone.cloud/payroll-solution and https://hrone.cloud/hr-software/payroll-solution
- **[H4]** Payroll software for Chennai businesses - https://hrone.cloud/payroll-software-chennai (mirror https://content.hrone.cloud/payroll-software-chennai)
- **[H5]** Payroll outsourcing landing page - https://go.hrone.cloud/payroll-outsourcing-lp.html
- **[H6]** HROne comparison article, Darwinbox vs Keka - https://hrone.cloud/blog/darwinbox-vs-keka
- **[H7]** HROne features complete list - https://hrone.cloud/blog/hrone-features-complete-list
- **[H8]** HROne for Finance/BFSI - https://hrone.cloud/hr-software/finance/
- **[H9]** Payroll software vs outsourcing in India - https://hrone.cloud/blog/payroll-software-vs-outsourcing-india
- **[H10]** Steps for hassle-free payroll processing in India - https://hrone.cloud/blog/steps-for-hassle-free-payroll-processing-india
- **[H11]** How does a payroll software operate - https://hrone.cloud/blog/how-does-a-payroll-software-operate
- **[H12]** HROne payroll guide - https://hrone.cloud/guide/payroll
- **[H13]** Setting up payroll management in an HRMS - https://hrone.cloud/blog/setting-up-payroll-management-in-hrms-system
- **[H14]** Salary slip terminology and format - https://hrone.cloud/blog/your-salary-slip-terminology-format-and-more-explained
- **[H15]** Pay slip format - https://hrone.cloud/blog/pay-slip-format/ and https://hrone.cloud/hr-glossary/pay-slip-format
- **[H16]** Salary slip generator (official tool) - https://hrone.cloud/tools/salary-slip-generator/
- **[H17]** FAQ: running payroll for a mid-month joiner/exit - https://hrone.cloud/faq/payroll/how-do-i-run-payroll-for-an-employee-who-joins-or-exits-mid-month
- **[H18]** Employee solutions and mobile app - https://hrone.cloud/solutions-for-employees/ and https://hrone.cloud/mobile-app/
- **[H19]** Payroll outsourcing product page - https://hrone.cloud/hr-software/payroll-outsourcing/
- **[H20]** HROne official YouTube channel - https://www.youtube.com/@HronecloudHRMS (videos B8tfM04VdJg, 2D7EEWcT_D0, wfx3ZI9jcQE, Q6Sij4r8Hbg, 7i9hSmFJG3c, 6cMBpsOvhMo, KnAdc7cnCM8)
- **[H21]** HROne payroll software page - https://hrone.cloud/payroll-software/
- **[H29]** HROne knowledge base attempted - `employee-help.hrone.cloud` and `knowledge.hrone.cloud` returned HTTP 401 Unauthorized (no public content available)
- **[H30]** HROne help hosts attempted - `help.hrone.cloud`, `support.hrone.cloud`, `docs.hrone.cloud` returned HTTP 404 Not Found
- **[H31]** HROne site footer identifying Uneecops Workplace Solutions Pvt. Ltd. - https://hrone.cloud/

### Statutory authorities and payment systems

- **[S1]** EPFO Revamped ECR - https://pmvbry.epfindia.gov.in/revamped-ecr/
- **[S2]** EPFO Re-ECR User Manual v3.0 - https://pmvbry-cdn.epfindia.gov.in/wp-content/uploads/2025/10/User-Manual-ReECR_v3.0.pdf
- **[S3]** EPFO FAQ on Revamped ECR - https://pmvbry-cdn.epfindia.gov.in/wp-content/uploads/2025/10/FAQ_OnRevampedECR.pdf
- **[S4]** EPFO Online ECR - https://epfindia.gov.in/site_en/Online_ECR.php (employer login: https://unifiedportal-emp.epfindia.gov.in/epfo/)
- **[S5]** EPFO FAQ - https://epfindia.gov.in/site_en/FAQ.php
- **[S6]** EPFO Employer Information Booklet - https://epfindia.gov.in/site_docs/PDFs/MiscPDFs/Employer_Information_Booklet.pdf
- **[S7]** EPFO Introduction to ECR 2.0 - https://epfindia.gov.in/site_docs/PDFs/EPFOUnifiedPortal/Introduction_ECR2.0.pdf
- **[S8]** EPFO Pension Manual - https://pmvbry.epfindia.gov.in/wp-content/uploads/2025/11/Pension_Manual.pdf
- **[S9]** ESIC contribution page - https://esic.gov.in/contribution
- **[S10]** ESIC Guide for Employers (2024) - https://esic.gov.in/attachments/publicationfile/6f673bcd3d6110170f790d2909767b4f.pdf
- **[S11]** ESIC employer e-Challan portal - https://portal.esic.gov.in/ESICInsurance1/RevenueOne/MonthlyContribution/eChallan.aspx
- **[S12]** ESIC employee portal - https://portal.esic.gov.in/EmployeePortal/login.aspx
- **[S13]** ESIC FAQ booklet - https://esic.gov.in/press/ESIC_FAQ_booklet.pdf
- **[S14]** Income Tax user manual, Form 138 (earlier Form 24Q) - https://www.incometax.gov.in/iec/foportal/newformpage/forms/form138-um
- **[S15]** Income Tax TDS compliance help - https://www.incometax.gov.in/iec/foportal/help/all-topics/e-filing-services/tds-compliance
- **[S16]** Income Tax notification 09/2019 (Form 16 Part A and Part B) - https://www.incometax.gov.in/iec/foportal/sites/default/files/2020-07/notification_09_2019.pdf
- **[S17]** Income-tax Rules 1962, Rule 31 (Form 16 due 15 June) - https://www.incometaxindia.gov.in/documents/20117/42998/Rule-31_2025-12-13_12-26-39_8afa1e_en.pdf/ef84f240-1e6d-9d25-638a-34d130ef730f?t=1775731672031&version=6.0
- **[S18]** Form 16 - https://www.incometaxindia.gov.in/w/form-16-1
- **[S19]** Form 130 (earlier Form 16) FAQs - https://www.incometaxindia.gov.in/documents/d/guest/form-130-faqs
- **[S20]** Form Mapping Guide for the Income-tax Act 2025 - https://www.incometax.gov.in/iec/foportal/sites/default/files/2026-06/Navigator%201.pdf
- **[S21]** RBI NEFT FAQ - https://www.rbi.org.in/commonman/english/scripts/FAQs.aspx?Id=274
- **[S22]** RBI RTGS FAQ - https://www.rbi.org.in/commonman/english/scripts/FAQs.aspx?Id=275
- **[S23]** NPCI NACH credit/debit FAQs - http://npci.org.in/what-we-do/nach/faqs/credit and http://npci.org.in/what-we-do/nach/faqs/debit (the https product pages returned HTTP 403 during research)
- **[S24]** Karnataka Commercial Taxes Department, Professional Tax employer FAQ - https://ptax.karnataka.gov.in/ptemployer/FAQ
- **[S25]** Maharashtra Profession Tax Rules, 1975 - https://www.mahagst.gov.in/public/uploads/mvatservices/1760342379Maharashtra%20Profession%20Tax%20Rules,%201975%20_OCR.pdf
- **[S26]** Maharashtra State Tax on Professions, Trades, Callings and Employments Act, 1975 - https://www.mahagst.gov.in/public/uploads/mvatservices/1760346808Maharashtra%20Profession%20Tax%20Act%201975.pdf
- **[S27]** Delhi Labour Department, Time Frame (Delhi Labour Welfare Board) - https://labour.delhi.gov.in/labour/time-frame
- **[S28]** Maharashtra Labour Welfare Fund Act, 1953 - https://old-lj.maharashtra.gov.in/Site/Upload/Acts/Act-No-40-of-1953-29-05-26.pdf
- **[S30]** Income Tax TDS overview (deposit deadlines, Form 16) - https://www.incometaxindia.gov.in/documents/20117/42998/Tax-Deduction-at-Source-TDS_2026-03-19_04-48-24_a787f2_en.pdf/64a334e1-711d-d69e-dce8-d67b1756907f
- **[S32]** ESIC special provisions - https://esic.gov.in/special-provisions
- **[S33]** NPCI NACH product overview - https://www.npci.org.in/what-we-do/nach/product-overview

---

*End of report. Research date: 21 December 2026. Product behaviour can change; re-check the product help centres and statutory portals before relying on any detail.*
