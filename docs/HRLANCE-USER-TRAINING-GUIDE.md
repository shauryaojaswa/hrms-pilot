# hrlance — Plain-English Training Guide for Non-Technical Users

**Who this guide is for:** business owners, HR staff, payroll makers, payroll approvers, and employees who use the **hrlance** website and are **not technical**. You do **not** need to know programming, databases, Excel macros, or cloud servers to follow this guide.

**What the product does in one sentence:** hrlance keeps each company's employees, salaries, attendance, leave and documents in one place, calculates statutory Indian payroll (PF, ESI, professional tax, TDS, labour welfare fund, bonus, gratuity) using fixed rules, and produces payslips and government/bank files with clear checks along the way.

---

## How to use this guide (jump straight to your part)

| You are… | Read these sections first | Your most-used menu items |
|---|---|---|
| **Business owner** | 1, 2, 3, 8 (payroll approvals & monthly routine), 9 (safety rules), 12 (domain) | `Dashboard`, `Payroll`, `Reports`, `Missing documents` |
| **HR person (employee data, attendance, documents)** | 1, 2, 4, 5, 6, 7 (attendance), 11 (common messages) | `Employees`, `Salary import`, `Attendance`, `Missing documents`, `Setup` |
| **Payroll maker (the person who prepares a run)** | 1, 2, 7 (payroll preview & New run), 8, 11 | `Pre-flight validation`, `Payroll`, `Reconciliation`, `Compliance` |
| **Second approver (the person who signs off payroll)** | 1, 2, 8.4 (Approve and Lock), 9.1 (two signatures rule) | `Payroll` |
| **Employee (checking your own payslip, leave, documents)** | 1, 2.3, 10 (Employee self-service) | Bottom tabs `Home`, `Payslips`, `Leave`, `Attendance` |

**A note on menus:** the left-hand menu (or bottom tabs on a phone) only shows items your login is allowed to use. If you cannot see a menu item that this guide mentions, your login does not have that permission yet — ask the person who manages users/roles for your company to grant it. **Never borrow someone else's login**, especially for payroll approval (section 8.4 explains why).

---

## 1. Getting in: opening the website and signing in

### 1.1 Which web address to open

- **Once `hrlance.in` is switched on (your real domain):** open **`https://hrlance.in`** in Chrome, Edge or Safari and bookmark it. Typing `www.hrlance.in` also works — it forwards to `hrlance.in`.
- **Right now, before the domain switch has been run:** the live site is still on the temporary CloudFront address. The domain has not been switched yet because only someone logging into the registrar can change nameservers. Section 12 explains this in plain words and shows how to finish it later with zero commands for you.

Always check the padlock / `https://` at the start of the address bar before typing a sign-in credential.

### 1.2 Signing in with your work account

1. Open the site and click **`/login`** if it is not already on screen (page title **Sign in**).
2. Click **Continue with your work account**.
3. You are taken to your sign-in provider's page (Amazon Cognito hosted sign-in screen) — that is normal: hrlance never handles your main sign-in form itself.
   - Enter your work **email** and your **account password** (type it only on that sign-in page).
   - **Forgot your password?** Click **Forgot your password?** on that hosted sign-in page. It emails a one-time reset code to your email inbox using Cognito's built-in mailer (this works independently of marketing/bulk email settings). Enter the code, set a new password, and sign in.
4. After signing in, you come back to **Dashboard** at `/`.

### 1.3 First-time employees with an invite code

When HR issues you an invite code, you link your own login to your employee record yourself:

1. Open `/login`.
2. Scroll to the box titled **Have an invite code?**.
3. Type or paste the code into the **Invite code** field (the format on screen looks like `ABCD-EFGH-JKLM-NPQR-STUV`).
4. Click **Redeem my invite code**.
   - The code is **single-use and expires** — redeem it while it is fresh. If it says `EXPIRED`, `ALREADY_USED` or asks for a matching email, contact your HR person for a fresh code instead of trying repeatedly.
5. Once redeemed, sign in normally. Your account is now linked to your employee record, so you will see your own `Home`, `Payslips`, `Leave` and `Attendance` pages.

---

## 2. Finding your way around (menus in plain English)

The left-hand menu groups pages into three sections on the admin side (`Run payroll`, `People`, `Settings`). Here is what each item actually means in everyday words:

| Menu group | Menu label | What you use it for |
|---|---|---|
| **Run payroll** | `Payroll` | Your list of payroll runs — create a new run, check status, open a run to approve, lock, and download salary registers and payslips. |
| | `Pre-flight validation` | Runs a pre-check for a chosen month and lists what is missing or wrong before you pay anyone. |
| | `Reconciliation` | Compares payroll figures against bank/other statement files and lets a person classify differences. |
| | `Compliance` | Statutory compliance calendar and compliance-related views. |
| **People** | `Employees` | List of people in this company — search by code or name, add a person, open a person's record. |
| | `Salary import` | Imports the salary register Excel file (`.xlsx`) with an **Effective from** date. |
| | `Attendance` | Monthly attendance grid per employee (present, half, absent, LOP, leave, weekly off, holiday). |
| | `Leave` | Leave requests, balances and leave types. |
| | `My team` | A manager's view of their own team members. |
| | `TDS desk` | Employee tax declaration work queue (what is declared vs outstanding). |
| | `Reports` | Reports hub (headcount, employee master, joiners/leavers, leave balances, attendance, documents). |
| | `Missing documents` | Live list of who has not submitted required documents (or whose documents are not verified / rejected / expired). |
| **Settings** | `Setup` | Master data setup hub (legal entities, work locations, departments, designations, etc.). |
| | `Company logo` | Upload your company logo and set your company name shown in the header. |
| | `Employee fields` | Custom fields you want on employee records. |
| | `Employee code rule` | Format rule for employee codes (for example how codes are shaped and numbered). |
| | `Document checklist` | Which documents your company requires and for which kinds of employees. |
| | `Component catalogue` | Salary component list (Basic, HRA, allowances, deductions). |
| | `Cycle & periods` | Payroll cycle and period settings. |
| | `Audit trail` | Read-only history of important actions. Entries cannot be edited or deleted. |

### 2.1 Switching between companies

If you belong to more than one company in hrlance, use the **company switcher** near the top of the page to pick the company you are working on. Always glance at the company name shown on screen before importing a file or starting payroll — hrlance keeps every company's rows strictly separated on the server, and importing into the wrong company means you imported for the wrong business.

### 2.2 Setting your company name and logo (once per company)

1. Open **`Company logo`** (`/setup/branding`).
2. Upload your company logo file and set your company display name, then save.
3. The top-left header (`BrandMark`) shows your company name and logo for your company's users, while the product itself is named **hrlance**.

---

## 3. Five golden rules before you click anything

1. **Preview never writes.** Screens like **Payroll preview** (which carries a yellow **`Writes nothing`** badge) and **Preview workbook** only show what *would* happen. Nothing is saved to people or payroll until you click a **Commit** or **Create** button.
2. **Fix `Rejected` and `Needs decision` rows before paying.** Rejected rows are never written. Rows marked `Needs decision` wait for a human to choose what to do.
3. **Two different people for payroll approval ("maker-checker").** The person who created a payroll run **cannot** be the person who approves it. Just like two signatures on a cheque, Person A prepares and Person B approves.
4. **Lock means freeze.** Approving signs off the numbers; **Lock** freezes the run permanently. You cannot lock before approving — the page itself tells you `Approve the run before locking it.`
5. **"UNVERIFIED" is an honest label, not an error.** Statutory files (EPFO ECR, ESI, Form 24Q, bank layouts) are marked **UNVERIFIED** until the relevant government portal or bank has validated them. It means: *formatted by our software, not yet stamped by the outside authority.* Always have your CA/team upload and validate on the official portal before filing.

---

## 4. Adding employees (one by one, CSV, or Excel workbook)

There are **three** ways to add employees. Pick the one that matches your file — this avoids the most common beginner confusion.

### 4.1 One person by hand

1. Go to **`Employees`** (`/employees`).
2. Click **Add employee** (top right).
3. Fill the employee form on `/employees/new` (name, employee code, joining date, date of birth, gender, work location, employment type, etc.) and save.
4. You land on the employee's detail page. From here you can open salary, documents, bank accounts, loans and onboarding for that person.

### 4.2 Bulk CSV import (the `Import` button on `Employees`)

The **`Import`** button on the top of the `Employees` page opens **`/employees/import`** — this page reads **CSV text files (`.csv`)**, not `.xlsx` workbooks.

- Columns it looks for include `employee_code` (required), `name` (required), `date_of_joining` (required, `YYYY-MM-DD` like `2024-02-01`), plus optional `date_of_birth`, `gender` (`MALE` / `FEMALE` / `OTHER`), `state_code` (two letters like `MH`, `WB`, `DL`), `ctc` (annual CTC in **rupees**), `account_number` and `ifsc`, attendance columns (`date`, `status`, `worked_minutes`, `ot_minutes`), and tax declaration columns.
- It shows which required headers are missing before you upload. Upload the CSV and review the import summary and row messages it returns.

**Tip for a `.xlsx` Excel workbook:** do not use the CSV `Import` button above — use section 4.3.

### 4.3 Importing a real `.xlsx` onboarding Excel workbook (recommended for register workbooks)

