# Algorithms & statutory rules

**Last checked against the sources named below on 17 December 2026.** Each table cites the source it
was checked against (Gazette notifications, EPFO/ESIC/MoLE documents, state PT schedules). The
working notes from that research were **not committed to this repository**, so the citations in this
file are the record: a reader can follow each one, but cannot re-derive our assessment from a
committed worksheet. This file is the audit trail: what the rule is, where it came from, how
confident we are, and what still needs a payroll SME or tax counsel.

**What the Confidence column means.** It is our own assessment, not an independent verification:
**HIGH** = a primary source was read for that row and the figure is encoded; **MEDIUM-HIGH** or
**MEDIUM** = the source is secondary, or a primary source was not read, or a detail is still
disputed (the note says which); **NOT ENCODED** = the rule is not computed by the engine at all, even
if the statute is stated correctly. No label has been reviewed by an external SME. The open items
marked 🔴 are exactly where the label is weakest.

> **Rule of the codebase:** law is DATA (`packages/payroll-engine/src/rules.ts`), never code.
> A change in the law is a new versioned pack with an effective date — never an edit.

---

## 1. The wage base — Code on Wages s.2(y) / Code on Social Security s.2(88)

**In force since 21 November 2025** (S.O. 5322(E) / S.O. 5319(E)). This replaced "basic wages"
under the EPF Act and the ESI Act's own definition.

```
wages = all remuneration
        − excluded items (clauses (a)–(k))
        + add-back, where:
              add-back = max(0, excluded(a)–(i) − 50% × all remuneration)
```

**Excluded items (a)–(i):** statutory bonus not forming part of contractual remuneration · value of
house-accommodation / light / water / medical attendance / amenity · employer's PF/pension
contribution · conveyance allowance or travelling concession · special-expense reimbursement ·
**HRA (clause (f))** · award/settlement/court remuneration · **overtime (clause (h))** · commission.

**(j) gratuity and (k) retrenchment compensation** are excluded from wages and sit **outside the
50% test pool**.

**What is NOT excluded therefore IS wages** — notably **special allowance**. This is the single
biggest change from the old "basic + DA" shorthand.

### Verified against MoLE's own illustration (FAQ compilation, 25 Oct 2026)

| | ₹/month |
|---|---|
| Total remuneration | 60,000 |
| Basic + DA (wages) | 20,000 |
| Allowances (a)–(i) | 40,000 |
| 50% limit | 30,000 |
| **Add-back** | **10,000** |
| **Wages for compliance** | **30,000** |

Encoded as a golden test (`engine.test.ts` → "reproduces MoLE's Nov-2026 illustration").

### Engine rules derived from this

| Rule | Implementation |
|---|---|
| The test runs **monthly** (MoLE FAQ 24) | One wage computation per payroll period |
| Overtime is excluded from wages **but counts in the 50% numerator** (FAQ 1a/8) | OT is an `EXCLUDED` character; the OT rate is computed on wages **excluding** OT, then the final base is recomputed **including** OT |
| Second proviso: conveyance, HRA, award/settlement and OT **are** included for equal-pay and payment-of-wages purposes | `paymentWagesPaise` is computed separately from `statutoryWagesPaise` |
| Variable pay, ESOP, incentives and reimbursements are **not wages at all** (MoLE FAQs) | `OUTSIDE` class — excluded from both pool and denominator |
| Pre-Code periods must recompute under the old definition | A legacy WAGES pack (`addBackEnabled: false`, special allowance excluded) is effective-dated to 20 Nov 2025 |

### 🔴 Open items for the SME / counsel

1. **Denominator of the 50% test** — MoLE's Dec-2025 illustration (₹76,000 with ₹16,000 gratuity)
   is arithmetically inconsistent; the Nov-2026 one is not. We default to *gratuity/retrenchment
   outside both sides* (`denominatorIncludesDenominatorOnly: false`) and made it a pack flag.
