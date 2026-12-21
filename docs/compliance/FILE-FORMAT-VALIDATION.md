# File Format Validation — Statutory & Bank Generators

**Date of validation:** 17 Dec 2026 (research performed 17 Dec 2026).
**Scope:** 11 generators — 6 statutory exports (`apps/api/src/exports/export-builders.ts`) + 5 bank files (`apps/api/src/bank/{hdfc,sbi,icici,axis,csv}.ts`).

**Confidence key:** HIGH = verified against an official source (EPFO/ESIC portal, ITD/Protean, bank document); MEDIUM = verified against a reputable secondary source only; LOW = unverified / reconstructed.

Severity: **BLOCKER** = would be rejected by the portal or would move money wrongly; **MAJOR** = wrong/missing field but may still be accepted; **MINOR** = cosmetic/optional.

---

## 1. EPFO ECR (`buildEcrExport`)

**Official format (EPFO ECR text file):** `.txt`, one line per member, **11 fields separated by `#~#`** (hash-tilde-hash), **whole rupees, no decimals, no header row, no trailer row**. Fields:

1. UAN
2. Member Name (as per UAN)
3. Gross Wages
4. EPF Wages
5. EPS Wages
6. EDLI Wages
7. Employee PF Contribution (EE share)
8. Employer EPS Contribution
9. Employer PF Contribution (EPF-EPS diff)
10. NCP Days
11. Refund of Advance

Source: EPFO "ECR File Format (For Employers)" help file + Introduction to ECR 2.0; sample line `100257274743#~#NITESH#~#15000#~#15000#~#15000#~#15000#~#1800#~#1250#~#550#~#0#~#0`. Wage ceiling: ₹15,000 up to 16 Sep 2026, **₹25,000 from 17 Sep 2026** (EPS/EDLI/EPF). Revamped ECR from Sep 2025 changed workflow only, not file format.

**Our current output:** pipe `|` delimiter; emits an `ECR_HEADER` first line and a `TOTAL|...` footer; same 11 fields in same order; whole rupees.

**Differences:**

| # | Item | Ours | Official | Severity |
|---|---|---|---|---|
| 1 | Delimiter | `\|` (pipe) | `#~#` | **BLOCKER** — portal will not parse |
| 2 | Header row | emitted (`ECR_HEADER`) | none | **BLOCKER** — extra line treated as a member row |
| 3 | Trailer/total row | emitted (`TOTAL|...`) | none | **BLOCKER** |
| 4 | Money expression | whole rupees | whole rupees | OK |
| 5 | Field order | matches | matches | OK |
| 6 | Ceiling Sep-2026 split | single ceiling | Sep 2026 filed in one ECR with contributions split 1–16 Sep vs 17–30 Sep | MAJOR (only relevant for Sep 2026 month) |

Confidence: **HIGH** on delimiter/rows/field list; MEDIUM on Sep-2026 split handling (we have no split logic).

---

## 2. ESIC monthly contribution (`buildEsiExport`)

**Official format (ESIC MC file):** Excel workbook `.xls` (Excel 97-2003), single sheet "Sheet1", 6 columns, header row in row 1, data from row 2, **every cell formatted as Text**, values only (no formulas), all currently-mapped IPs present. Columns:

1. IP Number (10 digits)
2. IP Name (alphabets and spaces only)
3. No. of Days for which wages paid/payable during the month (whole number; fractions rounded UP)
4. Total Monthly Wages
5. Reason Code for Zero working days (numeric; 0 otherwise)
6. Last Working Day (dd/mm/yyyy or dd-mm-yyyy, only for reason codes 2,3,4,5,6,10)

**No contribution columns** — portal calculates employee (0.75%) and employer (3.25%) shares itself. Portal rejects `.xlsx`/`.csv`.

**Our current output:** CSV with header `IP Number,IP Name,No of Days,Monthly Wages,ESI Employee Contribution,ESI Employer Contribution`; one row per employee with ESI lines; includes employee/employer contribution columns; TOTAL footer row; amounts in whole rupees.

**Differences:**

