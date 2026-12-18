# Market, competitors, and the honest "is this worth building?" verdict

**Source:** `hrms/docs/research/*` (synthesised 18 Dec 2026) · **Used in:** L11 (functional perspective), L10 (pricing/unit economics)

> This is the *business* half of the architecture. An architect who doesn't know the market
> builds the wrong thing beautifully. Read this before L11.

---

## 1. The market: what a 200-employee company pays today

INR/month, **pre-18% GST**, at 200 employees.

| Vendor | Plan | ₹/mo @200 | Attendance included? | Segment |
|---|---|---:|---|---|
| **greytHR** | Growth (₹5,495/50 + ₹85) | **18,245** | Yes | SMB→mid, 34,000+ cos, Bengaluru, f.1994 |
| greytHR | Essential (₹3,495/50 + ₹45) | 10,245 | **No** (Growth+) | same |
| **HROne** | Basic (₹4,950/50 + ₹99) | 19,800 | Yes (selfie/geo/offline) | Mid-market, multi-entity, Noida, f.2016 |
| HROne | Professional (₹6,500/50 + ₹130) | 26,000 | Yes | same |
| **Zoho Payroll** | Premium annual (₹4,000/50 + ₹80) | 16,000 | Yes | SMB, Zoho ecosystem |
| Zoho Payroll | Premium monthly | 20,000 | Yes | same |
| **Keka** | Growth (₹15,999/100 + ₹150) | ~23,499 | Strength+ | 100–2,000 emp, Hyderabad (quote-only) |
| factoHR | Core (₹4,999/50 + ₹69) | 15,349 | Yes | — |
| Pocket HRMS | Standard (₹2,995/50 + ₹60) | 11,995 | Yes | — |
| Saral PayPack | Cloud (₹33/emp) | 6,600 | ESS/mobile paid extra | Manufacturing, CAs |
| Qandle | Foundation (₹2,450/50 + ₹49) | 9,800 | Yes | — |
| Darwinbox | 3rd-party band ₹200–600/emp | 40,000–1,20,000 | Bundled | Enterprise |
| ADP India | quote only | — | Add-on | Enterprise/MNC |

**Realistic buy band for payroll+attendance+statutory+ESS at 200 employees:
₹16,000–26,000/month pre-GST**, plus **₹0–1.5 lakh one-time implementation** quoted separately
by almost everyone.

### The exploitable packaging gaps (why incumbents are beatable)

