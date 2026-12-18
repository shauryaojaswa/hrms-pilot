# Competitive reverse engineering — Indian HRMS / payroll products

**Date fetched:** 18 December 2026. **Author:** research subagent (research only; no product code changed). **Scope:** public material only — product, pricing and help pages, published API docs, and public GitHub repos/community posts. No login scraping. **Baseline compared against:** `docs/FEATURE-MATRIX.md`, `docs/CONTINUATION.md`, `docs/ALGORITHMS.md`, `docs/MASTER-PILOT-TO-SCALE-PROMPT.md`.

**Confidence legend used throughout:** `VERIFIED` = read from the vendor's own page this session; `SECONDARY` = aggregator/community/cached source; `UNVERIFIED` = could not be fetched or not confirmed.

---

## Summary table

| Product | India-statutory depth (as published) | Public GitHub / API surface | Pricing model (published) | Strongest idea worth copying | Key source URLs |
|---|---|---|---|---|---|
| greytHR (Greytip, Bengaluru) | PF ECR, ESI challans, PT all states, e-TDS, Form 24Q/138, signed Form 16+12BA; PF ceiling ₹25,000 help article | Public REST API at `api.greythr.com`; Airbyte source connector (community) on GitHub; greytHR help docs | Essential ₹3,495/mo (50 emp) + ₹45; Growth ₹5,495/mo + ₹85; Premium custom; add-ons (REST API ₹15 PEPM, SSO ₹10, Expenses ₹35 PUPM, Recruit ₹2,500/recruiter, Alumni ₹20 PUPM) | "Supplementary payroll" + revision planner; pre-flight-style payroll reports; "NAVOS" AI assistant; 7-day free trial with no card | https://www.greythr.com/pricing ; https://www.greythr.com/help-admin/know-more-greythr/greythr-plan-comparison |
| Keka (Hyderabad) | PF ECR-ready, ESI, PT, TDS, LWF, Form 130 (16), Form 24Q/138; pre-built salary structures | Public REST API at `developers.keka.com` (OAuth2, `grant_type=kekaapi`, 50 req/min); Airbyte source + community MCP servers on GitHub | Quote-only on main page; FAQ reports per-employee ₹90/₹120/₹150 over 100-emp base of ₹9,999–₹15,999; "nominal setup fee" | e-signature built in (Keka Sign); pre-boarding before joining date; selfie/geo-fence/continuous-location attendance; per-API-key scopes | https://www.keka.com/pricing ; https://developers.keka.com |
| Zoho Payroll (India) | Income tax, EPF, ESI, PT, LWF; Form 130/138, TDS challan; statutory bonus | Zoho ecosystem APIs (general Zoho SDKs on GitHub, not payroll-specific); forum support | Free ≤10; Standard ₹1,250/₹1,000 (25 emp) + ₹50/₹40; Professional ₹3,750/₹3,000 (50) + ₹75/₹60; Premium ₹5,000/₹4,000 (50) + ₹100/₹80 | Free tier ≤10 employees; WhatsApp notifications from Standard; formula-based/scheduled salary components; contractor payroll | https://www.zoho.com/in/payroll/pricing |
| HROne (Noida) | PF, ESI, TDS, PT, LWF, Form 16; multi-legal-entity in Basic | No public developer API surfaced on pricing page (UNVERIFIED whether one exists) | Basic ₹4,950/mo (50 users) + ₹99; Professional ₹6,500 + ₹130; Enterprise custom; 50-user floor; 18% GST extra | Selfie/geo-fence/offline attendance included in the cheapest (Basic) tier; FBP process; increment calculator; auto-attendance arrears; digital acknowledgement of letters/policies | https://hrone.cloud/pricing/ |
| Saral PayPack (Relyon, Bengaluru) | PF, ESI, bonus, TDS, Form 16/12BA (desktop-first) | No public API surfaced (UNVERIFIED); desktop annual-subscription product | Desktop Standard ₹53,700/yr (2 co, 300 emp each); Corporate ₹1,15,800/yr (3 co, 2,000 emp); Premium custom; cloud "Saral HRM" from ₹33/emp; +18% GST | Desktop data stays on-prem (security pitch); "standing instructions"; 5-level support escalation; free trial with no time limit (saves only 5 records) | https://saralpaypack.com/desktop-pricing |

---

## 1. greytHR

**Fetched:** 18 Dec 2026. **URLs:** https://www.greythr.com/pricing ; https://www.greythr.com/help-admin/know-more-greythr/greythr-plan-comparison ; https://www.greythr.com/help-admin/payroll/supplementary-payroll-greythr/ ; https://www.greythr.com/help-admin/payroll/employee-salary-revision-history/ ; https://www.greythr.com/help-admin/payroll/plan-employee-salary-revision/ (help index reachable); https://help.greythr.com/api/ (referenced by Airbyte metadata, not fetched in full).