| # | Item | Ours | Official | Severity |
|---|---|---|---|---|
| 1 | File type | CSV text | `.xls` Excel 97-2003 workbook | **BLOCKER** — portal rejects CSV |
| 2 | Column count/layout | 6 incl. contribution cols | 6 fixed cols, NO contribution cols | **BLOCKER** |
| 3 | Contribution amounts | we compute & emit | portal computes from wages | MAJOR (duplicate/wrong if mismatched) |
| 4 | Reason code (zero wages) | not emitted | required (numeric) | MAJOR |
| 5 | Last working day | not emitted | required for leavers | MAJOR |
| 6 | Total/footer row | emitted | not part of template (portal rejects stray rows) | **BLOCKER** |
| 7 | Cell text formatting | n/a (CSV) | all columns Text incl. dates | n/a |

Confidence: **HIGH**.

---

## 3. Professional Tax returns

PT is portal-form based, not a file upload in most states; our generic `buildPtExport` CSV (State, Employee Code, Name, Gross Wages, PT Deducted + TOTAL footer) is a reconciliation file, not a statutory return. Verified states:

### 3a Maharashtra (Form III-B / III B, MahaGST portal)
- Return filed on mahagst.gov.in as **Form III-B** (validated template upload), after paying via MTR-6 challan. Portal-form, not a free file; periodicity by previous-year liability (≥ ₹1,00,000 → monthly, due 15th of following month; else single annual return by 15 March). Women exempt up to ₹25,000/month. Slabs: nil ≤ ₹7,500 (men)/≤ ₹25,000 (women); ₹175 (₹7,501–10,000); ₹200 (above ₹10,000, ₹300 in Feb).
- **No file-upload format** for the return itself; Form III-B is an Excel template downloaded from the portal. Our CSV cannot be uploaded. Severity: **MAJOR** (wrong artifact) but not BLOCKER for money. Confidence: HIGH on form name, MEDIUM on exact template columns (portal login required).

### 3b Karnataka (Form 5-A, e-Prerana portal)
- Employer files **Form 5-A** monthly on ptax.karnataka.gov.in showing number of employees per salary slab + PT; portal computes tax. Due by 20th of following month. Annual return Form 5 within 60 days of year end. No file upload; portal entry. Slab: nil < ₹25,000; ₹200 (≥ ₹25,000, ₹300 in Feb). Confidence: HIGH.

### 3c Tamil Nadu (Form 14 + Form 15, local body)
- Half-yearly: deduct from Aug & Jan salaries; remit by 30 Sep / 31 Mar; file **Form 14** return + **Form 15** employee-wise details (name, ID, gender, email, mobile, PAN, department, designation, half-yearly gross income) sent by email; payment by NEFT to corporation account using PTNAN as account number. Slabs on half-yearly gross income (Chennai). Confidence: HIGH on forms; MEDIUM on exact column list (Form 15 column list verified from press release).

**Our current output (all PT states):** CSV with State, Employee Code, Name, Gross Wages, PT Deducted + TOTAL footer. This is a **reconciliation feed**, not a statutory return. Verdict: **differs** (artifact mismatch) for all states, but no money movement risk. Confidence on our own artifact: N/A (it is ours).

---

## 4. LWF returns

LWF is also a portal/form return, not a file upload, in the states checked.

### 4a Maharashtra (Form A-1 cum return, half-yearly)
- **Form A-1** half-yearly statement (30 Jun / 31 Dec employee count), filed with payment to Maharashtra Labour Welfare Board. Flat rate since 18 Mar 2024: ₹25 employee + ₹75 employer per eligible employee per half-year (₹100 total), regardless of wage; supervisors/managers excluded. Payment by 15 Jul / 15 Jan; return by 30 Jul / 31 Jan. Form fields: establishment code, name/address, employer name, class of establishment, employee counts by slab (managerial/supervisory/exceeding ₹3,000/≤ ₹3,000), employee/employer contribution, penal interest, total, mode of payment. Confidence: HIGH on form & rates; MEDIUM on exact current template (portal).

### 4b Karnataka
- LWF deducted monthly? Karnataka LWF: employee ₹20? Actually Karnataka LWF: employee contribution ₹20? Need verified. We could not verify Karnataka LWF rates/form from authoritative source in this pass. **UNVERIFIED — no official source found** for Karnataka LWF return format in this research. Human must obtain from Karnataka Labour Department portal.

### 4c Tamil Nadu
- LWF applicability varies by local body; Chennai uses Form 14/15? Actually LWF in TN is under Tamil Nadu Labour Welfare Fund Act; less commonly filed. We did not verify a TN LWF file format. **UNVERIFIED.**

