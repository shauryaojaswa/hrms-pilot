# Real-data validation harness

The client sent seven payroll workbooks (about 200 employees across verticals). This harness reads
them where they are, normalises the different layouts into one schema, and checks them: first that
the files are internally consistent, then that the client's conventions are reproduced.

## Privacy

**The workbooks are real employee data and are never copied into this repository.** The harness
reads them from a directory outside the repo:

```
REAL_DATA_DIR   default: %USERPROFILE%\Downloads
```

Nothing it prints or writes names a person, an employee code, a PAN, an Aadhaar, a UAN or a bank
account. Findings are identified by `workbook :: sheet :: Excel row`.

## Run

```powershell
pip install pandas openpyxl pandera hypothesis pytest
python tests/real-data/harness.py --report     # prints the summary, writes docs/REAL-DATA-VALIDATION.md
pytest tests/real-data -q                      # schema (pandera) + property (hypothesis) tests
```

The pytest module skips itself when the workbooks are not present, so CI stays green without them.

## What it checks

| Layer | What | OSS |
|---|---|---|
| Schema | every canonical column exists, is numeric where it should be, non-negative | **pandera** |
| Client arithmetic | Gross = sum(fixed); E_Gross = sum(earned); TGE; deductions; Net; CTC; proration | pandas |
| Statutory conventions | PF = 12% of (E_Basic+DA + E_Other) capped at 25,000; ESIC on its own base | numpy |
| Structure | missing employee code, duplicate code, DOJ present | pandas |
| Attendance | day-by-day matrix counts equal the sheet's own stated totals | pandas |
| Properties | proration bounds and monotonicity for arbitrary inputs | **hypothesis** |

## What it found (first run, 21 Dec 2026)

- **All six arithmetic identities hold on all 201 rows** and all seven earned components equal
  `fixed x P_Days / M_Days` to the rupee.
- **PF reconciles exactly** at `12% of (E_Basic+DA + E_Other)` capped at Rs 25,000 (0/201).
- **ESIC reconciles to 3 rows** at `0.75% of (E_Basic+DA + E_Other + Incentive)` with the base
  `<= Rs 21,000` - the three exceptions are flagged, not explained.
- **Data anomalies to raise with the client:** 4 employees with no employee code (all in
  `Core- final`), 2 rows where `P_Days > M_Days`, 10 attendance statements that disagree with the
  day-by-day matrix (UH Delhi).
- The PF wage and the ESIC base differ from a naive reading: PF is on **earned Basic + Other**,
  ESIC adds **Incentive**. An SME should confirm these are the intended conventions.

`docs/REAL-DATA-VALIDATION.md` is the generated report.
