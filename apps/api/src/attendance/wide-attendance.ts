/**
 * The client's WIDE attendance format.
 *
 * The client does not send one row per employee per day. They send a MATRIX:
 * one row per employee, one COLUMN PER DAY, and the status of that day in
 * the cell:
 *
 *   Name | Location | DOJ | Emp Code | Remarks | 2026-11-01 | 2026-11-02 | ... | Total P | Total A | ...
 *
 * The sheet is called whatever the month happened to be called - `Attendence`,
 * `Attendance`, `Sheet1`, `Sheet2` - so it is found BY ITS SHAPE and never by
 * its name. A file that carries the long headers (`employee_code`, `date`,
 * `status`) is still read as the long format, exactly as before.
 *
 * THREE RULES, and every one of them is about NOT GUESSING:
 *
 *  1. THE SHEET IS FOUND BY SHAPE. A sheet is the attendance sheet when it
 *     has a column that names an employee, a run of columns whose headers
 *     are DATES, and cells that hold day codes. The name is never consulted.
 *
 *  2. A DAY CELL IS READ, NEVER GUESSED. The client's letters map onto the
 *     engine's own `DayStatus` (see `WIDE_DAY_STATUS`). A cell that is not
 *     one of those letters is REPORTED for that cell and that day is not
 *     imported: an unknown letter is not "present".
 *
 *  3. THE SHEET'S OWN TOTALS ARE A CHECK, NOT AN INPUT. `Total P`, `Total A`,
 *     `Total O`, `Total V`, `Total HD`, `Total H` are counted from the day
 *     cells and COMPARED with what the sheet says. A disagreement is
 *     REPORTED - the client's own file disagrees with itself in ten places,
 *     and an import that hid that would be hiding a mistake.
 */
import type { DayStatus } from '@hrms/payroll-engine';

/** A sheet as a workbook carries it: raw cells, in rows and columns. */
export interface WideSheet {
  name: string;
  rows: ReadonlyArray<ReadonlyArray<unknown>>;
}

/**
 * The client's day codes, and the engine's status each one means.
 *
 * These are the CLIENT's shorthands, read against the client's own payroll
 * sheets (the same workbooks carry a salary sheet beside the attendance
 * sheet, and it says what each code was worth):
 *
 *   P  present       A  absent       O  week off     H  holiday
 *   HD half day      L  leave        V  vacant
 *
 * `L` is the leave the client avails from the leave balance: their payroll
 * sheet records it under "Availed Leave CL" and their paid days INCLUDE it,
 * so it is paid leave.
 *
 * `V` is the client's "Vacant" day: their payroll sheet counts it under
 * "Vacant" (in one file the very same column is headed "Vacant days / Leave
 * Wo Pay") and their paid days EXCLUDE it, so it is leave WITHOUT pay. It is
 * not "vacation": their own attendance sheet counts `V` in its own `Total V`
 * column, separately from any leave.
 *
 * Both readings come from the client's own arithmetic, not from a guess:
 * in `04-Mee Mee` the paid days are exactly `M_Days - absences` (so the `L`
 * day is paid), and in `UH Delhi` the paid days are `M_Days - absences -
 * vacant` (so the `V` day is not paid).
 */
export const WIDE_DAY_STATUS: Readonly<Record<string, DayStatus>> = Object.freeze({
  P: 'PRESENT',
  A: 'ABSENT',
  O: 'WEEKLY_OFF',
  H: 'HOLIDAY',
  HD: 'HALF_DAY',
  L: 'PAID_LEAVE',
  V: 'LOP_LEAVE',
});

/** The client's day codes, in the order the sheets list them. */
export const WIDE_DAY_CODES: readonly string[] = Object.freeze(Object.keys(WIDE_DAY_STATUS));

/** How many day columns a sheet must carry before it is an attendance sheet. */
export const MIN_WIDE_DAY_COLUMNS = 3;

/** The identity column: the client's spellings of "the employee's code". */
const CODE_HEADERS: ReadonlySet<string> = new Set([
  'employeecode',
  'empcode',
  'empno',
  'employeeno',
  'employeeid',
  'empid',
  'code',
]);