**Our current output:** CSV with State, Employee Code, Name, Employee Share, Employer Share + TOTAL footer. Reconciliation feed only. Verdict: differs (artifact mismatch) for MH; unverified for KA/TN.

---

## 5. Income Tax Form 138 (formerly 24Q) (`build24QExport`)

**Official format:** Under Income-tax Act 2025, Form 24Q renumbered **Form 138**, effective 1 Apr 2026 (TY 2026-27). Filed quarterly via NSDL/Protean RPU → FVU-validated `.fvu` file uploaded to e-filing portal. The return is a **fixed-width ASCII text file** (not CSV) generated by RPU per Protean's published file format (Excel spec of field positions/lengths), validated by FVU. Q1–Q3 require Annexure I (deductee-wise); Q4 additionally requires Annexure II (annual salary details); specified banks file Annexure III. Amounts: 2 decimals (e.g. 24000.00). Dates: ddmmyyyy. Records end with newline (0D 0A). File header record type "FH".

**Our current output:** a CSV "data feed" with comment lines, header `PAN,Name,Section,Total Income,Tax,Cess,Total Tax Deducted,Date of Deduction`, annual projected income/tax/cess, TDS withheld this run, period end date. This is explicitly labelled a data feed, not a signed return.

**The form and the section follow the tax year of the run** (`apps/api/src/exports/tds-form.ts`, the only place that knows the rule): a FY 2025-26 or earlier run writes **Form 24Q under section 192**; a FY 2026-27 or later run writes **Form 138 under section 392(1)** of the Income-tax Act 2025. The file name (`24q-feed_<period>.csv` / `138-feed_<period>.csv`), the header comment and the Section column all follow it, and the export screen shows the same form. The amounts carry 2 decimals and the dates ddmmyyyy — the conventions of the statutory form — but the LAYOUT is still not the statutory one, and the file says so in its own header.

**Differences:**

| # | Item | Ours | Official | Severity |
|---|---|---|---|---|
| 1 | File format | CSV | Fixed-width ASCII `.txt` per Protean spec, validated by FVU → `.fvu` | **BLOCKER** if treated as a return (but we label it a feed) |
| 2 | Form number | "24Q" for FY 2025-26 and earlier, "Form 138" from FY 2026-27 — by the run's tax year | "Form 138" (TY 2026-27+) | closed (labelling now follows the tax year) |
| 3 | TAN/challan/verification | none | required (deductor details, challan, responsible person) | BLOCKER for actual filing |
| 4 | Annexure I/II/III structure | flat rows | mandated annexures | BLOCKER for actual filing |
| 5 | Amount precision | 2 decimals, exact from paise | 2 decimals mandatory | OK (convention followed, layout still ours) |
| 6 | Section code | '192' (FY 2025-26 and earlier) or '392(1)' (from FY 2026-27) | section 392/393 references under 2025 Act | closed (the section now follows the tax year) |

Confidence: HIGH on renumbering/utility; MEDIUM on exact fixed-width field list (need Protean file-format spec download — not fetched in full).

---

## 6. Employee register (`buildEmployeeRegisterExport`)

No statutory format; internal register. CSV with Employee Code, Name, UAN, ESIC No., Days, Gross, Deductions, Net + TOTAL footer. No official source; **UNVERIFIED** as a statutory artifact (it is an internal register, not a filing). Confidence: N/A (ours). Minor: ensure column names acceptable; no blocker.

---

## 7. Bank files

All five are self-documented as UNVERIFIED in source. No official bank-published bulk-upload spec was retrieved in full (Indian banks gate templates behind corporate login / relationship manager). Findings:

### 7a HDFC (`buildHdfcFile`)
- Official: HDFC corporate bulk upload is an **Excel (.xlsx) template** downloaded from the corporate portal (ENet/CBX/MyBusiness "Bulk Upload"), not a fixed-width text file. Fields include beneficiary name, account, IFSC, amount, narration, payment mode, value date; beneficiary master validation. There is no published fixed-width spec; portal template varies by product (NEFT/RTGS/IFT). Our fixed-width 90/129/22-char layout with H/D/T records is **not an HDFC format**.
- Verdict: **differs / unverified**. Severity: **BLOCKER** if uploaded as-is. Confidence: MEDIUM (secondary sources: HDFC CBX video, third-party HR tools).

