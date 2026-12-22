# Competitor UX notes (clean room)

**Date of all fetches:** 22 December 2026
**Rule of this document.** Every statement about a competitor is tied to a page that was actually fetched on the date above, using the source tags in §9. Anything I could not confirm from a fetched page is marked **UNVERIFIED** - it is never filled in from memory. These are functional notes only: what a pattern does, never a competitor's wording, screen, icon set or asset, and never a claim that our product should look like theirs.
**Identity note.** HROne here is the Indian HRMS at `hrone.cloud` (the fetched pages carry the footer "Uneecops Workplace Solutions Pvt. Ltd."), **not** `hrone.com`, which is a different, China-focused EOR/payroll-outsourcing business. The distinction is also recorded in `docs/COMPETITIVE-GAP-ANALYSIS.md`.

---

## 1. HROne (`hrone.cloud`)

**Pages fetched:** [H-home], [H-pay], [H-ess], [H-app].

**Conventions worth knowing (functional description):**

- **The admin home is a triage inbox, not a chart dashboard.** The home-page product mock presents a queue with a count per process area (onboarding, confirmation, final clearance, recruitment, leave, attendance, payroll, expense, performance, asset), a global command/search field, and an AI assistant offering one-tap intents such as apply leave, mark attendance, raise expense and attendance regularization. What it does: turns "what needs me today" into the first screen. [H-home]
- **Pay state is summarised with its period.** The same mock shows a payroll card with the month, the net payout, an inputs-verified marker and the days left to sign-off. What it does: one glance answers "which month, how much, how ready". [H-home]
- **Payroll is presented as an input-to-output pipeline with a post-run error list.** The payroll page organises the story as salary structure → verification → queries → statutory → ESS → payout insights → integrations, and states that an error list is auto-generated after processing to address post-payroll errors. [H-pay]
- **Payslip delivery is a publish action.** The payroll page describes one action that credits salaries, publishes password-protected payslips to the mobile app and emails a reconciliation report, with PF/ESI challans generated in government formats. What it does: ties the employee-facing artefact to the payroll event. [H-pay]
- **A statutory checklist is a named list, not a badge.** The payroll page shows a compliance checklist listing EPF, TDS, ESI, LWF, PT and other acts. [H-pay]
- **ESS separates feed, inbox and requests.** The employee-solutions page describes a home feed with announcements, directory and recognition; an inbox for tasks, notifications and one-on-one meetings; a request window with 15+ request types, status tracking and reminders; profile self-update, letters, HR handbook and password-protected payslips. [H-ess]
- **Mobile parity is claimed, with manager bulk actions.** The mobile page claims the app covers 110+ actions, bulk approvals for managers, offline attendance, geo-fencing and live-photo punch, a language choice, push reminders, and that it mirrors the web version. [H-app]