Open **`/employees/import-v2`** (page title **Import employees from a workbook** — open it from your menu/links, or type your site address followed by `/employees/import-v2` in the address bar). Its subtitle says exactly what it does: *"Upload the onboarding Excel file, review what it will do, then commit it. Nothing is written before Commit."*

**Step 1 — `1 · Upload`:**
1. Under **Workbook (.xlsx)** choose your `.xlsx` file.
2. In **Work location** pick where these employees work (required — the page says *"Choose a work location - the API will not stage employee rows without one"*). If different tabs are for different states, check the mapping options on screen for per-sheet locations.
3. Pick **Default employment type** (`REGULAR` for normal staff, or the apprentice/contract option that applies).
4. Click **Preview workbook**.

**Step 2 — `2 · Preview` ("Nothing has been written yet"):**
You see five count cards:
- **To create** — brand-new people who will be added.
- **To update** — existing codes whose details will be filled in.
- **Unchanged** — already matching, nothing to change.
- **Needs decision** — possible matches the computer refuses to guess about (for example a name that looks like someone already on file). A person must decide.
- **Rejected** — rows with missing codes or invalid data that **will not be written**.

Under **Rows** every row shows sheet, Excel row number, code, name, outcome badge (`Create`, `Update`, `Unchanged`, `Needs decision`, `Reject`) and reason.

**If `Needs decision` is more than zero:**
- In **Rows needing your decision**, for each row choose one of the buttons shown:
  - **Resolve row … as new** (if this really is a new person),
  - **Link row … to …** (if this row belongs to an existing employee shown on the button), or
  - **Skip row …** (leave this row out of this import).
- You can also click **Download rows (Excel)** to review rows in Excel offline.
- Clicking **Commit import** before decisions are handled only commits what is eligible; skipped/unresolved/rejected rows are **not** created. (You can use **Start over** to begin the screen fresh.)

**Commit when ready:**
1. Read the summary sentence above the buttons (it tells you in plain numbers how many will be created, filled, left unchanged, or not written).
2. Click **Commit import**.
   - If you double-click or retry an already-committed batch, the result page tells you *"This import had already been committed … and nothing was written twice."* Duplicate protection is built in.

**Step 3 — `3 · Result`:**
- Check **Created**, **Updated**, **Unchanged**, **Rejected** and **Failed** cards. If **Failed** has rows listed under **Rows the API refused**, each row's reason is shown — fix those rows in your source file and import again.
- Click **Download rejected and needs-decision (Excel)** to get just the problem rows to fix.
- Handy links right on the result screen: **Upload employee documents** and **Issue login invites on the Employees page**.

**Privacy promise built into the product:** Aadhaar numbers imported in an onboarding workbook are encrypted at rest. When uploading document scans later, matching is done by **employee code — never auto-linked to Aadhaar number**.

---

## 5. Entering salaries correctly (rupees in Excel, exact paise inside)

hrlance stores every amount internally as exact integer paise (for example ₹15,000.00 is stored as `1500000` paise — never a floating-point decimal that can round wrong). **On screen and in the salary Excel template you work in rupees.**

### 5.1 Setting salary for one employee by hand

1. Open **`Employees`** → click the person's name/code to open their detail page → open their **salary** page (`/employees/<id>/salary`).
2. Add a salary version with its **Valid from** date and components (Basic, HRA, allowances). Each salary version is dated — changing next month's salary does not rewrite last month's frozen payroll history.

### 5.2 Importing the salary register Excel file (`.xlsx`)

1. Click **`Salary import`** in the menu (`/employees/import-salary`).
2. Choose your file under **Salary register file (.xlsx)**.
   - Standard headers are things like `Emp_Code` (employee code), `Basic + DA`, `HRA`, `Mobile`, `TA`, `Washing Allowance`, etc. Use the template headers rather than renaming columns.
   - Write amounts in rupees: plain numbers like `15000` or two-decimal amounts like `15,000.50` both convert exactly. Do **not** type formulas (`=B2+C2`) or values with more than two decimals — hrlance refuses formulas and excess precision so nobody is paid a rounded guess.
3. **Fill in `Effective from` (required date).** This is the date the new salary takes effect. The system **refuses to invent an effective date** — leaving it blank returns an error on purpose so salaries never take effect on a surprise date. Leave **Sheet name (optional)** blank unless your salary table is on a non-standard tab name.
4. Click **Preview salary import**.
5. On **`2. Review preview and commit`** read the line:
   `New versions: X · Updates: Y · Already unchanged: Z · Rejected: W`.
   - The table shows **Monthly components (Rs)** in rupees and any reason for rejected rows.
   - If a `Fixed Inhand` column is present, note it is shown as a **check** (`Fixed Inhand check (never a component)`) — it compares against computed in-hand pay rather than being double-added as a salary component.
