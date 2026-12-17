# Product & market research — Indian HRMS/payroll for 50–500 employee companies

**Date:** 17 December 2026 · **Author:** product strategy subagent · **Status:** research input for product review
**Scope:** competitor landscape, day-one client needs, 2027 regulatory radar, pricing, backlog, open SME questions
**Method:** vendor pricing pages and primary government notifications read this session; secondary sources only where a vendor page was not reachable. Every claim carries a source URL and a confidence flag.

**Confidence legend**
- **HIGH** — read from the vendor's own pricing page or a government notification/portal.
- **MEDIUM** — vendor page read indirectly (cached/aggregator) or two independent secondary sources agree.
- **LOW** — sources disagree, price is quote-only, or the instrument was not read in full.
- **UNVERIFIED** — no primary or reputable source located. Do not use without confirmation.

> Prices are INR per month unless stated, **before 18% GST**, and were read on **17 Dec 2026** unless another date is given.

---

## 1. Competitor landscape (2026)

### 1.1 Summary table

| Vendor | Target segment | Published price | Statutory coverage | Attendance / devices | Mobile / ESS | Best-known weaknesses |
|---|---|---|---|---|---|---|
| **greytHR** | SMB → mid-market (34,000+ companies claimed) | Essential ₹2,495–₹3,495 /50 emp; Growth ₹4,495–₹5,495 /50; Premium custom | PF ECR, ESI challan, PT all states, e-TDS, 24Q, signed 16 + 12BA | Yes (Growth+); biometric integration | Web + mobile ESS | Slow performance, limited customisation, support TAT, frequent UI changes |
| **HROne** | Mid-market, multi-entity, field staff | Basic ₹4,950/50 users + ₹99; Professional ₹6,500/50 + ₹130; Enterprise custom. New line: ₹999–₹5,999 by size | PF, ESI, TDS, PT, LWF, Form 16 | Yes in Basic (selfie, geo-fence, offline) | Mobile app included | 50-user floor, conflicting per-user rates, 2-month notice |
| **Keka** | Mid-market, tech/services (100–2,000) | Quote-only on main page; sources report ₹90/₹120/₹150 per extra emp, ₹9,999–₹15,999 for 100 | PF ECR-ready, ESI, PT, TDS, LWF, Form 130 (16) | Yes; selfie/geo-fencing on Strength+ | Strong employee app | Slow support/implementation, limited customisation, mobile lag, add-on costs |
| **Zoho Payroll** | SMB, Zoho ecosystem | Free ≤10; Standard ₹1,000–₹1,250 /25 emp; Professional ₹3,000–₹3,750 /50; Premium ₹4,000–₹5,000 /50 | Income tax, EPF, ESI, PT, LWF; Form 130/138, TDS challan | Attendance only in Premium (or Zoho People) | Yes | Narrow payroll scope; attendance is a Premium add-on; one licence per entity |
| **ADP India** | Enterprise / MNC | Quote only | PF, ESI, PT, TDS; CBDT-recognised | Yes (add-on) | Yes | Premium price, 4–12 week implementation, rigid reports, support consistency |
| **Paybooks** | SME → enterprise | Essential ₹2,499/30; Regular ₹4,999/50; Premium ₹9,999/50; managed ₹60,000/200 + ₹300 | PF, ESI, PT, TDS, LWF | Yes (Regular+) | iOS/Android ESS | Module caps at 30/50 employees; API only on Premium |
| **Saral PayPack** | Manufacturing, CAs, 100–10,000+ | Desktop ₹53,700–₹1,41,000/year; Premium custom; Saral HRM cloud from ₹33/emp | PF, ESI, bonus, TDS, 16/12BA | Biometric integration | ESS/mobile as paid add-ons | Desktop licensing, add-on pricing, limited integrations |

### 1.2 greytHR (Greytip Software, Bengaluru, founded 1994)

| Fact | Detail | Confidence |
|---|---|---|
| Segment | SMB to mid-market; named customers 30–13,000 employees | MEDIUM |
| Pricing | Pricing page (greythr.com/pricing) currently shows **Essential ₹2,495/mo incl. 50 employees + ₹45/emp**, **Growth ₹4,495/mo + ₹85/emp**, **Premium custom** | HIGH for what the page says |
| Price conflict | greytHR's own help page lists **₹3,495 / ₹5,495**, and a third-party review checked on 12 Dec 2026 lists the same higher figures. Treat the lower figures as possibly stale/cached; **get a written quote** | MEDIUM |
| Cost at 200 employees | Essential ≈ ₹9,245; Growth ≈ ₹17,245 (₹2,495 + 150 × ₹45 / ₹4,495 + 150 × ₹85) | HIGH (arithmetic) |
| Add-ons | REST API ₹15 PEPM, SSO ₹10 PEPM, Expenses ₹35 PUPM, Alumni ₹20 PUPM, Recruit ₹2,500/recruiter | HIGH |
| Setup / minimum | No mandatory setup fee stated; no lock-in; 7-day trial | MEDIUM |
| Payroll features | Payroll, leave, ESS in every plan; attendance/shifts only in Growth | HIGH |
| Statutory | PF with ECR, ESI challans, PT, e-TDS, **Form 24Q**, digitally signed **Form 16 + 12BA** | HIGH |
| Attendance | Biometric integration, geo-fencing, overtime (Growth) | HIGH |
| Bank/accounting | Integrations offered; API is a paid add-on | MEDIUM |
| User-reported weaknesses | G2 (4.4/5, 1,299 reviews): slow performance (61 mentions), limited customisation (61), slow loading (58), missing features (50), poor customer support (49). Reviewers also report biometric integration issues, mobile check-in gaps and frequent UI changes | HIGH for themes, MEDIUM for prevalence |
| Sources | https://www.greythr.com/pricing · https://www.greythr.com/help-admin/know-more-greythr/greythr-plan-comparison · https://www.g2.com/products/greythr · https://www.capterra.com/p/150850/greytHR/ | |

### 1.3 HROne (Noida, founded 2016)