### 1.1 Public GitHub presence
- **Found:** `L0RD-ZER0/greytHR-payslip-downloader` — Python CLI that downloads payslips/CTC/reimbursement slips from greytHR using the user's cookie, multithreaded, retries, TOML config. AGPL-3.0, 2 commits, created 3 Sep 2025. URL: https://github.com/L0RD-ZER0/greytHR-payslip-downloader. Reveals internal ESS endpoints (`/v3/api/payroll/months/{profile_id}/published`, `/v3/api/payroll/payslip/{profile_id}/{payslip_id}/published`, `/v3/api/payroll/payslip/.../download`, `/core-hr/v1/empandjob/data/{id}`). Reverse-engineered, not official.
- **Found:** `airbytehq/airbyte` source connector `source-greythr` (community/alpha). Uses official base `https://api.greythr.com`, streams: Employees, categories, profile, personal/work/separation details, statutory (PF/ESI), bank details, qualifications, users. Paginated `page`/`size` (100). Metadata lists external doc URL `https://help.greythr.com/api/`. URL: https://github.com/airbytehq/airbyte/tree/master/airbyte-integrations/connectors/source-greythr.
- **Found:** `membranedev/application-skills` greytHR skill (MIT) — describes Employee (Leave, Attendance, Payslip, IT Declaration, Form 16), Organization (Holiday Calendar). URL: https://github.com/NeverSight/learn-skills.dev/blob/main/data/skills-md/membranedev/application-skills/greythr/SKILL.md.
- **Found:** `udit-001/cresto` AGENTS.md documents greytHR ESS adapter with JSON-first payslip fetch and FY (Apr–Mar) YTD handling. URL: https://github.com/udit-001/cresto/blob/main/AGENTS.md.
- **No official greytHR open-source SDK** was found. The vendor's own API is documented at `help.greythr.com/api/` (not fully fetched this session — UNVERIFIED detail).

### 1.2 Feature / workflow surface (as published)
- **Employee master + onboarding:** "Employee Self Onboarding" (5 items), "Comprehensive Employee Exit Management" (4), paperless onboarding/separation workflows, confirmation workflow, dynamic fields, document handling. Essentials includes Core HR Basic; Growth adds asset tracking + letters/mail merge. UNVERIFIED whether e-signature is native (not listed as a named feature on the pricing page).
- **Attendance:** Growth only: advanced attendance & shift management, overtime, permissions, geo-fencing; biometric integration, shifts, overtime. Essential has no attendance (per plan comparison: "Every plan includes complete payroll, leave management, and employee self-service"; attendance/shifts only in Growth). Add-ons: GeoMark+ ₹50 PUPM, Visage/KIOSK ₹20 PUPM, GPS Live Tracking ₹140 PUPM (incl. GeoMark), Time Sheets ₹35 PUPM.
- **Leave:** leave management with unlimited types in Essential; advanced leave policies, real-time tracking, approvals via web/mobile.
- **Payroll:** "Complete payroll processing" in Essential; payroll + leave + CoreHR Basic; supplementary payroll (help page exists: `/help-admin/payroll/supplementary-payroll-greythr/`); salary revision history + revision planner (help pages exist); auto CTC breakups not stated. Form 16 + 12BA digitally signed. Statutory: PF with ECR, ESI challans, PT, e-TDS, Form 24Q.
- **Statutory/compliance ops:** statutory wiki, holiday lists 2023–2026, compliance reports. Help index lists "Statutory Compliance Reports" and "Code on Wages 2019" guide. UNVERIFIED whether a compliance calendar/challan-status screen exists (not visible on pricing page).
- **Payslips/ESS:** employee portal web + mobile; payslips downloadable; ESS in every plan. Mobile apps on Play Store/App Store (linked).
- **Approvals/roles:** workflow approval levels, delegate workflow tasks, reviewer types, role-based access; "Access & User Management (6)".
- **Multi-entity:** "Group Company Support" is an add-on (₹15 PEPM per help page).
- **Integrations:** REST API ₹15 PEPM, SSO (SAML) ₹10 PEPM, Tally JV automation, SFTP delivery of JV files, ClearTax tax filing, Unite Marketplace (background verification, recruitment, gifting), greytHR MCP (add-on in Essential/Growth, included in Premium), NAVOS AI assistant (included).
- **Reports:** 100+ pre-built reports; advanced analytics & reporting (4); custom reports via query builder (help page exists); MIS/loan reports.

### 1.3 UX patterns worth stealing
- Plan ladder is **payroll + leave + ESS in every plan; attendance gated to Growth** — a clear upsell line that we can mirror (we already separate attendance from core payroll conceptually).
- **"Supplementary payroll"** as a named run kind (help page) — maps to our off-cycle run kind; naming worth adopting.
- **Revision planner** + **salary revision analytics** (help pages) — a pre-run planning surface we do not have.
- **greytHR NAVOS** AI assistant included in plans and an **MCP connector** exposing greytHR to AI assistants — a 2026-era differentiator; our trace tree could be exposed similarly.
- **Unite Marketplace** (integrations hub) with third-party apps (ClearTax, BGV, recruitment, gifting) — an integration marketplace pattern.
- **7-day free trial, no card, no lock-in, no cancellation fee** — low-friction onboarding.
- Pre-flight-ish: not explicitly marketed as a "what's wrong with my data" report; our pre-flight report is a genuine differentiator.