6. Click **Commit salary import**.
7. After commit, re-run **Preview salary import** on the same file with the same **Effective from** date to verify: the screen itself suggests this — every row should come back **`Unchanged`** and **no second salary version is created**. If the screen says `Already committed: re-commit wrote nothing new`, your earlier click worked.

---

## 6. Bank accounts and employee documents

### 6.1 Bank accounts (two-person approval)

- On an employee's detail page, open the **Bank accounts** section to add their account holder name, account number, IFSC and bank name, and mark the primary account. The list shows a `Primary` badge on the primary account.
- A bank account added by one user must be **approved by a different user** before it becomes `ACTIVE` (the same maker-checker discipline as payroll).
- **Why payroll bank files refuse when one person has no bank account:** the bank file generator refuses to produce a partial file silently leaving out net-payable employees. If you see a message listing employees with `no ACTIVE primary bank account`, do not delete employees from the run — fix their bank accounts (or handle them deliberately by HR procedure) first.
- Bank account numbers are masked in normal views (shown like masked digits), never displayed in full on screen.

### 6.2 Employee documents and the Missing documents report

- Documents can be uploaded individually from an employee's page (`/employees/<id>/documents`), in bulk via `/documents/bulk-upload` (`Upload employee documents`), or by employees themselves on `/self/documents`.
- **Accepted file types are real PDF, PNG or JPEG — checked by file bytes, not filename.** A Word file (`.docx`), GIF, SVG or HTML page renamed to `.pdf` is refused with a clear message. This is a security feature protecting payroll records.
- **Documents for Aadhaar or PAN need the identifier and a privacy consent** for the correct purpose (`EMPLOYEE_DOCUMENT_COLLECTION`). If upload says consent is missing or wrong purpose, record the privacy notice and consent in `/privacy/console` (or have the employee consent in their own flow) first.
- **Read status badges literally:**
  - `Uploaded` / `PENDING_UPLOAD` or `NOT_VERIFIED`: the scan is on file, **an outside authority has NOT verified the identity number on it.** Without a licensed verification provider, hrlance never claims a document is verified.
  - Virus status: files are scanned before storage (ClamAV). A file that fails its virus scan is refused and never stored.
- Open **`Missing documents`** (`/reports/documents`) to see, live, every employee with a gap. Use the status filter dropdown — options are `Any gap`, `Missing`, `Not verified`, `Rejected`, `Expired`, `Withdrawn`. The CSV, Excel and PDF download buttons on that page download the **exact same filtered report** you see on screen (useful to hand to your team or post on a notice board).
- Set what your company requires on **`Document checklist`** (`/setup/documents`).

---

## 7. Attendance: importing, checking, and locking

Payroll is only as right as attendance. In hrlance, an employee with missing attendance is flagged (and runs can be refused depending on policy — the payroll page lists **Employees not ready to pay**). `requireLockedAttendance` is off by default, but locking attendance after checking is still good monthly hygiene so numbers cannot shift underneath payroll.

### 7.1 Reading the Attendance grid (`/attendance`)

The monthly table columns mean:
- **Present** — worked full day; **Half** — half day; **Absent** — absent.
- **LOP leave** — **Loss of Pay** leave (unpaid days off; these reduce paid days).
- **Paid leave** — paid leave taken.
- **W/Off** — weekly day off (e.g. Sunday).
- **Holiday** — company holiday.
- **On duty** — working away from normal workplace (field duty/tour).

### 7.2 Importing attendance from Excel (`/attendance/import`)

1. Open `/attendance/import` (**Import attendance**) — you can reach it from the **Actions** menu on the Attendance page.
2. Click **Download template** if you need a clean file. Two formats are understood: a simple row-per-day register or a **wide month matrix** (one row per employee with a date column per day and totals).
   - In the wide matrix day cells use single letters: **`P`** = present, **`A`** = absent, **`O`** = weekly off, **`H`** = holiday, with matching summary totals columns (like `Total P`). If day letters and totals do not match, the summary mismatch is reported instead of guessed.
3. Upload the file and review the result (`rowsImported`, errors). If errors are listed, click **Download row errors** to get an Excel file showing exact row numbers and messages, fix those rows in Excel, and upload again.

### 7.3 Checking missing days and locking (`/attendance/lock`)

1. Open `/attendance/lock` (**Lock attendance**).
2. The table shows each employee's **Recorded** days, **Missing** count and **Missing dates**.
3. Chase up attendance for employees with non-zero **Missing** days first.
4. When satisfied, click **Lock period** and confirm. Once locked, attendance for that period is frozen against silent edits while payroll runs and is approved.

---

## 8. Running monthly payroll — from preview to payslips

Here is the whole monthly cycle in one picture:

