# O9 convention reconciliation against the owner's real payroll workbooks

> **Privacy.** Like `docs/REAL-DATA-VALIDATION.md`, this report contains **aggregate counts only**.
> No employee name, employee code, PAN, Aadhaar, UAN, ESIC number, bank account or rupee/paise amount
> appears here or in the runner's output. The workbooks are read where they live (`REAL_DATA_DIR`,
> default `%USERPROFILE%/Downloads`) and are never copied into the repository or written to a database.

**Runner:** `node --import tsx tests/real-data/reconcile-conventions.mts`
**Pure engine comparator:** `packages/payroll-engine/src/convention-reconcile.ts`
(synthetic unit tests: `packages/payroll-engine/test/convention-reconcile.test.ts`).

## What was run (real TypeScript payroll engine, not a separate spreadsheet model)

All seven payroll workbooks (`01-Core - Final` … `UH sonipat`) were read and yielded **201 payroll rows**
(`rowsComputed: 201/201`, `refusedCount: 0` in both passes):

1. **`overlay` pass** — owner conventions configured through `PayrollPolicy` and manual-input overrides only:
   - `lopModel: FIXED_DIVISOR`, `lopDivisor: 30` (the sheet's `M_Days`);
   - component rounding `RUPEE_HALF_UP` with `roundingReconciliation: 'COMPONENT_SUM'` (each earned component
     rounded to the rupee and no residual forced, so component sums tie to statements);
   - ESI component base `esiWageComponents: ['BASIC', 'OTHER', 'INCENTIVE']` (earned `Basic+DA + Other` + incentive);
   - manual PT and LWF overrides set to the sheet's hand-entered PT/LWF amounts **with a recorded reason** on
     every row in **both** passes (PT/LWF are manual register inputs and Jharkhand is deliberately unencoded
     in rule packs; pinning them isolates PF/ESI/proration/rounding conventions from manual deductions).
   - Coverage flags (`pf.applicable`, `esi.applicable`) were read from whether the register deducts PF/ESIC at
     all (a coverage boolean), never from its amount — every deduction amount was computed by the engine.
2. **`statutory` pass (overlay disabled)** — house default policy (`PAISE_HALF_UP`, `BALANCE` reconciliation,
   no `esiWageComponents` client base) with the same coverage flags and the same manual PT/LWF inputs.

### Money input hygiene (explicit, counted)
- Money cells are parsed by exact string arithmetic into integer paise (`parseRupeesExactToPaise`), never
  `Number(x) * 100` float rounding.
- **1** fixed component cell in the real files carried an unrounded formula value with sub-paisa fractional
  rupees (`>2` decimal places); it was rounded half-up to the nearest paisa and counted
  (`moneyHygiene.subPaisaCellsRoundedToPaisa: 1`). Dropping that cell silently to 0 was what initially caused a
  single row to fail earned reconciliation — it is a fractional formula cell in the sheet, not missing pay.
- **2** non-empty money cells could not be parsed as numbers: both are **text cells in the `LWF` column of
  `05-PR JH.xlsx`**. They were treated as 0 for numeric comparison and disclosed in
  `moneyHygiene.nonEmptyUnparseableMoneyCells: 2`. The net-pay accounting identity still held on **all 201 rows**.

## Measured result — overlay ON

Every remaining difference is classified `DATA` or `RULE` with a mechanistic note; **`UNEXPLAINED` = 0**.

| Metric | Differences | `DATA` | `RULE` | `UNEXPLAINED` |
|---|---:|---:|---:|---:|
| `EARNED_GROSS` (earned fixed-component sum) | 2 | 2 | 0 | **0** |
| `TOTAL_GROSS` (total gross earned incl. incentive/travel) | 2 | 2 | 0 | **0** |
| `PF` (employee PF) | 70 | 0 | 70 | **0** |
| `ESIC` (employee ESIC) | 100 | 0 | 100 | **0** |
| `NET` (net pay) | 128 | 0 | 128 | **0** |
| **Total metric differences** | **302** | **4** | **298** | **0** |

### Why each classification is proven, not asserted by hand
- **`RULE` PF (70 rows):** on **201/201** rows the sheet's `Emp_PF` equals the client's documented formula
  `ROUND(12% × (E_Basic+DA + E_Other), ₹1)` capped at ₹3,000. Engine PF is computed on the pack statutory wage
  base (`wages.statutoryWagesPaise`, s.2(88) + 50% rule and segment ceiling). Every non-matching row therefore
  differs by that exact base definition — a `RULE` difference and an **SME decision** (brief O9: never silently
  override statutory wages to force a match).
- **`RULE` ESIC (100 rows):** the engine's statutory ESIC calculation rounds the employee share **UP to the next
  whole rupee (`RUPEE_CEIL`)**, whereas the sheet uses **`ROUND` half-up**; plus configured component base vs sheet
  variance on the 3 rows whose stated ESIC deviates from the owner's own formula (`sheetEsicMatchesOwnerFormula`
  is **198/201**, so **3** rows deviate — the brief's "3 ESIC rows"). Each engine ESIC difference was verified to
  satisfy the independent `RUPEE_CEIL` formula computed from the engine's traced segment wage inputs.
- **Accounting identity on NET:** on **201/201** rows, `engineNet − sheetNet` equals exactly
  `(engineGross − sheetGross) − (enginePF − sheetPF) − (engineESIC − sheetESIC)` (PT, LWF and Other deduction all
  match to the paisa via manual override and one-time entry). A net difference is only labelled `RULE`/`DATA` when
  that identity holds AND all underlying differences are themselves classified; a tampered net fails the identity
  and is proven to land in `UNEXPLAINED` by unit test.
- **`DATA` differences (4 metric cells on 2 rows):** the **2** rows with `P_Days > M_Days` prorate earned
  components above a full month while the engine factor is capped at 1 — `DATA` input anomalies, never forced.

## Measured result — overlay OFF (statutory house policy)

With overlay disabled, differences increase from **302** to **524** metric differences, with **`UNEXPLAINED` = 0**
because every convention difference is named explicitly:

- `EARNED_GROSS` differences rise from **2** to **90** — **88** additional differences are named
  `COMPONENT_ROUNDING_AND_RECONCILIATION_CONVENTION` (house `PAISE_HALF_UP` / `BALANCE` vs client whole-rupee
  `RUPEE_HALF_UP` / `COMPONENT_SUM`, verified within the per-component half-rupee rounding bound).
- Turning the overlay back on makes those **88** rounding differences vanish (only the 2 `DATA` rows remain),
  which proves the overlay is **configuration data, not a fork of the engine**.

## Real-file anomaly counts measured (brief O9 acceptance figures)

| Anomaly class | Brief figure | Measured by TS code |
|---|---:|---:|
| Rows without an employee code (`rowsWithoutCode`) | 4 | **4** |
| Rows with `P_Days > M_Days` (`pDaysAboveMDays`) | 2 | **2** |
| ESIC rows deviating from owner formula (`201 − 198`) | 3 | **3** |
| UH Delhi wide attendance count disagreements (`summaryMismatches` / 474 statements across 79 rows) | 10 | **10** |

The wide parser reports the 10 count disagreements as row errors (`errorsReported: 10`, `unreadableCells: 0`)
rather than guessing — consistent with O8 acceptance.

## What remains external (unchanged)

Classification as `RULE` does **not** mean the convention is lawful or approved. SME sign-off is still required
on the PF wage base (`Basic+DA + Other` vs s.2(88) wages and the 50% rule), ESIC rounding (`ROUND` vs statutory
`RUPEE_CEIL`) and ESIC base, and the 3 sheet ESIC variance rows.
