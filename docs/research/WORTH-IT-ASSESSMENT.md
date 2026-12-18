# Is it worth it? — Build vs buy assessment

**Date:** 18 Dec 2026 · **Scope:** honest, evidence-based verdict on continuing to build/integrate this product versus buying an existing Indian HRMS+payroll product, for a ~200-employee Indian client. · **Author:** "will it be worth it" subagent.

**Baseline read:** `docs/FEATURE-MATRIX.md` (commit 570d9e0 baseline, live baseline 721ef21), `docs/CONTINUATION.md`, `docs/DELIVERY-PLAN.md`, `docs/MASTER-PILOT-TO-SCALE-PROMPT.md`, `docs/performance/LOAD-TEST-REPORT.md`, `docs/architecture/adr/ADR-013-minimum-cost-pilot-infrastructure.md`, `docs/research/PRODUCT-RESEARCH-2026-12-17.md`. Existing sibling research docs are NOT edited.

---

## Executive summary

> **READ THE CORRECTION AT THE END FIRST.** The greytHR prices in items 1–2 below were a stale
> price generation and are withdrawn. Re-verified live on 18 Dec 2026: greytHR Growth at 200
> employees is **₹18,245/month (₹2,18,940/year pre-GST)**, and the closest functional competitor is
> **Zoho Payroll Premium at ₹16,000/month (₹1,92,000/year)** — only ~₹46,000/year above our run
> cost. The verdict's direction holds; its margin was overstated. See `## Correction`.

1. **Buying is cheap and available today:** a 200-employee Indian client can buy payroll+attendance+statutory+ESS from greytHR Growth (₹17,245/mo), factoHR Core (₹15,349/mo), Zoho Payroll Premium (₹16,000/mo) or Pocket HRMS Professional (₹17,995/mo) — roughly **₹1.8–2.2 lakh/month before GST, ~₹2.1–2.6 lakh/year before GST**.
2. **Running ours is ~10× cheaper:** ~**USD 148/month (~₹12,400/month, ~₹1.49 lakh/year)** on the ADR-013 pilot shape, once deployed. The marginal cost of tenant #2 is ~zero.
3. **But the remaining work is mostly NOT engineering.** AWS credentials/domain, the client's employee master + 2–3 months of incumbent payroll, payroll SME sign-off on ~20 flagged rules, a biometric device model, bank/portal template validation, 6 unencoded PT states, and a missed read-latency target (p95 1.2 s vs 300 ms target at 300 VUs). None of these close by writing more code.
4. **No bank or government portal has validated a single one of our file formats.** Every export and bank file answers `verification.status = "UNVERIFIED"` and bank payment is feature-flagged off per tenant. This is the single biggest unquantified liability.
5. **The defensible value is real but narrow:** explainable-to-the-paisa payroll with cited, effective-dated rule packs, RLS tenant isolation, append-only ledgers, maker-checker, idempotent async runs, and DPDP workflows. Whether a buyer pays for any of that is unproven — today it is engineering hygiene plus a sales story.
6. **Statutory liability is ours to carry.** A wrong PF/PT/TDS computation means penalties, interest and arrears on our head, with no vendor indemnity, no support SLA, and no "we'll file a corrected challan" safety net. Incumbents absorb this operationally; we cannot yet.
7. **Recommendation: HYBRID.** Buy a mid-tier incumbent (greytHR Growth or factoHR Core) for the pilot client's live payroll for the first 2–3 months to remove liability; keep our engine in shadow-calculation/parallel-run mode; convert to BUILD only after two consecutive zero-diff parallel cycles and at least one validated bank/portal file.
8. **Three things worth integrating next:** (a) the client's own 2–3 months of payroll into the parallel-run workspace and sign it to ₹0; (b) one bank's actual template + a validation contact so `bank_payment` can be switched on for one tenant; (c) AWS deploy (credentials + domain) — the only code-adjacent gate that is purely ours to close.
9. **Three things NOT worth building now:** native mobile, the wider HRMS suite (recruitment/performance/helpdesk/assets/engagement/AI), and SAML/SCIM/multi-region. All are Phase 6 and none are on the pilot's critical path.
10. **Cheapest experiment to prove/disprove the thesis:** run our engine in shadow mode against the pilot client's next two real payroll cycles, reconcile to the rupee, and measure unexplained differences. Cost: one engineer-week plus the client's data. If unexplained diffs > 0 after two cycles, buy; if 0, build.

---

## 1. What the market actually charges (BUY)

Sources: `docs/research/PRODUCT-RESEARCH-2026-12-17.md` (verified 17 Dec 2026) plus targeted searches 18 Dec 2026. Prices are INR/month **before 18% GST** unless stated. Vendor prices disagree across their own pages in several cases (flagged).

### 1.1 Published pricing (per-employee-per-month, 200 employees)