### 1.4 Pricing (published, 18 Dec 2026)
Essential ₹3,495/mo (50 emp) + ₹45/emp; Growth ₹5,495/mo + ₹85/emp; Premium custom. Add-ons as above. Annual subscription available; no lock-in. (Note: earlier research doc flagged a price conflict between the pricing page and help page; the live pricing page now shows ₹3,495/₹5,495 — consistent with help page.)

### 1.5 What they do that we do not (vs FEATURE-MATRIX)
- Native mobile app (Play/App Store), WhatsApp/notifications, AI assistant (NAVOS), integration marketplace, expense management, performance management (add-on), recruitment (add-on), alumni portal, letter generation at scale, asset tracking, helpdesk, timesheets, multi-company as add-on, geo-mark/visage/kiosk attendance, GPS live tracking.
- Our FEATURE-MATRIX §4 lists all of these as deliberately not started (Phase 6). greytHR ships them as modules/add-ons today.

### 1.6 What we do that they do not (as far as public material shows)
- Frozen run manifest with engine/rule-pack versions and input/result hashes; deterministic payroll engine with 3,000+ generated + golden tests; per-line trace drawer showing rule + formula + rule-pack version; parallel-run reconciliation workspace with DATA/RULE/BUG classification and hashed report; pre-flight validation report with BLOCKER/WARNING severity; maker-checker with audited warning acknowledgement; DPDP workflows (notice/consent/retention/erasure); row-level security with 118 checks; audit-log hash chain with `/v1/audit/verify`. None of these are marketed by greytHR in the fetched material. (Marketing copy is not evidence of absence — UNVERIFIED whether greytHR has an audit hash chain.)

---

## 2. Keka

**Fetched:** 18 Dec 2026. **URLs:** https://www.keka.com/pricing ; https://developers.keka.com (referenced); help.keka.com (referenced).

### 2.1 Public GitHub presence
- **Found:** `airbytehq/airbyte` source connector `source-keka` (alpha). Base `https://<subdomain>.keka.com/api/v1`, auth `https://login.keka.com/connect/token` (grant_type `kekaapi`), streams: Employees, Attendance, Clients, Projects, Project Timesheets, Leave Type, Leave Request. Rate limit 50 req/min, 429 retry. URL: https://github.com/airbytehq/airbyte/tree/master/airbyte-integrations/connectors/source-keka.
- **Found:** `huebnermarketing/keka-mcp` — MCP server (TypeScript, 18 commits, created 25 Mar 2026) exposing 14 tools (HRIS: list/get employee, departments, job titles, groups; attendance; payroll: pay groups, pay bands, salaries). MIT-ish (no licence stated in snippet — UNVERIFIED). URL: https://github.com/huebnermarketing/keka-mcp.
- **Found:** `jayvadolkar/my-mcp-server` — KekaHR MCP server on Cloudflare Workers, broader coverage (core HR, documents, leave, attendance with WFH/OD/time entries, payroll: salaries, components, pay groups, cycles, pay register, batches, payments). URL: https://github.com/jayvadolkar/my-mcp-server.
- **Found:** `KaranThink41/Keka_Official_MCP` — exposes employee management, attendance, leave, payslip, holiday APIs. URL: https://github.com/KaranThink41/Keka_Official_MCP.
- **Found:** `api-evangelist/keka` — third-party profile of Keka's public API surface (14 APIs: assets, attendance, auth, BGV, core HR, documents, expense, hire, leave, payroll, PMS, PSA). Explicitly "not our API"; points to developers.keka.com. URL: https://github.com/api-evangelist/keka.
- **Found:** `apideck-libraries/api-skills` Keka skill — documents Keka as a beta HRIS connector in Apideck (oauth2, 50 req/min, no webhooks, poll-only, paid API add-on). URL: https://github.com/apideck-libraries/api-skills/blob/main/providers/claude/plugin/skills/keka/SKILL.md.
- **Found:** `nandanfitnessvlog-coder/client-hr-system-hrms-automation-system-keka-darwinbox-integration` — a client's automation repo (attendance, LOP detection, alerts, payroll verification, AI messaging) integrating Keka + Darwinbox. URL above.
- **No official Keka open-source SDK** found; official docs at https://developers.keka.com. API access is a paid add-on (Apideck notes "Keka does not publish its price").

