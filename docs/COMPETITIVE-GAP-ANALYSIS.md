# Competitive gap analysis - Indian HRMS for 10-500 employees

**Date:** 22 December 2026
**Prepared for:** the HRMS/payroll product in this repository (`apps/api`, `apps/web`, `packages/payroll-engine`)
**Benchmark named in the brief:** HROne
**Also compared:** greytHR, Keka, Zoho People + Zoho Payroll, sumHR, Pocket HRMS, factoHR, peopleHum, Darwinbox

**Evidence rule.** Every competitor statement carries a source URL (Section 8). A cell I could not confirm on a public page is `?` - never a guess. Where two sources disagree (notably Keka's and greytHR's prices), both are shown and the discrepancy is called out rather than averaged. Our own side of the matrix is read from this repository, not from memory.

**A naming correction worth making before anything else.** The brief names "HROne (hrone.com)". `hrone.com` today is a China-focused EOR/PEO/payroll-outsourcing business ([hrone.com](https://hrone.com/)). The Indian HRMS sold as HROne is `hrone.cloud` (Uneecops Workplace Solutions Pvt. Ltd.) ([hrone.cloud](https://hrone.cloud/), [pricing](https://hrone.cloud/pricing/)). This report benchmarks the Indian product, `hrone.cloud`, because that is the product an Indian SME would actually compare us against. The same distinction is already recorded in `docs/INDIAN-HRMS-CONVENTIONS.md`.

---

## 0. Executive summary

1. **We are a payroll-first product, not yet a complete SME HRMS.** The payroll engine, statutory computation, immutable runs, maker-checker, audit chain and tenant isolation are unusually deep for our stage. The breadth around them - mobile ESS, onboarding UX, reports, Form 16, integrations - is where every competitor is ahead.
2. **The Indian SME "core four" is payroll + statutory, attendance/leave, employee records, and ESS/mobile.** Every entry plan I checked includes them (HROne Basic, greytHR Essential, Keka Foundation, Pocket Standard, factoHR Core, sumHR Startup). Recruitment, performance, expenses, assets and helpdesk are upsells or add-ons, not the reason an SME buys.
3. **Published SME prices cluster at roughly ₹45-150 per employee per month before GST**, with 50-100 employee floors at several vendors (Section 2.2). A 10-50 employee company is often over-charged by the incumbents' minimums - the segment where a no-floor product can win.
4. **The pilot blockers are not more modules.** They are: validated statutory/bank file formats, payslip release + a usable employee home, a payroll control room that shows the month and gates actions, onboarding/document collection on both ends, and Form 16 with employee tax declarations.
5. **Our defensible differentiators are traceability and correctness infrastructure**: every rupee traced to its rule and rule-pack version, effective-dated law as data, hash-chained audit, database-enforced maker-checker and tenant isolation. Competitors advertise "error-free" and "accurate"; we can prove where a number came from. That is the story to sell, but only after the pilot blockers are closed.

---

## 1. What we have today (read from the repository)

### 1.1 Module by module

| Module | What actually exists | Honest limit |
|---|---|---|
| **Payroll engine** | Pure, deterministic engine (`packages/payroll-engine`), bigint paise (`packages/money`), effective-dated rule packs with mid-month segments, formula DAG, per-line trace, input/result hashes | Statutory rates still need SME sign-off; the law is implemented, not audited by a professional |
| **Statutory computation** | PF (EPF/EPS/EDLI/admin), ESI, PT (36 states/UTs resolved; 6 deliberately unencoded), LWF (16 charging states), TDS (old/new regime, ITA 2025, 87A relief), gratuity and statutory bonus provisions | PT/LWF edge states fail loudly; ESI wage-base differs from the ESIC portal reading; gratuity is a provision only |
| **Payroll runs** | Preview (bounded to 100), worker-queued runs, approve, lock, frozen manifest, statements, variance attribution with classification, arrears/retro paid once, mid-period revisions, loans, F&F and off-cycle run kinds | F&F lacks leave balance and notice period in the data model; no supplementary-run UX |
| **Statutory outputs** | ECR, ESI (CSV + XLSX), PT, LWF, 24Q statement, employee register; compliance calendar with filings, references and amount differences | **File formats are implemented from documentation, not validated against portals** (README "Honest gaps"); the TDS statement is a data feed, not a fileable return; **no Form 16** |
| **Payslips** | HTML/text/JSON and a real PDF (PDFKit, byte-deterministic), password-protected per employee, password shown in self-service; bulk release API with delivery records | No release console in the web app; SMTP not configured on the deployed stack; no payslip template customisation |
| **Bank / disbursement** | HDFC/SBI/ICICI/AXIS/CSV layouts, IFSC validation against a bundled RBI-derived directory, disbursement state machine, maker-checker, feature flag | No bank has confirmed the layouts; no bank-file UI; no penny-drop verification |
| **Attendance** | Day sheet and grid, manual entry, CSV/XLSX import, punches, registered devices with hashed credentials, shifts/rosters/holidays, SQL-enforced period lock, regularization with maker-checker | The specific biometric device model/protocol is unknown; integration is via the device's CSV or a push endpoint |
| **Leave** | Types, append-only ledger, accrual, carry-forward, lapse, encashment, requests and approve/reject, feeds payroll as PAID_LEAVE, web type creation + request UI | No leave calendar; no multi-level approval chains |
| **Employees / core HR** | Employee master, effective-dated salary versions, bank accounts with second-person approval, statutory identifiers encrypted at rest, departments/designations/locations/legal entities/shifts, manager hierarchy, bulk import from greytHR/Keka/Excel | No confirmation/transfer/promotion/exit workflows; no employee timeline |
| **ESS** | `/self`: own profile, payslips, attendance, leave balance, salary versions, TDS view, PDF password, document upload/checklist; `/v1/self/*` surface with no employee id in any route and a DB-level self predicate | Read-only in most modules: no leave application, no tax declaration/proof upload, no letter acceptance, no approvals; web uses some admin-addressed endpoints for its own data; no mobile app |
| **Manager self-service** | Team list with attendance and pending items, one approval inbox for leave and regularizations, scope enforced in the service | No bulk approve; reject has no reason dialog |
| **Documents / onboarding / letters** | Document vault API + per-employee admin page + self upload; requirements catalogue; verification seam (no verifier); onboarding readiness/overrides API; offer/general letters API with acceptance records; employee invite codes and self sign-up | No onboarding checklist UI, no letters UI, no e-sign provider, no identity verifier; document verification is deliberately "not verified" |
| **Admin / RBAC** | Tenant user list, role and scope binding (employee/entity), deactivation that revokes sessions, feature flags; server-side authorization on every route | Admin UI still relies on prompts/UUIDs (UI review) |
| **Audit** | Hash-chained append-only audit log, searchable with cursor pagination, `GET /v1/audit/verify` walks the chain and reports the first break; web page with Verify chain | Actor shown as UUID prefix in the UI |
| **Privacy / DPDP** | Versioned notices, consent records, withdrawal, access requests, erasure that removes biometric punches but keeps payroll records under the 8-year books floor, employee hold | Console is read-only in places (UI review) |
| **Branding** | Tenant display name + logo, in the app shell and payslip model | Login page has no tenant context, so no tenant logo there |
| **Imports / exports** | CSV + real XLSX, greytHR/Keka/Excel importers, statutory exports, bounded at 2,000 employees with an actionable 413 | No report builder, no generic export catalogue, no Tally/JV export |
| **Platform / ops** | Postgres RLS on every tenant table with a live two-tenant proof, PgBouncer, Terraform for ap-south-1, CloudFront deployment, structured logs, 7 CloudWatch alarms, backup/PITR drill, bounded exports, measured query plans, rate limits | The alarm SNS topic has no subscriber; PITR is one day on the current tier |

### 1.2 Screens and API surface, measured today

- **Web:** 40 `page.tsx` routes under `apps/web/src/app` (counted from the tree on 22 Dec 2026): payroll (3), attendance (5), employees (7), leave, self, manager, compliance, pre-flight validation, reconciliation, audit, devices, admin, setup (7), privacy (2), public pages (6) and the dashboard.
- **API:** 34 `*.controller.ts` files covering auth, employees, salary versions, bank accounts, loans, reimbursements, FBP, TDS declarations, attendance, leave, devices, payroll, payslips, release, exports, bank files, compliance, reconciliation, documents, employee onboarding/overrides, letters, invites/join, self (profile, payslips, leave, documents, letters), manager, admin, audit, privacy, branding, notifications, rule packs, reference data and tenant onboarding templates.

---

## 2. The market we are entering

### 2.1 What an Indian SME actually buys

Read the entry tiers, not the brochures:

- **HROne Basic** (₹4,950/50 users) lists Core HR, Time Office, Payroll, the mobile app and reports ([hrone.cloud/pricing](https://hrone.cloud/pricing/)).
- **greytHR Essential** is "complete payroll processing, leave management, employee self-onboarding & exit" - attendance starts on **Growth** ([greythr.com/pricing](https://www.greythr.com/pricing/)).
- **Keka Foundation** includes core HR, leave, attendance, payroll + statutory compliance, expenses, loans, tax, gratuity, ESS and the mobile app ([keka.com/pricing](https://www.keka.com/pricing)).
- **Pocket HRMS Standard** includes leave, attendance, payroll, ESS and statutory compliance ([pockethrms.com/pricing](https://www.pockethrms.com/pricing/)).
- **factoHR Core** includes onboarding, core HR, attendance/leave, payroll, mobile ESS and multi-entity ([factohr.com/plans](https://factohr.com/plans/)).
- **sumHR Startup** includes ESS, onboarding, HRIS, attendance/leave, payroll and the mobile app ([sumhr.com/pricing-signup](https://sumhr.com/pricing-signup/)).

So the buying centre for 10-500 employees is: **run payroll compliantly, capture attendance/leave, keep employee records, let employees self-serve on a phone**. Recruitment, performance, expenses, assets and helpdesk are sold as add-ons or upper tiers. A product that is excellent at payroll but has no employee app will lose to an adequate payroll product that employees can use.

### 2.2 Published pricing (checked 22 Dec 2026)

| Vendor | Entry plan as published | Included | Additional employee | Floor / notes |
|---|---|---|---|---|
| HROne | ₹4,950/month (Basic) | 50 users | ₹99/user/month | 50-user minimum; Professional ₹6,500 + ₹130 ([pricing](https://hrone.cloud/pricing/)) |
| greytHR | ₹3,495/month (Essential) | 50 employees | ₹45/employee/month | Growth ₹5,495 + ₹85. greytHR's help page (May 2026) still says ₹2,495/₹4,495 - the live pricing page is its stated source of truth ([pricing](https://www.greythr.com/pricing/), [plan comparison](https://www.greythr.com/help-admin/know-more-greythr/greythr-plan-comparison/)) |
| Keka | **Discrepancy.** Keka's docs FAQ: ₹4,999/month Foundation | 100 employees | ₹30/employee/month | Strength ₹6,999 + ₹60, Growth ₹9,999 + ₹90 ([docs.keka.com](https://docs.keka.com/faq/about-keka/product-overview/)). Third-party summaries report ₹9,999/₹12,999/₹15,999 + ₹90/₹120/₹150 ([saasworthy](https://www.saasworthy.com/product/keka/pricing), [workclave](https://workclave.com/blog/keka-pricing-explained)). keka.com/pricing renders no figures to a crawler. **Unverified which is current** |
| Zoho People + Payroll | People ₹48/user/month (Essential HR, annual) | 5-user minimum | Per user | ₹96/₹144/₹192 for Professional/Premium/Enterprise yearly, ₹60/₹120/₹180/₹240 monthly - **reported by resellers**, Zoho's comparison page renders no numbers here ([comparison](https://www.zoho.com/people/pricing-comparison.md), [techbag](https://www.thetechbag.com/zoho/zoho-people)). Zoho Payroll is separate: ₹1,000/month Standard (25 employees) + ₹40, ₹3,000 Professional (50) + ₹60, ₹4,000 Premium (50) + ₹80, annual ([official comparison](https://www.zoho.com/in/payroll/pricing-comparison/)) |
| sumHR | ₹49/user/month (Startup, annual) | Payroll included | Per user | Basic ₹69, Advanced ₹119; annual billing only ([pricing](https://sumhr.com/pricing-signup/)) |
| Pocket HRMS | ₹2,995/month (Standard, annual) | 50 employees | ₹60/employee | 50-employee minimum; Professional ₹4,495 + ₹90; Premium quote, 100+ ([pricing](https://www.pockethrms.com/pricing/)) |
| factoHR | ₹0 (Free) | 20 employees | - | Core ₹4,999/month for 50 + ₹99, Premium ₹5,999 + ₹119, Ultimate ₹6,999 + ₹139, billed quarterly ([plans](https://factohr.com/plans/)) |
| peopleHum | From $2/employee/month | Modular bundle | Per employee | Final price is a quote by module bundle ([pricing](https://www.peoplehum.com/pricing)) |
| Darwinbox | Quote only | - | - | No list price ([payroll page](https://darwinbox.com/en-us/products/payroll/payroll-for-india)); third parties report ₹200-₹600/employee/month and say it is not realistic below ~200 employees ([serplark](https://www.serplark.com/blog/best-hrms-software-india/)) - **third-party estimate, not verified** |

All prices are before 18% GST where the vendor says prices exclude GST. The takeaway for positioning: **₹45-150/employee/month is the SME band**, and the 50-100 employee floors leave 10-50 employee companies poorly served. We have no such floor.

### 2.3 Competitor profiles

**HROne** (hrone.cloud) - Core HR, Time Office (attendance, shifts, leave, comp-off, overtime, biometric, geo/selfie/offline), Payroll (PF, ESI, PT, TDS, LWF per [llms.txt](https://hrone.cloud/llms.txt), arrears, FBP, loans, tax declarations, challans, bank file, JV/GL, Form 16/24Q), Workforce (confirmation/transfer/separation), Performance, Engagement, Expense, Asset, Helpdesk, Recruitment, mobile app and ESS. Pricing is feature- and user-based with a 50-user floor. Standout patterns: payroll input cards with ready/ignored counts and reminders for pending declarations/loans/FBP/reimbursements; a post-run error list with month-over-month differences; one-click password-protected payslip publish; a statutory compliance checklist ([payroll product page](https://hrone.cloud/hr-software/payroll/), [feature list](https://hrone.cloud/blog/hrone-features-complete-list/)).

**greytHR** - Plan-based suite: payroll + leave + core HR on Essential, attendance from Growth, add-ons for performance, expenses, timesheets, GPS/Visage, SSO/API, multi-company, recruit. Payroll covers PF, ESI, PT, TDS, LWF, gratuity, bonus and the labour codes, with supplementary payroll, payslip release controls, bank-transfer batch wizard, penny-drop verification and JV over SFTP ([llms.txt](https://www.greythr.com/llms.txt)). Standout patterns: month tabs with lock icons, a checklist-gated payroll process, explicit lock/unlock semantics, per-employee payslip publish/hold, and a Pre-Regular/Post-Regular supplementary run model ([help centre sources in `docs/INDIAN-HRMS-CONVENTIONS.md`](https://www.greythr.com/help-admin/payroll/process-employee-payroll/)).

**Keka** - Foundation/Strength/Growth. Core HR, onboarding/preboarding with e-signature and a candidate portal, exit, leave, attendance, shifts, overtime, payroll + statutory compliance, expenses, loans, perks, employee tax (declarations, proofs, Form 16, 24Q), gratuity, ESS + mobile app, social wall; Strength adds assets, travel desk, analytics, selfie/geo attendance, SSO; Growth adds workflow automation, custom reports, performance. Recruitment is a separate product ([pricing](https://www.keka.com/pricing), [HR suite](https://www.keka.com/hr-software), [onboarding](https://www.keka.com/employee-onboarding-software)).

**Zoho People + Zoho Payroll** - People is HR only (database, documents, onboarding/offboarding, leave, attendance from Professional, shifts, biometrics, face kiosk, timesheets, performance, LMS, helpdesk, analytics) with a free 5-user tier; Payroll is a separate per-organisation product with Indian statutory coverage (PF/ECR, ESI/ESIC return, state PT, LWF, TDS, Form 130/16, challans, F&F, bonus, off-cycle, salary hold, loans) ([People pricing](https://www.zoho.com/people/zohopeople-pricing.html), [Payroll comparison](https://www.zoho.com/in/payroll/pricing-comparison/)). Pattern to note: two products, one bill, a deliberate integration seam rather than one monolith.

**sumHR** - HRIS, payroll, attendance/leave, performance, onboarding/exit checklists, helpdesks, assets, ESS + mobile, payroll outsourcing (India/UAE). Payroll follows EPFO norms, calculates TDS, produces PF/ESI/PT/TDS challans and Form 16, exports to Tally and integrates biometric devices ([home](https://sumhr.com/), [pricing](https://sumhr.com/pricing-signup/)). Standout: the cheapest published per-user price and a Jupiter salary-account tie-in.

**Pocket HRMS** - Standard/Professional/Premium with a 50-employee minimum. Payroll, attendance (biometric, geo-tagging/fencing, face), leave, ESS, FnF, recruitment, performance, expense/travel, helpdesk, assets, learning, WhatsApp approvals/payslip delivery, AI chatbot (`smHRty`) and a multilingual mobile app ([pricing](https://www.pockethrms.com/pricing/), [product docs](https://docs.pockethrms.com/llms-full.txt)). Its docs describe payroll maker-checker, multi-level payroll approval, and locking attendance when payroll starts - the governance pattern is worth reading.

**factoHR** - Free/Core/Premium/Ultimate. Onboarding, core HR, attendance (200+ biometric devices, AI face, selfie, geofence), leave, payroll (PF/ESI/PT/LWF/TDS, Form 16/24Q/12BB, arrears, loans, off-cycle, connected banking, JV), ESS/mobile, helpdesk, travel/expense, performance, surveys, recruitment add-on, 200+ reports ([plans](https://factohr.com/plans/), [payroll](https://factohr.com/payroll-software/)). Standout: a genuinely free tier to 20 employees and the widest device integration claim I saw.

**peopleHum** - Modular Hire/Manage/Perform/Engage/Analytics/Self-Service suite with a strong ATS, OKRs, 360 feedback, engagement and people analytics; payroll is listed but its India statutory depth is thinly documented publicly. Pricing starts at $2/employee/month with modular packaging ([pricing](https://www.peoplehum.com/pricing), [payroll](https://www.peoplehum.com/payroll-software)). Pattern: sell modules, not tiers.

**Darwinbox** - Enterprise HCM (core HR, payroll India + multi-country, attendance, talent acquisition, performance, learning, engagement, analytics, AI). Quote-only, with finance approvals, payroll checklists, 40+ statutory reports, e-verification and audit trails on the India payroll page ([payroll for India](https://darwinbox.com/en-us/products/payroll/payroll-for-india)). It is the upper bound of the market, not an SME competitor, but its payroll control surfaces are worth copying.

---

## 3. Feature matrix

**Legend.** `✔` = listed or documented on the vendor's public pages cited in Section 8. `◐` = partial, add-on, only a marketing claim, or UI without full capability. `✖` = not found in the public sources I read (it may exist; not verified). `?` = I could not verify either way.

**How to read the sources.** Each vendor column is backed by the primary URL in Section 8 (pricing/feature page); exceptions are noted in the profiles above. The "Us" column is read from this repository (`README.md`, `docs/FEATURE-MATRIX.md`, controllers and pages), not from marketing.

### 3.1 HR, attendance, ESS and lifecycle

| Capability | Us | HROne | greytHR | Keka | Zoho | sumHR | Pocket | factoHR | peopleHum | Darwinbox |
|---|---|---|---|---|---|---|---|---|---|---|
| Employee records, org structure | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ |
| Multi-entity / multi-company | ✔ | ✔ | ◐ add-on | ◐ add-on | ✔ | ◐ | ? | ✔ | ? | ✔ |
| Onboarding workflows / checklists | ◐ API + docs, no UI | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ |
| Offer letters / e-sign | ◐ letters API, no UI, no e-sign | ✔ | ✔ | ✔ | ◐ | ◐ | ✔ | ✔ | ✔ | ✔ |
| Confirmation / transfer / promotion / separation | ✖ | ✔ | ✔ | ✔ | ✔ | ◐ | ✔ | ✔ | ✔ | ✔ |
| Exit and full-and-final settlement | ◐ F&F run kind; no exit checklist | ✔ | ✔ | ✔ | ✔ | ◐ | ✔ | ✔ | ✔ | ✔ |
| Biometric device integration | ◐ CSV/HTTP ingest; device model unknown | ✔ | ✔ | ? | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ |
| Mobile punch with geo / selfie / face | ✖ | ✔ | ◐ add-ons | ✔ | ✔ | ◐ add-on | ✔ | ✔ | ✔ | ✔ |
| Shifts, rosters, holiday calendars | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ |
| Leave policies, accrual, carry-forward, encashment | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ |
| Attendance regularization | ✔ maker-checker | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ |
| Attendance/payroll period lock | ✔ SQL-enforced | ? | ✔ | ? | ? | ? | ✔ | ? | ? | ? |
| Overtime / comp-off | ◐ OT fields; comp-off unverified | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ? | ✔ |
| ESS on the web | ◐ read-only + documents | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ |
| Native mobile app | ✖ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ |
| Manager approval inbox | ✔ no bulk | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ |

### 3.2 Payroll, statutory and platform

| Capability | Us | HROne | greytHR | Keka | Zoho | sumHR | Pocket | factoHR | peopleHum | Darwinbox |
|---|---|---|---|---|---|---|---|---|---|---|
| Salary structures and versions | ✔ effective-dated | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ |
| Payroll run / preview / approve / lock | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ |
| Maker-checker enforced on money paths | ✔ code + tests | ◐ claimed | ◐ role-based; strict 4-eyes unverified | ✔ | ? | ? | ✔ | ◐ | ? | ✔ |
| Arrears / retro / mid-period revision | ✔ traced, paid once | ✔ | ✔ supplementary | ✔ | ✔ | ◐ | ✔ | ✔ | ? | ✔ |
| Off-cycle / bonus / F&F runs | ◐ | ✔ | ✔ | ✔ | ✔ | ◐ | ✔ | ✔ | ? | ✔ |
| Loans and advances | ✔ | ✔ | ✔ | ✔ | ✔ | ◐ | ✔ | ✔ | ? | ✔ |
| Reimbursements / FBP | ◐ API only | ✔ | ◐ add-on | ✔ | ✔ | ✔ | ✔ | ✔ | ? | ✔ |
| Employee TDS declarations and proofs | ◐ API; no self UI | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ? | ✔ |
| Variance / error list before approval | ✔ per employee + component, classified | ✔ | ✔ | ? | ? | ? | ? | ? | ? | ✔ |
| Payslip generation | ✔ HTML/PDF, password | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ |
| Payslip release and delivery | ◐ API; no UI; no SMTP configured | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ |
| Form 16 / annual tax certificate | ✖ | ✔ | ✔ | ✔ | ✔ | ✔ | ? | ✔ | ? | ✔ |
| Form 24Q / 138 statement | ◐ data feed, not fileable | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ? | ✔ |
| PF ECR | ◐ unvalidated layout | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ? | ✔ |
| ESI return / upload file | ◐ unvalidated | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ? | ✔ |
| PT and LWF returns | ◐ 6 states unencoded; unvalidated | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ? | ✔ |
| Gratuity / statutory bonus | ✔ provision | ? | ✔ | ✔ | ✔ | ✔ | ? | ✔ | ? | ✔ |
| Bank transfer file | ◐ 5 layouts, unverified; no UI | ✔ | ✔ | ? | ✔ | ✔ | ✔ | ✔ | ? | ✔ |
| Direct government-portal filing | ✖ | ◐ challans | ✔ claimed | ? | ? | ? | ? | ? | ? | ? |
| Compliance calendar / challan tracking | ✔ filings + references + differences | ✔ checklist | ✔ remittances | ? | ? | ? | ? | ? | ? | ◐ |
| Report catalogue / builder | ✖ statutory exports only | ✔ 50+ | ✔ 100+ | ✔ Growth | ✔ | ◐ | ✔ 50+ | ✔ 200+ | ✔ | ✔ |
| Tally / SAP / accounting integration | ✖ | ✔ | ✔ JV SFTP | ✔ | ✔ | ✔ Tally export | ✔ | ✔ | ? | ✔ |
| Recruitment / ATS | ✖ | ✔ Enterprise | ◐ add-on | ◐ separate | ◐ separate | ◐ add-on | ◐ add-on | ◐ add-on | ✔ | ✔ |
| Performance / OKR | ✖ | ✔ Enterprise | ◐ add-on | ✔ Growth | ✔ Premium | ◐ Advanced | ◐ add-on | ✔ Ultimate | ✔ | ✔ |
| Expense claims | ◐ reimbursement in payroll | ✔ | ◐ add-on | ✔ | ✔ separate | ✔ | ✔ | ✔ | ? | ✔ |
| Assets / helpdesk | ✖ | ✔ | ✖ | ◐ / add-on | ◐ | ✔ | ✔ | ✔ | ✔ | ✔ |
| Audit trail | ✔ hash chain + verify | ? | ✔ | ✔ | ? | ? | ✔ Premium | ? | ? | ✔ |
| DPDP consent / erasure workflows | ✔ | ? | ? | ? | ? | ? | ? | ? | ? | ? |
| AI assistant | ✖ | ✔ One AI | ✔ NAVOS/Bella | ✔ | ✔ Zia | ? | ✔ smHRty | ✔ Fia | ✔ Phia | ✔ Sense |
| WhatsApp / Teams approvals | ✖ | ✔ add-on | ? | ? | ? | ? | ✔ WhatsApp | ? | ? | ? |

**What the matrix says.** We are at parity or better on the payroll engine and its controls; we are behind on the surfaces an SME touches daily (ESS/mobile, onboarding UI, reports, Form 16). No competitor publicly documents DPDP consent/erasure workflows, so our privacy module is a quiet differentiator - but `?` means their absence is unverified, not proven.

---

## 4. UX patterns worth adopting

Each pattern is described concretely enough to implement, with the competitor evidence and where it lands here. Priorities match Section 5.

### P-1. Financial-year month strip with lock state and a checklist gate
**Source:** greytHR - the Payroll Overview shows April-March month tabs, the current month active, locked months with a padlock, and a checklist (Create Payroll → Cutoff → Input Lock → Payroll Lock → Payroll → Post Payroll) that must be completed before processing ([process payroll](https://www.greythr.com/help-admin/payroll/process-employee-payroll/), [payroll summary](https://www.greythr.com/help-admin/payroll/view-payroll-summary-glance/)).
**What to build:** a horizontal FY strip on `/payroll` (Apr-Mar, current month highlighted, padlock for LOCKED, amber dot for a run in progress), and a per-month checklist card derived from our run state + pre-flight: *Attendance locked · Run computed · Blockers clear · Approved by a second person · Locked · Payslips released*. Each item links to the screen that resolves it.
**Where:** `apps/web/src/app/payroll/page.tsx`, `apps/web/src/app/payroll/runs/[id]/page.tsx`; derive from `GET /v1/payroll/runs` plus the stored pre-flight report.

### P-2. Payroll input cards with counts and reminders
**Source:** HROne - the process-salary screen shows input cards (correction arrear, overtime) with *Ready to calculate / Ready to process / Ignored* counts, and reminders for payments on hold, pending investment declarations, loans, reimbursements and FBP approvals ([payroll page](https://hrone.cloud/hr-software/payroll/)).
**What to build:** a "Before you run" panel on the run-creation screen: cards for arrears, overtime, pending TDS declarations, pending loans, pending reimbursements/FBP, pending leave regularizations, each with a count, a link to the module, and *Include / Ignore* with the reason recorded. The run's manifest should store what was included and what was ignored.
**Where:** `apps/web/src/app/payroll/page.tsx` (new-run modal → full wizard), `apps/api/src/payroll/payroll.service.ts`, counts from the existing modules; store in the run manifest.

### P-3. Pre-approval variance / error list
**Source:** HROne detects differences in pay components against the previous month and highlights them in an error list; greytHR validates the salary statement against the previous month before payout ([HROne payroll](https://hrone.cloud/hr-software/payroll/), [greytHR G1/G10 in `docs/INDIAN-HRMS-CONVENTIONS.md`](https://www.greythr.com/help-admin/payroll/process-employee-payroll/)).
**What to build:** we already have the hard part - `GET /v1/payroll/runs/:id/variance` attributes the delta per employee and per component, with classification and an audit note. Put it *above the results table* as an approval gate: a summary strip ("Net +₹1,24,560 vs November · 12 employees moved >10% · 9 unexplained"), rows sorted by absolute delta, one-click *Classify* with a required note, and a rule that unexplained threshold breaches must be classified or explicitly acknowledged before Approve is enabled.
**Where:** `apps/web/src/app/payroll/runs/[id]/page.tsx`; the API already exists in `apps/api/src/payroll/payroll.controller.ts`.

### P-4. Payslip release console
**Source:** greytHR Payroll Release has per-employee Lock/Unlock and Publish/Unpublish, plus Lock Selected/All and Publish Selected/All ([lock payroll and release payslips](https://www.greythr.com/help-admin/payroll/lock-payroll-release-payslips/)).
**What to build:** a *Release* tab on the run page: one row per employee with payslip state (GENERATED / QUEUED / SENT / FAILED / HELD), the delivery channel, a per-row Publish/Hold and a retry for failures, and *Publish selected* / *Publish all*. A confirm dialog states exactly how many emails will be sent and that it cannot be unsent. Failed rows keep their error text.
**Where:** `apps/web/src/app/payroll/runs/[id]/` (new tab), `apps/api/src/release/release.controller.ts` (already has release, status, retry and per-delivery retry).

### P-5. Supplementary payroll (Pre-Regular / Post-Regular)
**Source:** greytHR - a separate controlled run before or after the Regular run; only the difference is calculated; statutory reports and registers still show full monthly values; only one open supplementary run at a time; post-regular is blocked while regular inputs are unprocessed ([supplementary payroll](https://www.greythr.com/help-admin/payroll/supplementary-payroll-greythr/)).
**What to build:** a "Supplementary run" action under the month that creates a linked run, shows only the delta, rolls into the month's statutory totals, and is visually grouped under the same month tab as the regular run. We already have off-cycle runs and arrears; the missing part is the *link and the consolidated view*, not a new engine.
**Where:** `apps/api/src/payroll/` (link fields), `apps/web/src/app/payroll/page.tsx` (grouping), run detail (delta view).

### P-6. Tax declaration window
**Source:** greytHR releases the IT declaration window, employees declare, the admin "considers" (approves) declarations, sends reminders, and locks before payroll ([manage IT declarations](https://www.greythr.com/help-admin/payroll/manage-it-declarations/)).
**What to build:** on `/self`: a declaration card with regime choice, section-wise declarations (80C, 80D, HRA, home loan, LTA...), proof upload, and a status (DRAFT / SUBMITTED / APPROVED / PROOF PENDING). On the admin side: a per-period window (open/close), a list of declarations with Approve/Reject + remarks, bulk consider, and reminders. The payroll pre-flight gets `TDS_DECLARATION_PENDING` as a warning with names.
**Where:** `apps/web/src/app/self/page.tsx`, `apps/web/src/app/employees/[id]/tds/page.tsx`, `apps/api/src/tds/tds-declaration.controller.ts`, `apps/api/src/self/self.controller.ts`, `apps/api/src/validation/validation.service.ts`.

### P-7. Onboarding portal with owners, pre-boarding and offer acceptance
**Source:** Keka - offers are created, signed digitally and accepted; a candidate portal tracks progress; tasks are owned by IT/HR/finance/manager; checklists are role-specific; onboarding triggers when the offer is accepted ([onboarding](https://www.keka.com/employee-onboarding-software)). HROne lists pre-onboarding and document checklists ([llms.txt](https://hrone.cloud/llms.txt)).
**What to build:** an `/employees/[id]/onboarding` admin checklist (documents, payroll assignment, bank account, statutory IDs, asset, email), each item with an owner and a state; a candidate/employee-facing portal (invite-token entry, no tenant password) to fill details, upload documents and accept the offer; completion recorded append-only with an override that is loud on the run. Most of the backend already exists - the vault, self documents, letters, invites, overrides - this is the screen and the workflow that ties them.
**Where:** `apps/web/src/app/employees/[id]/documents/`, new `apps/web/src/app/employees/[id]/onboarding/` and `apps/web/src/app/self/onboarding/`; `apps/api/src/employee-onboarding/`, `apps/api/src/documents/`, `apps/api/src/letters/`.

### P-8. ESS home as task cards, not a data dump
**Source:** Keka and HROne ESS/mobile present an inbox of pending tasks, payslips, tax, loans, letters and approvals ([HROne employee solutions](https://hrone.cloud/solutions-for-employees/), [Keka pricing features](https://www.keka.com/pricing)).
**What to build:** `/self` becomes: *next action* card (a pending document, a declaration to submit, a letter to accept), payslip card (latest net pay + download), leave card (balances per type + apply), attendance card (this month, with a link), tax card (regime, declaration status), documents card, letters card. Every card is a named domain object, never `[object Object]`, money via `rupees()`, dates via `formatDate()`. A bottom tab bar below `md`.
**Where:** `apps/web/src/app/self/page.tsx` (currently a hybrid that calls some admin-addressed endpoints for its own data - switch it to the `v1/self` surface); `apps/api/src/self/self.controller.ts`.

### P-9. Bulk approval inbox
**Source:** HROne's mobile app supports bulk approvals; managers approve team CTC, incentives, loans, reimbursements and bonuses ([payroll](https://hrone.cloud/hr-software/payroll/), [mobile](https://hrone.cloud/mobile-app/)).
**What to build:** on `/manager`, group the inbox by type (leave, regularization, expense...), select-all per group, bulk approve with one confirm, and a per-item reject dialog with a **required reason**. Money-affecting items are visually distinct and require a second confirm. The API already enforces that a manager approves only their own reports.
**Where:** `apps/web/src/app/manager/page.tsx`, `apps/api/src/manager/manager.controller.ts`.

### P-10. Bank transfer batch wizard
**Source:** greytHR's three-step bank-transfer wizard: batch name, component, transfer type (by employer bank / by employee bank), bank template; then employee selection with an error panel for missing IFSC/account and for employees already in another batch; then file name/extension and template fields, with preview/download ([manage employee salary transfer](https://www.greythr.com/help-admin/payroll/manage-employee-salary-transfer/)).
**What to build:** a *Payout* tab on a locked run: choose entity bank account, layout (HDFC/SBI/ICICI/AXIS/CSV), see a pre-check panel (employees missing bank details, duplicates, IFSC failures), preview the file rows and the control total, then generate → maker-checker approve → mark sent with the bank reference. The state machine and maker-checker already exist in `apps/api/src/bank/`.
**Where:** `apps/web/src/app/payroll/runs/[id]/` (new tab) or a new `apps/web/src/app/payout/`; `apps/api/src/bank/bank.controller.ts`.

### P-11. Payslip template gallery
**Source:** greytHR lets admins reorder payslip fields and choose designs from a gallery; Pocket advertises a custom payslip designer; factoHR offers 15+ formats ([greytHR G19/G20 in `docs/INDIAN-HRMS-CONVENTIONS.md`](https://www.greythr.com/help-admin/payroll-settings/customize-payslip-page-layout/), [Pocket pricing](https://www.pockethrms.com/pricing/), [factoHR payroll](https://factohr.com/payroll-software/)).
**What to build:** 3-4 named templates (Statutory, Simple, CTC, Reimbursement) with a live preview using a real employee, configurable header fields (PAN, PF, ESI, UAN, LWF number, bank), optional employer-contribution and YTD sections, amount in words, and a footer. Store the template choice per tenant; the PDF stays byte-deterministic per template.
**Where:** `packages/payslip/src/model.ts` + `pdf.ts` + `html.ts`, `apps/api/src/payslips/`, `apps/web/src/app/setup/`.

### P-12. Report catalogue with saved filters and scheduling
**Source:** greytHR advertises 100+ reports; factoHR 200+ with a custom builder; Pocket 50+ and an advanced designer on Premium ([greytHR llms.txt](https://www.greythr.com/llms.txt), [factoHR](https://factohr.com/payroll-software/), [Pocket pricing](https://www.pockethrms.com/pricing/)).
**What to build:** a `/reports` catalogue (not a builder at first): Salary register, Bank statement, PF/ESI/PT/LWF/24Q, TDS register, Attendance register, Leave register, Headcount, CTC, Variance, Loan register. Each report: period + entity + department filters, saved views, CSV/XLSX export, and "email me monthly". Only then a builder over a whitelisted set of columns.
**Where:** new `apps/api/src/reports/` + `apps/web/src/app/reports/`; reuse `exports.service.ts` builders where they exist.

### P-13. Compliance checklist with challan recording
**Source:** HROne lists a detailed statutory checklist; greytHR records bank, filing location, amount and date for each PF/ESI/PT challan ([HROne payroll](https://hrone.cloud/hr-software/payroll/), [greytHR remittances](https://www.greythr.com/help-admin/payroll/record-remittance-details/)).
**What to build:** our compliance calendar already knows due dates and filings. Add: the challan amount due (from the run), the amount paid, the difference, the payment reference, the filing acknowledgement, and a red "overdue" state sorted first. One row per obligation per month, with a downloadable receipt attached.
**Where:** `apps/web/src/app/compliance/page.tsx`, `apps/api/src/compliance/compliance.controller.ts`.

### P-14. Import with coverage report (our own strength - finish it)
**Source:** our attendance import already validates headers before upload, reports inserted/corrected/duplicates/rejected with per-row messages, and is idempotent (`docs/UI-REVIEW.md`, "What is already good").
**What to build:** the same pattern everywhere - employee, salary, bank, TDS, incumbent reconciliation: template download, column mapping, dry-run, row-level errors downloadable as a file, and a coverage line ("days in file vs days expected per employee; missing dates"). Never create an employee from a typo in an attendance file.
**Where:** `apps/api/src/importers/`, `apps/api/src/attendance/attendance.service.ts`, `apps/web/src/app/employees/import/page.tsx`, `apps/web/src/app/attendance/import/page.tsx`.

---

## 5. Prioritized gap list

Priorities: **P0** blocks a pilot sale, **P1** is expected by buyers, **P2** is delight/differentiation.

### P0 - blocks a pilot sale

#### P0-1. Validated statutory and bank file outputs
- **What:** obtain the real EPFO/ESIC/state-PT/TDS templates and a real bank bulk-upload template, run a dry run against each portal (or a sandbox), and record the exact template version. Fix the layouts. Keep the "unvalidated" label until each one is proven.
- **Why it matters:** payroll is the one system where a rejected file means salaries or challans are late. Every competitor ships these files; an SME payroll officer will not switch to a system whose ECR might fail on the 14th. Our own README says the formats are implemented from documentation, not a portal login.
- **Where:** `apps/api/src/exports/` (ECR, ESI, PT, LWF, 24Q), `apps/api/src/bank/` (layouts), `docs/compliance/FILE-FORMAT-VALIDATION.md`, and the real-data harness in `tests/real-data/` for arithmetic checks.
- **Done when:** one full month's ECR, ESI, PT, TDS and bank file have been accepted by the real destinations (or a documented sandbox), and the evidence is committed.

#### P0-2. Payslip release end to end, plus a usable employee home
- **What:** a release console on the run page (publish/hold per employee, publish all, delivery status, retry), a configured mail channel (SMTP or SES) with templates, and a rebuilt `/self` that is a real employee product (cards, not raw objects; self surface only; mobile layout).
- **Why it matters:** employees are the majority of an HRMS's users. Every competitor has ESS + mobile and one-click payslip publish; an SME HR team that still emails PDFs by hand gets no value from the payroll automation. Our release API exists but has no UI and no mail server configured, and the UI review rated `/self` P0.
- **Where:** `apps/api/src/release/`, `apps/api/src/notifications/`, `apps/worker` (mail job), `apps/web/src/app/payroll/runs/[id]/`, `apps/web/src/app/self/page.tsx`.

#### P0-3. Payroll control room (month, state, gates, failure reason)
- **What:** the month is visible everywhere; a status stepper (Draft → Computed → Pending approval → Approved → Locked → Released); Approve/Lock enabled only when allowed; blockers above the table; a FAILED run shows its reason and next step. The list API returns the period and the failure reason.
- **Why it matters:** a payroll manager must know which month they are approving and why a run stopped. The UI review found the month missing from the run header and the list `Period` column printing a run-id prefix; the API does not return `failureReason`. Competitors all present payroll as a month with a guided process.
- **Where:** `apps/web/src/app/payroll/page.tsx`, `apps/web/src/app/payroll/runs/[id]/page.tsx`, `apps/api/src/payroll/payroll.controller.ts` + service DTOs, shared `PayrollStepper` component.

#### P0-4. Onboarding and document collection on both ends
- **What:** an admin onboarding checklist per employee (documents, salary, bank, statutory IDs, offer letter), an employee-facing onboarding/document page (upload, accept the letter), and an offer-letter screen. The document vault, self upload, letters API, invites and overrides already exist - the missing pieces are the screens and the workflow that chains them.
- **Why it matters:** a pilot client onboards dozens to hundreds of people in month one. Every competitor sells pre-boarding/candidate portals and checklists; without this, onboarding runs in Excel and we are used only for payroll. It also protects the payroll gate (documents incomplete → override or stop).
- **Where:** `apps/web/src/app/employees/[id]/documents/`, new `apps/web/src/app/employees/[id]/onboarding/` and `apps/web/src/app/employees/[id]/letters/`, `apps/web/src/app/self/`; `apps/api/src/employee-onboarding/`, `apps/api/src/letters/`, `apps/api/src/documents/`.

#### P0-5. Form 16 and employee TDS declarations
- **What:** generate Form 16 (Part A/B; now Form 130 under the ITA 2025) from the TDS ledger, with the employer's digital-signature seam and ESS download; complete the 24Q return path (currently a data feed). Add the employee declaration/proof UI described in P-6.
- **Why it matters:** every Indian employer must issue Form 16 by 15 June; every competitor I could verify generates it (HROne, greytHR, Keka, Zoho, sumHR, factoHR, Darwinbox). A payroll customer who has to keep their old vendor for Form 16 is a customer who may not renew. Declarations are how the TDS projection becomes correct during the year.
- **Where:** `apps/api/src/tds/`, `apps/api/src/exports/`, `packages/payslip/`, `apps/web/src/app/employees/[id]/tds/page.tsx`, `apps/web/src/app/self/page.tsx`.
- **Caveat:** if the pilot starts after the client has already issued Form 16 for the year, this can be the first renewal gate rather than the first day-one gate - but it must be planned now.

### P1 - expected by buyers

#### P1-1. Mobile-first ESS (PWA) and approvals
- **What:** responsive `/self` and `/manager`, bottom navigation on phones, an approval inbox with bulk actions; a native app later.
- **Why:** every competitor has a mobile app; SMEs have deskless staff (shops, factories, clinics, logistics).
- **Where:** `apps/web/src/app/self/`, `apps/web/src/app/manager/`, `apps/api/src/manager/`; a future `apps/mobile` if native is chosen.

#### P1-2. Report catalogue + Tally/accounting export
- **What:** P-12 catalogue, plus a JV/Tally export from the locked run (our statutory exports exist; a JV does not).
- **Why:** Indian finance teams live in Tally; every competitor lists an accounting integration. Reports are the second thing an HR manager asks for after payslips.
- **Where:** new `apps/api/src/reports/`, `apps/web/src/app/reports/`, `apps/api/src/exports/`.

#### P1-3. Employee lifecycle workflows
- **What:** salary revision approval (maker-checker with remarks), confirmation/probation, transfer, promotion, resignation, exit checklist, and FnF inputs (leave balance, notice period) in the settlement.
- **Why:** buyers expect these from an HRMS; Keka, greytHR, HROne and factoHR all list them. Our F&F engine warns instead of computing leave/notice dues because they are not in the data model.
- **Where:** `apps/api/src/employees/`, `apps/api/src/payroll/` (F&F), `packages/payroll-runner/src/assembler.ts`, `apps/web/src/app/employees/[id]/`.

#### P1-4. Real biometric integrations and mobile punch
- **What:** at least one device family (eSSL/Mantra/ZKTeco are the common Indian installs - model support must be confirmed with the client), plus a mobile punch with geo-tag (selfie/face later).
- **Why:** SMEs overwhelmingly have a fingerprint device at the door; the README itself says the device model is unknown. factoHR claims 200+ devices, sumHR and greytHR list biometric support.
- **Where:** `apps/api/src/devices/`, `apps/web/src/app/devices/`, `packages/attendance-sheet`.

#### P1-5. Notification engine
- **What:** templated email + in-app notifications for leave decisions, regularization, payroll ready for approval, payslip released, document pending, declaration window; per-user preferences; later WhatsApp/Teams.
- **Why:** today only a raw `POST /v1/notifications/send` exists; without notifications, every workflow depends on someone remembering to check.
- **Where:** `apps/api/src/notifications/`, `apps/worker`, `apps/web` (bell/inbox).

#### P1-6. Configurable payslip and letter templates
- **What:** P-11 payslip gallery; letter templates (offer, confirmation, increment, experience) rendered through `packages/letters` with a tenant-editable structured body.
- **Why:** buyers expect their brand and statutory header on the payslip; greytHR/Pocket/factoHR all advertise template choice.
- **Where:** `packages/payslip/`, `packages/letters/`, `apps/api/src/payslips/`, `apps/web/src/app/setup/`.

#### P1-7. Bank batch console and penny-drop verification
- **What:** P-10 wizard plus an optional account verification provider (penny drop).
- **Why:** greytHR ships both; a wrong account number is a failed salary credit.
- **Where:** `apps/web/src/app/` (payout), `apps/api/src/bank/`.

#### P1-8. Multi-entity switcher and pay groups
- **What:** an entity selector in the top bar; pay groups per entity/cycle; a consolidated view across entities.
- **Why:** even small Indian groups run 2-3 entities; greytHR, Keka and HROne all sell multi-company/pay groups (some as add-ons).
- **Where:** `apps/web/src/components/layout/TopBar.tsx`, `PeriodContext.tsx`, `apps/api/src/reference/`, payroll run creation.

#### P1-9. Expense claims
- **What:** mobile claim submission with receipts, policy limits, multi-level approval, reimbursement into payroll.
- **Why:** every SME suite has it or integrates one; our engine already pays reimbursements but has no claim workflow.
- **Where:** new `apps/api/src/expenses/` + `apps/web/src/app/expenses/`; reuse the payroll reimbursement path.

### P2 - delight / differentiation

#### P2-1. AI payroll copilot over our own trace
- **What:** "why is Rina's net ₹4,312 lower this month?" answered from the variance attribution and line traces, with links to the rule and the inputs. **Why:** we are the only product here whose engine can answer to the paisa; competitors' bots mostly answer policy/leave questions. **Where:** new `apps/api/src/copilot/` reading `payroll_lines` + traces; `apps/web` run page.

#### P2-2. WhatsApp / Teams approvals and payslip delivery
- **What:** approve a leave or view a payslip from WhatsApp; Teams notifications. **Why:** HROne and Pocket already sell it; Indian employees live on WhatsApp. **Where:** `apps/api/src/notifications/` + a provider adapter.

#### P2-3. Wider suite: recruitment, performance/OKR, engagement, LMS, helpdesk, assets
- **What:** buy, integrate or build - not now. **Why:** these are upsells, not the reason an SME buys payroll. **Where:** architecture already anticipates modules; new `apps/api/src/<module>/`.

#### P2-4. Employee timeline and social wall
- **What:** a chronological employee record (joins, revisions, letters, documents, leave) and peer recognition. **Why:** Keka's differentiator; useful once the core is solid. **Where:** `apps/web/src/app/employees/[id]/`.

#### P2-5. Face kiosk / GPS live tracking
- **What:** kiosk attendance for offices without fingerprints; live tracking for field staff. **Why:** Zoho, factoHR, Pocket and greytHR sell them; relevant only to specific segments. **Where:** `apps/api/src/attendance/` + a device adapter.

#### P2-6. Multilingual payslips and UI
- **What:** Hindi at minimum, plus the employee's preferred language on the payslip. **Why:** factoHR and Pocket advertise multilingual payslips; deskless staff read Hindi. **Where:** `packages/payslip/`, `apps/web` i18n.

#### P2-7. E-sign provider for offers and letters
- **What:** integrate an Aadhaar e-sign/DSC provider; today acceptance is evidence of assent, not a statutory signature. **Why:** Keka and peopleHum include e-sign; it closes the offer-letter loop. **Where:** `apps/api/src/letters/esign/` (the seam already exists).

#### P2-8. Analytics and benchmarks
- **What:** attrition, CTC trends, headcount, cost by department, payroll cost vs budget. **Why:** Darwinbox and Keka sell analytics; at 10-500 employees simple trends are enough. **Where:** new `apps/api/src/analytics/`, dashboards.

#### P2-9. Demo/sandbox tenant
- **What:** a seeded sandbox with a walkthrough and reset. **Why:** every competitor has a demo; a buyer must see a payslip before they trust the product. **Where:** `tools/` seed + a tenant flag.

---

## 6. What we do better

Honest version - each claim is backed by code or a document in this repository.

- **Every rupee is explainable.** Each payroll line carries its trace: the rule, the formula and the rule-pack version that produced it. Competitors advertise accurate or error-free payroll; none of the public sources I read promises a per-line explanation. This is the product's strongest wedge for a finance head who has been burned by a black-box vendor.
- **Law is data, not code.** Rule packs are effective-dated with tenant overrides, and the engine splits a month at a mid-month law change (e.g. the PF ceiling change on 17 Sep 2026). A statutory update is a publish, not a release.
- **Controls are structural, not configurable.** Maker-checker is enforced in code and tested on payroll, bank files, bank accounts and rule packs; the approver must differ from the maker. greytHR's strict four-eyes is undocumented and HROne's is a marketing claim.
- **An immutable run with a frozen manifest.** Inputs, policy, resolved pack versions, engine version and hashes are persisted; a retry verifies the frozen hash. Variances are attributed per employee/component, classified with an audited note, and the money columns cannot be edited.
- **Tenant isolation is provable, not promised.** Postgres RLS with FORCE on every tenant table, composite tenant FKs, and a live two-tenant verification script (123 checks at the last recorded run) that is also run against a restored backup. Most SME competitors do not publish anything about isolation.
- **An audit trail an auditor can verify.** The audit log is hash-chained and `GET /v1/audit/verify` reports the first break. Pocket only lists full audit on Premium; most others just say "audit".
- **DPDP workflows exist.** Consent with notice versions, withdrawal, access, erasure that respects the 8-year books floor, and a hold. Competitors claim compliance; none of the public sources documents the data-subject workflow.
- **It refuses instead of guessing.** Unencoded PT/LWF states fail loudly with a named reason; exports are bounded at 2,000 employees with an actionable 413 instead of an OOM; a run refuses to start when an employee's data is incomplete and the pre-flight lists them all. That is the right temperament for payroll, and it is rare.
- **Real data has been tested against the engine.** Seven client workbooks, 201 payroll rows, 24 identity checks - the arithmetic rules reproduce the client's own payroll exactly, and the disagreements are documented rather than hidden (`docs/REAL-DATA-VALIDATION.md`).

**What we are not (yet):** not a full HRMS, no mobile app, no Form 16, no report builder, no recruitment/performance/engagement/helpdesk, unverified statutory file formats, six PT states unencoded, one-day PITR on the current tier, and an alarm topic with no subscriber. Pretending otherwise would lose the first demo.

---

## 7. What this report could not verify

- Exact HROne in-product screens, lock/reopen rules and bank-file formats: its knowledge base is login-gated (HTTP 401) - the same limitation recorded in `docs/INDIAN-HRMS-CONVENTIONS.md`.
- Whether any competitor enforces a strict four-eyes maker-checker (greytHR, HROne, Zoho, sumHR, peopleHum) - marketing claims only.
- Whether competitors have DPDP consent/erasure workflows; "?" in the matrix means their public pages do not say, not that they lack them.
- Keka's current list prices (official docs and third-party summaries disagree; the pricing page renders no figures to a crawler).
- greytHR's current list prices (its pricing page and its May 2026 help page disagree; the pricing page is the stated source of truth).
- Zoho People's exact per-user prices (Zoho's comparison page renders no numbers to a crawler; reseller figures are quoted as reported).
- Darwinbox pricing (quote-only; third-party estimates are marked as such).
- Form 16 support at Pocket HRMS and peopleHum (`?` - not confirmed on the pages I read).

---

## 8. Sources

### Our product (repository)
- `README.md`, `docs/FEATURE-MATRIX.md`, `docs/INDIAN-HRMS-CONVENTIONS.md`, `docs/UI-REVIEW.md`, `docs/REAL-DATA-VALIDATION.md`, `docs/ONBOARDING-DESIGN.md`, `ARCHITECTURE.md`, `docs/RUNBOOKS.md`
- Controller and page inventory: `apps/api/src/**/*.controller.ts` (34 files), `apps/web/src/app/**/page.tsx` (40 files), read 22 Dec 2026.

### HROne (India)
- https://hrone.cloud/ (site and footer, Uneecops Workplace Solutions)
- https://hrone.cloud/pricing/ (plans and prices)
- https://hrone.cloud/hr-software/payroll/ (payroll features)
- https://hrone.cloud/blog/hrone-features-complete-list/ (127+ capabilities)
- https://hrone.cloud/llms.txt (module catalogue, statutory coverage)
- https://hrone.cloud/solutions-for-employees/ (ESS/mobile)
- https://hrone.cloud/mobile-app/
- https://hrone.com/ (the China EOR business - **not** the Indian HRMS)

### greytHR
- https://www.greythr.com/pricing/ (plans and prices)
- https://www.greythr.com/llms.txt (statutory coverage, ESS, add-ons)
- https://www.greythr.com/help-admin/know-more-greythr/greythr-plan-comparison/ (May 2026 plan prices - differs from the pricing page)
- Help-centre URLs for process, lock, release, supplementary payroll, bank transfer and IT declarations are collected in `docs/INDIAN-HRMS-CONVENTIONS.md` (codes G1-G37), e.g. https://www.greythr.com/help-admin/payroll/process-employee-payroll/, https://www.greythr.com/help-admin/payroll/supplementary-payroll-greythr/, https://www.greythr.com/help-admin/payroll/manage-employee-salary-transfer/

### Keka
- https://www.keka.com/pricing (plans and modules; no prices rendered)
- https://docs.keka.com/faq/about-keka/product-overview/ (prices as stated in Keka's docs)
- https://www.keka.com/hr-software
- https://www.keka.com/employee-onboarding-software
- https://www.keka.com/workflow (maker-checker, workflow automation)
- https://www.saasworthy.com/product/keka/pricing and https://workclave.com/blog/keka-pricing-explained (third-party prices - differ from the official docs)

### Zoho People + Zoho Payroll
- https://www.zoho.com/people/pricing-comparison.md
- https://www.zoho.com/people/zohopeople-pricing.html
- https://www.zoho.com/in/payroll/pricing-comparison/ (official payroll prices)
- https://www.thetechbag.com/zoho/zoho-people and https://lekhahr.in/zoho-people-pricing/ (reported People prices)

### sumHR
- https://sumhr.com/
- https://sumhr.com/pricing-signup/

### Pocket HRMS
- https://www.pockethrms.com/
- https://www.pockethrms.com/pricing/
- https://docs.pockethrms.com/llms-full.txt (maker-checker, payroll approvals, attendance lock)

### factoHR
- https://factohr.com/plans/
- https://factohr.com/hr-software/pricing/
- https://factohr.com/payroll-software/
- https://factohr.com/llm-information/

### peopleHum
- https://www.peoplehum.com/pricing
- https://www.peoplehum.com/payroll-software
- https://www.hrstacks.com/product/peoplehum/ (independent review, pricing detail)

### Darwinbox
- https://darwinbox.com/en-us/products/payroll/payroll-for-india
- https://www.itforsme.in/pricing/darwinbox-india and https://www.serplark.com/blog/best-hrms-software-india/ (third-party pricing estimates - not verified)

### Statutory background
- The statutory sources (EPFO, ESIC, Income Tax, RBI, NPCI, state PT/LWF) are not re-researched here; they are collected in `docs/INDIAN-HRMS-CONVENTIONS.md`, Section 8, and in `docs/ALGORITHMS.md`.

---

*End of report. Prices and product features change; every figure here was read on 22 December 2026 and carries its source. Re-check before quoting a competitor's price or capability.*