**Not verified:** the actual in-product screens, lock/reopen rules, approval matrix and bank-file formats. The public pages are marketing pages; the product sits behind a login. A demo tenant or the help documentation would settle them. Also note an internal inconsistency to re-check before quoting: [H-pay] says pricing is "no minimum seats", while the pricing page recorded in `docs/COMPETITIVE-GAP-ANALYSIS.md` (fetched in that report's session) showed a 50-user floor.

---

## 2. greytHR

**Pages fetched:** [G-home], [G-llms], [G-ess].

**Conventions worth knowing:**

- **ESS is a real workflow surface, not a payslip viewer.** The ESS page describes leave application and approval, attendance regularization and approval, expense claims and approval, confirmation and resignation, and loan applications, plus payslip and IT document access, proof-of-investment submission, a team-on-leave view for managers, an employee help desk, a colleague directory and company feeds. [G-ess]
- **Mobile and web are presented as comparable.** Remote attendance marking, leave application/approval, and payroll/IT information are listed for the mobile app. [G-ess]
- **The employee shell is where payroll inputs are pushed back to the employee.** Reminders for payroll inputs are described as an ESS feature. [G-ess]
- **Plan-gated breadth, with add-ons.** The llms file describes Essential, Growth and Premium plans with add-ons (performance, expense, timesheets, GPS tracking, recruitment, alumni, API/SSO/multi-company) and advanced attendance/shift features on Growth. What it does: the entry plan carries payroll and ESS, and the attendance depth moves up a tier. [G-llms]
- **An AI assistant is bundled into the paid plans.** NAVOS is described as executing HR tasks in natural language within the user's role permissions, included on every paid plan. [G-llms][G-home]
- **Payroll close is presented as short and portal-connected.** The home page claims auto-computed PF, ESI, PT, LWF and TDS across all 28 states, one-click payroll close and direct government-portal filing. [G-home]

**Not verified:** the actual screens and the mobile app. **A pricing inconsistency is visible between fetched pages**: [G-home] advertises "starting at ₹3,495/month" for up to 50 employees, while [G-llms] says Essential is ₹2,495/month with 50 employees. Both were fetched on 22 Dec 2026; the pricing page is named in [G-llms] as the source of truth and was not fetched today, so the current price is **UNVERIFIED**.

---

## 3. Keka

**Pages fetched:** [K-home], [K-onb], [K-price].

**Conventions worth knowing:**

- **Onboarding is a sequence from accepted offer to enabled employee**, with a candidate portal that tracks progress and tasks, digitally signed offers, and pre-boarding engagement between acceptance and joining. What it does: keeps the candidate attached after the offer instead of leaving a silent gap. [K-onb]
- **Onboarding tasks have owners across functions** (IT, HR, finance, manager), and workflows can differ by role or department; compliance acknowledgements are part of the flow; the new hire completes their own profile. [K-onb]
- **Local language is treated as a per-employee experience.** The home page claims every employee gets the platform in their own language, alongside a native payroll/compliance experience per geography. [K-home]
- **AI claims are framed as grounded.** The home page describes an AI layer that cites the record behind every number and flags payroll anomalies, attrition risk and goal drift with a recommended action. [K-home]
- **Plan structure is feature-list based.** The pricing page renders long per-plan feature lists (Foundation, Strength, Growth and others). The fetched text showed **no prices**, so Keka's current prices are **UNVERIFIED** (consistent with the discrepancy recorded in `docs/COMPETITIVE-GAP-ANALYSIS.md`). [K-price]

**Not verified:** prices, actual UI, and any mobile-specific behaviour beyond the app-store links.

---

## 4. Zoho Payroll

**Pages fetched:** [Z-home], [Z-ess].

**Conventions worth knowing:**

- **WhatsApp is used as a payroll document channel.** Payslips, salary revision letters, bonus letters, salary certificates and full-and-final documents are described as sent through WhatsApp. What it does: delivers the document where the employee already is, while the portal remains the archive. [Z-home][Z-ess]
- **ESS is a document and process hub**: password-protected payslips, tax declarations and proof-of-investment submissions, reimbursement approvals, leave requests, loan tracking, PF tracking, YTD earnings, Form 130 downloads, company policies, web tabs to external resources, broadcast messages and notifications. [Z-ess]
- **Multi-level approvals for pay runs** are offered on the payroll home page. [Z-home]
- **The employee portal has an AI assistant** (Zia) answering payroll questions, taking reimbursement claims and support tickets. [Z-ess]
- **Statutory forms are e-signed in-product.** The home page lists 12BB, Form 138, TDS and Form 130 downloads with e-signature capability, plus PF/ESI/LWF/PT/IT across the states. [Z-home]

**Not verified:** the actual screens and current prices (the pricing pages were not fetched today).

---

## 5. sumHR

**Pages fetched:** [S-home].

**Conventions worth knowing:**

- **Self-service on web or mobile is presented as a core HRIS capability**, not an add-on; clock-in is listed across web, biometric and mobile, with geo-tagging. [S-home]
- **The product is organised as modules** (HRIS, payroll, attendance, performance, operations, onboarding, recruitment) rather than as a single ranked plan story on the home page. [S-home]
- **Payroll convenience features are listed concretely**: unlimited salary structures, flexible benefits, IT declarations and payroll outsourcing. [S-home]
- **A financial-services tie-in is visible** (a salary-account partnership with Jupiter Money), which is a distribution pattern rather than an HR feature. [S-home]
- **A per-employee subscription line appears in the footer**: "Our HRMS Subscription costs ₹1428/year per employee" (₹119/employee/month if read monthly). The plan it maps to is **UNVERIFIED**; the pricing page was not fetched today. [S-home]

**Not verified:** UI, mobile app behaviour, plan details and exact pricing.

---

## 6. Pocket HRMS

**Pages fetched:** [P-home], [P-ess].

**Conventions worth knowing:**

- **ESS views are role-based.** The ESS page describes different portal views and access levels per employee category and designation. What it does: one portal, different surfaces for staff, managers and HR. [P-ess]
- **An AI chatbot is embedded in the ESS itself** (smHRty), with a search shortcut to jump to the right screen, rather than a separate support site. [P-ess]
- **WhatsApp integration is part of ESS.** [P-ess]
- **Managers act inside ESS**: leave, attendance corrections, expenses, travel and timesheet approvals with supporting documents attached. [P-ess]
- **The mobile app is advertised as multilingual** for attendance, leave, payslips and approvals. [P-home]
- **The payslip and tax area covers worksheets, declaration and computation**, with Form 130 download mentioned on the ESS page. [P-ess]

**Not verified:** maker-checker, attendance-locking behaviour and payroll approval mechanics - the vendor's documentation site was not fetched today, so nothing about governance is confirmed here. Actual UI is also unverified. Vendor scale claims on the home page (companies, employees managed, payroll time) are marketing claims, not independently checked.

---

## 7. factoHR

**Pages fetched:** [F-pay].

**Conventions worth knowing:**

- **Payroll is a guided list/wizard.** The payroll page describes a wizard-driven salary process that shows each pre- and post-payroll step in a list so none is skipped, plus an off-cycle process with its own payslips. What it does: makes "what is left to do" explicit during the run. [F-pay]
- **Rule engine and payroll groups.** Multiple salary components, structures by formula/percentage/fixed, and payroll groups by cycle, type, calendar and location. [F-pay]
- **Payslip format choice** is offered (15+ formats). [F-pay]
- **Statutory outputs are presented as ready-to-file artefacts**: challans and reports for PF, ESI, PT, TDS; the ESIC file is claimed to be directly uploadable to the ESIC portal. [F-pay]
- **Bank payout is either connected banking or a funding file.** [F-pay]
- **Reports include a scheduler**: 200+ pre-built reports, a custom builder and auto-email at chosen dates/times in PDF/Excel/Word. [F-pay]
- **ESS carries tax tools**: salary and YTD graphs, old vs new regime comparison with projected vs actual tax, 12BB and Form 16 downloads, and loan application with manager approval and EMI tracking. [F-pay]

**Not verified:** actual UI and the free tier/plan prices (the plans page was not fetched today).

---

## 8. What converges across the fetched pages

These are the patterns more than one competitor describes. They are described functionally; none of this is evidence about their implementation quality.

1. **The admin home is a queue** - counts per process area, an inbox, and a global search (HROne [H-home]; greytHR's full-suite framing [G-home]). The dashboard of charts is not the centre.
2. **The employee home is a document hub plus actions** - payslip, tax documents, leave, approvals, letters (HROne [H-ess]; greytHR [G-ess]; Zoho [Z-ess]; Pocket [P-ess]; factoHR [F-pay]).
3. **An AI assistant sits inside both shells**, not on a separate support page (HROne [H-home]; greytHR NAVOS [G-llms]; Zoho Zia [Z-ess]; Pocket smHRty [P-ess]).
4. **Mobile parity is claimed by every vendor that has an app**, and multilingual experiences are claimed by HROne, Keka and Pocket ([H-app], [K-home], [P-home]).
5. **Managers get bulk or in-context approvals** (HROne [H-app]; Pocket [P-ess]; greytHR [G-ess]).
6. **WhatsApp is emerging as a delivery channel for payroll documents** (Zoho [Z-home][Z-ess]; Pocket [P-ess]).
7. **Guided processes (wizard, checklist, list) are the standard for payroll and onboarding** (factoHR [F-pay]; Keka [K-onb]; HROne [H-pay]).
8. **Breadth is sold by plan gating or modules** (greytHR [G-llms]; Keka [K-price]; sumHR [S-home]).

**What this convergence means for us.** The features are table stakes; the differentiation is in the honesty and the detail (true states, real month labels, per-row reasons), which is exactly what `docs/design/UX-PATTERNS.md` specifies. It also means a demo that only shows breadth will look like everyone else.

## 8.1 What none of the fetched pages proves

- **Real in-product UX.** Every page here is a marketing or documentation page; screens are mockups. Actual screens need a demo tenant or login.
- **Governance mechanics** (lock/reopen, maker-checker, who can approve). Not described on the fetched pages. **UNVERIFIED** for every vendor here; the product documentation or a demo would settle it.
- **Accessibility.** No fetched page states a WCAG conformance level or an accessibility audit result. **UNVERIFIED** for every vendor.
- **Prices.** Keka rendered no figures [K-price]; greytHR's fetched pages disagree [G-home][G-llms]; sumHR's footer figure has no plan mapping [S-home]. The pricing pages not fetched today would settle them.
- **Data residency and security certifications** beyond what the pages claim (HROne claims AWS Mumbai hosting [H-home]; others display certification badges). Claims, not audits.

---

## 9. Source register

All fetched **22 December 2026** through the research session's web fetch tool.

| Tag | URL | What it is |
|---|---|---|
| [H-home] | https://hrone.cloud/ | HROne home page |
| [H-pay] | https://hrone.cloud/hr-software/payroll/ | HROne payroll software page |
| [H-ess] | https://hrone.cloud/solutions-for-employees/ | HROne employee self-service page |
| [H-app] | https://hrone.cloud/mobile-app/ | HROne mobile app page |
| [G-home] | https://www.greythr.com/ | greytHR home page |
| [G-llms] | https://www.greythr.com/llms.txt | greytHR machine-readable product summary |
| [G-ess] | https://www.greythr.com/employee-self-service-portal/ | greytHR ESS portal page |
| [K-home] | https://www.keka.com/ | Keka home page |
| [K-onb] | https://www.keka.com/employee-onboarding-software | Keka onboarding page |
| [K-price] | https://www.keka.com/pricing | Keka pricing page (feature lists rendered, no prices in fetched text) |
| [Z-home] | https://www.zoho.com/in/payroll/ | Zoho Payroll India home page |
| [Z-ess] | https://www.zoho.com/in/payroll/features/employee-self-service-portal/ | Zoho Payroll ESS feature page |
| [S-home] | https://sumhr.com/ | sumHR home page |
| [P-home] | https://www.pockethrms.com/ | Pocket HRMS home page |
| [P-ess] | https://www.pockethrms.com/employee-self-service-portal/ | Pocket HRMS ESS portal page |
| [F-pay] | https://factohr.com/payroll-software/ | factoHR payroll software page |

*A claim not tagged with one of these rows is not in this document. Product pages change; re-fetch before quoting.*

*End of document.*