### 2.2 Feature / workflow surface (as published on pricing page)
- **Employee master + onboarding:** Foundation: org structure, documents & letters, basic onboarding with limited tasks, dynamic employee profiles, standard access roles, employee exit, notification engine basic, basic reports. Strength: advanced onboarding with Keka Sign (e-signature), unlimited tasks, travel desk, asset tracking, people analytics, employee timeline, custom roles & privileges, exit survey, advanced notification engine, advanced reports. Growth: workflow automation triggered by events, custom reports builder, headcount planning, pre-boarding (offer accepted → background checks, document collection, pre-joining tasks).
- **Attendance:** Foundation: leave management, gamified attendance tracking, overtime automation, basic shift management. Strength: selfie clock-in, continuous location punching, geo-fencing. Growth: advanced shift management (auto-assign shifts by rules, rotation).
- **Leave:** included in Foundation; payroll-integrated.
- **Payroll:** Foundation: payroll automation (expenses, OT, bonuses, F&F), statutory compliance (PF, ESI, LWF, TDS + mandatory reports), accounting integration, loans & advances, perks & benefits, expense management, employee tax management (declarations, proof submissions, Form 16, Form 24Q), gratuity management. Growth add-ons: multiple legal entities (pay groups), advanced shift management, API & webhooks, helpdesk, integrations (Azure AD & SSO, BGV, digital signature, Slack/MS Teams).
- **Statutory/compliance ops:** statutory compliance named; Form 16/24Q; LWF. UNVERIFIED whether a compliance calendar/challan-status screen is published (not visible in fetched pricing page).
- **Payslips/ESS:** mobile app (attendance, finances, approvals on the go), ESS sign-up via email, OTP login, SSO (Strength+), inbox/notification centre, social wall, polls/announcements, public praise, employee pulse, surveys (Strength+).
- **Approvals/roles:** standard access roles (Foundation); custom roles & privileges (Strength); workflow automation (Growth).
- **Multi-entity:** "Multiple Legal Entities (Pay Groups)" is a Growth add-on (UNVERIFIED whether billed per entity).
- **Integrations:** Azure AD & SSO, BGV, digital signature, Slack/MS Teams (Growth add-ons); marketplace with 100+ integrations; accounting integration (Foundation). API access is a paid add-on; rate limit 50 req/min.
- **Reports:** basic (Foundation), advanced dashboards (Strength), custom reports builder (Growth).
- **Managed Payroll Services:** vendor runs payroll + statutory filings on the same platform (separate offering).

