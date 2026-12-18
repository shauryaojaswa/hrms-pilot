# Statutory rules brief — the law the engine encodes

**Source:** `hrms/docs/ALGORITHMS.md` · **Used in:** L7 (statutory & TDS) · **Authority:** primary
sources only (India Code, EPFO, ESIC, state gazettes, Ministry of Labour)

> **The rule of the codebase: law is DATA, never code.** A change in law is a new versioned
> rule-pack with an effective date — never an edit to an engine file. If you ever find yourself
> editing a slab in TypeScript, stop: you are doing it wrong.

---

## 1. The wage base — Code on Wages s.2(y) / Code on SS s.2(88)

In force **21 Nov 2025** (S.O. 5322(E)/5319(E)). This is the single biggest legal change in the
system's life.

```
wages = all remuneration
        − excluded items (clauses (a)–(k))
        + add-back, where:
              add_back = max(0, excluded(a)–(i) − 50% × all_remuneration)
```

**Excluded (a)–(i):** statutory bonus not part of contractual remuneration · house
accommodation/light/water/medical attendance/amenity · employer's PF/pension contribution ·
conveyance allowance or travelling concession · special-expense reimbursement · **HRA (f)** ·
award/settlement/court remuneration · **overtime (h)** · commission.
**(j) gratuity and (k) retrenchment compensation** are excluded and **outside the 50% test pool**.

> **What is NOT excluded therefore IS wages — notably "special allowance".** This is the biggest
> change from the old "basic + DA" world.

**MoLE's own illustration (FAQ compilation, 25 Oct 2026)** — encoded as a golden test:

```
total remuneration      60,000
Basic + DA              20,000
allowances (a)–(i)      40,000
50% limit               30,000
add-back                10,000
WAGES FOR COMPLIANCE    30,000
```

**Derived rules:**
- The 50% test runs **monthly**.
- OT is excluded from wages **but counts in the 50% numerator** (OT rate is computed on wages
  excluding OT; the final base is then recomputed including OT).
- **Second proviso** (conveyance, HRA, award/settlement, OT included for equal-pay and
  Payment-of-Wages purposes) → the engine computes `paymentWagesPaise` **separately** from
  `statutoryWagesPaise`.
- Variable pay / ESOP / incentives / reimbursements = `OUTSIDE` class (excluded from both pool
  and denominator).
- Pre-Code periods recompute under the **old** definition via a legacy WAGES pack
  (`addBackEnabled:false`) effective-dated to 20 Nov 2025.

**Open SME items:** the *denominator* of the 50% test (MoLE's Dec-2025 illustration is
arithmetically inconsistent; default = gratuity/retrenchment outside both sides) · performance/
joining/retention bonuses (statute includes them, MoLE FAQs say not) · the ESI base switch
(`STATUTORY_WAGES` vs `GROSS_EARNINGS`) · the s.18(3) 50% deduction cap applied to **non-statutory**
deductions only, emitting `DEDUCTION_CAP_EXCEEDED` + a carry-forward line.

---

## 2. EPF / EPS / EDLI

| Item | Value |
|---|---|
| Wage ceiling | **₹25,000/month** (was ₹15,000) effective **17 Sep 2026** (S.O. 5109(E)) |
| Employee / employer | 12% / 12% |
| EPS | 8.33% capped at ₹25,000 → **max ₹2,083** (was ₹1,250) |
| Above ceiling | **No EPS** — full employer 12% goes to EPF |
| EDLI | 0.5% capped at ceiling → max ₹125 |
| EPF admin | 0.5%, **min ₹500/month** with contributing members, ₹75 without |
| EDLI admin | **Nil** (waived w.e.f. 1 Apr 2017) |
| Rounding | Nearest rupee; 50 paise or more rounds **up** |
| Ceiling test base | s.2(88) **wages**, not gross / not CTC |
| Voluntary PF | `vpfRate` above the ceiling (EPF Scheme 2026 para 19) |

### The September 2026 split month (the hardest test in the codebase)

Computed as **1–16 Sep at the ₹15,000 ceiling** and **17–30 Sep at ₹25,000**, each segment
rounded separately, in a **single ECR due 15 Oct 2026** (EPFO FAQ Q7–Q9).

The engine resolves packs **per segment** (`resolveRulePackSegments`) and allocates wages across
segments by **payable days from the day-level attendance sheet**; without day rows it falls back
to proportional apportionment and raises `SEGMENT_APPORTIONED`.

Golden test: **"C: September 2026 split month."**

> **Architectural lesson:** a law that changes mid-period forces you to segment time, not just
> version rules. This is why the rule-pack model carries `effective_from`, why the engine
> supports segment resolution, and why the snapshot must be day-level, not month-level.

