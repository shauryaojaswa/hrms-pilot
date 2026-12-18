# The parallel-run kit

The pilot's gate is a **parallel run**: the incumbent's own payroll next to ours, every
rupee of difference explained, and a signed report. This directory holds the tool
that does it.

## The problem it solves

The incumbent's file is **not in our format**. Its columns are named the way their
vendor names them (`Basic Salary`, `PF Contribution`, `ESI`), its amounts may be in
**rupees**, and its employee codes are theirs. Importing it as-is compares nothing
and looks like agreement — which is the most dangerous possible outcome.

So the tool never imports first. It **profiles** the file against our run and
prints what it can and cannot compare, and it **refuses** to import a file whose
units it cannot determine.

## Using it

```bash
node tools/reconcile-incumbent.mjs --run <runId> --file <their.csv> \
  --tenant <tenantId> --user <userId> \
  [--api http://localhost:3000] [--roles hr.view,hr.write,payroll.view,payroll.run,payroll.approve] \
  [--map mapping.json] [--rules rules.json] [--out report.json] [--dry-run]
```

**Run it with `--dry-run` first.** It writes the mapped file and prints the
coverage, and imports nothing.

### The mapping file

Their column name → our component code, and (when the name does not say) the unit:

```json
{
  "Basic Salary":     { "code": "BASIC",           "unit": "rupees" },
  "PF Contribution":   { "code": "PF_EMPLOYER_EPF", "unit": "rupees" },
  "Employer PF":      { "code": "PF_EMPLOYER_EPF" },
  "ESI Contribution":  { "code": "ESI_EMPLOYEE_EE", "unit": "rupees" }
}
```

A column whose unit is **not** stated anywhere is an error, not a guess: reading
rupees as paise multiplies every amount by a hundred, and a comparison multiplied
by a hundred is not a comparison. The tool exits **3** and names the columns.

### The rules file

How a difference is classified. A rule matches on the component code, the
employee code, or both:

```json
{
  "rules": [
    { "componentCode": "PF_EMPLOYER_EPF",
      "classification": "RULE",
      "note": "The incumbent withheld EPF on a day the sheet says the employee worked." },
    { "employeeCode": "EMP-14",
      "classification": "DATA",
      "note": "The employee's mid-month joining is in the incumbent's data and not in ours." }
  ]
}
```

`classification` is one of `DATA`, `RULE`, `BUG` — the same three the
reconciliation module uses.

## What it does, in order

1. **PROFILE** — the file against our run: the rows, the employees on each side,
   which of our components the file covers, which of their columns we do not
   recognise, and which columns have no unit.
2. **MAP** — their names become ours, their rupees become paise, and the mapped
   file is written next to the original so it can be read.
3. **COMPARE** — import, compare, classify every difference with the rules, and
   write the signed report.

## The exit code is the gate

| Exit | Meaning |
|---|---|
| **0** | every difference is explained — the gate is met |
| **1** | at least one difference is unexplained (they are listed) |
| **2** | the arguments are wrong |
| **3** | a column's unit is unknown — the import was refused |

## Two cycles

The gate is "**two** parallel cycles finish with zero unexplained differences".
Run the tool twice against the same file: the second run must also exit 0, and the
report hashes must differ only if the classifications changed.

## Proving it works

```bash
node tools/reconcile-kit-check.mjs
```

It builds a file in a **deliberately foreign** format — `Employee Code`, `Gross (Rs)`,
`Basic Salary` in rupees — with one amount wrong, and proves that the tool profiles
it, refuses an ambiguous unit, maps the names, finds the difference, classifies it
and signs the report. It starts the API itself.