2. **Performance/contractual bonus, joining/retention bonuses** — the statute would include them
   (not an enumerated exclusion); MoLE FAQs say they are "not wages". Contradictory. Encoded as
   `VARIABLE_PAY` → `OUTSIDE`; confirm before go-live.
3. **ESIC portal vs the Code** — esic.gov.in/wages still describes the repealed ESI Act base
   (HRA, OT, conveyance included). MoLE says s.2(88) governs. The ESI pack therefore carries
   `base: 'STATUTORY_WAGES' | 'GROSS_EARNINGS'` — a data switch, because this is the largest
   compliance exposure in the whole system.
4. **s.18(3) deduction cap vs TDS** — the Code caps total deductions at 50% of wages "subject to
   any other law". TDS is under another law, so we apply the cap to **non-statutory** deductions
   only and emit `DEDUCTION_CAP_EXCEEDED` + a carry-forward line rather than silently reducing pay.

---

## 2. EPF / EPS / EDLI

| Item | Value | Effective | Source | Confidence |
|---|---|---|---|---|
| Wage ceiling | **₹25,000/month** (was ₹15,000) | **17 Sep 2026** | S.O. 5109(E); EPFO FAQ | HIGH |
| Employee / employer rate | 12% / 12% | EPF Scheme 2026 para 18 | EPFO FAQ Q13 | HIGH |
| EPS | 8.33% on wages **capped at ₹25,000** → max **₹2,083** (no longer ₹1,250) | 17 Sep 2026 | EPFO FAQ Q13 | HIGH |
| Above-ceiling employees | **No EPS** — full employer 12% to EPF | 17 Sep 2026 | EPFO FAQ Q13 (₹35,000 row) | HIGH |
| EDLI | 0.5% on wages capped at ceiling → max ₹125 | 17 Sep 2026 | EPFO FAQ Q13/Q43 | HIGH |
| EPF admin | 0.5%, **min ₹500/month** with contributing members, ₹75 without | current | EPFO FAQ Q13 | HIGH |
| EDLI admin charges | **Nil** (waived w.e.f. 1 Apr 2017) | 2017 | EDLI Manual | HIGH |
| Rounding | Nearest rupee; 50 paise or more rounds up | EPF Scheme 2026 para 18(5) | scheme text | MEDIUM-HIGH |
| Ceiling test base | **s.2(88) wages**, not gross/CTC | 21 Nov 2025 | EPFO FAQ Q24–Q27 | HIGH |

### 🔴 The September 2026 split month — why the engine segments rule-packs

September 2026 must be computed as **1–16 Sep at the ₹15,000 ceiling** and **17–30 Sep at ₹25,000**,
each segment's contributions rounded separately, in a **single ECR** due 15 Oct 2026 (EPFO FAQ Q7–Q9).

The engine therefore resolves rule-packs **per segment** (`resolveRulePackSegments`) and allocates
wages across segments by **payable days from the day-level attendance sheet**. Without day-level rows
it falls back to proportional apportionment and raises `SEGMENT_APPORTIONED`.

Golden test: `engine.test.ts` → "C: September 2026 split month".

### Other EPF rules encoded

- EPS eligibility is an **employee flag** (`epsEligible`), decided by wages at joining / at
  implementation of a ceiling change — not by current wages.
- Employees with wages ₹15,001–₹25,000 who were excluded must be **enrolled in EPF + EPS + EDLI
  from 17 Sep 2026**; existing EPF members in that band must be **enrolled in EPS**. This is an
  onboarding action, not a payroll computation — flagged in the Core HR backlog.
- Voluntary above-ceiling contribution (EPF Scheme 2026 para 19) is modelled as `vpfRate`.

---

## 3. ESI