| Fact | Detail | Confidence |
|---|---|---|
| Segment | Mid-market, multi-entity, field/branch-heavy employers | MEDIUM |
| Pricing (hrone.cloud) | **Basic ₹4,950/mo for 50 users, ₹99/extra user; Professional ₹6,500/mo for 50, ₹130/extra; Enterprise custom.** 18% GST extra; 50-user minimum | HIGH |
| Pricing (hrone.tech, newer storefront) | Free ≤10; Starter ₹999/25; Growth ₹1,999/50; Professional ₹3,499/100; Business ₹5,999/250; Enterprise custom | MEDIUM — two product lines/pricing generations coexist |
| Price conflict | Pricing FAQ elsewhere quotes ₹85 / ₹115 per user with no currency. Confirm the applicable rate card in writing | LOW |
| Cost at 200 employees | Basic ≈ ₹19,800/mo; Professional ≈ ₹26,000/mo (on the ₹4,950/₹6,500 card) | HIGH (arithmetic) |
| Payroll features | Core HR, multiple legal entities, time office, payroll, mobile app, reports | HIGH |
| Statutory | PF, ESI, TDS, PT, LWF; Form 16 | HIGH |
| Attendance | Selfie attendance, geo-tagging/fencing, offline attendance in Basic | HIGH |
| Integrations | Not enumerated on the pricing page; payroll outsourcing as an add-on | LOW |
| Weaknesses | 50-user floor; two different per-user rates on the vendor's own pages; exit notice two months in the FAQ vs one month in the terms; recruitment/performance only in Enterprise | HIGH |
| Sources | https://hrone.cloud/pricing/ · https://hrone.tech/pricing · https://www.indianhrm.com/hrone-pricing · https://culturro.com/hr-software/hris/hrone | |

### 1.4 Keka (Hyderabad)

| Fact | Detail | Confidence |
|---|---|---|
| Segment | 100–2,000 employees, tech/services; 10–10,000 claimed | MEDIUM |
| Pricing | **Quote-only on the main pricing page.** Independent checks report **₹90 / ₹120 / ₹150 per additional employee** for Foundation/Strength/Growth, and **₹9,999 for 100 employees** on the India landing page (₹15,999 on Growth per one review) | LOW–MEDIUM |
| Setup fee | Pricing FAQ says "a nominal setup fee applies"; the small-companies page says "no setup fees" | LOW |
| Cost at 200 employees | ≈ ₹23,499/mo on Growth if the ₹15,999/100 + ₹150 figure holds | LOW |
| Payroll | PF with ECR-ready reports, ESI, PT, TDS, LWF, Form 130 (formerly Form 16) | HIGH |
| Attendance | Attendance, overtime, shifts; selfie clock-in and geofencing on Strength+ | HIGH |
| Mobile/ESS | Strong employee app; mobile app can lag web | MEDIUM |
| Integrations | Slack, Teams, Tally, Okta listed; reviewers say third-party connections are expensive | MEDIUM |
| Weaknesses | G2 4.4/5 (2,468): features hard to learn, slow support resolution, slow loading, limited customisation, inflexible reports. Capterra/Google reviewers report implementation delays, unresponsive support and refund disputes. Multi-country payroll not supported | HIGH for themes |
| Sources | https://www.keka.com/pricing · https://kredily.com/keka-pricing · https://www.g2.com/products/keka · https://www.capterra.com/p/149253/Keka/ | |

### 1.5 Zoho Payroll

| Fact | Detail | Confidence |
|---|---|---|
| Segment | SMB; Zoho ecosystem buyers | MEDIUM |
| Pricing | **Free ≤10 employees. Standard ₹1,250 monthly / ₹1,000 annual, incl. 25, +₹50/₹40. Professional ₹3,750 / ₹3,000, incl. 50, +₹75/₹60. Premium ₹5,000 / ₹4,000, incl. 50, +₹100/₹80.** Excl. GST | HIGH |
| Cost at 200 employees | Premium annual billing: ₹4,000 + 150 × ₹80 = **₹16,000/mo** | HIGH (arithmetic) |
| Payroll features | Salary templates, loans/advances, arrears, bonus/off-cycle, formula components, contractor payroll | HIGH |
| Statutory | Income tax, EPF, ESI, PT, LWF; Form 130 (16) and Form 138 (24Q) from Standard; TDS challan recording | HIGH |
| Attendance | Only in Premium; otherwise via Zoho People | HIGH |
| Mobile/ESS | Employee portal; WhatsApp notifications from Standard | HIGH |
| Weaknesses | Payroll-first, not a full HRMS; attendance gated to the top plan; per-legal-entity licence; Zoho People needed for real HR | MEDIUM |
| Sources | https://www.zoho.com/in/payroll/pricing · https://www.zoho.com/in/payroll/pricing-comparison/ | |

### 1.6 ADP India

| Fact | Detail | Confidence |
|---|---|---|
| Segment | Large enterprises and MNCs; small-business payroll 1–199 also marketed | HIGH |
| Pricing | **Not published.** Quote only; implementations commonly 4–12 weeks | HIGH |
| Statutory | PF, ESI, PT, TDS; CBDT-recognised; managed filing available as "Lodgement Service" | HIGH |
| Attendance | Time & attendance add-on | MEDIUM |
| ESS | Web and mobile portal | HIGH |
| Weaknesses | Premium cost, inflexible reporting, variable support quality, long implementation; pages still name Form 24Q (now 138) in places | MEDIUM |
| Sources | https://in.adp.com/what-we-offer/payroll · https://quikchex.in/best-payroll-outsourcing-companies-india · https://keka.com/best-payroll-software-in-india | |

### 1.7 Paybooks

| Fact | Detail | Confidence |
|---|---|---|
| Segment | Indian SMEs; managed payroll option | MEDIUM |
| Pricing | **Essential ₹2,499/mo (≤30 emp); Regular ₹4,999 (≤50); Premium ₹9,999 (≤50); Managed payroll from ₹60,000/mo (≤200) + ₹300/emp; other tiers on request** | MEDIUM-HIGH (vendor pricing page via aggregators, read 7 Oct 2026) |
| Features | Payroll, leave, compliance, ESS, attendance/expenses/loans from Regular; FBP, shifts, SSO, REST API from Premium | MEDIUM |
| Statutory | PF, ESI, PT, TDS, LWF | MEDIUM |
| Mobile | iOS and Android ESS | MEDIUM |
| Weaknesses | Hard employee caps (30/50); API only on Premium; no free plan | MEDIUM |
| Sources | https://paybooks.in/pricing · https://macmyths.com/apps/paybooks | |