**EPS eligibility is an employee flag** (`epsEligible`), decided at joining or at the
implementation of a ceiling change — **not** derived from current wages. Employees in the
₹15,001–₹25,000 band must be enrolled from 17 Sep 2026: that is an **onboarding action, not a
payroll computation**.

---

## 3. ESI

| Item | Value |
|---|---|
| Employee / employer | **0.75% / 3.25%** |
| Wage limit | **₹21,000/month** (₹25,000 for PwD) — **not revised** (re-notified 21 Nov 2026, S.O. 6339(E)) |
| Rounding | Each share rounds **up** to the next higher rupee |
| Contribution periods | 1 Apr–30 Sep and 1 Oct–31 Mar |
| Crossing the limit mid-period | Continues **to the end of the period** on actual wages (S.O. 2351(E)) |
| Coverage test | At the **start of the contribution period or on joining** |

> **`esi.applicable` is an upstream flag, not re-derived from one month's wages.** Deriving it
> each month is a classic bug: an employee who crosses ₹21,000 in month 3 is still covered for
> the whole half-year.

**Note:** the engine follows the statute for the ESI wage base (s.2(88) wages) while the ESIC
portal still reads **gross**. That difference is flagged for the SME — it is the largest single
compliance exposure in the product.

---

## 4. Professional tax — 36 states and UTs

**PT follows the work location, not the registered office.** 36 states/UTs: **20 levy PT, 2 do not
collect** (Chhattisgarh since 1 Apr 2011; Odisha repealed w.e.f. 1 Apr 2026), **14 never levied**.

### Encoded packs (HIGH confidence)

| State | Rule |
|---|---|
| AP | nil ≤ ₹15,000; ₹150 to ₹20,000; ₹200 above (monthly, Act 12 of 2013) |
| Assam | nil ≤ ₹15,000; ₹180 to ₹24,999; **₹208 from ₹25,000** (eCF 169350/124 of 1 Apr 2025 removed the old ₹150 slab) |
| Bihar | annual: nil ≤ ₹3L; ₹1,000; ₹2,000; ₹2,500 above ₹10L — **September salary only** (Rule 5(1)) |
| Gujarat | nil **≤ ₹12,000**; ₹200 above (the 4-slab table is wrong) |
| Karnataka | nil < ₹25,000; ₹200; **₹300 in February** (Act 33 of 2025, in force 1 Apr 2025; 60+ exempt) |
| Kerala | half-yearly: nil ≤ ₹11,999; ₹320/₹450/₹600/₹750/₹1,000/₹1,250 — deduct **Aug & Feb** (G.O. 1149/2024/LSGD w.e.f. 1 Oct 2024) |
| Madhya Pradesh | annual: nil ≤ ₹2.25L; ₹125–₹12; ₹166–₹11 + ₹174 (Mar); ₹208–₹11 + ₹212 (Mar) (Act 20 of 2018) |
| Maharashtra | men: nil ≤ ₹7,500; ₹175 to ₹10,000; ₹200 (₹300 Feb, top slab) · women: nil ≤ ₹25,000; ₹200 (₹300 Feb) |
| Mizoram | nil ≤ ₹5,000; ₹75/₹120/₹150/₹180/₹195/₹208 |
| Nagaland | nil < ₹4,000; ₹35/₹75/₹110/₹180/₹208 — boundary rupees fall in the **higher** band |
| Punjab | **flat ₹200/month** (State Development Tax, not slab-based) |
| Tamil Nadu (GCC) | half-yearly: nil ≤ ₹21,000; ₹180; ₹425; ₹930; ₹1,025; ₹1,250 — deduct **Aug & Jan**, remit by 15 Sep / 15 Feb |
| Telangana | nil ≤ ₹15,000; ₹150 to ₹20,000; ₹200 above |
| Tripura | nil ≤ ₹7,500; ₹150 to ₹15,000; ₹208 above |
| West Bengal (from 1 Oct 2026) | nil ≤ ₹20,000; ₹100; ₹140; ₹170; ₹208 above ₹1L (1607-F.T. of 16 Sep 2026) |

**Zero packs:** Chhattisgarh, Odisha, AN, AR, CH, DH, DL, GA, HR, HP, JK, LA, LD, RJ, UT, UP.

### Not encoded — payroll **fails loudly**, never guesses