/**
 * The summary columns, and the day code each one counts.
 *
 * The keys are the header with everything but letters and digits removed and
 * the case folded, so `Total P`, `total_p` and `TotalP` are one column. A
 * `Total ...` header is looked up after the word `total` is removed, so
 * `Total Absent` counts the `A` days.
 */
const SUMMARY_LABELS: Readonly<Record<string, string>> = Object.freeze({
  p: 'P',
  present: 'P',
  presentp: 'P',
  ppresent: 'P',
  a: 'A',
  absent: 'A',
  absenta: 'A',
  aabsent: 'A',
  o: 'O',
  weekoff: 'O',
  weekoffo: 'O',
  weeklyoff: 'O',
  weeklyoffo: 'O',
  h: 'H',
  holiday: 'H',
  holidayh: 'H',
  hholiday: 'H',
  hd: 'HD',
  halfday: 'HD',
  halfdayhd: 'HD',
  hdhalfday: 'HD',
  l: 'L',
  leave: 'L',
  leavel: 'L',
  lleave: 'L',
  v: 'V',
  vacant: 'V',
  vacantv: 'V',
  vvacant: 'V',
  vacation: 'V',
  vacationv: 'V',
  vvacation: 'V',
});

/** A day column: the column, and the day it holds. */
export interface WideDayColumn {
  index: number;
  date: string;
}

/** A summary column: the column, the label it carries, and what it counts. */
export interface WideSummaryColumn {
  index: number;
  label: string;
  code: string;
}

/** Where the attendance lives in a sheet. */
export interface WideSheetLayout {
  sheet: WideSheet;
  /** The row that carries the identity headers (`Emp Code`). */
  headerRowIndex: number;
  /** The row that carries the day headers (the dates). */
  labelRowIndex: number;
  /** The first row that carries an employee. */
  dataStartRowIndex: number;
  /** The column that carries the employee's code. */
  codeColumnIndex: number;
  dayColumns: WideDayColumn[];
  summaryColumns: WideSummaryColumn[];
}

/** One employee of a wide sheet, and the days the sheet says about them. */
export interface WideEmployeeRow {
  /** The row of the SHEET (the header is row 1), as a spreadsheet counts. */
  row: number;
  code: string;
  days: { date: string; status: DayStatus }[];
}

/** What reading a wide sheet found. */
export interface WideAttendanceRead {
  rows: WideEmployeeRow[];
  /** Every problem, each naming the row it is on. */
  errors: { row: number; message: string }[];
  /** Cells whose status could not be read (never guessed). */
  unreadableCells: number;
  /** The sheet's own totals that disagree with the counted cells. */
  summaryMismatches: number;
  /** The totals that were checked (one per row per total). */
  summaryStatements: number;
}

// ---------------------------------------------------------------------------
// Cells
// ---------------------------------------------------------------------------

/** The text of a cell, or '' when the cell is empty. */
export function cellText(cell: unknown): string {
  if (cell === null || cell === undefined) return '';
  if (cell instanceof Date) return cell.toISOString().slice(0, 10);
  if (typeof cell === 'boolean') return cell ? 'true' : 'false';
  return String(cell).trim();
}

/**
 * A date as the client writes it, or null when the cell is not a date.
 *
 * The workbooks write dates in four ways: as a spreadsheet date cell
 * (`2026-11-01`), as `2026-11-01`, as `11/13/2026` and as `01.12.2025`. The
 * client's own files write day-first (`19-11-2026`, `01.12.2025` are a day
 * and a month), so a slash date is read day-first - EXCEPT when the first
 * part cannot be a day (`11/13/2026` is the thirteenth of November, because
 * thirteen is not a month).
 *
 * A date outside 1900..2100 is not a date: a spreadsheet's zero date
 * (`1899-12-31`) is what an empty date-formatted cell reads as.
 */
export function parseWideDayDate(cell: unknown): string | null {
  if (cell instanceof Date) {
    return buildDate(cell.getUTCFullYear(), cell.getUTCMonth() + 1, cell.getUTCDate());
  }
  if (typeof cell !== 'string') return null;
  const text = cell.trim();
  if (text === '') return null;

  const iso = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(text);
  if (iso) {
    return buildDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  }

  const parts = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(text);
  if (parts) {
    const first = Number(parts[1]);
    const second = Number(parts[2]);
    const year = Number(parts[3]);
    // A first part that cannot be a day means the date is month-first.
    const [day, month] = second > 12 ? [second, first] : [first, second];
    return buildDate(year, month, day);
  }
  return null;
}