| Item | Value | Confidence |
|---|---|---|
| Rates | Employee 0.75%, employer 3.25% | HIGH |
| Wage limit | ₹21,000/month (₹25,000 for persons with disability) — **not revised** | HIGH |
| Rounding | Each share rounded **up** to the next higher rupee | MEDIUM-HIGH (reconcile vs portal challan) |
| Contribution periods | 1 Apr–30 Sep, 1 Oct–31 Mar | HIGH |
| Crossing the limit mid-period | Contribution continues **to the end of the period** on actual wages | HIGH (S.O. 2351(E)) |
| Employee share nil | Where average daily wage ≤ ₹176 | MEDIUM-HIGH |

Coverage is tested at the start of the contribution period or on joining — so `esi.applicable` is an
**upstream flag**, not something the engine re-derives from one month's wages.

---

## 4. Professional tax (per state, per local body)

PT follows the **work location**, not the registered office. Each state is its own effective-dated
pack in `packages/payroll-engine/src/state-rules.ts`. The research notes this section was written
from (`STATE-RULES-RESEARCH-2026-12-17.md`) were **not committed to this repository**; the per-state
citations in the table below are what remains of that work.

**36 states/UTs:** 20 levy PT on salaries, 2 do not collect (Chhattisgarh ? exemption since
1 Apr 2011; Odisha ? repealed w.e.f. 1 Apr 2026), 14 never levied. The 20/2/14 split comes from the
uncommitted research notes and cannot be re-derived here; what the code does contain is 32 PT packs
over 31 distinct state codes (counted from `STATE_PT_PACKS` on 21 Dec 2026 - the extra pack is West
Bengal's old and new schedule).

### Encoded packs (HIGH confidence)

| State | Slabs | Collection | Notes |
|---|---|---|---|
| **Andhra Pradesh** | nil ? ?15,000; ?150 to ?20,000; ?200 above | Monthly | AP Act 12 of 2013 (deemed in force 6 Feb 2013) |
| **Assam** | nil ? ?15,000; ?180 to ?24,999; **?208 from ?25,000** | Monthly | Notification eCF 169350/124 of 1 Apr 2025 removed the old ?150 slab; department PDF is stale |
| **Bihar** | Annual income: nil ? ?3L; ?1,000; ?2,000; ?2,500 above ?10L | **September salary only** (Rule 5(1)) | Nil band by S.O. 28 of 2 Feb 2016; non-September liability (Rule 5(4)?(6)) not modelled |
| **Gujarat** | nil **? ?12,000**; ?200 above | Monthly | Exactly ?12,000 is nil; the 4-slab table is wrong |
| **Karnataka** | nil < ?25,000; ?200; **?300 in February** | Monthly | Act 33 of 2025, in force 1 Apr 2025; first Feb = Feb 2026; 60+ exempt |
| **Kerala** | Half-yearly: nil ? ?11,999; ?320 / ?450 / ?600 / ?750 / ?1,000 / ?1,250 | **Aug & Feb** | G.O.(Rt) 1149/2024/LSGD w.e.f. 1 Oct 2024; rates state-wide, collected by local body |
| **Madhya Pradesh** | Annual: nil ? ?2.25L; ?125?12; ?166?11 + ?174 (Mar); ?208?11 + ?212 (Mar) | Monthly | MP Act 20 of 2018, deemed in force 1 Apr 2018 |
| **Maharashtra** | Men: nil ? ?7,500; ?175 to ?10,000; ?200 (?300 Feb, top slab). Women: nil ? ?25,000; ?200 (?300 Feb) | Monthly | Due dates moved: monthly by 15th, annual by 15 Mar (Feb 2026 amendment) |
| **Mizoram** | Monthly: nil ? ?5,000; ?75 / ?120 / ?150 / ?180 / ?195 / ?208 | Monthly | Notification 11 Jul 2024 (return period 2024-25) |
| **Nagaland** | Monthly: nil < ?4,000; ?35 / ?75 / ?110 / ?180 / ?208 | Monthly (see notes) | Boundary rupees put in the **higher** band (statute leaves them uncovered) |
| **Punjab** | **Flat ?200/month** (State Development Tax) | Monthly | Not slab-based; ?20,833 threshold in vendor tables is an inference; ?2,200/yr lump sum not modelled |
| **Tamil Nadu (GCC)** | Half-yearly: nil ? ?21,000; ?180; ?425; ?930; ?1,025; ?1,250 | Deduct Aug & Jan; remit by 15 Sep / 15 Feb | GCC only; deduction month is employer practice, the remittance deadline is statutory |
| **Telangana** | nil ? ?15,000; ?150 to ?20,000; ?200 above | Monthly | APPT Schedule, tgct.gov.in |
| **Tripura** | nil ? ?7,500; ?150 to ?15,000; ?208 above | Monthly | Notification 25 Jul 2018 + corrigendum 30 Oct 2018 |
| **West Bengal** | **From 1 Oct 2026:** nil ? ?20,000; ?100; ?140; ?170; ?208 above ?1L. Before: ?110 / ?130 / ?150 / ?200 above ?40,000 | Monthly | Final notification 1607-F.T. of 16 Sep 2026; old pack kept for history |

**No PT (encoded as zero packs):** Chhattisgarh, Odisha (from 1 Apr 2026), and the 14 never-levying
states/UTs ? AN, AR, CH, DH, DL, GA, HR, HP, JK, LA, LD, RJ, UT, UP.

### Not encoded ? payroll fails loudly (do not guess)

| State | Why |
|---|---|
| Jharkhand | Annual slabs verified, but the monthly-instalment mechanics are secondary-source only |
| Manipur | s.11 (31 March single instalment) vs portal FAQ (30 September) conflict; Ninth Amendment 2020 not read |
| Meghalaya | Rates are notification-set since 2022 and no current notification could be located |
| Puducherry | Schedule sets municipal **maxima** only; each council fixes its own scale |
| Sikkim | Gazette prints ?50 for ?30,001??40,001 where every vendor says ?150; "notified classes" proviso unresolved |
| Tamil Nadu outside GCC | Every corporation / municipality / panchayat sets its own slab |

### Other open flags

- **Nagaland cycle** ? annual registration notice vs monthly deduction practice (MEDIUM).
- **West Bengal** ? final 1607-F.T. PDF could not be downloaded; slabs confirmed from the official draft 1407-F.T. and two government reproductions. Read the gazette before go-live.
- **Tripura** ? an alleged Feb-2025 amendment was not found on the department site.
- **Madhya Pradesh** ? s.6 exemption amendment dated 31 Mar 2026 not read.
- **Punjab** ? department clarification on thresholds dated 13 Dec 2024 not read.
- **Due dates** for AS, GJ, JH, MN, MZ, NL, PY, SK, TR, TG/AP are secondary-source (MEDIUM).

---

## 5. Labour Welfare Fund

LWF is charged in **16 states/UTs**; 18 have no Act, and **UP and Uttarakhand** have an Act with no
charging section (so no payroll deduction). All 36 states/UTs resolve to a pack: `STATE_LWF_PACKS`
holds 39 packs over 36 distinct codes (counted 21 Dec 2026) - 18 no-fund packs plus 21 named packs,
where Haryana, Madhya Pradesh and West Bengal each have an old and a new effective-dated version.
The 16-charging-state figure itself is from the uncommitted research notes, not from the code.

| State | Employee | Employer | Charge months | Notes |
|---|---|---|---|---|
| Andhra Pradesh | ?30/yr | ?70/yr | Dec | Coverage threshold unresolved (1+ vs 20+) |
| Chandigarh | ?5/mo | ?20/mo | Monthly | Half-yearly remittance (15 Oct / 15 Apr); MED-HIGH secondary source |
| Chhattisgarh | ?15/half-yr | ?45/half-yr, **min ?1,500/establishment** | Jun, Dec | Supervisor > ?1,600 excluded |
| **Delhi** | **?0.75** | **?2.25** | Jun, Dec | Per six months, not per month; supervisor > ?2,500 |
| Goa | ?60/half-yr | ?180/half-yr | Jun, Dec | Act (?120/?360 per year); Board web page shows less; deduction month assumed |
| Gujarat | ?6/half-yr | ?12/half-yr | Jun, Dec | Supervisor > ?3,500; notification raising ?3??6 not traced |
| **Haryana** | **0.2% of gross, cap ?35/mo** | **2? employee, cap ?70** | Monthly | 2026 notification (2025 pack: caps ?34/?68); no supervisory exclusion |
| Karnataka | ?50/yr | ?100/yr | Dec | Coverage 10+ from 7 Jan 2026; due-date conflict flagged |
| Madhya Pradesh | ?10/half-yr | **?50/half-yr, min ?2,500/establishment** | Jun, Dec | New pack from 30 Jan 2026 (was ?30, ?1,500); supervisor > ?1,600 |
| Maharashtra | ?25/half-yr | ?75/half-yr | Jun, Dec | Supervisor > ?3,500; apprentices excluded |
| Odisha | ?20/yr | ?40/yr | Dec (see notes) | Rules require two half-yearly payments but no per-instalment amount exists ? timing flagged |
| Punjab | ?5/mo | ?20/mo | Monthly | Pending Bill 2025 (?10/?40) not confirmed gazetted ? keep ?5/?20 |
| Tamil Nadu | ?20/yr | ?40/yr | **Dec only** | Supervisor threshold **?15,000** (not ?3,500); Form A by 31 Jan |
| Telangana | ?2/yr | ?5/yr | Dec | Supervisor > ?1,600 |
| West Bengal | ?3/half-yr | **?30/half-yr** | Jun, Dec | Employer share raised from ?15 w.e.f. 1 Jan 2024; supervisor > ?1,600 |
| **Kerala ? NOT ENCODED** | ? | ? | ? | Two funds; deduction month for the LWF Act share ("other than June/December wages") unverified |

The **employer minimum per establishment** (CG ?1,500; MP ?2,500) is stored in the pack but is
establishment-level: the payroll-run aggregator must top up the employer total, not the per-employee
engine.

---

## 6. Income tax / TDS — Income-tax Act, 2025

The 2025 Act replaced the 1961 Act for income from **1 April 2026**. Slabs, standard deduction and
rebate amounts are **unchanged** from FY 2025-26 (Budget 2026 made no changes).

| Item | New regime (s.202, default) | Old regime |
|---|---|---|
| Slabs | 0–4L nil · 4–8L 5% · 8–12L 10% · 12–16L 15% · 16–20L 20% · 20–24L 25% · >24L 30% | 0–2.5L nil · 2.5–5L 5% · 5–10L 20% · >10L 30% |
| Standard deduction | ₹75,000 | ₹50,000 |
| Rebate (s.156) | Income ≤ ₹12,00,000 → full rebate (cap ₹60,000) + **marginal relief** | Income ≤ ₹5,00,000 → cap ₹12,500 |
| Surcharge | 10/15/25/**25% cap** | 10/15/25/**37%** |
| Cess | 4% | 4% |
| **Professional tax** | **NOT deductible** (s.202(2)(a)(iv) blocks s.19(1) Table Sl.1) | Deductible |
| Employer NPS (s.124) | **14%** of salary | 10% (private) |
| HRA (s.11 + Sch. III Sl.11, Rule 279) | **Blocked** | Least-of rule |
| LTA (Sch. III Sl.8) | **Blocked** | Available |
| Medical reimbursement | **Nil — withdrawn from FY 2018-19** | Nil |
| Children education / hostel (Rule 280(2)) | Blocked | ₹3,000 / ₹9,000 per child per month, max 2 |
| Disabled-employee transport (Sl.10) | **Survives** | ₹15,000 + DA (metro) / ₹8,000 + DA |
| Rounding (s.516) | Annual amount to nearest **₹10** | same |

**HRA metro cities (Rule 279, from 1 Apr 2026):** Mumbai, Kolkata, Delhi, Chennai, **Hyderabad, Pune,
Ahmedabad, Bengaluru** (was 4 cities).

**Marginal relief formula (verified):** `tax_before_cess = min(slab_tax, income − ₹12,00,000)` for
income above the threshold; relief runs out around ₹12,70,588.

### Engine decisions

- **Monthly instalment is rounded to the rupee**, not ₹10 — s.516 applies to the annual amount
  payable; the monthly deduction is a withholding instalment.
- TDS uses the **annual projection method** with a YTD ledger. There is no statutory formula; this is
  documented as house policy (s.392(5)(c) permits adjustment).
- Arrears relief (s.157(1), Form 39) is **employee-furnished** — the employer applies the relief
  figure, it does not compute it. Modelled as an input, not a computation.

### 🔴 Open items

1. **Rule 280(3) drafting defect** — it cross-references s.202(4) where s.202(2)(a)(ii) appears
   intended. A literal reading could deny the disabled-employee transport allowance in the new
   regime. Confirm with tax counsel before relying on it.
2. **Senior-citizen old-regime slabs** (60–79, 80+) are **not modelled** — a documented gap.
3. **Gratuity tax exemption** still follows **basic + DA**, not the wider Code wage base. A
   Code-wages gratuity can therefore have a taxable excess. Flagged for the tax team.
4. **s.392(4)(b)** restricts reducing TDS below a floor except for house-property loss and
   already-deducted tax — confirm the interaction with LOP-driven reductions.

---

## 7. Other statutory

| Item | Rule | Confidence |
|---|---|---|
| **Gratuity** (CoSS ss.53–56) | last-drawn wages × 15 ÷ 26 × completed years (part-year > 6 months = 1 year); 5 years (fixed-term: 1 year pro-rata); cap ₹20,00,000; payable in 30 days | HIGH |
| **Bonus** (CoW s.26) | min 8.33% (or ₹100), max 20%; eligibility wages ≤ ₹21,000 **and** ≥ 30 days worked; calculation ceiling ₹7,000 **or Central minimum wage, whichever is higher** (S.O. 4710(E)/4711(E), 25 Aug 2026, deemed 21 Nov 2025) | HIGH (central sphere) — **state notifications pending** |
| **Overtime** | 8h/day, 48h/week, **2× ordinary rate**; daily rate = wages ÷ 26, hourly = ÷ 8; central cap 144 hrs/quarter | HIGH (state caps vary — not encoded) |
| **Maternity** (CoSS Ch. VI) | 26 weeks (12 if 2+ children); 80-day eligibility; ₹3,500 medical bonus; crèche at 50+ employees | **NOT ENCODED** - the only maternity support in the code is the `MATERNITY` attendance day status (`attendance.service.ts`), which counts the day as on-duty. No leave accrual, medical bonus or crèche rule is computed. The 26-week figure is the statute as read, not a verified engine behaviour |
| **Karnataka earned leave** | **1 day per 20 days worked** (not a flat 15 days); carry-forward cap 45 days; sick leave 12 days; encashment on exit is **not statutory** in KA | **NOT VERIFIED** - leave types and accrual are configurable in the API, but no Karnataka-specific statutory pack enforces these numbers; treat them as the Act text, not as engine behaviour |

---

## 8. Attendance → salary arithmetic (house policy, not statute)

| Decision | Default | Why |
|---|---|---|
| LOP model | `FIXED_DIVISOR` with divisor **30** | Most common Indian practice: monthly salary is fixed; each LOP day costs 1/30. `CALENDAR_DAYS` is the alternative |
| Service days | Days within [join, exit] | Non-service days are treated as LOP-equivalent, never double-counted |
| Component rounding | Per-component to the paisa, then **reconciled** to the proration target | Guarantees Σ earnings == expected gross to the paisa; residual lands on a declared balancing component or a visible `ROUNDING_ADJUSTMENT` line |
| OT rate | wages ÷ 26 ÷ 8 × multiplier | Central Rules; note the base is now s.2(88) wages, so restructuring to 50% basic raises OT cost |
| LOP display | Informational `LOP_IMPACT` line | Earnings are already prorated — the line explains, it does not deduct |

---

## 9. Correctness guards implemented

1. **No floats anywhere in money** — `bigint` paise, `Decimal`/string rates, a runtime guard that
   rejects JS numbers as rates.
2. **No double rounding** — statutory rounding goes Decimal → rupee boundary directly.
3. **Segmented rule resolution** — mid-period law changes are exact, not averaged.
4. **Rounding reconciliation** — component sums tie out to the proration target exactly.
5. **Attendance cross-check** — the sheet's day counts must equal the employee's service days, or
   the run is blocked.
6. **Determinism** — `inputHash` and `outputHash` on every result; the same input always produces
   the same output.
7. **Exception model** — `BLOCKER` stops approval; `WARNING` requires acknowledgement (negative net,
   deduction cap, ESI limit crossed, apportioned segments, missing TDS input, unknown bonus days).
8. **PT never under-charges on an unmatched variant** — if no pack variant matches the employee's
   gender/age, the engine applies the pack's default (highest-rate) variant and raises
   `PT_VARIANT_FALLBACK`. Falling back to "no PT" would let a Maharashtra employee recorded as
   `OTHER`, or a Karnataka employee of unknown age, escape the tax entirely.
9. **Projected PT bases are flagged** — half-yearly and annual PT states (Kerala, Bihar, Tamil Nadu
   GCC, Madhya Pradesh) are assessed on income projected from one month (×6 / ×12). When the employee
   was not in service for the whole basis period, or the month carries loss of pay, the engine raises
   `PT_BASIS_PROJECTED` so payroll verifies the slab against actual period income.
10. **Establishment-level minimums are settled at run level** — Madhya Pradesh (₹2,500) and
    Chhattisgarh (₹1,500) employer LWF minimums are per *establishment*, not per employee, so
    `computePayrollRun` groups the run by state, compares the collected employer share with the
    pack minimum and reports `lwfEstablishmentMinimums` plus `lwfEmployerMinTopUpPaise`. The
    per-employee engine cannot see this.
11. **The input hash pins the applied law** — `inputHash` covers the snapshot, period, policy and the
    *resolved* rule-packs only (including PF/ESI segments). A pack that does not apply to this
    employee leaves the hash untouched, and two tenants running identical data under identical packs
    produce the same hash.
12. **Empty runs are valid** — `computePayrollRun([], …)` returns a zeroed result instead of throwing.
13. **Tax slabs are inclusive paise intervals** — each slab starts one paise after the previous ends
    (the rule-pack validator enforces it), and `computeSlabTax` counts that first paise. Treating
    the lower bound as exclusive made every bracket one paise short (found in independent review;
    the effect was below the ₹10 rounding of s.288B, but the arithmetic is now exact and locked by
    boundary tests on `slabTaxPaise`).
14. **ESI base follows each segment's pack** — the wage base is pack data, so a mid-period change of
    interpretation is applied per segment rather than inherited from the first one.
15. **Calendar dates are never instants** — the API parses Postgres `DATE` columns as `YYYY-MM-DD`
    strings. The driver's default `Date` objects rendered in local time and silently produced
    "0 days in service".
16. **Salary JSON is integer paise** — `employee_salary_versions.components.monthly` holds paise as
    integer strings; anything else is rejected rather than guessed (a rupees/paise mix-up would be a
    100× payslip error).