### 2.3 UX patterns worth stealing
- **Three named tiers with a clear capability ramp** (Foundation → Strength → Growth) and an explicit "All Strength Features+" stacking — good model for our tiering.
- **Keka Sign (e-signature) built in** instead of a third-party e-sign add-on — removes a vendor dependency; relevant for onboarding document collection.
- **Pre-boarding** (offer accepted → background checks, document collection, pre-joining tasks) before DOJ — a workflow we have not modelled.
- **Gamified attendance tracking** — engagement-flavoured attendance; possibly gimmicky but worth noting.
- **Continuous location punching** for field staff — relevant for our Phase 3/4 field-staff use cases.
- **Headcount planning** and **employee timeline** (career journey on profile) — nice HR touches.
- **Custom reports builder with blocks** (Growth) — a safe allow-listed report builder pattern (matches our Phase 4 backlog item).
- **Payslip generator free tool** on the public site (https://www.keka.com/free-tools/calculators/payslip-generator) — a lead-gen pattern we could copy for SEO.

### 2.4 Pricing (published, 18 Dec 2026)
Quote-only on the main pricing page. FAQ: "a nominal setup fee applies". Independent checks report ₹90/₹120/₹150 per additional employee for Foundation/Strength/Growth and ₹9,999 (or ₹15,999 on Growth) for 100 employees. API access is a paid add-on (price not published). Managed payroll services separate. UNVERIFIED: exact current price list (vendor pages disagree — see PRODUCT-RESEARCH-2026-12-17.md §1.4).

### 2.5 What they do that we do not (vs FEATURE-MATRIX)
- E-signature (Keka Sign), pre-boarding, asset tracking, travel desk, helpdesk, performance management (OKRs, 360 reviews, calibration, PIP), recruitment (ATS), employee engagement (pulse, surveys, social wall, R&R), learning (Keka Learn), PSA/timesheets, managed payroll services, global payroll, mobile app, marketplace (100+ integrations), headcount planning, custom reports builder, employee timeline.
- All of these sit in our §4 "deliberately not started" bucket (Phase 6) except leave/attendance/onboarding which we have in some form.

### 2.6 What we do that they do not (as far as public material shows)
- Frozen run manifest with hashes; deterministic engine with golden tests; per-line trace; parallel-run reconciliation workspace with classification; pre-flight validation report; DPDP workflows; RLS isolation proof; audit hash chain. Keka's public material does not mention traceability-to-the-paisa or hash-chained audit. (Marketing copy is not evidence of absence — UNVERIFIED.)

---

## 3. Zoho Payroll (India)

**Fetched:** 18 Dec 2026. **URLs:** https://www.zoho.com/in/payroll/pricing ; https://www.zoho.com/in/payroll/pricing-comparison/ (linked, not fully fetched).

### 3.1 Public GitHub presence
- **Found:** Zoho publishes many SDKs on GitHub (zohocrm-*-sdk-*, zoho-payments-*-sdk) under Apache-2.0, but **no Zoho Payroll SDK** was found in the search results. Payroll API is documented at zoho.com/in/payroll/help (UNVERIFIED exact URL). The `zoho` org on GitHub is active (payments SDKs created Apr–Jun 2026).
- **Found (community):** `kishore2006-ai/payroll-module-2` — "Module 2 of a Payroll Management System inspired by Zoho Payroll" (PF, ESI, PT, tax slabs). URL: https://github.com/kishore2006-ai/payroll-module-2. A learner project, not authoritative.
- **Found (community):** `easyaccounts/ZopilotGPU` analysis noting Zoho Books has NO payroll module and recommends Zoho Payroll separately + journal sync. URL: https://github.com/easyaccounts/ZopilotGPU/blob/main/ZOHO_BOOKS_UNSUPPORTED_ACTIONS.md.
- **No public Zoho Payroll open-source engine** found. SAY SO: there is no public GitHub repo revealing Zoho Payroll internals; only generic Zoho SDKs and community integrations.

### 3.2 Feature / workflow surface (as published on pricing page)
- **Employee master + onboarding:** "Employee Onboarding" listed as a help topic; contractor payroll (Standard+); letter templates (Standard+). UNVERIFIED depth of onboarding workflows.
- **Attendance:** Leave & attendance management only in Premium (or via Zoho People). Lower plans have no attendance.
- **Leave:** included only in Premium (leave & attendance management).
- **Payroll:** automatic payroll calculation, payslip generation, online salary payments (HSBC free; ICICI in Standard+), compliance (IT, EPF, ESI, statewise PT, LWF), automatic TDS worksheet, pre-defined salary components, payslip templates, salary revision & arrears, LOP & LOP reversal, employee self-service portal, reimbursement proof approval, proof of investments approval, 40+ built-in payroll reports, integrations (Zoho Books, Zoho People, Zoho Expense). Standard adds: salary templates, loans/advances, custom salary components (earnings/deductions), new-joinee arrears, Form 130 with digital signature, Form 138 + TDS challan recording, statutory bonus, pre-defined roles/permissions, letter templates, WhatsApp, audit trail, contractor payroll. Professional adds: bonus & off-cycle pay runs, reporting tags, pay-run & salary-revision approvals, advanced salary components (scheduled, formula-based), salary hold, customisable roles/permissions, custom fields, custom reminders, giving module, payroll documents. Premium adds: leave & attendance, advanced approvals, workflow rules, custom functions, webhooks, custom schedulers, employee custom views, webtabs, custom modules, validation rules, record locking, related lists.
- **Statutory/compliance:** income tax, EPF, ESI, PT, LWF; Form 130 (16) and Form 138 (24Q); TDS challan recording. "Statutory compliance and Reporting" help topic. UNVERIFIED whether a compliance calendar exists.
- **Payslips/ESS:** employee self-service portal; WhatsApp notifications from Standard; mobile apps (Play Store/App Store linked).
- **Approvals/roles:** pre-defined roles (Standard); customisable roles (Professional); pay-run & salary-revision approvals (Professional); advanced approvals (Premium).
- **Multi-entity:** FAQ: "You will have to purchase separate payroll licenses for each legal entity. If there is only one legal entity and multiple branches... a single license should suffice." — a notable packaging constraint we should mirror or undercut (we include second entity free in Scale tier per PRODUCT-RESEARCH).
- **Integrations:** Zoho Books, Zoho People, Zoho Expense; online salary payments via HSBC/ICICI; Zoho One inclusion.
- **Reports:** 40+ built-in payroll reports.

### 3.3 UX patterns worth stealing
- **Free tier ≤10 employees forever** with essential features — a powerful acquisition funnel and a "try before you buy" path; relevant for our pilot/early-stage positioning.
- **Attendance gated to the top (Premium) plan** — same upsell line as greytHR; validates our decision to keep attendance separate from core payroll.
- **Formula-based and scheduled salary components** (Professional) — a component model with formulas and schedules; worth copying for our salary structure.
- **Salary hold** feature (Professional) — a pay-run control we do not have.
- **Record locking** (Premium) — explicit record-locking primitive; maps to our period lock but at record level.
- **Webhooks + custom functions + custom schedulers** (Premium) — an extensibility surface; we have outbox events but not user-defined functions.
- **Giving Module** (Professional) — payroll-linked giving; niche but shows component flexibility.
- **Mobile apps** for employees.

### 3.4 Pricing (published, 18 Dec 2026)
Free ≤10. Standard ₹1,250 monthly / ₹1,000 annual (25 emp) + ₹50/₹40 per extra. Professional ₹3,750 / ₹3,000 (50) + ₹75/₹60. Premium ₹5,000 / ₹4,000 (50) + ₹100/₹80. Excl. GST. 14-day free trial of paid product.

### 3.5 What they do that we do not (vs FEATURE-MATRIX)
- Free tier, contractor payroll, formula-based/scheduled components, salary hold, record locking, webhooks/custom functions/custom schedulers, WhatsApp notifications, digital-signature Form 130, online salary payments via partner banks (HSBC/ICICI), Zoho ecosystem integrations, mobile apps.
- Attendance/leave only at top tier — we already have attendance/leave as core.

### 3.6 What we do that they do not (as far as public material shows)
- Effective-dated rule packs with tenant overrides; deterministic engine with golden tests; per-line trace; pre-flight validation report; frozen run manifest; parallel-run reconciliation; DPDP workflows; RLS isolation; audit hash chain. Zoho's public material does not mention traceability-to-the-paisa or hash-chained audit. (UNVERIFIED.)

---

## 4. HROne

**Fetched:** 18 Dec 2026. **URLs:** https://hrone.cloud/pricing/ ; product pages linked from pricing (payroll, attendance, etc. not individually fetched — UNVERIFIED detail).

### 4.1 Public GitHub presence
- **Found:** None. Searches for `site:github.com HROne` returned only generic HR-software listicles and `nandanfitnessvlog-coder/...keka-darwinbox-integration` (which mentions Darwinbox, not HROne). **SAY SO: no public GitHub presence for HROne was found** — no SDK, API client, or reverse-engineering repo. Its API surface is not publicly documented in the fetched material. (UNVERIFIED whether a private/undocumented API exists.)

### 4.2 Feature / workflow surface (as published on pricing page)
- **Employee master + onboarding:** Core HR, multi-legal entity, dynamic fields, announcement scheduler, HR handbook with acknowledgement, share general letters. Workforce (Professional+): upcoming joining, pre-onboarding, confirmation, separation, document management, transfer, letter generation.
- **Attendance:** Time Office in Basic: auto shift (rotation), multi holiday calendar, manage attendance, overtime & comp-off, manage leaves with auto credit, leave donation, auto attendance arrears, auto attendance process (scheduled), geo-tagging/geo-fencing, biometric integration, selfie-attendance, offline attendance, geo-fencing in Basic tier. (Notable: attendance is in the cheapest tier.)
- **Leave:** leave management with auto credit, leave donation (Basic).
- **Payroll:** manage multiple pay groups, auto CTC breakups, process salary, auto salary processing, FBP process, increment & attendance arrears, reimbursements, increment calculator, income tax & investment declaration, loans & advances, statutory compliance, returns & challans, variable payout, F&F settlements with workflow.
- **Statutory/compliance ops:** statutory compliance, returns & challans (no detail on calendar/challan status in fetched page).
- **Payslips/ESS:** mobile app (Basic), ESS. Digital acknowledgement of letters/policies (Professional+).
- **Approvals/roles:** grant access rights (3 layers), role-based.
- **Multi-entity:** multi-legal entity in Basic (Core HR).
- **Integrations:** integrations page exists (not fetched); add-ons: payroll outsourcing, WhatsApp bot, Teams bot, work plan, business intelligence, workforce planning. No REST API price published (UNVERIFIED whether one exists).
- **Reports:** reports and dashboards (Basic).
- **Modules gated to Enterprise:** recruitment, performance, engagement, expense, asset, helpdesk.

### 4.3 UX patterns worth stealing
- **Attendance + selfie + geo-fence + offline in the cheapest (Basic) tier** — HROne competes on attendance-in-base; our Phase 3/4 should keep attendance in the core wedge, not a premium add-on.
- **FBP process as a named payroll feature** — we already model FBP as per-day allowance; naming it as a first-class feature is good.
- **Increment calculator** and **auto attendance arrears** as named features — surfaces that reduce Excel re-verification.
- **Digital acknowledgement of letters/policies** (Professional) — a lightweight compliance primitive.
- **Add-on marketplace** (payroll outsourcing, WhatsApp/Teams bots, work plan, BI, workforce planning) — modular add-on model.
- **"The HROne Promise"** (transparent cost, no pressure, real people, proactive check-ins) — a support/positioning stance we can echo; support quality is the #1 complaint area in the market (per PRODUCT-RESEARCH).

### 4.4 Pricing (published, 18 Dec 2026)
Basic ₹4,950/mo (50 users) + ₹99/extra; Professional ₹6,500 + ₹130; Enterprise custom. 50-user minimum. 18% GST extra. Two-month notice to exit (FAQ). UNVERIFIED: which rate card applies (hrone.cloud vs hrone.tech storefronts differ — see PRODUCT-RESEARCH §1.3).

### 4.5 What they do that we do not (vs FEATURE-MATRIX)
- Mobile app in base tier, selfie/geo-fence/offline attendance, FBP process, increment calculator, auto attendance arrears, digital acknowledgement, multi-legal entity in base, recruitment/performance/engagement/expense/asset/helpdesk (Enterprise), WhatsApp/Teams bots, BI, workforce planning, payroll outsourcing.
- Most of these are our Phase 6 backlog (except attendance which we have in partial form).

### 4.6 What we do that they do not (as far as public material shows)
- Frozen run manifest with hashes; deterministic engine; per-line trace; pre-flight validation report; parallel-run reconciliation; DPDP workflows; RLS isolation proof; audit hash chain; money in bigint paise. HROne's public material does not mention traceability-to-the-paisa or hash-chained audit. (UNVERIFIED.)

---

## 5. Saral PayPack (Relyon Softech, Bengaluru)

**Fetched:** 18 Dec 2026. **URLs:** https://saralpaypack.com/desktop-pricing ; https://saralpaypack.com/payroll-software/ (linked).

### 5.1 Public GitHub presence
- **Found:** None for Saral PayPack / Relyon. Searches returned `DemocratiseResearch/SARAL` (an AI loan-advisor project, unrelated) and `Narendarcodes/saral` (loan advisory portal, unrelated). **SAY SO: no public GitHub presence for Saral PayPack was found.** No SDK, API client, or reverse-engineering repo. (UNVERIFIED whether a private API exists for the cloud "Saral HRM".)

### 5.2 Feature / workflow surface (as published)
- **Employee master + onboarding:** desktop product; employee master, payroll, attendance/leave, statutory, reimbursements, payslip, F&F. Corporate adds document management, audit trail, asset management, custom report writer, standing instructions. Premium (add-ons): ESS, mobile app (Android/iOS), biometric device integration, customised reports, custom payslip editor, bulk forms/report creator.
- **Attendance:** attendance & leave in Standard; biometric integration is a Premium add-on.
- **Leave:** attendance & leave in Standard.
- **Payroll:** payroll management, statutory management, reimbursement management, payslip generation, full & final settlement in Standard. Different bank formats in Corporate.
- **Statutory/compliance ops:** statutory management (PF, ESI, bonus, TDS, Form 16/12BA per PRODUCT-RESEARCH). UNVERIFIED exact compliance calendar.
- **Payslips/ESS:** payslip generation; ESS and mobile are Premium add-ons; payslips can be auto-mailed with one click (FAQ).
- **Approvals/roles:** desktop multi-level access; standing instructions (Corporate).
- **Multi-entity:** Standard supports 2 companies (300 emp each); Corporate 3 companies (2,000 emp each); Premium unlimited.
- **Integrations:** biometric device integration (Premium add-on); bank formats (Corporate). No public API surfaced (UNVERIFIED).
- **Reports:** standard reports; custom report writer (Corporate); customised reports (Premium add-on).
- **Support:** 5 levels of support; call/email/live-chat within working hours; free trial with no time limit (saves only 5 records at a time).

### 5.3 UX patterns worth stealing
- **Desktop-first, data stays on the customer's machine** — a security/privacy pitch that resonates with manufacturing/CA segments wary of cloud; we could offer an on-prem-ish export/backup story but our cloud model is fixed.
- **"Standing instructions"** as a named feature (recurring deductions/advances) — maps to our recurring deductions; naming worth adopting.
- **Free trial with no time limit, capped at 5 records** — a low-pressure evaluation model.
- **5-level support escalation** — a support SLA ladder; relevant given market complaints about support TAT.
- **Annual subscription inclusive of AMC and product support** — simple, predictable billing.

### 5.4 Pricing (published, 18 Dec 2026)
Standard ₹53,700 single user / ₹81,600 multi user (2 companies, 300 emp each). Corporate ₹1,15,800 / ₹1,41,000 (3 companies, 2,000 emp each). Premium custom (unlimited companies/employees; ESS, mobile, biometric, custom reports are add-ons). +18% GST. Annual subscription inclusive of AMC + support; renewable yearly. Cloud "Saral HRM" from ₹33/employee/month (per PRODUCT-RESEARCH; not re-fetched this session — UNVERIFIED).

### 5.5 What they do that we do not (vs FEATURE-MATRIX)
- Desktop/on-prem deployment, unlimited companies/employees in Premium, standing instructions, audit trail (Corporate), asset management, custom payslip editor, bulk forms/report creator, 5-level support, auto-mail payslips.

### 5.6 What we do that they do not (as far as public material shows)
- Cloud multi-tenant SaaS with RLS; deterministic payroll engine with golden tests; per-line trace; pre-flight validation; frozen run manifest; parallel-run reconciliation; DPDP workflows; audit hash chain; money in bigint paise; maker-checker with two authenticated actors. Saral's desktop model has no tenant isolation story. (UNVERIFIED whether Saral has an audit hash chain.)

---

## Candidate ideas

Numbered list of concrete, buildable ideas lifted from the products above. Each: what it is, source (product + URL), why it matters for OUR pilot, rough size. Not ranked — a later agent decides.

1. **Free tier ≤10 employees forever** (Zoho Payroll, https://www.zoho.com/in/payroll/pricing). Acquisition funnel + lets a prospect self-serve before sales. Matters for pilot/early-stage pipeline and for testing onboarding without a sales cycle. Size: M (billing/tenant provisioning + feature gating).

2. **Attendance + selfie + geo-fence + offline in the base tier** (HROne, https://hrone.cloud/pricing/). Competitors gate attendance to higher tiers (greytHR Growth, Zoho Premium); including it in the core wedge matches our "attendance flows into payroll without spreadsheet reconciliation" gate. Size: M (already partially built; productise + mobile-web capture).

3. **Built-in e-signature for onboarding documents** (Keka Sign, https://www.keka.com/pricing). Removes a third-party e-sign dependency and unblocks document collection in onboarding. Matters for Phase 4 onboarding. Size: M (integrate a signing provider + document vault).

4. **Pre-boarding workflow before DOJ** (Keka, https://www.keka.com/pricing). Offer accepted → background checks, document collection, pre-joining tasks. Reduces day-one friction and statutory-ID gaps (top data failure). Size: S.

5. **Supplementary / off-cycle run as a named run kind with its own law/period** (greytHR help "Supplementary payroll", https://www.greythr.com/help-admin/payroll/supplementary-payroll-greythr/). We already have off-cycle runs; naming and UX parity with incumbents reduces training. Size: S (naming + UI).

6. **Salary revision planner + revision analytics** (greytHR help, https://www.greythr.com/help-admin/payroll/plan-employee-salary-revision/ and `/employee-salary-revision-history/`). Pre-run planning surface showing who is due for revision and the cost impact. Size: M.

7. **Formula-based and scheduled salary components** (Zoho Payroll Professional, https://www.zoho.com/in/payroll/pricing). Components defined by formula and schedule rather than fixed amounts. Size: M (engine + assembler changes, careful with determinism).

8. **Salary hold** (Zoho Payroll Professional). A pay-run control to hold an employee's payout pending resolution. Size: S.

9. **Record locking primitive** (Zoho Payroll Premium). Explicit per-record lock beyond period lock; useful for sensitive master data. Size: S.

10. **Keka Sign-style in-app e-sign + custom reports builder with blocks** (Keka Growth, https://www.keka.com/pricing). A safe allow-listed report builder (matches our Phase 4 backlog). Size: M–L.

11. **Headcount planning** (Keka Growth). Visibility + automated requisitions. Size: M.

12. **Employee timeline / career journey on profile** (Keka Strength). Low-cost HR touch. Size: S.

13. **Continuous location punching for field staff** (Keka Strength). Relevant for field/branch-heavy clients (HROne's segment too). Size: M (Phase 3/4).

14. **FBP process as a named first-class feature** (HROne, https://hrone.cloud/pricing/). We model FBP as per-day allowance; surfacing it as a named feature with its own UI. Size: S.

15. **Increment calculator** (HROne). Pre-run "what does this revision cost" tool. Size: S.

16. **Auto attendance arrears** (HROne). Automated arrears from attendance corrections after lock (maps to our arrears flow). Size: S (UX on existing engine).

17. **Digital acknowledgement of letters/policies** (HROne Professional). Lightweight compliance primitive. Size: S.

18. **Standing instructions** (Saral PayPack Corporate, https://saralpaypack.com/desktop-pricing). Named recurring deductions/advances. Size: S (naming + UI on existing recurring deductions).

19. **Auto-mail payslips with one click** (Saral PayPack FAQ). We already queue payslip delivery; ensure one-click bulk release + status. Size: S.

20. **5-level support escalation SLA ladder** (Saral PayPack). Support quality is the market's #1 complaint; a published escalation ladder is a trust signal. Size: S (docs/process, not code).

21. **Integration marketplace (Unite-style)** (greytHR, https://www.greythr.com/pricing). Third-party apps (ClearTax, BGV, recruitment, gifting) discoverable in-app. Size: L (post-pilot).

22. **AI assistant (NAVOS-style) + MCP connector exposing our trace tree** (greytHR, https://www.greythr.com/pricing). Expose payroll trace data to AI assistants via MCP. Size: M (post-pilot, builds on our trace tree).

23. **Webhooks + custom functions + custom schedulers** (Zoho Payroll Premium). Extensibility surface for tenants. Size: L (post-pilot; security review needed).

24. **Contractor payroll** (Zoho Payroll Standard). Separate pay path for contractors. Size: M.

25. **Free trial with no card + no lock-in + no cancellation fee** (greytHR, https://www.greythr.com/pricing). Onboarding friction reduction. Size: S (policy/commercial, not code).

---

## What could not be verified

1. **HROne public API / SDK existence** — no GitHub repo or public developer docs found. UNVERIFIED whether an API exists at all.
2. **Saral PayPack public API / SDK existence** — none found. UNVERIFIED.
3. **Zoho Payroll public SDK / API docs** — generic Zoho SDKs exist but no payroll-specific SDK; API docs not fetched this session. UNVERIFIED.
4. **greytHR current price card** — live pricing page now shows ₹3,495/₹5,495 (consistent with help page); earlier research flagged a conflict. VERIFIED as of 18 Dec 2026 fetch.
5. **Keka current price list** — quote-only; vendor pages disagree (₹90/₹120/₹150 per extra emp; ₹9,999 vs ₹15,999 base). UNVERIFIED.
6. **HROne rate card** — hrone.cloud (₹99/₹130) vs hrone.tech (₹999–₹5,999) storefronts coexist. UNVERIFIED which applies.
7. **Whether greytHR/Keka/HROne/Saral have hash-chained audit logs, RLS, frozen run manifests, or per-line traceability** — their marketing material does not mention these; absence of marketing is not evidence of absence. UNVERIFIED.
8. **Whether greytHR has a compliance calendar / challan-status screen** — not visible on the pricing page. UNVERIFIED.
9. **Whether Keka has a compliance calendar / challan-status screen** — not visible. UNVERIFIED.
10. **Zoho Payroll attendance gating and Premium-only leave** — VERIFIED from pricing page.
11. **No browser tool was available**; all claims rest on `webfetch`/`websearch` output. Pages that returned only marketing chrome (e.g., greytHR pricing rendered full HTML) were read; nothing was invented.

**Source of baseline comparison:** `docs/FEATURE-MATRIX.md` (status vocabulary DONE/PARTIAL/MISSING/BLOCKED_EXTERNAL/UNVERIFIED), `docs/CONTINUATION.md`, `docs/ALGORITHMS.md`, `docs/MASTER-PILOT-TO-SCALE-PROMPT.md`, and `docs/research/PRODUCT-RESEARCH-2026-12-17.md` (prior competitor/pricing research, 17 Dec 2026).