```text
1. Attendance & salaries ready -> 2. Pre-flight validation (/validation)
             -> 3. Trial check: Payroll preview ("Writes nothing")
             -> 4. Create payroll run ("New run" -> "Create")
             -> 5. Review blockers, warnings & variance
             -> 6. SECOND PERSON clicks Approve (maker-checker)
             -> 7. Lock (freezes the run)
             -> 8. Download salary register, payslip ZIP & statutory files (UNVERIFIED)
             -> 9. CA/bank portal upload & validation outside hrlance
```

### 8.1 Pre-flight check (`/validation`)

Click **`Pre-flight validation`** (`/validation`), choose the month/period and run the check. Read any **BLOCKER** items first — blockers mean the run is not ready (for example missing salary version or missing statutory input). Fix what you can on employee records, then run the check again.

### 8.2 Try a risk-free Payroll preview (`/payroll/preview`)

Open **`/payroll/preview`** — titled **Payroll preview** with a **`Writes nothing`** badge.
1. Select the period and the employees to test (one, a few, or all).
2. Review **Gross**, **Deductions**, **Net**, **Payable days**, **LOP days** per person, plus **Blockers** (red — must fix before run) and **Warnings** (amber — review and understand).
3. Nothing is saved. Use this to spot wrong salary versions or missing attendance before creating a real run.

### 8.3 Create the payroll run (`/payroll` → `New run`)

1. Open **`Payroll`** (`/payroll`, page heading **Payroll runs**). You see a table with columns `Period`, `Status`, `Gross`, `Deductions`, `Net`, `Employees`, `Blockers`, `Warnings`, `Hash`.
2. Click **New run** (top right). A guided dialog opens.
3. **Step 0 — `Before you run`:** read the checklist on screen, including **Employees not ready to pay** and **Findings to acknowledge** and links to check attendance, TDS declarations, loans, leave regularizations. Click **Continue** (or **Cancel** to back out).
4. **Step 1 — Period & type:**
   - **Stored period (optional):** if a period already exists, pick it from this dropdown to fill dates automatically — or type dates below manually.
   - **Period start** and **Period end**: exact dates like `2026-11-01` and `2026-11-30` (format `YYYY-MM-DD`). A normal monthly period must match your payroll calendar frame.
   - **Financial year:** Indian April–March format like `2026-27` (for November 2026, April 2026–March 2027 is `2026-27`).
   - **Run type:** leave on regular monthly type (`REGULAR`) for ordinary monthly salary. Special settlement/full-and-final types (`Employees to settle`) are only for exiting employees' final dues and ask you to pick the leavers and fill `noticePayDays` / `leaveEncashmentDays`.
5. Click **Create**. Creating enqueues computation for the payroll workers (or computes and shows the run) — you will be taken to or see the run on `/payroll`.
   - **Same-period protection:** hrlance refuses a second active run for the same period and type (`409` conflict). That is your double-pay protection, not a crash — open the existing run instead of trying to make another one.

### 8.4 On the run page: review, Approve, Lock

Open the run (page `/payroll/runs/<id>`):
- A status stepper line shows where the run is in its life (`COMPUTED` → `PENDING_APPROVAL`/`APPROVED` → `LOCKED` progression).
- **Review numbers carefully before approving:**
  - Check total **Gross**, **Deductions** and **Net**, employee count, **Blockers** and **Warnings**.
  - Review **Variance vs previous run** (what changed compared with last month, by employee and component). You can classify differences as `DATA` (input changed, e.g. attendance/allowance), `RULE` (rule/statutory change) or `BUG` (something looks wrong to investigate before paying!).
  - If blockers exist, approval is refused until fixed. If warnings exist, they must be acknowledged explicitly in the approval dialog.

**The Approve step (must be a different person from the creator):**
1. Sign in as the **second person** (holder of the approve permission), not the person who clicked **Create**.
2. Click the **Approve** button at top right (or click it directly; if greyed out, read the small grey reason line right under the buttons — it starts with `Approve: …`).
3. In the **Approve payroll run** dialog, acknowledge the warnings listed and click **Approve** to confirm.
   - If the wrong person clicks approve, hrlance refuses with maker-checker enforcement (you will see an error like `Approve failed (maker-checker?)` / HTTP 400). That protection stops one person from running and signing their own payroll unilaterally.

**The Lock step:**
1. Once status is approved, click **Lock**.
2. Confirm in the **Lock run** dialog (`"Locking freezes the run. Continue?"`) by clicking **Lock**.
3. Locked runs have locked exports marked with `x-hrms-run-locked: true` headers — frozen records for audit and filings.

### 8.5 Downloading salary registers, payslips, and statutory files