/** A date, or null when it is not a date that could be a working day. */
function buildDate(year: number, month: number, day: number): string | null {
  if (!Number.isInteger(year) || year < 1900 || year > 2100) return null;
  if (!Number.isInteger(month) || month < 1 || month > 12) return null;
  if (!Number.isInteger(day) || day < 1 || day > 31) return null;
  const stamp = Date.UTC(year, month - 1, day);
  const back = new Date(stamp);
  // A day that does not exist (the 30th of February) is not a day.
  if (back.getUTCFullYear() !== year || back.getUTCMonth() + 1 !== month || back.getUTCDate() !== day) {
    return null;
  }
  return `${year.toString().padStart(4, '0')}-${month.toString().padStart(2, '0')}-${day.toString().padStart(2, '0')}`;
}

/** What a day cell says. */
export type WideCellReading =
  | { kind: 'empty' }
  | { kind: 'code'; code: string; status: DayStatus }
  | { kind: 'unreadable'; text: string };

/**
 * A day cell, read.
 *
 * The client's letters are read case-insensitively, with the whitespace and
 * the brackets tolerated: `(L)` is `L`, ` p ` is `P`. Anything else is
 * UNREADABLE - and an unreadable cell is reported, never read as "present".
 */
export function readWideDayCell(cell: unknown): WideCellReading {
  const text = cellText(cell);
  if (text === '') return { kind: 'empty' };
  const code = text.toUpperCase().replace(/[\s()[\]{}]/g, '');
  const status = WIDE_DAY_STATUS[code];
  if (status) return { kind: 'code', code, status };
  return { kind: 'unreadable', text };
}

// ---------------------------------------------------------------------------
// The shape of a sheet
// ---------------------------------------------------------------------------