Jharkhand (monthly-instalment mechanics, secondary-source only) · Manipur (s.11 31 Mar vs portal FAQ
30 Sep) · Meghalaya (no current notification located) · Puducherry (municipal maxima only) ·
Sikkim (gazette ₹50 vs vendors' ₹150) · Tamil Nadu outside GCC (each body sets its own slab).

> **The pattern:** for 6 states the product **refuses to compute** rather than inventing a rate.
> That refusal is a feature, and it is a *sales* feature: "we refuse rather than guess" is worth
> more than a wrong challan.

---

## 5. Labour Welfare Fund — 16 charging states

**All 36 states/UTs resolve to a pack.** UP and Uttarakhand have an Act but **no charging
section** (no payroll deduction). 18 states have no Act at all.

| State | Employee | Employer | Timing |
|---|---|---|---|
| AP | ₹30/yr | ₹70/yr | Dec |
| Goa | ₹60 | ₹180 | half-yearly (Jun, Dec) |
| Gujarat | ₹6 | ₹12 | half-yearly |
| **Delhi** | ₹0.75 | ₹2.25 | per six months |
| **Haryana** | 0.2% of gross, cap ₹35/mo | 2× employee cap = ₹70 | monthly (2026 notification) |
| Karnataka | ₹50/yr | ₹100/yr | coverage from 10+ employees, 7 Jan 2026 |
| **Madhya Pradesh** | ₹10 | ₹50 | half-yearly, **min ₹2,500 per establishment** |
| Maharashtra | ₹25 | ₹75 | half-yearly |
| Odisha | ₹20/yr | ₹40/yr | — |
| Punjab | ₹5/mo | ₹20/mo | Bill 2025 (₹10/₹40) not gazetted |
| Tamil Nadu | ₹20/yr | ₹40/yr | **Dec only**, supervisor threshold **₹15,000** (not ₹3,500), Form A by 31 Jan |
| Telangana | ₹2/yr | ₹5/yr | — |
| West Bengal | ₹3 | ₹30 | half-yearly (employer raised from ₹15 w.e.f. 1 Jan 2024) |
| Chandigarh | ₹5/mo | ₹20/mo | — |
| Chhattisgarh | ₹15 | ₹45 | half-yearly, **min ₹1,500 per establishment** |

**Kerala NOT ENCODED** (two separate funds; the deduction month is unverified).

> **Key architectural insight:** employer minimums are **establishment-level**, not per-employee.
> The run aggregator must top up the employer total for the whole establishment. This is a
> *run-level* concern living in a *per-employee* engine — and it is the reason the engine is
> split into `computeEmployeePayroll` and `computePayrollRun`.

---

## 6. Income tax / TDS — Income-tax Act 2025

In force for income from **1 Apr 2026** (Rules 2026, G.S.R. 198(E)). **Slabs, standard deduction and
rebate amounts unchanged** from FY 2025-26.

### New regime (s.202, the default)

| Band | Rate |
|---|---|
| 0 – 4L | nil |
| 4 – 8L | 5% |
| 8 – 12L | 10% |
| 12 – 16L | 15% |
| 16 – 20L | 20% |
| 20 – 24L | 25% |
| above 24L | 30% |

- Standard deduction **₹75,000**
- Rebate s.156: income ≤ ₹12,00,000 → full rebate (cap ₹60,000) + **marginal relief**
- Surcharge 10/15/25/**25% cap**; cess **4%**
- **PT NOT deductible** (s.202(2)(a)(iv) blocks s.19(1) Sl.1)
- Employer NPS s.124 → **14%**
- **HRA blocked** (s.11 + Sch. III Sl.11, Rule 279) · **LTA blocked** · medical reimbursement
  withdrawn since FY 2018-19 · children's education/hostel blocked (Rule 280(2))
- Disabled-employee transport (Sl.10) survives vs old ₹15,000+DA (metro) / ₹8,000+DA
- Rounding s.516 → nearest **₹10**

### Old regime

0–2.5L nil · 2.5–5L 5% · 5–10L 20% · above 10L 30% · SD ₹50,000 · rebate cap ₹12,500 at
≤ ₹5,00,000 · surcharge cap 37% · **PT deductible** · HRA least-of · LTA available.

### HRA metro cities (Rule 279, from 1 Apr 2026)

Mumbai, Kolkata, Delhi, Chennai, **Hyderabad, Pune, Ahmedabad, Bengaluru** (was 4).

### Marginal relief (verified)

```
tax_before_cess = min(slab_tax, income − ₹12,00,000)   [above the threshold]
```
Relief runs out around **₹12,70,588**.

### Engine decisions

- **Monthly instalment rounded to the rupee**, not ₹10 — s.516 applies to the **annual** amount
- **Annual projection method with a YTD ledger** (no statutory formula; house policy per s.392(5)(c))
- **Arrears relief s.157(1) Form 39 is employee-furnished** — an *input*, not a computation
- **Both regimes are computed side by side**; the employee's declared regime is applied; the
  worksheet shows both

**Open items:** Rule 280(3) drafting defect (cross-references s.202(4) where s.202(2)(a)(ii) was
likely intended — a literal reading could deny disabled transport allowance) · senior-citizen
old-regime slabs (60–79, 80+) not modelled · gratuity tax exemption still on basic+DA, not Code
wages · s.392(4)(b) floor on reducing TDS.

---

## 7. Other statutory

**Gratuity** (CoSS ss.53–56): `last_drawn_wages × 15 ÷ 26 × completed_years` (part-year > 6 months
= 1 year; fixed-term 1 year pro-rata) · cap **₹20,00,000** · payable within 30 days.

**Bonus** (CoW s.26): min 8.33% (or ₹100), max 20% · eligibility wages ≤ ₹21,000 **and** ≥ 30 days
worked · ceiling **₹7,000 or Central minimum wage, whichever is higher** (S.O. 4710(E)/4711(E),
25 Aug 2026, deemed 21 Nov 2025) — state notifications pending.

**Overtime**: 8h/day, 48h/week, **2× ordinary rate** · daily rate = wages ÷ 26 · hourly = ÷ 8 ·
central cap 144 hrs/quarter.

**Maternity** (CoSS Ch. VI): 26 weeks (12 if 2+ children) · 80-day eligibility · ₹3,500 medical
bonus · crèche at 50+ employees.

**Karnataka earned leave**: **1 day per 20 days worked** (not a flat 15) · carry-forward cap 45
days · sick leave 12 days · exit encashment **not statutory** in KA.

---

## 8. Attendance → salary arithmetic (house policy)

- LOP model `FIXED_DIVISOR`, divisor **30** (alt `CALENDAR_DAYS`)
- Service days = days within [join, exit]; non-service days are LOP-equivalent, **never double-counted**
- Component rounding: per-component to the paisa, then **reconciled to the proration target**
  (Σ earnings == expected gross **to the paisa**); residual goes to a declared balancing component
  or a visible `ROUNDING_ADJUSTMENT` line
- OT rate = `wages ÷ 26 ÷ 8 × multiplier`
- LOP display = **informational** `LOP_IMPACT` line — earnings are *already* prorated, so the line
  **explains, it does not deduct**

---

## 9. The 16 correctness guards

These are the engine's self-defence mechanisms. Read them as "the mistakes this codebase has
already made once."

1. **No floats in money** — `bigint` paise, `Decimal`/string rates, runtime guard rejecting JS
   numbers as rates
2. **No double rounding** — Decimal → rupee boundary directly
3. **Segmented rule resolution** (mid-month law change)
4. **Rounding reconciliation** to the proration target
5. **Attendance cross-check** — sheet day counts must equal service days or the run is **blocked**
6. **Determinism** — `inputHash`/`outputHash` on every result
7. **Exception model** — `BLOCKER` stops approval; `WARNING` requires audited acknowledgement
8. **PT never under-charges** — an unmatched gender/age variant falls back to the pack's default
   (highest rate) and raises `PT_VARIANT_FALLBACK`
9. **Projected PT bases flagged** — Kerala/Bihar/TN-GCC/MP are assessed on projected income (×6/×12);
   if not in service the basis period carries LOP → `PT_BASIS_PROJECTED`
10. **Establishment-level minimums settled at run level** — `lwfEstablishmentMinimums` +
    `lwfEmployerMinTopUpPaise` via `computePayrollRun` grouping by state
11. **`inputHash` covers snapshot, period, policy and the resolved packs only** (incl. PF/ESI
    segments) — two tenants with identical data under identical packs produce the **same hash**
12. **Empty runs are valid** — `computePayrollRun([], …)` returns a zeroed result
13. **Tax slabs are inclusive paise intervals** — each slab starts one paise after the previous
    ends; `computeSlabTax` counts that first paise (treating the lower bound as exclusive made
    **every bracket one paise short**)
14. **ESI base follows each segment's pack**, not inherited from the first
15. **Calendar dates are never instants** — Postgres `DATE` parsed as `YYYY-MM-DD` strings (driver
    `Date` objects rendered in local time and silently produced "0 days in service")
16. **Salary JSON is integer paise** — anything else is **rejected, not guessed** (a rupees/paise
    mix-up = a **100× payslip error**)

> **Guards 13, 15 and 16 are the most instructive.** Each is a bug that was found by *reading*
> the code, not by a failing test. They are the reason "3,322 tests" is not the same as
> "correct" — and they are the direct evidence for Q8 in the L1 test.