On the run page (`/payroll/runs/<id>`):
- **`Exports ▾`** dropdown (header) and the export card offer verified download buttons:
  - **Download salary register (Excel)** — cross-check the bottom **`Total`** row's **Net pay** against expected bank payout total.
  - **Download salary register (PDF)** and **Download salary register (CSV)**.
  - **Download per-day rate view (Excel)** and **Download per-day day view (Excel)**.
  - **Download all salary slips (ZIP)** — ZIP of payslip PDFs (`PK` zip archive). Each payslip PDF is password-protected; each employee can see their own PDF password on their own `Payslips` screen (section 10.2).
- Statutory exports (EPFO ECR, ESI, professional tax, LWF, Form 24Q, employee register) carry `UNVERIFIED` status on purpose:
  - **Send them to your CA / compliance person.** They must validate ECR on the EPFO portal, ESIC on the ESIC portal, and TDS `24Q` through FVU/official utilities before submission.
  - Do not claim to management or staff that government filing is complete just because the download succeeded — downloading a file and filing it on a government portal are two separate steps.

### 8.6 Bank payment file and why "Send" is disabled

- Bank files are generated from locked/approved payroll runs with **ACTIVE primary bank accounts** and cross-foot to the net pay total (`controlTotalPaise == sum(lines)`).
- Until your specific bank's file layout is officially confirmed by the bank and the `bank_payment` feature flag is enabled, the **Payout** tab states:
  *"Bank formats are UNVERIFIED — payout is disabled until a bank validates the file layout."*
- That is deliberate safety: nobody's salary is sent into a wrong bank template by accident. Download the file for your bank/CA, have the bank confirm the layout, and upload payouts through your bank's official business portal.

---

## 9. Reconciliation, compliance, TDS and audit (plain meaning)