### 1.8 Saral PayPack (Relyon Softech, Bengaluru)

| Fact | Detail | Confidence |
|---|---|---|
| Segment | Manufacturing, CAs/consultants, 100–10,000+; desktop-first | HIGH |
| Pricing (desktop) | **Standard ₹53,700 single-user / ₹81,600 multi (2 companies, 300 emp each); Corporate ₹1,15,800 / ₹1,41,000 (3 companies, 2,000 emp each); Premium custom.** +18% GST. Cloud Saral HRM from ₹33/employee/month | HIGH |
| Pricing nature | Vendor says annual subscription incl. AMC; some resellers describe a perpetual licence. Confirm with Relyon | MEDIUM |
| Features | Payroll, attendance/leave, statutory, reimbursements, payslip, F&F; Corporate adds audit trail, bank formats, custom reports | HIGH |
| Weaknesses | Desktop install/admin; ESS, mobile and biometric integration are Premium add-ons; few third-party integrations | MEDIUM |
| Sources | https://saralpaypack.com/desktop-pricing · https://accounts.relyonsoft.com/buy · https://saral.pro/payroll-software | |

### 1.9 Market read-out

- At 200 employees, the effective market price for payroll + attendance + statutory + ESS is roughly **₹16,000–₹26,000/month** before GST across greytHR Growth, HROne, Zoho Premium and Keka, with greytHR Essential much cheaper (₹9,245) but without attendance. (Arithmetic from table above; MEDIUM overall because vendor prices move.)
- **Everybody exports statutory files but nobody guarantees the computation.** Our verified rule-packs + trace tree is the differentiator.
- **Support and implementation quality**, not features, dominate complaints across greytHR and Keka. Onboarding speed and a named contact are a real wedge.

---

## 2. What a 200-employee Indian client actually needs on day one

### 2.1 Onboarding checklist (what our team must collect/do)

| # | Item | Who | Notes |
|---|---|---|---|
| 1 | Signed order form, DPA (DPDP-compliant), NDA | Sales/legal | We are a Data Processor; client is Data Fiduciary |
| 2 | Legal entity details, GSTIN, TAN, PAN, CIN | Client | Multi-entity from day one if applicable |
| 3 | PF establishment code + EPFO portal credentials | Client | Or registration help |
| 4 | ESIC code + portal credentials | Client | Required if 10+ employees and wages ≤ ₹21,000 |
| 5 | PT registration per state of work location | Client | PT follows work location, not HQ |
| 6 | LWF registration for charging states | Client | Only relevant states |
| 7 | TAN + TRACES access for 24Q/138 | Client | Needed for Form 130/16 |
| 8 | Employee master CSV (demographics, DOJ, CTC, bank, UAN, ESIC IP, PAN, Aadhaar ref) | Client | Our importer must reconcile duplicates |
| 9 | Last 3 months' payroll register + payslips | Client | For parallel run / golden data |
| 10 | Salary structures and CTC letters | Client | Needed to reproduce the incumbent |
| 11 | Leave policies, holiday calendar, shift roster | Client | |
| 12 | Biometric device model, IP, credentials | Client | Schedule risk |
| 13 | Bank account + corporate net-banking format | Client | Per bank file format |
| 14 | Chart of accounts / Tally or Zoho Books mapping | Client | If accounting integration sold |
| 15 | Named payroll lead + approver (maker-checker) | Client | Two people, not one |
| 16 | Parallel-run sign-off plan | Both | Exit gate of Phase 5 |

### 2.2 First-payroll-month timeline (realistic, 200 employees)

| Week | Activity | Output |
|---|---|---|
| −3 to −2 | Contract, tenant provisioning, statutory credentials, master data import | Tenant live; employee count reconciled to the client's register |
| −2 to −1 | Salary structure mapping; reproduce last month in parallel; fix diffs | ₹0 diff (or classified diffs) vs incumbent |
| −1 | Attendance device integration or CSV import; leave opening balances | Attendance summary locked |
| Payroll week 1 | Draft run, variance report vs last month, exception review | Every exception explained |
| Payroll week 2 | Approval, lock, bank file, payslip release, statutory exports | Paid + filings queued |
| +1 month | Second parallel cycle; statutory challans reconciled | Zero employee escalations |

Source for phase structure: internal `docs/DELIVERY-PLAN.md` (Phase 5 parallel run: two payroll cycles + one statutory remittance cycle). MEDIUM confidence on the 3-week start-to-first-run because device access is a known schedule risk.

### 2.3 Statutory registrations table

| Registration | Applies to | Where |
|---|---|---|
| **PF / EPF** | 20+ employees (establishment threshold, CoSS) | EPFO |
| **ESI** | 10+ employees and wages ≤ ₹21,000 (₹25,000 PwD) | ESIC |
| **PT** | State of work location; 20 states/UTs levy | State commercial tax / local body |
| **LWF** | 16 states/UTs charge | State labour welfare board |
| **TAN** | Every employer deducting TDS | Income-tax e-filing |
| **Shops & Establishment** | Almost every office | State labour department |
| **Contract labour / ISM (if applicable)** | Contractors | State/central |

Thresholds: 20 for PF, 10 for ESI, from the Code on Social Security as summarised in https://saachihrms.com/blog/code-on-social-security-2020-employer-guide (MEDIUM-HIGH; the Code text is the authority). PT/LWF state facts are from `STATE-RULES-RESEARCH-2026-12-17.md`, verified against state portals (HIGH per state).

### 2.4 Common failure points