/** A header, folded to letters and digits only: `Emp Code` -> `empcode`. */
export function normaliseHeader(cell: unknown): string {
  return cellText(cell).toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * The day columns of a row, if that row is a row of day headers.
 *
 * A row of day headers is a RUN of columns whose headers are dates. The
 * longest such run is taken, because a run is what a calendar looks like:
 * one column per day, side by side.
 */
function readDayColumns(row: ReadonlyArray<unknown>): WideDayColumn[] {
  const parsed: (WideDayColumn | null)[] = row.map((cell, index) => {
    const date = parseWideDayDate(cell);
    return date === null ? null : { index, date };
  });

  let bestStart = -1;
  let bestLength = 0;
  let runStart = -1;
  let runLength = 0;
  parsed.forEach((column, index) => {
    if (column === null) {
      runStart = -1;
      runLength = 0;
      return;
    }
    if (runStart < 0) {
      runStart = index;
      runLength = 1;
    } else {
      runLength += 1;
    }
    if (runLength > bestLength) {
      bestLength = runLength;
      bestStart = runStart;
    }
  });

  if (bestLength < MIN_WIDE_DAY_COLUMNS) return [];
  const columns: WideDayColumn[] = [];
  for (let index = bestStart; index < bestStart + bestLength; index += 1) {
    const column = parsed[index];
    if (column !== null && column !== undefined) columns.push(column);
  }
  return columns;
}

/**
 * The summary columns of a row: the columns AFTER the day columns whose
 * label says what they count.
 *
 * Only the columns after the day columns are considered, so a column called
 * `H` in the middle of the sheet is never mistaken for a total.
 */
function readSummaryColumns(row: ReadonlyArray<unknown>, afterIndex: number): WideSummaryColumn[] {
  const columns: WideSummaryColumn[] = [];
  for (let index = afterIndex + 1; index < row.length; index += 1) {
    const label = cellText(row[index]);
    if (label === '') continue;
    const code = summaryCode(label);
    if (code === null) continue;
    columns.push({ index, label, code });
  }
  return columns;
}

/**
 * The day code a summary label counts, or null when the label is not a
 * total.
 *
 * `Total P` counts the `P` days, `Total Absent` counts the `A` days,
 * `Present (P)` counts the `P` days, `Week Off (O)` counts the `O` days.
 * `Actual P` counts nothing: it is not a total of the day cells.
 */
export function summaryCode(label: string): string | null {
  const key = label.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (key === '') return null;
  const direct = SUMMARY_LABELS[key];
  if (direct !== undefined) return direct;
  if (key.startsWith('total')) {
    const rest = key.slice('total'.length);
    const afterTotal = SUMMARY_LABELS[rest];
    if (afterTotal !== undefined) return afterTotal;
  }
  return null;
}

/**
 * Does this sheet hold attendance?
 *
 * A sheet is the attendance sheet when it has an identity column, a run of
 * day columns, and day cells that hold the client's letters. A salary sheet
 * with a column per month has the first two and fails the third.
 */
function matchWideSheet(sheet: WideSheet): WideSheetLayout | null {
  const rows = sheet.rows;
  if (rows.length < 2) return null;

  // 1. The identity column, and the row that carries it.
  let headerRowIndex = -1;
  let codeColumnIndex = -1;
  for (let index = 0; index < Math.min(rows.length, 8); index += 1) {
    const row = rows[index] ?? [];
    for (let column = 0; column < row.length; column += 1) {
      if (CODE_HEADERS.has(normaliseHeader(row[column]))) {
        headerRowIndex = index;
        codeColumnIndex = column;
        break;
      }
    }
    if (headerRowIndex >= 0) break;
  }
  if (headerRowIndex < 0) return null;

  // 2. The day columns. They are in the header row, or in the row below it
  //    (a sheet may carry a label row and then a row of dates).
  let labelRowIndex = -1;
  let dayColumns: WideDayColumn[] = [];
  for (const candidate of [headerRowIndex, headerRowIndex + 1]) {
    const row = rows[candidate];
    if (!row) continue;
    const columns = readDayColumns(row);
    if (columns.length > dayColumns.length) {
      dayColumns = columns;
      labelRowIndex = candidate;
    }
  }
  if (labelRowIndex < 0 || dayColumns.length < MIN_WIDE_DAY_COLUMNS) return null;

  const lastDayIndex = dayColumns[dayColumns.length - 1]!.index;
  const summaryColumns = readSummaryColumns(rows[labelRowIndex] ?? [], lastDayIndex);
  const dataStartRowIndex = labelRowIndex + 1;

  // 3. The cells must actually carry day codes.
  if (!hasDayCodes(rows, dayColumns, dataStartRowIndex)) return null;

  return {
    sheet,
    headerRowIndex,
    labelRowIndex,
    dataStartRowIndex,
    codeColumnIndex,
    dayColumns,
    summaryColumns,
  };
}

/** Do the day columns hold the client's letters? */
function hasDayCodes(
  rows: ReadonlyArray<ReadonlyArray<unknown>>,
  dayColumns: WideDayColumn[],
  dataStartRowIndex: number,
): boolean {
  const limit = Math.min(rows.length, dataStartRowIndex + 25);
  for (let index = dataStartRowIndex; index < limit; index += 1) {
    const row = rows[index] ?? [];
    for (const column of dayColumns) {
      const reading = readWideDayCell(row[column.index]);
      if (reading.kind === 'code') return true;
    }
  }
  return false;
}

/**
 * The attendance sheet of a workbook, found BY ITS SHAPE.
 *
 * Every sheet is looked at and the best-shaped one wins: the sheet with the
 * most day columns, then the one with the most summary columns, then the one
 * with the most employees. The sheet's NAME is never consulted - the client
 * calls it `Attendence`, `Attendance`, `Sheet1` or `Sheet2` from one month to
 * the next.
 */
export function detectWideAttendanceSheet(sheets: readonly WideSheet[]): WideSheetLayout | null {
  let best: WideSheetLayout | null = null;
  for (const sheet of sheets) {
    const layout = matchWideSheet(sheet);
    if (layout === null) continue;
    if (best === null || isBetterLayout(layout, best)) best = layout;
  }
  return best;
}

/** Is this layout a better attendance sheet than that one? */
function isBetterLayout(candidate: WideSheetLayout, best: WideSheetLayout): boolean {
  if (candidate.dayColumns.length !== best.dayColumns.length) {
    return candidate.dayColumns.length > best.dayColumns.length;
  }
  if (candidate.summaryColumns.length !== best.summaryColumns.length) {
    return candidate.summaryColumns.length > best.summaryColumns.length;
  }
  return countRows(candidate) > countRows(best);
}

/** How many employee rows a layout carries. */
function countRows(layout: WideSheetLayout): number {
  let count = 0;
  const rows = layout.sheet.rows;
  for (let index = layout.dataStartRowIndex; index < rows.length; index += 1) {
    const row = rows[index] ?? [];
    if (cellText(row[layout.codeColumnIndex]) !== '') count += 1;
  }
  return count;
}

// ---------------------------------------------------------------------------
// Reading the sheet
// ---------------------------------------------------------------------------

/**
 * Read the attendance of a wide sheet.
 *
 * Every problem is REPORTED and named by the row it is on:
 *
 *   • a cell that is not one of the client's letters is unreadable, and that
 *     ONE day is not imported (the rest of the row is);
 *   • a total that disagrees with the cells it counts is a disagreement,
 *     and it is reported - the day cells are still imported, because the
 *     totals are a CHECK and not an input;
 *   • a row with no employee code is not a record.
 */
export function readWideAttendance(layout: WideSheetLayout): WideAttendanceRead {
  const rows = layout.sheet.rows;
  const employees: WideEmployeeRow[] = [];
  const errors: { row: number; message: string }[] = [];
  let unreadableCells = 0;
  let summaryMismatches = 0;
  let summaryStatements = 0;

  for (let index = layout.dataStartRowIndex; index < rows.length; index += 1) {
    const row = rows[index] ?? [];
    const sheetRow = index + 1;
    const code = cellText(row[layout.codeColumnIndex]);

    const days: { date: string; status: DayStatus }[] = [];
    const counts = new Map<string, number>();
    let carriesDays = false;

    for (const column of layout.dayColumns) {
      const cell = row[column.index];
      const reading = readWideDayCell(cell);
      if (reading.kind === 'empty') continue;
      carriesDays = true;
      if (reading.kind === 'unreadable') {
        unreadableCells += 1;
        errors.push({
          row: sheetRow,
          message:
            `unreadable status "${reading.text}" on ${column.date} - the day was NOT imported ` +
            '(an unknown letter is never read as present)',
        });
        continue;
      }
      days.push({ date: column.date, status: reading.status });
      counts.set(reading.code, (counts.get(reading.code) ?? 0) + 1);
    }

    if (code === '') {
      // A row with no employee code is not an employee. A row that carries no
      // day either is not an attendance row at all (a workbook often ends
      // with a few of them) and is passed over in silence.
      if (carriesDays) {
        errors.push({
          row: sheetRow,
          message: 'missing employee code - the row was NOT imported',
        });
      }
      continue;
    }

    // The sheet's own totals are a CHECK: count what the cells say and
    // compare with what the sheet says.
    for (const summary of layout.summaryColumns) {
      const stated = cellCount(row[summary.index]);
      if (stated === null) continue;
      summaryStatements += 1;
      const counted = counts.get(summary.code) ?? 0;
      if (counted !== stated) {
        summaryMismatches += 1;
        errors.push({
          row: sheetRow,
          message:
            `the sheet's "${summary.label}" says ${stated} but the day cells count ${counted} - ` +
            'the totals and the day cells disagree, so the sheet is reported and not trusted',
        });
      }
    }

    employees.push({ row: sheetRow, code, days });
  }

  return { rows: employees, errors, unreadableCells, summaryMismatches, summaryStatements };
}

/**
 * A cell read as a whole number, or null when it is not one.
 *
 * A total that is not a number is not a total to compare with: it is passed
 * over rather than reported as a disagreement.
 */
function cellCount(cell: unknown): number | null {
  const text = cellText(cell);
  if (text === '') return null;
  const value = Number(text);
  if (!Number.isFinite(value)) return null;
  if (!Number.isInteger(value)) return null;
  return value;
}
