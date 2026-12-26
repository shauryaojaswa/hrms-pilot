# The payroll golden files

**What this is:** the FULL computed output of the payroll engine, pinned to a
file you can read.

The engine already had 638 unit and integration tests, 48 property tests and a
byte-deterministic payslip PDF with a pinned SHA-256. What it did **not** have
was a golden over the *money the engine produces*. A calculation could quietly
say ₹14,794 when it used to say ₹14,794.01 — or, worse, when it used to say
₹14,794 and now says ₹14,919 — and every other test would still be green,
because a unit test asserts the rule it was written for, not the answer.

These goldens assert the answer.

---

## The files

| Path | What it is |
|---|---|
| `golden.test.ts` | The suite. Reads each golden, recomputes the scenario, diffs the two. |
| `scenarios.ts` | The scenarios — the frozen snapshots the engine is run against. |
| `golden-document.ts` | How a computed result becomes the JSON document on disk. |
| `golden-diff.ts` | The diff walker — it turns two documents into readable differences. |
| `regenerate.mjs` | The deliberate regeneration path (`npm run test:golden:update`). |
| `__golden__/*.json` | The expected output, one file per scenario. |

## How to read a golden

```json
{
  "code": "PF_EMPLOYEE",
  "name": "Provident Fund (Employee)",
  "kind": "DEDUCTION",
  "amount": { "paise": 288000, "rupee": "₹2,880.00" },
  "quantity": null,
  "rate": null,
  "rule": "PF",
  "formula": "Σ segments round(contributionWage × employeeRate)"
}
```

* **`amount.paise` is the truth.** Money is `bigint` paise everywhere in the
  engine and the golden writes it as an integer number of paise. It is never a
  float: `money()` in `golden-document.ts` throws if an amount could not be
  written exactly, rather than rounding it.
* **`amount.rupee` is the same money for the eye.** A reviewer reads
  ₹2,880.00, not 288000.
* **`rule` and `formula`** are the engine's own audit trail — which rule
  produced the line, and the arithmetic it applied. They are part of the
  output, so they are part of the golden.
* **`inputHash` / `outputHash`** are the engine's fingerprints. `outputHash`
  covers the lines, their order and their amounts, so it catches a change that
  a field-by-field read might miss.

## How to read a failure

```
$.employees[0].lines[PF_EMPLOYEE].amount
    expected: ₹2,880.00 (288000 paise)
    actual:   ₹2,884.80 (288480 paise)
```

Every difference is reported with its path, the expected amount and the actual
amount, in rupees **and** in paise. Lines are matched **by code**, not by
position, so a line inserted in the middle of a payslip does not turn the whole
document red.

If the diff is empty but the test still failed, look at the `outputHash`
assertion — that is the engine's own fingerprint disagreeing, which means
something changed that the document does not show.

## How to accept a new golden

**Never edit a golden by hand.** Editing the expected number to match the
output is exactly the rubber stamp this suite exists to prevent.

```bash
npm run test:golden          # 1. see the failure, understand it
npm run test:golden:update   # 2. rewrite the goldens, and READ what it prints
git diff                     # 3. check the new numbers are the ones you want
npm run test:golden          # 4. green against the new goldens
```

Step 3 is the point. `test:golden:update` prints every changed field before it
writes; `git diff` shows the numbers as they will be committed. A golden that
changed without anyone reading why is a rubber stamp with extra steps.

The test itself **never** writes its own expectation. It only writes when
`HRMS_UPDATE_GOLDEN=1` is set, and the only thing in the repository that sets
it is `regenerate.mjs`, which the npm script runs.

---

## The scenarios

| # | File | What it pins |
|---|---|---|
| 01 | `salaried-full-month` | A plain monthly run: PF (below the ceiling), EPS, EPF, EDLI, admin, Karnataka PT, the gratuity provision, and the fact that November is not a Karnataka LWF month. |
| 02 | `loss-of-pay-proration` | `factor = 1 − (2 absent + 0.5 half) ÷ 30`, every component prorated, the `LOP_IMPACT` line (shown, never deducted twice), and the PF base falling with the earnings. |
| 03 | `overtime` | `(wages ÷ 26 ÷ 8) × 2 × 10 hours`; overtime is **excluded** from wages (clause (h)) but **inside** the 50% denominator. |
| 04 | `statutory-set-pf-esi-pt-lwf` | The whole statutory set at once: PF, ESI with each share rounded **up** to the rupee (₹157.50 → ₹158.00, ₹682.50 → ₹683.00), ESI wages exactly **at** the ₹21,000 limit (no `ESI_LIMIT_CROSSED`), Maharashtra PT and Maharashtra LWF in its December charge month. |
| 05 | `pf-ceiling-above-25000` | Wages of ₹32,000 contribute on ₹25,000: employee ₹3,000.00, EPS ₹2,083.00, EDLI ₹125.00. |
| 06 | `epf-split-september-2026` | **The split month.** Two rule-packs in one run (`2014.09.01+2026.09.17`), each segment rounded separately, one ECR. The MONTHLY ceiling is prorated by segment service days (F-32 / EPFO FAQ Q7 Scenario C): segment 1 capped at 15,000 × 16/30 = ₹8,000 (EE ₹960, EPS ₹666) and segment 2 at 25,000 × 14/30 = ₹11,666.67 (EE ₹1,400, EPS ₹972) → EE ₹2,360. |
| 07 | `epf-ceiling-below-15000` | The other side of the ₹15,000 line: wages of ₹12,000, the whole wage contributes. |
| 08 | `epf-ceiling-band-15000-to-25000` | The band between the two ceilings: wages of ₹20,000. |
| 09 | `establishment-minimums-run` | A three-employee run across two states: the **EPF admin ₹500 floor** and the **Madhya Pradesh ₹2,500 employer LWF floor**, both topped up at run level and both **inside** the employer total. |
| 10 | `arrears-pay-increase` | A backdated revision that **raises** the pay: the deltas, the one-time entries, and the fact that the entries reproduce the net delta exactly. |
| 11 | `arrears-pay-decrease` | A backdated revision that **lowers** the pay: the entries are **DEDUCTIONS (recoveries)**, not a second payment. This is the case that used to be emitted as an increase. |
| 12 | `full-and-final-settlement` | Gratuity (`wages × 15 ÷ 26 × credited years`, CoSS strict >6 months from join 2020-01-01 to exit 2026-11-30 = 7 credited years → ₹1,21,153.85), leave encashment and notice pay; taxable terminal dues now enter TDS — without a TDS declaration on the snapshot the run raises `TDS_INPUT_MISSING` (F-12/F-39). |
| 13 | `negative-net-blocker` | A negative net is a **BLOCKER**, not a negative cheque. Private loans are now capped by the s.18(3) waterfall (₹0 applied here because statutory levies exceed gross; ₹40,000 carried forward); an other-law statutory recovery outside the s.18(3) pool drives net below zero (F-29/F-36). |
| 14 | `negative-net-run-blocker` | The same blocker seen from the RUN: it reaches the run's `blockers`, it names the employee it belongs to, and the other employees are still computed. |
| 15 | `multi-employee-run` | Four employees: the order, the totals, the run hash, and the admin top-up. The suite also checks that the run hash does not depend on the order the inputs arrive in. |
| 16 | `income-tax-new-regime` | The monthly TDS instalment: annual projection, the annual amount rounded to ₹10 (s.516), the instalment rounded to the rupee, the ₹75,000 standard deduction. |