| Vendor | Their gap | Ours |
|---|---|---|
| greytHR | Attendance/shifts gated to **Growth only** | Attendance ships in core |
| Zoho | **Separate licence per legal entity**; attendance+leave only top tier | Second entity free in Scale |
| HROne | **50-user minimum floor**; **2-month exit notice** | 30-day notice, no floor |
| Keka | API is a paid add-on, **50 req/min** | API in Scale tier, OpenAPI-first |
| Saral PayPack | Desktop install, data on-prem, add-on pricing | Cloud, multi-tenant |
| greytHR | Performance mgmt ₹35–45/**user**, GPS tracking ₹140 PEPM | Included or not built at all |

### Their real weaknesses (from G2/Capterra reviews)

- greytHR (G2 4.4, 1,299 reviews): slow performance (61), **limited customisation (61)**, slow loading (58), missing features (50), poor support (49)
- Keka (G2 4.4, 2,468 reviews): hard to learn, slow support resolution (62), slow loading, **inflexible reports (35)**, refund disputes
- Zoho: payroll-first, not a full HRMS
- **The #1 complaint across all of them: "I still verify the payroll register line by line in Excel."**

> That last line is the whole product thesis. The trace tree targets it directly.

---

## 2. The "worth it" verdict — **HYBRID**

**Verdict:** Buy a mid-tier incumbent (greytHR Growth or factoHR Core) for the pilot client's **live
payroll for the first 2–3 months** to remove statutory liability. Keep our engine in
**shadow-calculation / parallel-run mode**. Convert to BUILD only after **two consecutive
zero-diff parallel cycles** and **at least one validated bank/portal file**.

### The honest cost arithmetic (this is the part most people skip)

| | Buy (greytHR Growth) | Run ours (pilot infra) |
|---|---:|---:|
| Monthly | ₹18,245 | ~₹12,200 |
| Annual | ₹2,18,940 | ~₹1,46,000 |
| Marginal tenant | +₹17,245–18,245/mo | ~₹0 (same infra) |
| Statutory liability | Vendor carries it | **We carry all of it** |
| Feature parity (ESS, mobile, HR suite) | Full | **None** (admin slice only) |

**But** the *correct* benchmark is **Zoho Premium annual (₹1,92,000/yr)**, not greytHR, because
Zoho Premium is a close functional match (payroll, leave, attendance, ESS, Form 130/138 + digital
signature, statutory bonus, approvals, audit trail, off-cycle runs, formula/scheduled components,
WhatsApp).

> **We are only ~₹46,000/year cheaper than Zoho Premium.**
> *"That ₹46,000 is the whole economic case for building, and it is smaller than one month of a
> single engineer's salary."*

**This is the single most important thing to internalise as an architect:** the engineering
quality we are building is *not* what justifies the product. The justification has to be
**filing history + a validated bank file + a client who was burned by an incumbent's silent
error**. Right now we have neither.

### Our pricing (as designed)

| Tier | Name | ₹/emp/mo | Floor ₹/mo | Includes |
|---|---|---:|---:|---|
| 1 | Comply | 39 | 2,900 | Payroll run, payslips, PF/ESI/PT/LWF/TDS, statutory exports, Form 130, bank file, audit trail |
| 2 | Comply+ | 59 | 4,900 | + attendance/biometric, leave, shifts, onboarding/separation, F&F, arrears, reimbursements/FBP, doc vault, variance explain UI, WhatsApp/email |
| 3 | Scale | 85 | 8,500 | + multi-entity, API/webhooks, SSO, importer pack, multi-state PT/LWF, priority support, custom reports, DPDP toolkit |
| — | Implementation | one-time ₹35,000 (≤200 emp), ₹75,000 multi-entity | | Import, parallel run ×2, statutory dry runs, training |

At 200 employees: Comply ₹7,800 · Comply+ ₹11,800 · Scale ₹17,000 (pre-GST).
**Recommended pilot price: ₹10,000/month Comply+ for the first 6 months + ₹35,000 one-time.**
Break-even vs ₹15,000 infra is reached with **one pilot client**.

> ⚠️ **Infra-only break-even is not profitability.** Excluded from the maths: salaries, payment
> gateway, WhatsApp/SMS per-message, Chromium PDF compute, support, SME/CA review, GST.

### Infra cost (ADR-013 pilot shape, ap-south-1)

- **1 tenant / 200 emp:** ≈ **USD 143–145/mo ≈ ₹12,000–12,600/mo**
- **10 tenants / ~2,000 emp:** ≈ **USD 351/mo ≈ ₹29,500/mo** (3 API tasks, 2 web, 2 Spot workers, interface endpoints on)
- Still ~6–7× cheaper than *buying* for 2,000 employees (₹12–18 lakh/yr) — but **don't
  pre-provision**; scale-up triggers must fire first.

### BUILD / HYBRID / BUY — the actual decision table

| Decision | Call | Why |
|---|---|---|
| Payroll engine | **BUILD** | It is the asset. Everything else is commoditised. |
| Compliance filing | **HYBRID** | Exports for shadow calc + traceability; use the incumbent/CA for the first 2 real filings. |
| Bank disbursement | **HYBRID** | Keep the state machine + obligation ledger; keep `bank_payment` **OFF** until one bank validates one template. |
| Attendance/devices/leave | **BUY now, BUILD later** | Device model unknown. |
| ESS/mobile + reporting | **BUY** | Nobody buys our UI over Keka's. |

**Cheapest experiment that proves or disproves the thesis:** run the engine in shadow mode against
the pilot client's next **two real payroll cycles** and reconcile to the rupee. Cost ≈ 1
engineer-week + client data, no new infra. Success = **zero unexplained differences across two
consecutive cycles**.

---

## 3. The 12 defensible assets

1. RLS + FORCE + tenant FKs (120 checks, 0 failures)
2. Bigint-paise money model with named rounding
3. Deterministic engine + **frozen run manifest** (period, entity, policy, resolved pack versions, engine version, input/result hashes)
4. Effective-dated rule packs with citations
5. Maker-checker on bank accounts, payroll runs, rule packs
6. Append-only money/audit tables + **hash-chained audit log** with `/v1/audit/verify`
7. Idempotent async runs (leased, resumable; worker kill mid-month finishes the month once)
8. **Signed reconciliation workspace** (import incumbent file, compare per employee/component, classify DATA/RULE/BUG, hashed report)
9. DPDP workflows (versioned notice, consent, access request, erasure keeps payroll records)
10. UNVERIFIED-by-default exports + bank payment flag off
11. AES-256-GCM versioned envelope at rest + masked bank/account numbers
12. Server-side sessions (HttpOnly/Secure/SameSite), Cognito OIDC + PKCE, dev headers impossible in prod

### The honest two-sided read

**Side A (the real moat):** the #1 incumbent complaint is *"I still verify the payroll register
line by line in Excel."* The trace tree targets it head-on. Maker-checker + append-only +
hash-chain is exactly what a CA/auditor asks for. DPDP core duties land **13 May 2027** while
incumbents scramble. Effective-dated packs with mid-month splits handle the **17 Sep 2026 PF
ceiling change that broke most vendors' September 2026 runs**.

**Side B (the honest truth):** no client buys "RLS", "bigint paise" or "append-only triggers."
Incumbents have 34,000+ companies and all the features buyers actually evaluate. The trace tree
only differentiates if the client **runs a parallel cycle** — most SMBs won't, because trust is
earned by filing history we don't have. DPDP is a cost of doing business, not a revenue line.

> **Synthesis:** the defensible value is real for a *narrow, technical buyer* — a CA-led payroll
> function, a company burned by an incumbent's silent error, a regulated/audited entity. It is
> **not** a mass-market switch reason. **Today it is a sales story plus hygiene, not a moat.**
> The moat is built by *filing history* (two clean statutory cycles) and *one validated bank file*
> — and neither exists yet.

---

## 4. Competitive gaps to exploit (named features worth stealing)

| Feature | From | Why it matters |
|---|---|---|
| **"Supplementary payroll"** as a named run kind | greytHR | Off-cycle runs need a first-class concept |
| Salary revision planner + revision analytics | greytHR | Backdated raises are our arrears engine's face |
| AI assistant + MCP connector | greytHR (NAVOS) | Our trace tree already has the data |
| 7-day trial, no lock-in | greytHR | Lowers the sales friction |
| **FBP process** | HROne | We already model FBP as a per-day allowance |
| Auto attendance arrears | HROne | Directly matches our retro-attendance path |
| Digital acknowledgement of letters/policies | HROne | Cheap, high perceived value |
| Add-on marketplace (payroll outsourcing, WhatsApp bots, BI) | HROne | A channel strategy, not an engineering one |
| **Keka Sign** (built-in e-signature) | Keka | Removes a third-party dependency for Form 130 |
| **Pre-boarding** before DOJ | Keka | Onboarding starts before day one |
| Continuous location punching (field staff) | Keka | Field segment |
| Employee timeline / headcount planning | Keka | Manager-facing |
| Custom report builder with blocks | Keka | vs our "report builder" |
| **Free payslip-generator lead magnet** | Keka | SEO play |
| **"Standing instructions"** (recurring deductions) | Saral PayPack | Loans/advances become a standing instruction |
| 5-level support escalation ladder | Saral PayPack | Support is our #1 risk |
| Auto-mail payslips in one click | Saral PayPack | Cheap UX win |

> ⚠️ **Never encode a rate, slab, ceiling, due date or form number because a competitor's page
> shows it.** Law comes from primary sources or it doesn't ship.

---

## 5. Regulatory radar — what will bite (2026–2027)

| Date | Change |
|---|---|
| 21 Nov 2025 | Four Labour Codes in force nationally; **Code on Wages s.2(y)** (50% rule) live |
| 1 Apr 2026 | **Income-tax Act 2025** in force. New regime default. **Form renumbering: 16→130, 24Q→138, 26Q→140, 12BB→124, 12BA→123, 26AS→168** |
| **17 Sep 2026** | **PF wage ceiling ₹15,000 → ₹25,000.** EPS max ₹1,250 → ₹2,083. EDLI max ₹125. Admin min ₹500. **September 2026 is a SPLIT month** (1–16 @ ₹15k, 17–30 @ ₹25k), one ECR due 15 Oct 2026 |
| 21 Nov 2026 | **ESI ceiling unchanged at ₹21,000** (₹25,000 PwD), re-notified. Rates 0.75% / 3.25% |
| 29 Jun 2026 | EPF Scheme 2026 / EPS 2026 / EDLI 2026 |
| 25 Aug 2026 | **Bonus ceiling ₹7,000 or Central minimum wage, whichever higher** |
| 13 Nov 2026 | DPDP consent-manager rules |
| **13 May 2027** | **DPDP core duties in force.** Breach: notify affected persons without delay + Board within **72h**. Penalties up to **₹250 cr** (security failure), ₹200 cr (breach), ₹50 cr (other) |
| 15 Jun 2027 | Form 130 due |
| 1 Apr 2027 | West Bengal PT Part A Sl.2–3 and Part C |
| TY 2026-27 | New TDS file format **RPU 1.2 / FVU 1.2** |

**TDS quarterly due dates (24Q/138):** Q1 31 Jul · Q2 31 Oct · Q3 31 Jan · Q4 31 May. Deposit by the
7th of the next month.

> **The biggest product risk is not a single new statute — it is state labour-rule fragmentation.**
> As of 14 Dec 2026 only **~7 of 37 states/UTs had notified all four codes, ~11 partial, ~19 none.**
> Every state is a potential rule-pack, a potential feature, and a potential support ticket.

**TDS regime flag is locked for the year once intimated** (Taxmann, 18 Nov 2026, s.392 ITA 2025).
**No "Tax Dedicated at Source" scheme found — treat as no change.**

---

## 6. Day-one client requirements (16 items)

1. Signed order form + **DPDP-compliant DPA** + NDA (we are **Data Processor**, client is **Data Fiduciary**)
2. Legal entity details, GSTIN, TAN, PAN, CIN
3. PF establishment code + EPFO portal credentials
4. ESIC code + portal credentials (if 10+ employees and wages ≤ ₹21,000)
5. **PT registration per state of work location** (PT follows work location, not HQ)
6. LWF registration for charging states
7. TAN + TRACES access for 24Q/138
8. Employee master CSV (demographics, DOJ, CTC, bank, UAN, ESIC IP, PAN, Aadhaar ref)
9. **Last 3 months' payroll register + payslips** ← *the golden data; the whole project depends on this*
10. Salary structures and CTC letters
11. Leave policies, holiday calendar, shift roster
12. Biometric device model, IP, credentials
13. Bank account + corporate net-banking format
14. Chart of accounts / Tally-Zoho Books mapping
15. **Named payroll lead + approver** (maker-checker needs two people, not one)
16. Parallel-run sign-off plan

### First-payroll timeline (200 employees)

```
-3 to -2 wks  contract, tenant provisioning, statutory credentials, master import
              (count reconciled to client register)
-2 to -1 wks  salary-structure mapping, reproduce last month in parallel, fix diffs
              (₹0 diff or classified diffs)
-1 wk        attendance device integration or CSV import, leave opening balances,
              attendance summary locked
payroll wk 1  draft run, variance report vs last month, exception review
              (EVERY exception explained)
payroll wk 2  approval, lock, bank file, payslip release, statutory exports
+1 month      second parallel cycle, statutory challans reconciled
              (zero employee escalations)
```

**Phase 5 exit gate = two payroll cycles + one statutory remittance cycle.**

### The failure points that kill first payrolls

- Late/unclean attendance (single punches, clock skew, missing shifts)
- Salary structure mismatch vs incumbent → parallel-run diffs (the client's own Excel history is often wrong)
- **Statutory IDs missing or duplicated** (UAN, ESIC IP, PAN, IFSC)
- PT state-of-work-location misconfigured
- **ESI vs PF base confusion after 17 Sep 2026** — PF ₹25,000 but ESI still ₹21,000, so the
  ₹21,000–₹25,000 band has **PF but no ESI**
- **TDS regime flag reopened mid-year** — not permitted
- F&F timing (Codes require 2 working days; only 38.8% of surveyed companies implemented it)
- Bank file rejects (ICICI CIB: beneficiary name 32 chars, IFSC 11)