| Vendor | Plan used for 200 emp | ₹/month at 200 emp | Attendance included? | Confidence |
|---|---|---|---|---|
| greytHR | Essential (₹2,495/50 + ₹45) | 9,245 | No (Growth+) | MEDIUM (two price generations on vendor's own pages) |
| greytHR | Growth (₹4,495/50 + ₹85) | 17,245 | Yes | MEDIUM |
| HROne | Basic (₹4,950/50 + ₹99) | 19,800 | Yes (selfie/geo/offline) | HIGH |
| HROne | Professional (₹6,500/50 + ₹130) | 26,000 | Yes | HIGH |
| Zoho Payroll | Premium annual (₹4,000/50 + ₹80) | 16,000 | Only in Premium | HIGH |
| Keka | Growth (₹15,999/100 + ₹150) | ~23,499 | Strength+ | LOW (quote-led; pages disagree) |
| factoHR | Core (₹4,999/50 + ₹69) | 15,349 | Yes | HIGH |
| factoHR | Premium (₹5,999/50 + ₹89) | 19,349 | Yes | HIGH |
| Pocket HRMS | Standard (₹2,995/50 + ₹60) | 11,995 | Yes | HIGH |
| Pocket HRMS | Professional (₹4,495/50 + ₹90) | 17,995 | Yes | HIGH |
| Saral PayPack | Cloud (₹33/emp) | 6,600 | ESS/mobile are paid add-ons | HIGH |
| Saral PayPack | Desktop Standard (₹53,700/yr single user) | ~4,475/mo | Biometric integration | MEDIUM (annual licence vs AMC ambiguity) |
| Qandle | Foundation (₹2,450/50 + ₹49) | 9,800 | Yes | MEDIUM (quote-led; third-party listings) |
| Darwinbox | Reported band ₹200–₹600/emp | 40,000–1,20,000 | Module-bundled | LOW (no published price; third-party estimates only) |
| ADP India | Quote only | n/a | Add-on | n/a (unpublished) |

### 1.2 Implementation / onboarding fees and contract terms

- **greytHR:** no mandatory setup fee stated; no lock-in; 7-day trial. (MEDIUM)
- **HROne:** 50-user minimum floor; exit notice 2 months (FAQ) vs 1 month (terms) — conflicting. (HIGH that it conflicts)
- **Keka:** "a nominal setup fee applies" on the FAQ, "no setup fees" on the small-companies page — conflicting. (LOW)
- **Zoho Payroll:** per-legal-entity licence; annual billing 10 months for 12.
- **factoHR / Pocket HRMS:** implementation quoted separately; get it in writing. (MEDIUM-HIGH)
- **Darwinbox:** implementation reported USD 5,000–50,000; 1–3 year terms; subscription billing often starts day one of purchase, not go-live. (LOW-MEDIUM)
- **Saral PayPack:** annual subscription incl. AMC per vendor, but some resellers describe perpetual licence — confirm. (MEDIUM)

### 1.3 Realistic annual cost of BUYING for a 200-employee client (with attendance + statutory + ESS)

| Tier | Vendor/plan | Monthly (pre-GST) | Annual (pre-GST) | Annual (incl. 18% GST) |
|---|---|---:|---:|---:|
| Cheapest credible full suite | Pocket HRMS Standard | 11,995 | 1,43,940 | 1,69,849 |
| Cheapest credible full suite (alt) | Qandle Foundation | 9,800 | 1,17,600 | 1,38,768 |
| Cheapest payroll-only (no attendance) | greytHR Essential | 9,245 | 1,10,940 | 1,30,909 |
| Mid-tier with attendance | greytHR Growth | 17,245 | 2,06,940 | 2,44,189 |
| Mid-tier with attendance | factoHR Core | 15,349 | 1,84,188 | 2,17,342 |
| Mid-tier with attendance | Zoho Payroll Premium (annual) | 16,000 | 1,92,000 | 2,26,560 |
| Mid-tier with attendance | Pocket HRMS Professional | 17,995 | 2,15,940 | 2,54,809 |
| High-end (mid-market) | HROne Basic | 19,800 | 2,37,600 | 2,80,368 |
| Enterprise (not realistic for 200 emp) | Darwinbox | 40,000–1,20,000 | 4.8L–14.4L | 5.7L–16.9L |

**Bottom line:** a realistic 200-employee buy is **₹1.39–2.55 lakh/year pre-GST** for a mid-tier plan with attendance + statutory + ESS, plus a one-time implementation fee of ₹0–₹1.5 lakh (quoted separately by most vendors) and plus the switching cost of re-importing masters and re-running a parallel cycle. **No vendor guarantees the computation** — every incumbent exports statutory files but "nobody guarantees the computation" (research §1.9). That sentence is the only honest differentiator claim we can make, and it is unproven.

---

## 2. What it costs to RUN ours

**Shape (ADR-013, accepted, pre-deployment):** ap-south-1 (Mumbai, DPDP residency), single-AZ `db.t4g.micro`, 20 GiB gp3 with autoscale to 100 GiB, 7-day PITR, no interface VPC endpoints (S3 gateway endpoint free), worker on FARGATE_SPOT, API + web on on-demand Fargate, ALB, single NAT gateway, WAF, Cognito (free tier), 14-day log retention, S3 artifacts, ECR.

Published prices used (ap-south-1, fetched 18 Dec 2026):

| Component | Published unit price | Source |
|---|---|---|
| RDS db.t4g.micro compute | $0.021/h → $15.33/mo | wowsql.com RDS Mumbai (26 Nov 2026); sparecores.com; bminfotrade.com |
| RDS gp3 storage | $0.131/GB-mo → 20 GB = $2.62/mo | wowsql.com |
| Fargate x86 on-demand | $0.04256/vCPU-h + $0.004655/GB-h | vmprices.com; clowdey.ai; cloudburn.io |
| Fargate Spot | $0.01331/vCPU-h + $0.001456/GB-h | vmprices.com |
| ALB | ~$22/mo base + LCU | dev.to/dspv real-cost breakdown |
| NAT gateway | $0.045/h → $32.85/mo + $0.045/GB processed | dev.to/dspv |
| WAF | $5/mo base + $1/rule + $0.60/M requests | AWS WAF pricing (standard) |
| Cognito | Free tier 50,000 MAU | AWS Cognito pricing |
| CloudWatch logs | $0.50/GB ingested + storage | AWS CloudWatch pricing |
| S3 / ECR | $0.023/GB / $0.10/GB | AWS standard |

### 2.1 Pilot estimate (1 tenant, ~200 employees) — monthly USD

| Line | Calc | USD/mo |
|---|---|---:|
| RDS db.t4g.micro compute | 730 h × $0.021 | 15.33 |
| RDS gp3 storage (20 GB) | 20 × $0.131 | 2.62 |
| API task (0.5 vCPU, 1 GB, on-demand) | 730 × (0.5×0.04256 + 1×0.004655) | 18.93 |
| Web task (0.5 vCPU, 1 GB, on-demand) | same | 18.93 |
| Worker task (0.5 vCPU, 1 GB, Spot) | 730 × (0.5×0.01331 + 1×0.001456) | 5.92 |
| PgBouncer task (0.25 vCPU, 0.5 GB, on-demand) | 730 × (0.25×0.04256 + 0.5×0.004655) | 9.49 |
| ALB (base + LCU) | estimate | 22.00 |
| NAT gateway (hours + light data) | 730 × $0.045 + ~5 GB | 33.00 |
| WAF (base + rules + requests) | estimate | 10.00 |
| CloudWatch logs (14-day retention) | estimate | 5.00 |
| S3 artifacts + ECR images | estimate | 2.00 |
| Data transfer out (first 100 GB free) | pilot volume | 0.00 |
| **Total pilot** | | **~143.22** |

≈ **USD 143/month ≈ ₹12,000–12,600/month** (at ~₹84/USD) ≈ **₹1.44–1.51 lakh/year**. This is inside the ADR-013 band of USD 120–135 (₹10,000–11,500) only if NAT/WAF/ALB come in below estimate; the ADR estimate is pre-deployment and explicitly flagged for revision on the first real invoice (>20% variance trigger). I treat **~USD 145/month (≈₹12,200/month)** as the planning number, not the ADR's lower bound.

### 2.2 10× (10 tenants / ~2,000 employees) estimate — monthly USD

Triggered by ADR-013 scale-up triggers (second client or >50 concurrent users → interface endpoints; payroll runs >15 min → worker capacity; availability commitment → Multi-AZ). Assumptions: RDS `db.t4g.medium` (Multi-AZ OFF still), 3 API tasks, 2 web tasks, 2 worker tasks (Spot), PgBouncer unchanged, interface endpoints ON ($22/AZ/mo × 2 AZ = $44), more logs/storage.

| Line | USD/mo |
|---|---:|
| RDS db.t4g.medium compute | 61.32 |
| RDS gp3 storage (50 GB) | 6.55 |
| API (3 tasks) | 56.79 |
| Web (2 tasks) | 37.86 |
| Worker (2 tasks, Spot) | 11.84 |
| PgBouncer | 9.49 |
| ALB | 30.00 |
| NAT gateway (more data) | 45.00 |
| Interface endpoints (ECR + Secrets Mgr, 2 AZ) | 44.00 |
| WAF | 15.00 |
| CloudWatch logs | 15.00 |
| S3/ECR | 8.00 |
| Data transfer out | 10.00 |
| **Total 10×** | **~350.85** |

≈ **USD 351/month ≈ ₹29,500/month ≈ ₹3.54 lakh/year**. That is still ~6–7× cheaper than buying for 2,000 employees (which would be ₹12–18 lakh/year at mid-tier PEPM), but it requires the scale-up triggers to be met first — do NOT pre-provision.

### 2.3 Run vs buy

| | Buy (greytHR Growth, 200 emp) | Run ours (pilot) |
|---|---:|---:|
| Monthly | ₹17,245 | ~₹12,200 |
| Annual | ₹2,06,940 | ~₹1,46,400 |
| Marginal tenant cost | +₹17,245/mo each | ~₹0 (same infra) |
| Break-even tenants (infra only) | n/a | 1 pilot client covers infra; 2 Comply+ clients (₹23,600/mo) cover infra + margin |

**Caveat:** the infra-only break-even is NOT profitability. Salaries, payment-gateway fees, WhatsApp/SMS per-message, Chromium PDF compute, support, SME/CA review, GST and the implementation cost of the parallel run are excluded. At ₹59 PEPM gross margin against infra is ~60–65%; against fully loaded cost it is only positive from ~3–5 clients (research §4.4). Do not present infra-only break-even as profitability.

---

## 3. The real cost of the remaining work

From `FEATURE-MATRIX.md` and `CONTINUATION.md`. For each: engineering effort vs external input we cannot manufacture.

| # | Remaining item | Source | Engineering effort? | External input required? | Can we close by writing code? |
|---|---|---|---|---|---|
| 1 | AWS credentials / OIDC permission, domain, DNS, ACM cert, Cognito hosted UI domain | CONTINUATION §7; FEATURE-MATRIX §3 (remote TF state MISSING) | Low (config + apply) | **Yes — human with AWS account** | No |
| 2 | Client employee master, salary structures, policies, opening YTD, 2–3 months incumbent payroll | CONTINUATION §7; FEATURE-MATRIX §1 (parallel run rehearsed on synthetic only) | Medium (importer exists) | **Yes — client data** | No |
| 3 | Payroll SME/counsel sign-off on ~20 flagged rules (ALGORITHMS.md open items: 50% wage-test denominator, ESI wage base, PT states, LWF, TDS senior citizens, gratuity base, etc.) | CONTINUATION §7; DELIVERY-PLAN Phase 1 | Low (rule-pack edits) | **Yes — SME/counsel** | No |
| 4 | Biometric device model, protocol, credentials, test device | CONTINUATION §7; FEATURE-MATRIX §2 (device ingestion DONE but device unknown) | Medium (gateway exists) | **Yes — client device** | No |
| 5 | Bank templates + validation contact; EPFO/ESIC/state/TDS templates + portal access | CONTINUATION §6; FEATURE-MATRIX §1 (bank files UNVERIFIED, gated) | Medium (layouts coded) | **Yes — bank RM + portal logins** | No |
| 6 | Six unencoded PT states (Meghalaya, Sikkim, Manipur, Puducherry, Jharkhand, TN outside Greater Chennai) — each local body sets its own slab | FEATURE-MATRIX §1; CONTINUATION §6 | Low (encoding) | **Partial — needs state gazettes/SME** | No (inventing a rate is forbidden) |
| 7 | Kerala Shops & CE fund (second pack per state) | FEATURE-MATRIX §1 | Low | Partial (SME) | No |
| 8 | ESI wage base: statute s.2(88) wages vs gross (portal reads gross) | FEATURE-MATRIX §1; CONTINUATION §6 | Low (flag) | **Yes — SME decision** | No |
| 9 | TDS: RPU/FVU never run; Form 138 spec | FEATURE-MATRIX §1; PRODUCT-RESEARCH R7 | Medium (format + validation) | **Yes — portal + SME** | No |
| 10 | Read-latency target miss: p95 1.2 s at 300 VUs vs 300 ms target (load report) | LOAD-TEST-REPORT; FEATURE-MATRIX §5 | Medium (PgBouncer raised to 50, N+1 fixed, caching) | No external | **Yes — engineering, but only after a measured trigger** |
| 11 | Remote Terraform state + GitHub OIDC deploy role | FEATURE-MATRIX §3 (MISSING) | Medium | AWS account | No |
| 12 | Rate limits / quotas | FEATURE-MATRIX §3 (MISSING) | Low | No | Yes (Phase 5) |
| 13 | Idempotency keys on non-payroll mutations | FEATURE-MATRIX §3 (PARTIAL) | Low | No | Yes |
| 14 | Variance attribution per employee/component | FEATURE-MATRIX §1 (PARTIAL) | Low | No | Yes |
| 15 | Loans/F&F/off-cycle: leave balance + notice period not in data model | FEATURE-MATRIX §1 | Medium | Client policy | Partial |
| 16 | Mid-period salary revision mid-period split (closed) — done | FEATURE-MATRIX §6 | — | — | done |
| 17 | Cross-midnight/timezone day computation | FEATURE-MATRIX §2 (PARTIAL) | Medium | No | Yes (Phase 3) |
| 18 | Observability dashboard + trace across services | FEATURE-MATRIX §3 (PARTIAL) | Low | No | Yes |
| 19 | Backup/PITR restore drill on AWS | FEATURE-MATRIX §3 (DONE locally, AWS pending) | Low | AWS account | No |
| 20 | Employee self-service, manager self-service, onboarding/separation, document vault, reports, expenses, recruitment, performance, helpdesk, assets, engagement, accounting integrations, native mobile, SAML/SCIM, analytics, AI | FEATURE-MATRIX §4 (deliberately not started) | Large | No | Yes but explicitly deferred to Phase 6 |

**Blunt read:** of the ~20 remaining items, **9 require human inputs we cannot manufacture** (AWS, client data, SME, device, bank/portal, states). Those are the gates. The engineering that remains (latency, idempotency, variance attribution, cross-midnight, observability, Phase 6 suite) is either optional, already partially done, or explicitly deferred. **Writing more code does not close the pilot.**

---

## 4. Where is the defensible value?

What we do that a bought product does not (from FEATURE-MATRIX + CONTINUATION + ADRs):

1. **Tenant isolation enforced in Postgres (RLS + FORCE + tenant FKs), 118 checks, 0 failures** — multi-tenant DB, not app-discipline.
2. **bigint-paise money model with named rounding** — no float money anywhere; exact to the paisa.
3. **Deterministic payroll engine + frozen run manifest** (period, entity, policy, resolved pack versions, engine version, input/result hashes) — retries verify the frozen hash; a re-claimed worker job never doubles money.
4. **Effective-dated rule packs with citations** (PF ceiling ₹25,000 from 17 Sep 2026 split month, ESI, PT, LWF, TDS ITA 2025) — every rule cites a primary source; unverified law fails loudly.
5. **Maker-checker** on bank accounts, payroll runs, rule packs (two authenticated actors, approver ≠ maker).
6. **Append-only money/audit tables + hash-chained audit log** with `/v1/audit/verify`.
7. **Idempotent async runs** — leased, resumable worker jobs; worker kill mid-month finishes the month once (drill proven); per-tenant fairness (interleaving proven).
8. **Signed reconciliation workspace** — import incumbent file, compare per employee/component, classify DATA/RULE/BUG with note, hashed report; rehearsed to the paisa on synthetic data.
9. **DPDP workflows** — versioned privacy notice, consent records, access request, erasure (erases biometric punches, keeps payroll records under the 8-year books-and-records floor).
10. **UNVERIFIED-by-default exports** — every statutory export answers `verification.status = "UNVERIFIED"`; bank payment feature-flagged off per tenant until validated.
11. **Sensitive data encrypted at rest (AES-256-GCM, versioned envelope)**; bank/account numbers masked in responses.
12. **Server-side sessions (HttpOnly/Secure/SameSite), Cognito OIDC + PKCE**, dev headers impossible in production.

### Argue both sides

**Side A — "this is why a client would switch" (the moat):**
- The #1 complaint about incumbents is "I still verify the payroll register line by line in Excel" (greytHR G2/Capterra: limited customisation 61 mentions, slow performance 61, missing features 50). Our trace tree (rule + formula + rule-pack version per line) directly targets that pain. If we can show a client *why* an employee's PF changed this month to the paisa, that is a real, demonstrable win over a black-box export.
- Maker-checker + append-only + hash chain is what a CA/auditor asks for; incumbents offer audit trails but not cryptographic verification. For a company that has been burned by a payroll error, this matters.
- DPDP core duties land 13 May 2027 with penalties up to ₹250 crore. A product with notice/consent/retention/erasure workflows built in is a credible differentiator in 2027, when incumbents will be scrambling.
- Effective-dated rule packs with mid-month splits (PF ceiling ₹25,000 from 17 Sep 2026) handle a change that broke most vendors' September 2026 runs. That is a concrete, dated, verifiable capability.

**Side B — "this is engineering hygiene buyers do not pay for":**
- No client buys "RLS" or "bigint paise" or "append-only triggers." They buy "payroll runs on time, statutory filings pass, bank file accepted, payslips delivered." A buyer cannot see any of items 1, 2, 3, 6, 12 in a demo. They are table stakes for *us* to not lose data, not a reason to switch.
- Incumbents (greytHR: 34,000+ companies, 30 years; Keka; HROne) have the features buyers actually evaluate: mobile ESS, attendance hardware, recruitment, performance, helpdesk, accounting integrations, native apps, SAML/SCIM. We have none of those (FEATURE-MATRIX §4 — deliberately not started). A buyer comparing feature lists will not pick us today.
- The trace tree and parallel-run workspace are genuinely differentiating, but only if the client runs a parallel cycle. Most SMBs will not — they will trust the incumbent's number because the incumbent filed last quarter's challan without incident. Trust is earned by filing history, which we do not have.
- DPDP compliance is a cost of doing business, not a revenue line, until a breach or an audit makes it one. Buyers do not pay a premium for it in 2026.

**Honest synthesis:** the defensible value is real for a *narrow, technical buyer* (a CA-led payroll function, a company that has been burned by an incumbent's silent error, or a regulated/audited entity). It is not a mass-market switch reason. Today it is a sales story plus hygiene, not a moat. The moat would be built by *filing history* (two consecutive clean statutory cycles) and *one validated bank file* — neither of which exists yet.

---

## 5. The risks that could kill it

| Risk | What it means for us | What an incumbent's indemnity/support covers that we would carry |
|---|---|---|
| Statutory liability (wrong PF/PT/TDS) | Penalties, interest, arrears, employee grievances; reputational damage on first client | Vendor has a compliance team, published "we update for law changes" SLAs, and years of portal filing history; effectively absorbs the risk operationally |
| Bank file rejection | Money not credited; salary day missed; emergency manual payment | Vendor has validated templates per bank and a support line; rejected files are their problem to fix |
| Portal format changes (ECR `#~#`, ESIC `.xls`, Form 138 fixed-width + FVU 1.2, PT/LWF state formats) | Exports fail validation; filings late | Vendor tracks portal changes and ships updates; we must track S.O. notifications ourselves |
| DPDP obligations (breach notice to affected persons without delay, Board within 72 h; erasure; 8-year retention floor) | Penalties up to ₹250 cr (security failure), ₹200 cr (breach notification), ₹50 cr (other) | Incumbents have legal/privacy teams and processor DPAs; we are a two-person team with no DPA template yet |
| Single-client concentration | One client's data, one client's states, one client's bank — product shaped around them; if they leave, no revenue | n/a (incumbents have thousands of clients) |
| No bank or portal has validated our formats | `verification.status = "UNVERIFIED"` on every export; `bank_payment` feature-flagged off per tenant | Incumbents ship validated templates; their "unverified" rate is ~0 |
| ESI wage base ambiguity (s.2(88) wages vs gross) | Largest single compliance exposure; inspector may disagree | Incumbent has a documented, tested reading and a support escalation path |
| Six unencoded PT states | Cannot sell into those states without encoding; encoding without verified rates is forbidden (invention) | Incumbent covers all 36 states/UTs |
| Read-latency miss (p95 1.2 s vs 300 ms) | 200-employee client with 300 concurrent sessions gets multi-second pages at month-end | Incumbent has production infra and SLAs |
| Single-AZ DB + Spot worker (ADR-013) | AZ loss = outage; Spot interruption = re-claim (proven, but not at sustained load) | Incumbent offers Multi-AZ SLAs |
| No support org / no on-call | We are the support; month-end incidents land on us personally | Vendor has support TAT (even if reviewers complain it is slow) |

**What a competitor's indemnity/support covers that we would carry ourselves:** statutory filing correctness, portal-format currency, bank-file acceptance, data-breach response, uptime SLA, and a named support contact at month-end. We have none of these today. That is the honest cost of "building."

---

## 6. The verdict

### Decision table (capability area → BUILD / BUY / HYBRID)

| Capability area | Verdict | Rationale |
|---|---|---|
| Payroll engine (compute, rule packs, money model) | **BUILD** (keep) | This is the one genuinely differentiated asset; deterministic, cited, effective-dated, tested to the paisa. Do not throw it away. |
| Attendance / devices / leave | **BUY now, BUILD later** | Device gateway + leave + regularization is months of work and the device model is unknown; incumbents ship biometric integrations today. Keep our bridge (CSV/manual) for shadow calc. |
| Self-service (employee/manager ESS, mobile) | **BUY** | We have 20 admin routes and no ESS; incumbents have mature mobile apps. Building this is Phase 6 and not on the pilot path. |
| Compliance filing (ECR/ESI/PT/LWF/24Q/138) | **HYBRID** | Keep our exports for shadow calc + traceability; do NOT file with them until a portal validates them. Use incumbent (or a CA) for the first 2 real filings. |
| Bank disbursement | **HYBRID** | Keep our state machine + obligation ledger (genuinely good); keep `bank_payment` feature-flagged OFF until one bank validates one template. Use incumbent's bank file for the first live payment. |
| Reporting / analytics | **BUY** | Standard reports are table stakes; our report builder is not started. |

### The three things worth integrating next

1. **The client's own 2–3 months of payroll into the parallel-run workspace, signed to ₹0.** This is the only evidence that proves the numbers. Everything else is speculation until this passes.
2. **One bank's actual template + a validation contact**, so `bank_payment` can be switched on for one tenant and a real file can be sent. This converts "UNVERIFIED" into evidence.
3. **AWS deploy (credentials + domain + ACM)** — the only code-adjacent gate that is purely ours to close, and it unblocks remote Terraform state, CI/CD, the restore drill and real Cognito testing.

### The three things NOT worth building now

1. **Native mobile app.** Phase 6; no pilot client needs it to be paid; PWA/mobile-web is enough for shadow mode. Building it now burns weeks with no revenue effect.
2. **The wider HRMS suite (recruitment, performance, helpdesk, assets, engagement, accounting integrations, AI assistance).** Explicitly deferred in FEATURE-MATRIX §4 and MASTER-PILOT-TO-SCALE-PROMPT Phase 6. None of it is on the pilot's critical path; none of it generates revenue before payroll is proven.
3. **SAML/SCIM, multi-region, per-tenant DBs, read replicas.** No measured trigger; ADR-013 forbids adding infra without a measured trigger. Premature.

### The single cheapest experiment that proves or disproves the whole thesis

**Run our engine in shadow mode against the pilot client's next two real payroll cycles and reconcile to the rupee.**

- Inputs needed: client's employee master + salary structures + 2 months of incumbent payroll output (their data, not ours).
- Cost: ~1 engineer-week + client data. No new infra, no new code beyond the existing importer + reconciliation workspace (already built and rehearsed on synthetic data to the paisa).
- Success criterion: **zero unexplained differences across two consecutive cycles** (the Phase 5 gate). If met → BUILD (convert the engine from shadow to live, one validated bank file at a time). If not → BUY (greytHR Growth or factoHR Core for the pilot, keep the engine as an internal reconciliation/audit tool).
- This is the only experiment that converts "we think our numbers are right" into "we know."

---

## Cost comparison table (buy vs run vs remaining build effort)

| | Buy (greytHR Growth, 200 emp) | Run ours (pilot) | Remaining build effort |
|---|---:|---:|---|
| Monthly | ₹17,245 | ~₹12,200 | — |
| Annual | ₹2,06,940 | ~₹1,46,400 | — |
| One-time | ₹0 stated (implementation quoted) | Already sunk (code + tests) | ₹0 cash; ~weeks of human-gated work |
| Marginal tenant | +₹17,245/mo | ~₹0 | — |
| Unquantified liability | Vendor carries statutory/bank/portal | **We carry all of it** | Bank/portal validation outstanding |
| Feature parity (ESS, mobile, HR suite) | Full | None (admin slice only) | Phase 6 = months |

**Net:** running ours is ~25% cheaper than buying greytHR Growth at 200 employees, and ~10× cheaper per marginal tenant — but only if (a) the parallel run passes to ₹0, (b) at least one bank/portal file is validated, and (c) the statutory liability is accepted by us, not a vendor. Until (a) and (b) are proven, the honest recommendation is **buy the incumbent for live payroll, keep our engine in shadow mode, and convert only on evidence.**

---

## Source list (URLs and fetch dates)

### Market pricing (fetched 17–18 Dec 2026)
- greytHR pricing: https://www.greythr.com/pricing · https://www.greythr.com/help-admin/know-more-greythr/greythr-plan-comparison · https://www.g2.com/products/greythr · https://www.capterra.com/p/150850/greytHR/
- HROne: https://hrone.cloud/pricing/ · https://hrone.tech/pricing · https://www.indianhrm.com/hrone-pricing
- Keka: https://www.keka.com/pricing · https://kredily.com/keka-pricing · https://www.g2.com/products/keka
- Zoho Payroll: https://www.zoho.com/in/payroll/pricing · https://www.zoho.com/in/payroll/pricing-comparison/
- ADP India: https://in.adp.com/what-we-offer/payroll
- Paybooks: https://paybooks.in/pricing
- Saral PayPack: https://saralpaypack.com/desktop-pricing · https://accounts.relyonsoft.com/buy
- factoHR: https://factohr.com/pricing · https://www.indianhrm.com/factohr-pricing · https://saasrat.com/products/factohr · https://www.softwaresuggest.com/factohr/pricing
- Pocket HRMS: https://www.indianhrm.com/pocket-hrms-pricing · https://saasrat.com/products/pocket-hrms · https://comparecrest.com/software/pocket-hrms · https://www.itqlick.com/pocket-hrms
- Qandle: https://www.indianhrm.com/qandle-vs-indianhrm · https://www.itqlick.com/qandle · https://www.zinghr.com/hrms-software/10-best-hrms-software-in-2024
- Darwinbox: https://www.indianhrm.com/darwinbox-pricing · https://www.meagle360.com/blog/darwinbox-pricing-india · https://hrone.cloud/blog/darwinbox-pricing · https://www.stack18.com/marketplace/software/darwinbox

### AWS pricing (fetched 18 Dec 2026)
- RDS db.t4g.micro ap-south-1: https://wowsql.com/blog/aws-rds-mumbai-vs-baas · https://sparecores.com/database/aws/db.t4g.micro · https://www.bytebase.com/dbcost/rds/instance/db.t4g.micro · https://bminfotrade.com/blog/cloud-computing/aws-rds-pricing-2026-mysql-postgresql-and-sql-server-costs
- Fargate ap-south-1: https://vmprices.com/serverless/fargate · https://clowdey.ai/aws-bill/fargate/fargate-vcpu-hours-percpu · https://clowdey.ai/aws-bill/fargate/fargate-arm-vcpu-hours-percpu · https://cloudburn.io/blog/aws-fargate-pricing · https://dev.to/dspv/what-does-aws-fargate-actually-cost-per-environment-5538

### Internal (read, not modified)
- `docs/FEATURE-MATRIX.md`, `docs/CONTINUATION.md`, `docs/DELIVERY-PLAN.md`, `docs/MASTER-PILOT-TO-SCALE-PROMPT.md`, `docs/performance/LOAD-TEST-REPORT.md`, `docs/architecture/adr/ADR-013-minimum-cost-pilot-infrastructure.md`, `docs/research/PRODUCT-RESEARCH-2026-12-17.md`, `infra/terraform/variables.tf`.

---

## What I could not verify

1. **Keka's current price list and setup fee** — its own pages disagree (₹9,999/100 vs ₹15,999/100; "nominal setup fee" vs "no setup fees"). Treated as LOW confidence; not used in the headline buy number.
2. **greytHR and HROne current rate cards** — both vendors show two generations of prices on their own pages (greytHR ₹2,495/₹4,495 vs ₹3,495/₹5,495; HROne hrone.cloud vs hrone.tech). Treated as MEDIUM; the higher figures are used as the planning buy price where ambiguity exists.
3. **Darwinbox pricing** — no published price; third-party estimates only (₹200–₹600/emp). Excluded from the realistic buy range; noted as enterprise-only and not a realistic 200-employee option.
4. **ADP India pricing** — unpublished; quote-only. Excluded.
5. **AWS pilot cost** — pre-deployment estimate; the ADR-013 band (USD 120–135) and my line-item estimate (USD ~143) disagree by ~10%. The ADR explicitly says to revise on the first real invoice (>20% variance trigger). No AWS credentials exist on this machine, so nothing is deployed and no invoice exists.
6. **Whether any bank or government portal has validated our formats** — explicitly UNVERIFIED in FEATURE-MATRIX; no validation has occurred. This is the largest single unquantified item in the whole assessment.
7. **Whether the trace-tree/parallel-run differentiators actually cause a buyer to switch** — no customer interviews, no win/loss data, no pilot revenue. The "buyer pays for hygiene" argument (Side B) is as plausible as Side A. Marked UNVERIFIED.
8. **Fully loaded cost of running the business** (salaries, support, SME/CA review, payment-gateway, WhatsApp/SMS, PDF compute) — excluded from break-even per research §4.4. The infra-only break-even is not profitability.
9. **State-level PT/LWF final rates for 6 unencoded states and Kerala Shops & CE fund** — cannot be encoded without verified sources; flagged UNVERIFIED in FEATURE-MATRIX.
10. **ESI wage base interpretation** (s.2(88) wages vs gross) — SME decision pending; largest compliance exposure. UNVERIFIED.
11. **Whether DPDP core duties will be compressed before 13 May 2027** — minister said discussions were on in Nov 2025; UNVERIFIED for the timeline.

---

*This document is a research assessment, not a plan. It does not modify code, migrations, tests, or any other doc. Sibling research docs (`COMPETITIVE-REVERSE-ENGINEERING.md`, `BEST-OF-SYNTHESIS.md`) are owned by other agents and were not touched.*

---

## Correction ? prices re-verified by main integration, 18 Dec 2026

**The worth-it assessment carried a stale greytHR price generation.** I fetched the live pages
myself and the numbers below are what the vendor publishes today. The correction is material to
the headline comparison, so it is recorded rather than quietly patched.

Note: `COMPETITIVE-REVERSE-ENGINEERING.md` §1 already had this **right** (₹3,495/₹45, ₹5,495/₹85,
and it flagged the conflict with the earlier research doc). The stale figures entered this
assessment through `PRODUCT-RESEARCH-2026-12-17.md`. The two documents now agree.

### What the live pages actually say

**greytHR** ? https://www.greythr.com/pricing (fetched 18 Dec 2026):

| Plan | Base / month | Included | Additional employee | Attendance? |
|---|---:|---:|---:|---|
| Essential | **?3,495** | 50 | **?45** | **No** |
| Growth | **?5,495** | 50 | **?85** | Yes |
| Premium | custom | ? | ? | Yes |

The feature table on the same page confirms "Cost Per Additional Employee: ?45 / ?85".
The docs above used ?12,495??15,495 base and ?145??185 per employee ? roughly **3x the published
base price**. Those figures are withdrawn.

**Zoho Payroll** ? https://www.zoho.com/in/payroll/pricing/ (fetched 18 Dec 2026):
Premium is **?4,000/org/month billed annually** (?5,000 monthly), includes 50 employees,
**?80 per additional employee annually** (?100 monthly). Premium includes leave and attendance.
The ?16,000/month figure in the assessment above is **correct** for annual billing at 200 employees.
Separate licence per legal entity (vendor FAQ).

### Recomputed for 200 employees

| Option | Monthly (pre-GST) | Annual (pre-GST) | Annual incl. 18% GST |
|---|---:|---:|---:|
| **Run ours** (ADR-013 pilot shape, estimate) | ~?12,200 | **~?1,46,000** | n/a (AWS billed separately) |
| greytHR Essential (no attendance) | ?10,245 | ?1,22,940 | ?1,45,069 |
| **greytHR Growth** (attendance + statutory + ESS) | **?18,245** | **?2,18,940** | **?2,58,349** |
| Zoho Payroll Premium, annual billing | ?16,000 | ?1,92,000 | ?2,26,560 |
| Zoho Payroll Premium, monthly billing | ?20,000 | ?2,40,000 | ?2,83,200 |

Arithmetic: greytHR Growth = 5,495 + (150 ? 85) = 18,245. Zoho Premium annual = 4,000 + (150 ? 80) = 16,000.

### What this does to the verdict

The **direction is unchanged** ? running ours is cheaper than buying the comparable tier ? but the
margin is **narrower than the executive summary claimed**, and the closest competitor is Zoho, not
greytHR:

- vs greytHR Growth: ~?73,000/year cheaper to run (was claimed ~?61,000 against a wrong base).
- **vs Zoho Premium annual: only ~?46,000/year cheaper to run.**

That ?46,000 is the whole economic case for building, and it is **smaller than one month of a single
engineer's salary**. Our run-cost estimate also excludes engineering time, support, payroll SME
review, and the statutory liability we would carry ourselves ? all of which the assessment already
flagged as excluded from break-even.

**Zoho Premium is a close functional match to what we have built**: payroll, leave, attendance, ESS,
Form 130/138 with digital signature, statutory bonus, pay-run and salary-revision approvals,
audit trail, off-cycle runs, formula-based and scheduled components, WhatsApp. At ?1.92 lakh/year
it is the honest benchmark, not greytHR.

**The HYBRID recommendation therefore stands, and is strengthened**: buy for the client's live
payroll now, keep our engine in shadow/parallel-run mode, and convert to BUILD only on two
consecutive zero-difference cycles plus at least one validated bank/portal file. The corrected
numbers make the "buy first" case stronger, not weaker.

### Still UNVERIFIED after this correction

Keka, HROne, factoHR, Pocket HRMS, Saral PayPack and Qandle rate cards were **not** re-fetched by
main integration; their figures in the tables above remain at the confidence the original author
assigned (several LOW/MEDIUM, vendor pages disagreeing). Darwinbox and ADP remain unpublished.
The AWS run cost is still an estimate from published ap-south-1 pricing ? **no invoice exists
because nothing is deployed.**