---

## Where the engine's position is not settled law

`docs/ALGORITHMS.md` lists the open items. These goldens record **what the
engine computes** — they do not decide any of these questions. If one of them
is ever decided, the affected golden changes, and that is exactly the moment
the diff should be read.

1. **The 50% denominator and gratuity/retrenchment (clauses (j), (k)).**
   MoLE's own illustrations disagree; the pack flag
   `denominatorIncludesDenominatorOnly` defaults to `false`. Every golden here
   was computed with that default.

2. **The ESI base.** The pack says `STATUTORY_WAGES` (the Code position). The
   ESIC portal still describes the repealed Act's base. The base is a data
   switch precisely because the two disagree; the goldens pin the Code
   position.

3. **A part-year of exactly six months counts as a whole year for gratuity.**
   Scenario 12 uses `yearsOfService: "5.5"` and the engine produces **6**
   completed years (₹1,03,846.15). `docs/ALGORITHMS.md` says "part-year **over**
   6 months = 1 year", which at exactly six months would give 5 years
   (₹86,538.46). **This looks like a one-month-too-generous reading and is
   reported, not corrected.** A payroll SME should settle it.

4. **Settlement terminal dues never enter the wage base of the month they are
   paid.** Scenario 12 pays gratuity, leave encashment and notice pay, and the
   statutory wages stay at ₹30,000 (basic + special allowance). Leave
   encashment being outside wages is right (the Supreme Court); gratuity
   sitting outside the denominator follows the pack flag; **notice pay has no
   wage character at all** in the engine. Reported, not corrected.

5. **A settlement run also books the monthly gratuity provision.** Scenario 12
   carries `GRATUITY_PROVISION ₹1,443.00` *and* the `GRATUITY ₹1,03,846.15`
   payout, so the employer's total counts both. There is no reversal of the
   provision on separation. Reported, not corrected.

6. **Arrears entries are all classified as `SPECIAL_ALLOWANCE`,** so they enter
   the wage base as wages — including arrears of HRA, which would have been an
   enumerated exclusion (clause (f)) had it been paid as HRA. The direction is
   conservative (more PF and ESI), and `arrears.ts` documents that the original
   wage character is not carried. Reported, not corrected.

7. **Two rule-pack fields that look authoritative but are never read.** The
   repository's rule is "law is DATA, never code", but
   `EsiPayload.rounding` (`'RUPEE_CEIL'`, `rules.ts`) is not consulted by
   `computeEsi` — the round-up to the next rupee is hard-coded as
   `RoundingMode.CEIL` in `statutory.ts`, and the trace prints the string
   `'RUPEE_CEIL (next higher rupee, each share separately)'` as a literal.
   `TdsPayload.rounding` (`'NEAREST_TEN_RUPEES'`) is likewise unread; the
   ₹10 rounding is hard-coded in `tds.ts`. Publishing a pack that changed
   either value would change **nothing**, and a reviewer reading `rules.ts`
   would reasonably believe otherwise. (The PF pack's `rounding` IS read, and
   scenario 04/05 pin the rupee-rounded result it produces.) Reported, not
   corrected.

8. **Unverified rules the scenarios deliberately do NOT rest on:** the
   performance/contractual bonus classification, the deduction-cap interaction
   with TDS, the Kerala LWF split, the Odisha LWF instalment split, the
   Maharashtra "February ₹300" override, the West Bengal gazette, the
   Punjab thresholds and the Punjab pending bill. None of the scenarios here
   turns on any of them.

9. **Every golden carries a `TDS_INPUT_MISSING` warning** except scenario 16,
   because the snapshots have no TDS declaration. That is the engine telling
   the truth about its inputs, and it is pinned like everything else.

10. **LWF is modelled per state per local body, and the establishment minimum
    assumes one establishment per state per tenant** (the aggregator's own
    note). Scenario 09 exercises that assumption with two Madhya Pradesh
    employees and one Karnataka employee.