- **`Reconciliation` (`/reconciliation`):** after or alongside payroll, compare your computed payroll against an external bank/payroll statement CSV. Differences are listed and a human classifies why (`DATA` input difference, `RULE` calculation rule difference, `BUG` suspected software issue). Use it during parallel payroll runs (running your old process alongside hrlance for one cycle and comparing every employee's net pay to the rupee).
- **`Compliance` (`/compliance`):** compliance calendar and statutory tasks so due dates for PF/ESI/PT/TDS filings do not sneak up on you. Your CA still files on government portals.
- **`TDS desk` (`/employees/tds`):** queue of employee tax declarations — what has been declared, what is outstanding, and decisions HR needs to make.
- **`Audit trail` (`/audit`):** append-only, hash-chained log of important actions. Neither a user nor an AI assistant can delete or edit past audit entries — you can prove what happened and when.

---

## 10. Employee self-service (for employees using hrlance themselves)

When you sign in with an account that has been linked to your employee record (via `Redeem my invite code` on `/login` or HR binding), you get the employee menu with tabs/links:
`Home` (`/self`), `Payslips` (`/self/payslips`), `Leave` (`/self/leave`), `Attendance` (`/self/attendance`), `Documents` (`/self/documents`), `Onboarding` (`/self/onboarding`), `Tax` (`/self/tax`), `Letters` (`/self/letters`).

### 10.1 Seeing your own details only

You only ever see **your own** profile, payslips and documents. The self-service pages do not even take an employee ID in the web address — the server reads it from your signed session. Even if you change numbers in the URL, you cannot see a colleague's payslip.

### 10.2 Downloading and opening your payslip PDF

1. Open **`Payslips`** (`/self/payslips`) — subtitle *"Every payslip your employer has run for you, newest first."*
2. At the top, a card titled **The password for your payslip PDF** shows the personal password that unlocks your payslip PDFs, with a copy button next to it.
3. Find the month you want and click its download button. A green/notice message confirms `Saved <file name>. Open it and type your payslip password when your PDF reader asks for it.`
4. Open the downloaded PDF in any PDF reader (Adobe Acrobat Reader, browser PDF viewer, Edge) and type that password when asked.
5. **Good privacy habit:** your payslip contains salary and bank details. Do not forward your payslip password to group chats. HR/manager views do not show you other employees' PDF passwords.

### 10.3 Leave, attendance, tax and documents for employees

- **`Leave` (`/self/leave`):** apply for leave and view your balances/requests; managers can view team items on **`My team`** (`/manager`).
- **`Attendance` (`/self/attendance`):** view your own attendance days and status.
- **`Documents` (`/self/documents`):** upload requested documents (PDF/PNG/JPG — and for Aadhaar/PAN upload, supply the identifier plus consent where prompted). Remember uploads are marked not verified until a provider confirms them.
- **`Tax` (`/self/tax`):** submit/view your tax declarations and regime information for HR review.
- **`Letters` (`/self/letters`):** view/download letters your employer has made available.
- If a self page shows **account not linked** (`NotLinkedCard`), your login is not yet tied to an employee record — ask HR for an invite code and redeem it on `/login`.

---

## 11. Using AI helpers safely with hrlance

hrlance is built so an AI assistant (like the agent guide on `/agents.md` explains) can safely **help you read, draft and check** — but **cannot** replace human sign-off:
- An AI helper **may** read what a signed-in human is allowed to read, draft payroll for a period, report blockers/warnings, and help reconcile.
- An AI helper **may not approve, lock or export a payroll run** on your behalf, may not reach another company's data, and **may never edit or delete audit entries**.
- In plain words: let AI help you find mistakes and prepare lists, but keep your human hands on **Approve**, **Lock** and **Export**.

---

## 12. Common messages and what to do (no panic guide)

| What you see on screen | What it means in plain words | What to do |
|---|---|---|
| `CODE_MISSING` / row rejected for missing code on import | That Excel row has no employee code (or only blank code) | Fill a unique employee code for that person and import again. Rejected rows were never written. |
| `Needs decision` on import preview | hrlance found someone who looks similar to an existing person and refuses to guess | Click `Resolve row … as new` if truly new, `Link row … to …` if it is the same person, or `Skip row …` — then commit. |
| `MONEY_FORMULA` / refuses cell starting with `=` or `+` | The Excel cell holds a formula, not a fixed typed amount | Open Excel, copy that cell and **Paste Values** so it becomes a plain number like `15000`, then save and re-preview. |
| `MONEY_PRECISION` / more than 2 decimals | Amount has fractions smaller than one paisa (e.g. `1500.125`) | Round to 2 decimals in rupees in Excel yourself so a human decides the rounding. |
| `MONEY_NEGATIVE` / negative amount refused | A negative salary amount was entered | Enter positive earnings in earning columns and deductions in deduction columns. |
| Salary import returns `400` before reading rows | `Effective from` date was left blank | Fill the **Effective from** date and click **Preview salary import** again. |
| `Approve: …` button greyed out or `Approve failed (maker-checker?)` | Run has blockers, warnings unacknowledged, or you are the same person who created the run | Fix blockers / acknowledge warnings, and have the **second approver** sign in and click **Approve**. |
| `Lock: Approve the run before locking it.` | Tried to lock before approval | Complete **Approve** first, then click **Lock**. |
| `409` / `the request conflicts with a record that already exists` on New run | An active payroll run for that period already exists (double-pay protection) | Open the existing run from the `Payroll runs` table — do not create a duplicate. |
| Bank file refused: `no ACTIVE primary bank account` for named codes | One or more net-payable employees lack an approved primary bank account | Add/approve bank accounts by a second user until `ACTIVE`, then generate the bank file again. |
| Document upload refused: not a PDF, PNG or JPEG | Filename says `.pdf` but bytes are a text/GIF/Word/HTML file | Convert/export the genuine document as a real PDF (or save a real PNG/JPG scan) and upload that. |
| Upload Aadhaar/PAN refused for missing consent | Privacy consent for document collection is not recorded | Record consent with purpose `EMPLOYEE_DOCUMENT_COLLECTION` through the privacy flow, then upload. |
| Document says `NOT_VERIFIED` | Scan is uploaded, but no official provider has confirmed the ID number | Treat it as on-file-unverified; verify manually through official channels or your provider. Do not assume it is verified. |
| `429` / `Too many requests` / rate limit message | Too many rapid clicks or uploads in one minute from one user | Wait 60 seconds, then try once. Do not keep refreshing rapidly. Every 429 carries a `Retry-After` hint. |
| `500` or `internal error` (should never happen for normal bad input) | Unexpected server-side fault (not caused by a simple typo — bad dates/codes are refused cleanly as 400) | Note the time and page, retry once after a minute, and report to your technical helper with the page address (never paste employee PAN/Aadhaar into tickets). |

---

## 13. A simple monthly routine for an HR/payroll team (checklist you can print)

Use this order every month:

- [ ] **1. People changes:** Add joiners and update exits/transfers (`Employees` → `Add employee` or `/employees/import-v2` preview → fix `Needs decision` → `Commit import`).
- [ ] **2. Salary changes:** Import or enter salary versions on `Salary import` with explicit **Effective from** (re-preview after commit to confirm `Unchanged`).
- [ ] **3. Bank accounts:** Ensure new/updated bank accounts are approved by a second person (`ACTIVE` primary).
- [ ] **4. Documents check:** Review `Missing documents` (`/reports/documents`) and send chasers; upload scans by employee code.
- [ ] **5. Attendance:** Import attendance (`/attendance/import`), fix row errors, review month grid (`/attendance`), check `/attendance/lock` `Missing` counts and **Lock period**.
- [ ] **6. One-time extras (incentives/deductions for the month):** Use the one-time entries Excel card on the `Payroll runs` page (`One-time entries Excel file` / `Payroll period for one-time upload`), reviewing row outcomes before applying.
- [ ] **7. Pre-flight:** Run `Pre-flight validation` (`/validation`) for the month and clear blockers.
- [ ] **8. Trial run:** Check numbers on `Payroll preview` (`/payroll/preview`, `Writes nothing`).
- [ ] **9. Official run:** `Payroll` → `New run` → `Continue` → dates & `REGULAR` → `Create`. Review warnings and `Variance vs previous run` — classify differences.
- [ ] **10. Second person signs:** Have the second approver log in → open run → `Approve` (acknowledge warnings) → `Lock`.
- [ ] **11. Downloads & CA handover:** Download salary register (Excel/PDF) and all payslips (ZIP), plus statutory exports marked `UNVERIFIED`. Hand statutory files to CA to upload/validate on EPFO/ESIC/FVU portals.
- [ ] **12. Bank payout outside hrlance:** Once bank layout is confirmed by bank, upload bank file through the bank's official business portal; verify bank control total equals payroll net total.
- [ ] **13. Employee questions:** Employees download their own payslips and copy their own PDF password from `/self/payslips`. Parallel compare with your previous payroll process during the first transition month using `/reconciliation` until your CA signs off parity.

---

## 14. About `hrlance.in` and moving to it later (zero-code instructions for you)

You asked for `hrlance.in` hosting and the site named **hrlance** — here is where things stand and what is required from you **without writing a single line of code**:

1. **Already done for you on AWS:** the site code is rebranded `hrlance` and CI-tested (`15/15` checks green), container images are built and stored in AWS, and the DNS zone + SSL certificate + protected mail settings for `amit@hrlance.in` are already created in AWS. **Production today is unchanged and healthy on the temporary CloudFront URL.**
2. **Only you can log in to your domain registrar:** we never want your Google/Squarespace password or reset codes.
   - Go to **`https://domains.squarespace.com/`** and sign in (you can use **Continue with Google** with **`amit@hrlance.in`** — your Google Workspace mailbox password is typed **only on Google's own login page** — or email + password using **Forgot password?** where the reset link goes to your **`amit@hrlance.in`** inbox).
   - If `hrlance.in` does not show up under `amit@hrlance.in`, sign out and log in with **the Google account you originally bought `hrlance.in` with last year**.
3. **Paste just these 4 nameservers** in `hrlance.in` → **DNS** → **Nameservers** → **Custom nameservers** (replacing the four `ns-cloud-*.googledomains.com` ones), then click **Save**:

```text
ns-1302.awsdns-34.org
ns-18.awsdns-02.com
ns-1985.awsdns-56.co.uk
ns-710.awsdns-24.net
```

4. **Then you have two effortless options:**
   - **Simplest:** come back to this chat and write **`done`**. I run the verified runner (`tools/domain-cutover/hrlance-cutover.mjs --apply`) and supervise every step to live HTTPS on `https://hrlance.in`, checking `amit@hrlance.in` mail records along the way.
   - **Or give it to any technical helper:** hand them this one file path in the repo — **`tools/domain-cutover/README.md`** — which has a read-only test command and one run command (no technical decisions left to guess).

Once cutover finishes, bookmark **`https://hrlance.in`**. Your existing employee and company data stays intact on the database — moving the web address does not erase or copy employee records.

---

### One-page quick card (print on a single sheet)

- **Sign in:** `https://hrlance.in/login` → **Continue with your work account** (forgot password → email code on sign-in page). New staff → **Invite code** → **Redeem my invite code**.
- **Add people (Excel):** open `/employees/import-v2` → choose file + **Work location** → **Preview workbook** → resolve `Needs decision` → **Commit import**.
- **Salary (Excel):** `Salary import` → `.xlsx` + **Effective from** → **Preview salary import** → **Commit salary import** → re-preview shows `Unchanged`.
- **Attendance:** `/attendance/import` upload → `/attendance` review → `/attendance/lock` **Lock period** when `Missing` is handled.
- **Payroll:** `Pre-flight validation` → `Payroll preview` (`Writes nothing`) → `Payroll` → **New run** → **Continue** → dates + FY → **Create** → **Second person clicks `Approve`** → **`Lock`** → downloads (`Download salary register (Excel)`, `Download all salary slips (ZIP)`).
- **Statutory files:** marked `UNVERIFIED` → CA validates & files on EPFO/ESIC/FVU portals.
- **Employees:** `Payslips` (`/self/payslips`) → download PDF + password shown on the same card.
- **Never share passwords or OTPs in chat. Never borrow another person's login to approve payroll.**
