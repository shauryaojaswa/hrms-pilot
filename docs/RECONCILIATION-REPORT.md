# Parallel-run reconciliation report

**Written:** 18 Dec 2026 · **Parent:** `docs/MASTER-PILOT-TO-SCALE-PROMPT.md` (Phase 5 item 8),
`tools/README.md`, `docs/DELIVERY-PLAN.md` (Phase 5)

The parallel run is the gate: two consecutive months of the client's own payroll, computed by the
incumbent and by this product, compared **to the paisa**, every difference classified, and the
report signed by both sides. This document is what the report is, what the rehearsal proved, and
what is still missing.

## The report

`tools/reconcile-incumbent.mjs` produces it. It is not a spreadsheet and not a summary - it is a
**hashed artefact** with a difference list, so that the two sides are signing the same thing:

| Part | What it holds |
|---|---|
| The file's identity | the SHA-256 of the incumbent file that was compared, so the report cannot be attached to a different file |
| Every difference | per employee, per component: **our paise, their paise, the difference in paise** |
| The classification | `DATA` (their data or ours is wrong), `RULE` (we read the law differently), or `BUG` (we are wrong), **with a mandatory note** |
| The unexplained count | the differences with no classification. **Zero is the condition for signing.** |
| The report hash | a SHA-256 over the report, so neither side can quietly edit it afterwards |

Two cycles are run: a difference that appears in one cycle and not the other is explained by
something that moved between the two months, and that is a question for the client's payroll owner,
not a defect.

## The rehearsal (what is proved today)

`node tests/load/reconciliation-rehearsal.mjs` runs the whole comparison against a **deliberately
foreign file** - a three-employee file whose PF employer contribution is wrong by ₹100 for one
employee, in a different unit and a different column naming than ours. The rehearsal proves the
machinery, not the client's numbers.

| Check | Result |
|---|---|
| one difference found | ok - the ₹100 PF difference, in paise (`146700` vs `136700`, difference `10000`) |
| the difference is the one we made | ok - it is the seeded difference, and only that one |
| the classification is recorded | ok - with a note |
| the report is signed | ok |
| no unexplained differences | ok - **0** |
| two cycles | ok - the same finding in both, so it is not a one-month artefact |

The signed artefact from the last run: import `cb9d1130-…`, report hash
`0bd929d25c0b723d…`, incumbent file SHA-256 `9350c4501179…`.

## What the client's report will be

The same artefact, with their file instead of ours, and it will say things this rehearsal cannot:

- **the differences that matter are the ones we cannot classify.** A PF difference of ₹100 per
  employee on 200 employees is ₹20,000 a month; the rehearsal's difference is on one employee of
  three. The client's report is the only place the size of the gap is visible.
- **a `RULE` classification needs an SME.** Where the law is read differently - the ESIC wage base
  (gross vs s.2(88) wages) is the one already flagged - the classification is a legal position, not
  a code change, and it belongs to their payroll owner and their SME.
- **two cycles, signed.** The gate is *two consecutive months paid from the new system with zero
  unexplained differences* - not one clean month, and not "the numbers look close".

## What is still missing, and it is not engineering

| | |
|---|---|
| **The client's employee master** | their employees, their salary structures, their policies, their opening balances |
| **2–3 months of incumbent payroll** | the payslips or the register, for the same periods we will run |
| **The statutory challans** | to reconcile the remittances, not just the gross-to-net |
| **Their payroll owner's time** | to answer the questions the report raises. The tool produces the questions; a person answers them |

Until the file exists, the tool is a rehearsed instrument pointed at nothing. That is the honest
state of the gate, and no amount of code substitutes for the file.