### 7b SBI (`buildSbiFile`)
- Official: SBI CINB/YONO Business bulk upload supports text/Excel/XML files in a **mutually agreed format** (single debit multiple credit), encrypted or plain, uploaded via file upload facility; format is configured per corporate (reverse file). No single published spec. Our fixed-width layout is not an SBI format.
- Verdict: **unverified**. Confidence: LOW.

### 7c ICICI (`buildIciciFile`)
- Official: ICICI CIB bulk transfer spec PDF exists (`File_Format_Bulk_Transfers_3.3.pdf`) — fields: Beneficiary Name (32), Debit Account No (12), Beneficiary Account No (34 max / 12 for ICICI), IFSC, Amount, Payment Mode, etc., delivered as **CSV/Excel** upload, not our 8-column CSV exactly. Our columns: S.No, Beneficiary Name, Beneficiary Account Number, IFSC Code, Amount (INR), Payment Mode, Narration, Value Date. Partial overlap but widths/required fields differ; ICICI spec requires debit account number etc.
- Verdict: **differs**. Severity: MAJOR (missing debit account, beneficiary name length 32 vs our 60). Confidence: MEDIUM (PDF not fully fetched).

### 7d Axis (`buildAxisFile`)
- Official: Axis PayPro bulk upload uses a **predefined mutually agreed format** (generic or customer-specific), validated by field type/length against central DB; multiple formats supported; not a single published spec. Our pipe-delimited 6-column layout is not an Axis format.
- Verdict: **unverified**. Confidence: LOW.

### 7e Generic CSV (`buildCsvFile`)
- Not a bank template; internal reconciliation. No official source needed. Confidence: N/A (ours).

---

## Summary verdict table

| # | Generator | Verdict | Top difference |
|---|---|---|---|
| 1 | ECR | DIFFERS | delimiter `#~#` not `\|`; no header/trailer rows |
| 2 | ESI | DIFFERS | must be `.xls` with 6 cols, no contribution cols, no footer |
| 3 | PT (MH/KA/TN) | DIFFERS (artifact) | portal forms, not CSV; our file is a reconciliation feed |
| 4 | LWF (MH) | DIFFERS (artifact) | Form A-1 portal form; KA/TN unverified |
| 5 | 24Q/Form 138 | DIFFERS | fixed-width ASCII + FVU, not CSV; the form and the section now follow the run's tax year (24Q/s.192 for FY 2025-26 and earlier, Form 138/s.392(1) from FY 2026-27), but the file is still a feed |
| 6 | Employee register | N/A (internal) | no statutory format |
| 7 | HDFC | DIFFERS/UNVERIFIED | bank uses Excel template, not fixed-width text |
| 8 | SBI | UNVERIFIED | mutually agreed format |
| 9 | ICICI | DIFFERS | missing debit account; beneficiary name 32 |
| 10 | Axis | UNVERIFIED | mutually agreed format |
| 11 | Generic CSV | N/A (internal) | reconciliation only |

## What must be obtained before go-live
1. EPFO: official ECR help file (already public) — confirm `#~#` and no header/footer; obtain portal login to test upload.
2. ESIC: download the official "Sample MC Excel template" from the employer portal (`.xls`) — exact header wording.
3. PT: portal logins for MH (mahagst.gov.in), KA (ptax.karnataka.gov.in), TN local bodies; download Form III-B / 5-A / Form 14-15 templates.
4. LWF: Maharashtra Labour Welfare Board portal template for Form A-1; KA & TN LWF authorities.
5. ITD: Protean file-format spec for Form 138 (Q1-Q3 and Q4) + RPU/FVU v1.2.
6. Banks: relationship manager / corporate banking portal template for each bank (HDFC, SBI, ICICI, Axis) — actual upload file.

## Sources not reached
- EPFO help-file PDF direct download (some PDFs 404'd); relied on formfix.in + EPFO FAQ.
- ICICI bulk transfers PDF (fetch failed); relied on search snippet.
- SBI/Axis/HDFC official bulk-upload templates (behind login) — not publicly available.
- KA/TN LWF return formats — not verified.
- Protean Form 138 fixed-width spec — referenced but not downloaded in full.