1. **Attendance data arrives late or unclean** (single punches, device clock skew, missing shifts). We already guard this with an attendance cross-check that blocks the run (`ALGORITHMS.md` §9.5).
2. **Salary structure doesn't match the incumbent's** → parallel-run diffs. Effective-dated salary versions help, but the client's Excel history is often wrong.
3. **Statutory IDs missing or duplicated** (UAN, ESIC IP, PAN, bank IFSC). greytHR reviewers explicitly ask for blocking a payroll run when UAN/ESIC IP is missing (G2, Dec 2026).
4. **PT state-of-work-location misconfiguration** → wrong or missing PT. This is a real exposure: PT is a state tax on employment where the employee works.
5. **ESI vs PF wage bases confused** after the 17 Sep 2026 PF ceiling raise: ESI is still ₹21,000, PF is now ₹25,000. Employees in the ₹21,000–₹25,000 band have PF but no ESI. (ESIC ceiling: S.O. 6339(E), 20 Nov 2026; PF ceiling: S.O. 5109(E), 17 Sep 2026 → HIGH.)
6. **TDS regime flag reopened mid-year.** The Income-tax Department's guidance says the employee's regime intimation for the year cannot be changed during the year (Taxmann, 18 Nov 2026, https://www.taxmann.com/post/blog/tds-on-salary-section-392-income-tax-act-2025).
7. **Full-and-final settlement timing.** The Codes require F&F within two working days; only 38.8% of surveyed companies had implemented it (Grant Thornton survey via Business Standard, 25 Nov 2026).
8. **Bank file rejects** (wrong headers, trailing spaces, IFSC errors). ICICI's own CIB format specifies exact field lengths, e.g. beneficiary name 32 chars, IFSC 11 (https://www.icici.bank.in/managed-assets/docs/form-center/File_Format_Bulk_%20Transfers_3.3.pdf).

### 2.5 What payroll managers complain about with incumbents (interview-style synthesis)

| Complaint | Evidence |
|---|---|
| "The mobile app is slow / half the features are missing" | greytHR G2: mobile check-in still missing for some; Keka G2: mobile app trails desktop |
| "Support takes days at month-end" | greytHR G2 (poor support 49 mentions); Keka G2 (slow support resolution 62) |
| "I still verify the payroll register line by line in Excel" | greytHR Capterra/G2 reviews on report limits; the playbook's core thesis |
| "Custom reports are rigid" | greytHR (limited customisation 61), Keka (inflexible report settings 35) |
| "Two months' notice to leave" | HROne FAQ, https://hrone.cloud/pricing/ |
| "Statutory forms change and the vendor lags" | ADP still naming 24Q after the Form 138 switch (Quikchex, Nov 2026); our own 2026 form mapping |
| "Implementation dragged" | Keka reviewers on Capterra/Google, 2026 |

---

## 3. Regulatory radar, Jan–Dec 2027

| # | Item | What is true now | Date | Source | Conf. | What we must change in the product |
|---|---|---|---|---|---|---|
| R1 | **Four Labour Codes in force** | All four in force nationally since 21 Nov 2025; Central Rules notified 8 May 2026 | 21 Nov 2025 / 8 May 2026 | https://ksmg.co/insights/workplace-compliance/labour-code-implementation-plan · S.O. 5319–5322(E) | HIGH | Keep the existing rule-packs; version per code |
| R2 | **State rules patchwork** | As of 14 Dec 2026 only ~7 of 37 states/UTs had notified all four codes, ~11 partial, ~19 none; the Centre pushed for a uniform deadline | 14 Dec 2026 | https://www.praansconsultech.com/labour-codes · https://www.business-standard.com/industry/news/labour-codes-first-year-marked-by-state-level-delays-regulatory-gaps-126112001298_1.html | HIGH | Per-state rule config + a compliance calendar that shows which state rules are pending; never assume a state has adopted the Code |
| R3 | **Wage-definition impact** | s.2(88) wages with 50% add-back drive PF/ESI/gratuity/bonus. 74.4% of surveyed companies expect cost increases | Nov 2026 | https://www.business-standard.com/companies/news/1-year-on-firms-struggle-to-fully-implement-4-labour-codes-finds-survey-126112500440_1.html | HIGH | Already implemented (wages engine); keep the "before/after" explain line for clients |
| R4 | **F&F in two working days** | Statutory under the Codes; 38.8% had implemented, 23.8% call it impractical | Nov 2026 | Same Business Standard survey | HIGH | F&F workflow must compute, approve and produce bank file + payslip in one flow; acceptance = one F&F run end-to-end in < 1 day internal time |
| R5 | **Income-tax Act 2025 transition** | ITA 2025 in force for income from 1 Apr 2026; Rules 2026 (G.S.R. 198(E)) | 20 Mar / 1 Apr 2026 | https://www.incometaxindia.gov.in/faqs-and-guidance-notes-on-forms-as-per-income-tax-rules-2026 | HIGH | Already: TDS engine supports ITA 2025. UI must label forms 130/138/124/123, not 16/24Q/12BB/12BA |
| R6 | **Form renumbering** | Form 16 → **130**, 24Q → **138**, 26Q → 140, 12BB → 124, 12BA → 123, 26AS → 168 | 1 Apr 2026 | https://www.incometax.gov.in/iec/foportal/sites/default/files/2026-06/Navigator%201.pdf | HIGH | Statutory export filenames and screen titles; keep the old-number alias in search |
| R7 | **New TDS file format** | From TY 2026-27 statements use RPU 1.2 and FVU 1.2 for Forms 138/140/144/143 | 2 Dec 2026 | https://taxguru.in/income-tax/quarterly-tds-tcs-statements-forms-138-140-144-143-rpu-fvu.html | MEDIUM-HIGH | Validate generated 138 files with the new FVU before download is enabled |
| R8 | **Quarterly 138/24Q due dates** | Q1 31 Jul, Q2 31 Oct, Q3 31 Jan, Q4 31 May; TDS deposit by 7th of next month (30 Apr for March) | 2026 | https://bvaca.com/blog/income-tax-forms-renumbered-2026-reference | HIGH | Compliance calendar with reminders |
| R9 | **Form 130 due date** | 15 June 2027 for Tax Year 2026-27 | 2026 | https://catoolbox.in/news/new-income-tax-form-numbers-form-130-168-121-mapping-2026/ | MEDIUM-HIGH | Generate 130 with digital signature before 15 Jun 2027 |
| R10 | **New regime is default** | s.202; PT not deductible; HRA/LTA blocked; standard deduction ₹75,000. The regime intimation is locked for the year | 2026-27 | https://finexo.in/blog/income-tax-act-2025/new-tax-regime-slabs-and-rates-for-individuals-income-tax-act-2025 · Taxmann | HIGH | Regime flag is locked once captured; show both regimes side by side before locking |
| R11 | **EPF ceiling ₹25,000** | In force 17 Sep 2026 (S.O. 5109(E)); EPS max ₹2,083; EDLI ₹125; admin min ₹500. The September 2026 ECR was a split month | 17 Sep 2026 | https://pmvbry-cdn.epfindia.gov.in/wp-content/uploads/2026/09/EPFO_Wage_Ceiling_FAQs.pdf | HIGH | Done in the engine; the onboarding checklist must enrol the ₹15k–₹25k band into EPF/EPS and flag EPS eligibility |
| R12 | **EPF schemes replaced** | EPF Scheme 2026, EPS 2026, EDLI 2026 (from 29 Jun 2026) | 29 Jun 2026 | https://saachihrms.com/blog/code-on-social-security-2020-employer-guide · Mint | MEDIUM-HIGH | Rule-pack version; no code change expected |
| R13 | **EPFO CBT decisions** | Min EPF balance for withdrawal 25% → 10%; wait after job loss 12 → 2 months; systematic withdrawal plan approved | 19 Nov 2026 | https://m.economictimes.com/wealth/save/epfo-minimum-higher-eps-95-pension-latest-news-has-government-increased-minimum-payout-from-rs-1000/articleshow/135980219.cms | MEDIUM | Informational only; F&F settlement should show the withdrawal options |
| R14 | **EPS government share unchanged** | Government contributes 1.16% up to ₹15,000 (max ₹174); the ceiling rise does not raise it | 2026 | Same EPFO FAQ PDF | HIGH | Informational explain line |
| R15 | **ESI ceiling unchanged** | ₹21,000 (₹25,000 PwD) re-notified under the Code, effective 21 Nov 2026; rates 0.75%/3.25% | 20–21 Nov 2026 | https://gazettetracker.com/g/CG-DL-E-21112026-278112 | HIGH | Already modelled; keep coverage flag at period start |
| R16 | **ESI General Regulations 2026** | Replace the 1950 regulations: monthly Form 2 return, Form 4 register covering contract workers, new injury-report form, benefits by bank transfer without a claim; register on or before joining | 21 Nov 2026 | https://www.veluraservices.in/blogs/what-changed-in-esic-on-21-november-2026/ | MEDIUM-HIGH | ESIC export must match the new return/register; add registration-day validation |
| R17 | **ESI mid-period raise** | Employees crossing ₹21,000 mid-period stay covered to the end of the contribution period (S.O. 2351(E)) | 8 May 2026 | https://dalimss.news/articles/esic-eligibility-salary-limit-contributions-card | HIGH | Already modelled as a coverage flag; keep |
| R18 | **PT changes for 2027** | West Bengal: Part A Sl.2–3 and Part C of the new schedule come into force 1 Apr 2027 (Sl.1 already from 1 Oct 2026) | 16 Sep 2026 notification 1607-F.T. | `STATE-RULES-RESEARCH-2026-12-17.md` §1.2 (WB) | MEDIUM (final gazette not downloaded) | WB pack needs a 2027 segment; read the gazette before go-live |
| R19 | **PT repeal/other** | Odisha PT repealed from 1 Apr 2026; Maharashtra due dates changed Feb 2026; Karnataka February ₹300 | 2026 | Same research doc | HIGH | Already in packs; calendar per state |
| R20 | **LWF changes** | Haryana 0.2% cap ₹35 from 1 Jan 2026; MP employer minimum ₹2,500 from 30 Jan 2026; Karnataka coverage 10+ from 7 Jan 2026; Punjab Bill 2025 pending gazette | 2026 | Same research doc | HIGH (except Punjab) | Packs already updated; Punjab stays ₹5/₹20 until gazetted |
| R21 | **DPDP Rules** | Notified 13 Nov 2025; consent-manager rules 13 Nov 2026; **core duties 13 May 2027** | 13 May 2027 | https://dpdpr.in/deadlines · G.S.R. 843(E) | HIGH | Build the DPDP toolkit (see §5 item 17) |
| R22 | **DPDP specifics for HRMS** | s.7(i) employment legitimate use; security safeguards (encryption/masking, access control, logs ≥ 1 year); breach notice to each affected person without delay and to the Board within 72 h; erasure when purpose ends; grievance ≤ 90 days | 2027 | https://blog.oxhrm.com/2026/10/dpdp-act-for-hr/ · https://dpdpr.in/sectors/hr-employee-data | HIGH | Data-retention schedule, consent/notice records, breach runbook, processor contract clauses, export/erase tooling |
| R23 | **DPDP penalties** | Up to ₹250 crore (security failure), ₹200 crore (breach notification), ₹50 crore (other) | 13 May 2027 | https://www.auditdpdp.com/blog/dpdp-rules-2025-timeline | HIGH | Contractual liability caps and cyber insurance |
| R24 | **"Tax Dedicated at Source" proposals** | **No such scheme found.** TDS on salary remains s.392 ITA 2025 | 17 Dec 2026 | Searches for the term returned nothing authoritative | UNVERIFIED | Treat as no change. Re-check if the user has a source |
| R25 | **Bonus calculation ceiling** | Central minimum wage link: S.O. 4710(E)/4711(E), deemed 21 Nov 2025 | 25 Aug 2026 | `ALGORITHMS.md` §7 (internal, from notification) | HIGH | State notifications still pending; pack per state |
| R26 | **Minimum wages** | Central/state revisions continue twice a year | ongoing | https://labour.gov.in (state notices) | MEDIUM | Wages must be effective-dated and never hardcoded |

**Radar summary:** 2027 is mostly an *operational* year, not a law-change year. The big dates are **1 Apr 2027** (WB PT second tranche, new tax-year reset) and **13 May 2027** (DPDP core duties). The main product risk is state labour-rule fragmentation, not a single new statute.

---

## 4. Pricing and packaging recommendation

### 4.1 Design principles
1. Price per employee per month, with a small floor, so a 50-person company can buy and a 500-person company still pays fairly.
2. Undercut incumbents by 30–50% at 200 employees while keeping gross margin against the ₹12–18k AWS bill.
3. Attendance and statutory compliance are separate from core payroll, mirroring how the market packages (greytHR Essential excludes attendance; Zoho gates attendance to Premium).
4. Implementation is a separate one-time fee; it pays for the parallel run, which is the expensive part of onboarding.

### 4.2 Recommended tiers

| Tier | Name | Price (₹/emp/month) | Floor (₹/month) | Includes |
|---|---|---|---|---|
| 1 | **Comply** | ₹39 | ₹2,900 | Payroll run, payslips (PDF + ESS), PF/ESI/PT/LWF/TDS computation, statutory exports (ECR, ESIC, PT, LWF, Form 138), Form 130, bank file, audit trail |
| 2 | **Comply+** | ₹59 | ₹4,900 | Tier 1 + attendance/biometric, leave, shifts, onboarding/separation, F&F, arrears, reimbursements/FBP, document vault, variance explain UI, WhatsApp/email notifications |
| 3 | **Scale** | ₹85 | ₹8,500 | Tier 2 + multi-entity, API/webhooks, SSO, importer pack, multi-state PT/LWF, priority support, custom reports, DPDP toolkit |
| — | **Implementation** | One-time ₹35,000 (up to 200 emp); ₹75,000 for multi-entity | | Data import, parallel run ×2, statutory dry runs, training |

Monthly cost at 200 employees: Comply ₹7,800 · Comply+ ₹11,800 · Scale ₹17,000 (before GST).

### 4.3 Recommended pilot price
**₹10,000/month for Comply+ (200 employees) for the first six months, plus ₹35,000 one-time implementation.** At renewal it moves to list (₹11,800). Rationale: it is a visible ~15% discount, stays below greytHR Growth (₹17,245) and HROne (₹19,800), and the implementation fee funds the parallel run. Competitor price context: §1.

### 4.4 Unit economics vs. AWS ₹12,000–18,000/month

Fixed monthly infra, one environment serving all tenants: ₹12k / ₹15k / ₹18k.

| Plan | Revenue at 200 emp | Clients needed to cover ₹12k | ₹15k | ₹18k |
|---|---|---|---|---|
| Comply | ₹7,800 | 2 | 2 | 3 |
| Comply+ | ₹11,800 | 2 | 2 | 2 |
| Scale | ₹17,000 | 1 | 1 | 2 |

With implementation amortised over 12 months (₹35,000 → ₹2,917/month), the pilot client alone contributes ₹12,917/month, i.e. break-even against ₹15,000 infra is essentially reached with **one pilot client**, and comfortably covered by **two Comply+ clients** (₹23,600/month). 

**Excluded from this break-even (must be priced for):** salaries, payment-gateway fees, WhatsApp/SMS per-message costs, Chromium PDF compute, support, SME/CA review and GST. At ₹59 PEPM the gross margin against infra is ~60–65%; against fully loaded cost it is only positive from roughly 3–5 clients. Do not present the infra-only break-even as profitability.

### 4.5 Packaging notes
- GST at 18% is extra and is the norm across the market (greytHR, HROne, Zoho, Keka all exclude it).
- Offer annual billing at 10 months for 12 (mirrors HROne's 2-month saving).
- Per-legal-entity licence for multi-entity, like Zoho, but include the second entity for free in Scale.
- No lock-in, 30-day notice (greytHR-style), to counter HROne's 2-month notice complaint.

---

## 5. Prioritised product backlog (top 20)

Phase numbers follow `docs/DELIVERY-PLAN.md` (2 = DB/API, 3 = web, 4 = attendance, 5 = go-live/multi-tenant). Effort S ≤ 1 week, M = 2–3 weeks, L = 4+ weeks for one engineer.

| # | What | Why (tie to research) | Effort | Phase | Acceptance criterion |
|---|---|---|---|---|---|
| 1 | **Payroll preview + variance explain UI** | Incumbents' #1 complaint is re-verifying in Excel (greytHR 4.4/5 with "limited customisation" 61); our trace tree is the moat | M | 3 | HR can click any payslip line and see formula, rule-pack version and inputs; variance vs last month per employee shown before approval |
| 2 | **Payslip PDF + bulk release** | Table stakes | S–M | 3 | 200 payslips render deterministically; a template change creates a new template version; ESS shows them |
| 3 | **Bank file formats (HDFC ENet, ICICI CIB/PAB-SAL, SBI CINB, Axis PayPro, Kotak CMS, generic NEFT)** | Required to actually pay people; field lengths are strict (ICICI format PDF) | M | 3 | Files pass the bank's own validator for a 200-row run; UTR reconciliation marks each employee paid |
| 4 | **Statutory exports: ECR, ESIC, PT, LWF, Form 138 (24Q)** | Every competitor generates them; Form 138 uses new RPU/FVU from TY 2026-27 | L | 3 | Exports reconcile to the run ledger to ₹0; Form 138 passes FVU 1.2 validation |
| 5 | **Arrears (retro salary + retro attendance)** | Effective-dating already produces them; appraisal cycles need them | M | 3 | Backdated revision creates an arrears line, splits across months, and is traceable to the source run |
| 6 | **Full & final settlement** | Codes require F&F in two working days; only 38.8% of firms have implemented it | M | 3 | F&F computes notice pay, leave encashment, gratuity, final TDS, arrears; produces payslip + bank file; audit trail |
| 7 | **Reimbursements / FBP** | Standard SMB need; tax treatment differs by regime | M | 3 | FBP basket respects new-regime blocking; proof workflow; payslip lines and TDS worksheet update |
| 8 | **Leave management** | Needed before attendance-linked payroll | M | 4 | Append-only ledger; balance always derived; LOP maps into payroll summary |
| 9 | **Onboarding / separation checklists** | Statutory-ID gaps are the top data failure | S | 3 | Cannot mark complete without UAN/ESIC IP/PAN/bank; separation blocks final run until clearance tasks done |
| 10 | **Document vault** | DPDP retention and audit | S | 3 | Encrypted at rest, access audited, retention schedule per document type, delete-on-erasure |
| 11 | **Audit trail viewer** | Hash-chained audit log exists in the DB | S | 3 | Every payroll-affecting change is searchable by actor/entity/date; chain verifies |
| 12 | **Multi-entity support** | HROne Basic includes it; Zoho charges per entity | M | 3 | Entity-scoped run, bank account, PT states; consolidated group report |
| 13 | **Importers from greytHR / HROne / Keka** | Switching cost is the main reason clients stay | M | 5 | Imports employee master + salary + YTD and reconciles to the incumbent's last run at ₹0 |
| 14 | **WhatsApp / email notifications** | Zoho includes WhatsApp from Standard; employees expect payslip alerts | S | 3 | Template + opt-in consent; delivery log per message; DPDP notice link in every message |
| 15 | **Employee self-service mobile web app** | Mobile performance is a recurring complaint; native app deferred to v1.1 | M | 3 | PWA works offline for punch/view payslip; Lighthouse ≥ 90; no data cached after logout |
| 16 | **Payroll compliance calendar** | Due dates are state- and form-specific and change often | S | 3 | Per-tenant calendar for PF (15th), ESI, PT, LWF, 138 quarters, 130 (15 Jun); reminders + status |
| 17 | **DPDP toolkit** | Core duties from 13 May 2027; penalties to ₹250 cr | M | 3 | Notice templates, consent records, data map, retention/erasure jobs, breach runbook export, processor DPA clauses |
| 18 | **Form 130 (16) generation + digital signature** | Due 15 Jun 2027; every competitor does it | M | 3 | Generates Form 130 with valid digital signature for all employees, matching 138 data |
| 19 | **Exception gate + maker-checker on approve** | We already have the exception model in the engine | S | 2–3 | Any BLOCKER prevents approval; a WARNING needs an explicit acknowledgement recorded in the audit log |
| 20 | **Biometric device gateway (ZKTeco ADMS/PUSH) + CSV adapter** | Attendance is the biggest go-live schedule risk | L | 4 | 30 consecutive days with no lost or duplicated punches; idempotent ingestion proven |

**Deliberately not in the top 20:** recruitment, performance, helpdesk, native mobile, SSO/SCIM, DB-per-tenant. They are deferred in `ARCHITECTURE.md` §2 and should stay deferred until payroll perfection is proven.

---

## 6. Open SME questions that must be answered before go-live

### 6.1 Carried over from `docs/ALGORITHMS.md`

| # | Question | Why it blocks | Where |
|---|---|---|---|
| Q1 | 50% wage-test denominator: is gratuity inside or outside both sides? | Changes PF/ESI/gratuity base for every employee | ALGORITHMS §1 |
| Q2 | Are performance/joining/retention bonuses "wages" or "not wages"? Statute and MoLE FAQs contradict | Changes PF/ESI on bonuses | ALGORITHMS §1 |
| Q3 | ESI wage base: s.2(88) statutory wages or gross earnings? | Largest compliance exposure in the system | ALGORITHMS §1 |
| Q4 | s.18(3) 50% deduction cap vs TDS interaction | Could block or reduce net pay | ALGORITHMS §1 |
| Q5 | Rule 280(3) drafting defect (disabled transport allowance) | Could deny a legitimate exemption | ALGORITHMS §6 |
| Q6 | Senior-citizen old-regime slabs not modelled | Fails for employees 60+ | ALGORITHMS §6 |
| Q7 | Gratuity exemption base: basic+DA or Code wages? | Creates taxable excess | ALGORITHMS §6 |
| Q8 | s.392(4)(b) floor on reducing TDS (LOP, house-property loss) | Could under-withhold | ALGORITHMS §6 |
| Q9 | West Bengal PT final gazette 1607-F.T. not downloaded | WB slabs at risk | ALGORITHMS §4 |
| Q10 | Sikkim PT ₹50 vs ₹150; "notified classes" proviso | Can't encode Sikkim | ALGORITHMS §4 |
| Q11 | Meghalaya PT rates unlocated | Can't encode Meghalaya | ALGORITHMS §4 |
| Q12 | Tamil Nadu outside Chennai: each local body's slab | Can't encode TN outside GCC | ALGORITHMS §4 |
| Q13 | Puducherry municipal scale (maxima only) | Can't encode Puducherry | ALGORITHMS §4 |
| Q14 | Manipur PT cycle: s.11 vs portal FAQ | Can't encode Manipur | ALGORITHMS §4 |
| Q15 | Punjab PT threshold clarification (13 Dec 2024) and ₹2,200 lump-sum | Threshold may be wrong | ALGORITHMS §4 |
| Q16 | Tripura alleged Feb-2025 PT amendment | Slabs may be stale | ALGORITHMS §4 |
| Q17 | MP s.6 exemption amendment (31 Mar 2026) | Exemption list may be wrong | ALGORITHMS §4 |
| Q18 | Karnataka portal stale schedule vs Act 33 of 2025 | Feb ₹300 must be right | ALGORITHMS §4 |
| Q19 | PT due dates for AS, GJ, JH, MN, MZ, NL, PY, SK, TR, TG/AP (secondary only) | Penalty/interest risk | ALGORITHMS §4 |
| Q20 | LWF: Goa Act vs Board amounts; WB ₹30 confirmed; Odisha instalment split; Karnataka due date; Punjab pending Bill; Gujarat ₹6 notification; Kerala two funds and deduction month; AP coverage threshold | Can't finalise LWF packs | ALGORITHMS §5 |

### 6.2 New questions from this research

| # | Question | Source | Why it matters |
|---|---|---|---|
| N1 | Which greytHR price is current: ₹2,495/₹4,495 or ₹3,495/₹5,495? | greytHR pricing vs help page | Anchors our discount claim |
| N2 | Which HROne rate card applies: hrone.cloud (₹99/₹130) or hrone.tech (₹999–₹5,999)? | HROne pricing pages | Same |
| N3 | Confirm Keka's actual per-employee price and setup fee in writing | Keka pricing FAQ vs landing page | Same |
| N4 | Does the ₹21,000 ESI ceiling apply to s.2(88) wages or gross? | ESIC guide vs CoSS | Determines who is covered |
| N5 | EPS enrolment mechanics for employees already in the ₹15,000–₹25,000 band from 17 Sep 2026 | EPFO FAQ Q13, Mint 20 Sep 2026 | Missing EPS = pension liability |
| N6 | Is the higher-pension/joint-option arrangement preserved after the ceiling change? | EPFO FAQ (says yes, not automatically cut) | Affects 12% split |
| N7 | Does the employee's regime choice really lock for the year, and how is a wrong initial choice corrected? | Taxmann 18 Nov 2026 / CBDT Circular 4/2023 | TDS errors and interest |
| N8 | Is there any "Tax Dedicated at Source" proposal? We found none | Search, 17 Dec 2026 | Do not build against a rumour |
| N9 | Which retention periods does Indian labour/tax law impose per record type? | DPDP s.8(7) + labour records (5 years after last entry reported) | Erasure design |
| N10 | Will the DPDP 18-month deadline be compressed? The minister said discussions were on in Nov 2025 | https://www.auditdpdp.com/blog/dpdp-rules-2025-timeline | Roadmap |
| N11 | Contract-labour and ISM registration requirements for the pilot client | OSH/IR Codes | Scope |
| N12 | Which bank formats does the pilot client actually use, and do they accept the standard CIB/ENet templates? | Client | Bank file acceptance |
| N13 | Does the client need multi-state PT in the pilot, and which states? | Client | Determines which unencoded states block go-live |
| N14 | F&F in two working days: how does the client define "working days" and who approves? | Labour Codes | SLA and workflow |
| N15 | Will state minimum-wage notifications under the Codes be issued in 2027? | MoLE | Bonus and OT bases |

---

## 7. Sources (checked 17 Dec 2026)

**Vendor pricing**
- greytHR: https://www.greythr.com/pricing · https://www.greythr.com/help-admin/know-more-greythr/greythr-plan-comparison
- HROne: https://hrone.cloud/pricing/ · https://hrone.tech/pricing
- Keka: https://www.keka.com/pricing · https://kredily.com/keka-pricing
- Zoho Payroll: https://www.zoho.com/in/payroll/pricing
- ADP India: https://in.adp.com/what-we-offer/payroll
- Paybooks: https://paybooks.in/pricing
- Saral PayPack: https://saralpaypack.com/desktop-pricing · https://accounts.relyonsoft.com/buy

**Reviews**
- greytHR G2: https://www.g2.com/products/greythr · Capterra: https://www.capterra.com/p/150850/greytHR/
- Keka G2: https://www.g2.com/products/keka · Capterra: https://www.capterra.com/p/149253/Keka/

**Regulatory**
- Labour Codes in force/rules: https://ksmg.co/insights/workplace-compliance/labour-code-implementation-plan · https://www.praansconsultech.com/labour-codes
- Labour Codes implementation survey: https://www.business-standard.com/companies/news/1-year-on-firms-struggle-to-fully-implement-4-labour-codes-finds-survey-126112500440_1.html
- Income-tax Act 2025 / forms: https://www.incometax.gov.in/faqs-and-guidance-notes-on-forms-as-per-income-tax-rules-2026 · https://www.incometax.gov.in/iec/foportal/sites/default/files/2026-06/Navigator%201.pdf
- TDS on salary s.392: https://www.taxmann.com/post/blog/tds-on-salary-section-392-income-tax-act-2025
- TDS forms/utilities: https://taxguru.in/income-tax/quarterly-tds-tcs-statements-forms-138-140-144-143-rpu-fvu.html
- EPF ceiling FAQ: https://pmvbry-cdn.epfindia.gov.in/wp-content/uploads/2026/09/EPFO_Wage_Ceiling_FAQs.pdf
- PIB EPF ceiling: https://www.pib.gov.in/PressReleasePage.aspx?PRID=2314111
- ESIC ceiling: https://gazettetracker.com/g/CG-DL-E-21112026-278112 · https://indusdesk.com/esic/insights/esi-membership-wage-ceiling-set-at-rs-21-000-a-month
- ESIC regulations 2026: https://www.veluraservices.in/blogs/what-changed-in-esic-on-21-november-2026/
- DPDP: https://dpdpr.in/deadlines · https://www.dpdpa.in/dpdpa_rules_2025/dpdpa_rules_english_2.pdf · https://blog.oxhrm.com/2026/10/dpdp-act-for-hr/

**Bank formats**
- ICICI CIB file format: https://www.icici.bank.in/managed-assets/docs/form-center/File_Format_Bulk_%20Transfers_3.3.pdf
- Axis PayPro bulk upload: https://www.axis.bank.in/corporate/cash-management-services/bulk-payment-uploads · https://www.axisbiconnect.co.in/FileConverter/SalaryUpload.aspx
- Format list (HDFC ENet, ICICI CIB, SBI CINB, Axis CIB, Kotak CMS): https://lekhabooks.in/tutorials/pay-salaries-bank-file.html · https://staffixhr.com/docs/disbursements

**Internal context**
- `ARCHITECTURE.md` §§1, 2, 8, 14, 16, 17 · `docs/DELIVERY-PLAN.md` · `docs/ALGORITHMS.md` §§1, 2, 4–6, 9 · `STATE-RULES-RESEARCH-2026-12-17.md`

---

## 8. What could not be verified

1. **ADP India pricing** — not published anywhere; quote-only. (HIGH that it is unpublished.)
2. **Keka's current price list and setup fee** — its own pages disagree. (LOW)
3. **greytHR and HROne current rate cards** — their own pages show two generations of prices. (MEDIUM)
4. **"Tax Dedicated at Source"** — no such proposal found; treated as non-existent until a source is supplied. (UNVERIFIED)
5. **Whether any state will notify new PT/LWF rates for 2027 beyond West Bengal's 1 Apr 2027 tranche** — no 2027 notifications found as of 17 Dec 2026. (UNVERIFIED for the future)
6. **Final ESI wage-base interpretation** under s.2(88) vs gross earnings. (MEDIUM)
7. **Punjab LWF 2025 Bill gazette publication.** (UNVERIFIED)
