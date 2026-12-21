# The attendance import - the long format and the client's wide format

`POST /v1/attendance/import` (CSV) and `POST /v1/attendance/import/xlsx` (workbook)
read the days of a month. There are two shapes of file, and both are read by the
same write path, so both behave the same way.

## The rule that never changes

**AN ATTENDANCE FILE CREATES NOBODY.** Every row is matched against the employees
the tenant already has, by their employee code. A row that matches none is an
ERROR naming the row - it is never a new employee. The employee master
(`POST /v1/importers/xlsx`) is the only place an employee may be created.

## The long format (unchanged)

One row per employee per day:

```
employee_code,date,status
WIDE-001,2026-11-01,PRESENT
```

The header names are compared with the spaces and the underscores removed, so
`employee_code`, `Employee Code` and `EmployeeCode` are one column. A file in
this shape is read exactly as it always has been, and answers with exactly the
five fields it always answered with:

```json
{ "inserted": 2, "updated": 0, "duplicates": 0, "rejected": 0, "errors": [] }
```

## The client's wide format

The client does not send that shape. They send a MATRIX: one row per employee,
one column per day, the status of the day in the cell, and the sheet's own
totals at the end.

```
Name | Location | DOJ | Emp Code | Remarks | 2026-11-01 | ... | Total P | Total A | Total O | Total V | Total HD | Total H
```

### How the sheet is found: BY ITS SHAPE, never by its name

The client calls the sheet whatever the month happened to be called -
`Attendence`, `Attendance`, `Sheet1`, `Sheet2`. So every sheet of the workbook
is looked at, and the one that looks like attendance wins. A sheet is the
attendance sheet when it has ALL THREE of:

1. **an identity column** - a header that is a spelling of the employee's code
   (`Emp Code`, `Employee Code`, `EMP Code`, `Emp Code` with any case, and
   `Emp No`, `Employee No`, `Employee Id`);
2. **a run of date columns** - a row whose headers are dates. The dates may be
   in the header row itself, or in the row below it (one of the client's sheets
   carries a label row and then a row of dates). The longest run of columns
   whose headers are dates is taken, because a run is what a calendar looks
   like. A date is read as a spreadsheet date cell, as `2026-11-01`, as
   `11/13/2026` (month-first, when the first part cannot be a day) or as
   `19-11-2026` / `01.12.2025` (day-first, as the client's own files write it);
3. **day cells that carry the client's letters** - at least one cell in a day
   column holds a day code.

A payroll sheet has a code column and a column per month, but its cells are
amounts: it is not the attendance sheet, and it is never read as one.

When two sheets match, the one with more day columns wins, then the one with
more totals, then the one with more employees.

The long format wins outright when the FIRST sheet of the workbook carries its
three headers: a file that has always imported keeps importing exactly as
before.

### The vocabulary

The client's letters, and the engine's own `DayStatus` each one means:

| Letter | Means | `DayStatus` | Why |
|---|---|---|---|
| `P` | present | `PRESENT` | |
| `A` | absent | `ABSENT` | |
| `O` | week off | `WEEKLY_OFF` | |
| `H` | holiday | `HOLIDAY` | |
| `HD` | half day | `HALF_DAY` | |
| `L` | leave | `PAID_LEAVE` | the leave the client avails from the leave balance: their own payroll sheet records it under "Availed Leave CL" and their paid days INCLUDE it |
| `V` | vacant | `LOP_LEAVE` | the client's "Vacant" day: their payroll sheet counts it under "Vacant" (in one file the very same column is headed "Vacant days / Leave Wo Pay") and their paid days EXCLUDE it |

The two leave readings come from the client's OWN arithmetic, not from a guess:
in `04-Mee Mee` the paid days are exactly `M_Days - absences` (so the `L` day
is paid), and in `UH Delhi` they are `M_Days - absences - vacant` (so the `V`
day is not paid). `V` is NOT "vacation": the client's own attendance sheet
counts it in its own `Total V` column, separately from any leave, and their
attendance sheet for a file that has both carries `Total V` and no `Total L`
at all.

Letters are read whatever their case, their spaces and their brackets, so
`(L)` is `L`, `[O]` is `O` and ` p ` is `P`. **Anything else is REPORTED for
that cell, and that one day is not imported.** An unknown letter is never read
as "present" - a guess about a day is a guess about a day's pay.

### The totals are a CHECK, not an input

`Total P`, `Total A`, `Total O`, `Total V`, `Total HD`, `Total H` are counted
from the day cells and COMPARED with what the sheet says. The client's files
carry other spellings too - `Total Absent`, `Present (P)`, `Leave (L)`,
`Absent`, `H(Holiday)`, `Week Off (O)` - and they are understood too. A column
that is not a total of the day cells (`Actual P`, `Remarks`) is not one.

A disagreement is REPORTED, naming the row:

> row 11: the sheet's "Total A" says 9 but the day cells count 8 - the totals
> and the day cells disagree, so the sheet is reported and not trusted

The day cells are still imported: the totals do not decide what happened on a
day, they only say whether the sheet agrees with itself. The client's own
`UH Delhi` file disagrees with itself in ten places out of 474 statements, and
an import that hid that would be hiding a mistake.

### What the answer says

A wide file answers with the five fields of the long format, and with these:

```json
{
  "inserted": 2340, "updated": 0, "duplicates": 0, "rejected": 1,
  "errors": [ { "row": 11, "message": "..." } ],
  "format": "wide",
  "sheet": "Attendence",
  "rows": 79,
  "rowsImported": 78,
  "unreadableCells": 0,
  "summaryMismatches": 10
}
```

| Field | Means |
|---|---|
| `rows` | the employee rows the sheet carried |
| `rowsImported` | the rows that matched an employee of this tenant |
| `unreadableCells` | cells whose status could not be read - never guessed |
| `summaryMismatches` | the sheet's own totals that disagree with the cells they count |
| `errors` | every problem, each naming the row it is on |

`row` is the row of the SHEET, as a spreadsheet counts it, so the operator can
find the cell that is wrong.

## The code

- `apps/api/src/attendance/wide-attendance.ts` - the wide format: the shape
  rule, the vocabulary, the totals check. No database, no framework.
- `apps/api/src/attendance/attendance.service.ts` - the import: the long
  format, the wide format, and the write they share.
