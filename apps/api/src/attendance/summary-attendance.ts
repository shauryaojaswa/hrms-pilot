/**
 * The client's SUMMARY attendance format.
 *
 * Beside the wide matrix (one column per day, see `wide-attendance.ts`) the
 * owner's workbooks carry a SUMMARY sheet: one row per employee, and a column
 * per COUNT of the month - worked days, week offs, holidays, paid offs,
 * leaves, a leave adjustment and the payable days.
 *
 *   Employee Code | Employee Name | Worked Days | Weekend | Holidays | Paid Off | Leaves | Payable Days
 *
 * The sheet is found BY ITS SHAPE, never by its name: a header row (in the
 * first 15 rows) that carries an employee name or code column and enough
 * day-count columns is a summary header. A wide date matrix - a row with a
 * run of seven or more date / day-of-month columns - is NOT a summary sheet,
 * even when its totals happen to carry summary words.
 *
 * THREE RULES, all of them about NOT GUESSING:
 *
 *  1. A COUNT IS READ, NEVER INVENTED. A count cell must be a numeric cell or
 *     a numeric string (`21`, `21.5`). `N/A`, `-`, `P`, `Absent` are REPORTED
 *     (`COUNT_NOT_NUMERIC`) and the field is left empty - never read as 0.
 *     A negative count is an error (only the leave adjustment is signed), and
 *     a fraction that is not a whole or a half day is reported as unusual.
 *
 *  2. THE SHEET'S `Payable Days` IS A CHECK, NEVER AN INPUT. The day-count
 *     columns are summed:
 *
 *       computedPayable = workedDays + weekend + holidays + paidOff + leaves
 *                         + (leaveAdjustment ?? 0)
 *
 *     A null component counts as 0 ONLY when at least one component was
 *     present; `componentsPresent` says how many were non-null. The stated
 *     payable days are NEVER overwritten with the computed sum, nor the other
 *     way round: both are returned on every row, and a disagreement is a
 *     `PAYABLE_DAYS_MISMATCH` (error, row not usable as input).
 *
 *  3. THE `P_Days` RULE (the one header that means two things). `P_Days` is
 *     written on sheets that mean payable days and on sheets that mean worked
 *     days. It is never read by the letter `P` - only the WHOLE header label
 *     is matched, and the resolution is fixed:
 *
 *       • `Worked Days`   is worked days, when the sheet carries it;
 *       • `Payable Days`  is payable days, when the sheet carries it;
 *       • `P_Days`        is PAYABLE days - never worked days. When a
 *         `Payable Days` column is already mapped, `P_Days` is reported as
 *         ambiguous and ignored;
 *       • when `P_Days` is mapped and the sheet carries no `Worked Days`,
 *         worked days is left NULL and reported (`WORKED_DAYS_MISSING`) -
 *         it is never filled from `P_Days`.
 *
 * Nothing here touches a database or the network: the sheet comes in as a
 * `WorkbookSheet` (the rows `readWorkbook` read) and the answer is plain data.
 */
import type { WorkbookCell, WorkbookSheet } from '@hrms/importers';

// ---------------------------------------------------------------------------
// The answer
// ---------------------------------------------------------------------------

/** The columns of a summary sheet this reader understands. */
export type SummaryField =
  | 'employeeCode'
  | 'employeeName'
  | 'workedDays'
  | 'weekend'
  | 'holidays'
  | 'paidOff'
  | 'leaves'
  | 'leaveAdjustment'
  | 'lopDays'
  | 'payableDays'
  | 'monthDays';

export type SummarySeverity = 'error' | 'warning';

/** A problem of one row (or of one column of a row). */
export interface SummaryIssue {
  code: string;
  field: string | null;
  severity: SummarySeverity;
  message: string;
}

/** A problem of the sheet: a skipped row, a column that was ignored. */
export interface SummarySheetIssue extends SummaryIssue {
  /** The row of the sheet, as a spreadsheet counts it, or null for a column. */
  row: number | null;
}

/** One employee of a summary sheet, and the counts the sheet states. */
export interface SummaryRow {
  /** The row of the SHEET, as a spreadsheet counts it. */
  row: number;
  employeeCode: string | null;
  employeeName: string | null;
  workedDays: number | null;
  weekend: number | null;
  holidays: number | null;
  paidOff: number | null;
  leaves: number | null;
  leaveAdjustment: number | null;
  lopDays: number | null;
  /** What the sheet STATES - never replaced by the computed sum. */
  payableDays: number | null;
  monthDays: number | null;
  /** What the day-count components sum to - never replaces the stated value. */
  computedPayableDays: number | null;
  /** How many of the six components above were non-null. */
  componentsPresent: number;
  /**
   * True only when the row carries no error and at least one day count
   * (worked days, or one of the components of the payable sum).
   */
  usableAsInput: boolean;
  issues: SummaryIssue[];
}

/** How much of the sheet could be used, and how its own check came out. */
export interface SummaryCoverage {
  /** Employee rows read (skipped rows are not counted). */
  rows: number;
  /** Rows that are usable as input. */
  usableRows: number;
  /** Rows that state a payable days value. */
  payableStatements: number;
  /** Rows whose stated payable days disagree with the components. */
  payableMismatches: number;
  /** Rows that carry neither a component nor a payable days value. */
  rowsWithoutCounts: number;
}

/** What reading a summary sheet found. */
export interface SummaryParseResult {
  kind: 'SUMMARY' | 'NOT_SUMMARY';
  /** The header row (1-based), or null when the sheet is not a summary. */
  headerRow: number | null;
  /** `YYYY-MM`, only when the sheet says the month EXPLICITLY. */
  periodMonth?: string;
  rows: SummaryRow[];
  /** Sheet-level problems: skipped rows, ignored columns, ambiguous headers. */
  issues: SummarySheetIssue[];
  coverage: SummaryCoverage;
}

/** Does this sheet look like a summary attendance sheet? */
export interface SummaryShapeCheck {
  isSummary: boolean;
  headerRow: number | null;
  /** `SUMMARY`, `WIDE_DATE_MATRIX` or `NO_SUMMARY_HEADER`. */
  reason: string;
}

export interface SummaryParseOptions {
  /** The days the period should have, when the caller knows them. */
  expectedDaysInPeriod?: number;
}

// ---------------------------------------------------------------------------
// The shape of a summary sheet
// ---------------------------------------------------------------------------

/** How many rows are searched for the header row. */
const HEADER_SEARCH_ROWS = 15;

/** How many recognised headers a summary header row carries at least. */
const MIN_SUMMARY_HEADERS = 5;

/** How many day-count columns a summary header row carries at least. */
const MIN_DAY_COUNT_COLUMNS = 3;

/** How many date / day-of-month columns in a run make a row a wide matrix. */
const WIDE_DATE_COLUMNS = 7;

/** The day-count columns the shape rule counts (payable days included). */
const DAY_COUNT_FIELDS: readonly SummaryField[] = [
  'workedDays',
  'weekend',
  'holidays',
  'paidOff',
  'leaves',
  'payableDays',
];

/** The components that make up the computed payable days. */
const COMPONENT_FIELDS: ReadonlySet<string> = new Set([
  'workedDays',
  'weekend',
  'holidays',
  'paidOff',
  'leaves',
  'leaveAdjustment',
]);

/** The ratio of a row's cells that must be header cells to call it a header. */
const REPEATED_HEADER_RATIO = 0.6;

/**
 * The header labels, folded to lowercase letters and digits only, and the
 * field each one means (`Emp Code` -> `empcode` -> employeeCode).
 *
 * These are the OWNER's spellings. `H` is holidays and `WO` is paid off on
 * the owner's sheets; `Week Off` / `Weekly Off` are the weekend. A letter is
 * never guessed: only a whole header label is matched.
 */
const HEADER_LABELS: Readonly<Record<string, SummaryField | 'pDays'>> = Object.freeze({
  employeecode: 'employeeCode',
  empcode: 'employeeCode',
  code: 'employeeCode',
  employeename: 'employeeName',
  name: 'employeeName',
  workeddays: 'workedDays',
  weekend: 'weekend',
  weeklyoff: 'weekend',
  weekoff: 'weekend',
  holidays: 'holidays',
  holiday: 'holidays',
  h: 'holidays',
  paidoff: 'paidOff',
  wo: 'paidOff',
  leaves: 'leaves',
  paidleave: 'leaves',
  leaveadjustmentfrombalance: 'leaveAdjustment',
  payabledays: 'payableDays',
  pdays: 'pDays',
  lop: 'lopDays',
  lossofpay: 'lopDays',
  mdays: 'monthDays',
  daysinmonth: 'monthDays',
  monthdays: 'monthDays',
});

/** A header column of the sheet: where it is, what it says, what it means. */
interface RecognisedHeader {
  index: number;
  label: string;
  match: SummaryField | 'pDays';
}

/** A row that looks like the summary header. */
interface HeaderCandidate {
  rowIndex: number;
  recognised: RecognisedHeader[];
}

/** Where the header is, or why there is none. */
type HeaderSearch =
  | { kind: 'summary'; candidate: HeaderCandidate }
  | { kind: 'wide' }
  | { kind: 'none' };

/** The columns of the header, resolved to fields. */
interface ColumnMapping {
  byField: Partial<Record<SummaryField, number>>;
  labelByColumn: Map<number, string>;
  mappedIndexes: Set<number>;
  ignoredIndexes: Set<number>;
  issues: SummarySheetIssue[];
}

// ---------------------------------------------------------------------------
// Cells and labels
// ---------------------------------------------------------------------------

/** The text of a cell, or '' when it is missing or empty. */
function cellText(cell: WorkbookCell | undefined): string {
  if (cell === undefined) return '';
  return cell.text.trim();
}

/** A label folded to what it means: `P_Days` -> `pdays`. */
function foldLabel(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** What a header label means, or null when it is not a summary header. */
function summaryFieldOfHeader(text: string): SummaryField | 'pDays' | null {
  const key = foldLabel(text);
  if (key === '') return null;
  const direct = HEADER_LABELS[key];
  if (direct !== undefined) return direct;
  // "LEAVE ADJUSTMENT FROM BALANCE" and its shorter spellings.
  if (key.startsWith('leaveadjustment')) return 'leaveAdjustment';
  return null;
}

/** A numeric string, and nothing else: `21`, `21.5`, `-1`, `+.5`. */
const NUMERIC_TEXT = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;

type CountReading =
  | { kind: 'empty' }
  | { kind: 'number'; value: number }
  | { kind: 'not-numeric' };

/**
 * A count cell, read strictly.
 *
 * A numeric cell or a numeric string is a count. Anything else - a word, a
 * dash, `N/A`, a date, a boolean, a spreadsheet error - is NOT a count and is
 * never turned into 0.
 */
function readCount(cell: WorkbookCell | undefined): CountReading {
  if (cell === undefined || cell.kind === 'EMPTY') return { kind: 'empty' };
  const text = cell.text.trim();
  if (text === '') return { kind: 'empty' };
  if (cell.kind === 'NUMBER') {
    const value = typeof cell.raw === 'number' ? cell.raw : Number(text);
    if (Number.isFinite(value)) return { kind: 'number', value };
    return { kind: 'not-numeric' };
  }
  if (cell.kind === 'TEXT' && NUMERIC_TEXT.test(text)) {
    const value = Number(text);
    if (Number.isFinite(value)) return { kind: 'number', value };
  }
  return { kind: 'not-numeric' };
}

/** Is a value a whole day or a half day? A quarter day is unusual. */
function isWholeOrHalf(value: number): boolean {
  const doubled = value * 2;
  return Math.abs(doubled - Math.round(doubled)) <= 1e-9;
}

/** The text of an identifier cell, or null when it is empty. */
function readText(row: readonly WorkbookCell[], column: number | undefined): string | null {
  if (column === undefined) return null;
  const text = cellText(row[column]);
  return text === '' ? null : text;
}

// ---------------------------------------------------------------------------
// Finding the header
// ---------------------------------------------------------------------------

/**
 * The summary header of a row, when the row carries one.
 *
 * A row is the header when it has at least five recognised headers, one of
 * them an employee name or code, and at least three of the day-count columns
 * (worked days, weekend, holidays, paid off, leaves, payable days - and
 * `P_Days` counts as payable days here).
 */
function readCandidate(row: readonly WorkbookCell[], rowIndex: number): HeaderCandidate | null {
  const recognised: RecognisedHeader[] = [];
  row.forEach((cell, index) => {
    const label = cellText(cell);
    const match = summaryFieldOfHeader(label);
    if (match !== null) recognised.push({ index, label, match });
  });
  if (recognised.length < MIN_SUMMARY_HEADERS) return null;

  const fields = new Set(recognised.map((entry) => entry.match));
  if (!fields.has('employeeCode') && !fields.has('employeeName')) return null;

  const countFields = DAY_COUNT_FIELDS.filter(
    (field) => fields.has(field) || (field === 'payableDays' && fields.has('pDays')),
  );
  if (countFields.length < MIN_DAY_COUNT_COLUMNS) return null;

  return { rowIndex, recognised };
}

/** A date-like header: a date cell, a date text, or a day of the month. */
function isDateLikeCell(cell: WorkbookCell | undefined, allowDayNumbers: boolean): boolean {
  if (cell === undefined || cell.kind === 'EMPTY') return false;
  if (cell.kind === 'DATE') return true;
  const text = cell.text.trim();
  if (cell.kind === 'NUMBER') {
    if (!allowDayNumbers) return false;
    const value = typeof cell.raw === 'number' ? cell.raw : Number(text);
    return Number.isInteger(value) && value >= 1 && value <= 31;
  }
  if (cell.kind !== 'TEXT') return false;
  if (/^\d{4}[-/.]\d{1,2}([-/.]\d{1,2})?$/.test(text)) return true;
  if (/^\d{1,2}[-/.]\d{1,2}[-/.]\d{4}$/.test(text)) return true;
  return allowDayNumbers && /^\d{1,2}$/.test(text) && Number(text) >= 1 && Number(text) <= 31;
}

/** The longest run of date-like columns of a row. */
function longestDateRun(row: readonly WorkbookCell[], allowDayNumbers: boolean): number {
  let best = 0;
  let run = 0;
  for (const cell of row) {
    if (isDateLikeCell(cell, allowDayNumbers)) {
      run += 1;
      if (run > best) best = run;
    } else {
      run = 0;
    }
  }
  return best;
}

/**
 * Is this row (or the row below it) a wide date matrix?
 *
 * The header row itself may carry day-of-month numbers (`1 .. 31`); the row
 * below is only ever checked for REAL dates, because a data row is full of
 * numbers that are counts, not days.
 */
function isWideDateMatrix(rows: ReadonlyArray<ReadonlyArray<WorkbookCell>>, rowIndex: number): boolean {
  if (longestDateRun(rows[rowIndex] ?? [], true) >= WIDE_DATE_COLUMNS) return true;
  const below = rows[rowIndex + 1];
  return below !== undefined && longestDateRun(below, false) >= WIDE_DATE_COLUMNS;
}

/** Is this row a run of real dates, with no summary shape at all? */
function isStrictWideDateRow(row: readonly WorkbookCell[]): boolean {
  return longestDateRun(row, false) >= WIDE_DATE_COLUMNS;
}

/** Find the summary header, or the reason there is none. */
function findSummaryHeader(sheet: WorkbookSheet): HeaderSearch {
  const rows = sheet.rows;
  const limit = Math.min(rows.length, HEADER_SEARCH_ROWS);
  let sawWideDates = false;
  for (let index = 0; index < limit; index += 1) {
    const row = rows[index] ?? [];
    const candidate = readCandidate(row, index);
    if (candidate !== null) {
      if (isWideDateMatrix(rows, index)) return { kind: 'wide' };
      return { kind: 'summary', candidate };
    }
    if (isStrictWideDateRow(row)) sawWideDates = true;
  }
  return sawWideDates ? { kind: 'wide' } : { kind: 'none' };
}

/**
 * Does this sheet look like a summary attendance sheet?
 *
 * The answer names the header row (1-based) when it does, and says
 * `WIDE_DATE_MATRIX` when the row is really a calendar, not a summary.
 */
export function looksLikeSummaryAttendance(sheet: WorkbookSheet): SummaryShapeCheck {
  const found = findSummaryHeader(sheet);
  if (found.kind === 'wide') {
    return { isSummary: false, headerRow: null, reason: 'WIDE_DATE_MATRIX' };
  }
  if (found.kind === 'none') {
    return { isSummary: false, headerRow: null, reason: 'NO_SUMMARY_HEADER' };
  }
  return { isSummary: true, headerRow: found.candidate.rowIndex + 1, reason: 'SUMMARY' };
}

// ---------------------------------------------------------------------------
// Resolving the columns
// ---------------------------------------------------------------------------

/**
 * Resolve the recognised headers to fields, with the `P_Days` rule.
 *
 * Every conflict is REPORTED and the first column of a field wins: a second
 * column that means the same thing is ignored (never silently merged).
 */
function resolveColumns(
  recognised: readonly RecognisedHeader[],
  headerRow: number,
): ColumnMapping {
  const byField: Partial<Record<SummaryField, number>> = {};
  const labelByColumn = new Map<number, string>();
  const mappedIndexes = new Set<number>();
  const ignoredIndexes = new Set<number>();
  const issues: SummarySheetIssue[] = [];
  const pDays: RecognisedHeader[] = [];

  for (const entry of recognised) {
    if (entry.match === 'pDays') {
      pDays.push(entry);
      continue;
    }
    const existing = byField[entry.match];
    if (existing !== undefined) {
      ignoredIndexes.add(entry.index);
      issues.push({
        code: 'DUPLICATE_COLUMN',
        row: headerRow,
        field: entry.match,
        severity: 'warning',
        message:
          `the headers "${labelByColumn.get(existing) ?? ''}" and "${entry.label}" both mean ` +
          `${entry.match} - the second column was ignored`,
      });
      continue;
    }
    byField[entry.match] = entry.index;
    labelByColumn.set(entry.index, entry.label);
    mappedIndexes.add(entry.index);
  }

  if (pDays.length > 0) {
    const first = pDays[0]!;
    if (byField.payableDays !== undefined) {
      for (const entry of pDays) {
        ignoredIndexes.add(entry.index);
        issues.push({
          code: 'P_DAYS_AMBIGUOUS',
          row: headerRow,
          field: 'payableDays',
          severity: 'warning',
          message: `"${entry.label}" is ambiguous and was ignored: the sheet already carries a Payable Days column`,
        });
      }
    } else {
      byField.payableDays = first.index;
      labelByColumn.set(first.index, first.label);
      mappedIndexes.add(first.index);
      issues.push({
        code: 'P_DAYS_AMBIGUOUS',
        row: headerRow,
        field: 'payableDays',
        severity: 'warning',
        message: `"${first.label}" is read as payable days, never as worked days`,
      });
      for (const entry of pDays.slice(1)) {
        ignoredIndexes.add(entry.index);
        issues.push({
          code: 'DUPLICATE_COLUMN',
          row: headerRow,
          field: 'payableDays',
          severity: 'warning',
          message: `"${entry.label}" repeats the payable days column - it was ignored`,
        });
      }
      if (byField.workedDays === undefined) {
        issues.push({
          code: 'WORKED_DAYS_MISSING',
          row: headerRow,
          field: 'workedDays',
          severity: 'warning',
          message:
            'the sheet carries P_Days but no Worked Days column - worked days is left empty, ' +
            'P_Days is never read as worked days',
        });
      }
    }
  }

  return { byField, labelByColumn, mappedIndexes, ignoredIndexes, issues };
}

/**
 * Report every column that carries data but was not mapped.
 *
 * The message names the COLUMN (by its header, or by its position when it has
 * none) and never a cell value: the data of an employee is not put into a
 * message.
 */
function reportUnmappedColumns(
  sheet: WorkbookSheet,
  headerIndex: number,
  mapping: ColumnMapping,
  issues: SummarySheetIssue[],
): void {
  const rows = sheet.rows;
  let width = 0;
  for (let index = headerIndex; index < rows.length; index += 1) {
    width = Math.max(width, rows[index]?.length ?? 0);
  }
  const header = rows[headerIndex] ?? [];
  for (let column = 0; column < width; column += 1) {
    if (mapping.mappedIndexes.has(column) || mapping.ignoredIndexes.has(column)) continue;
    let carriesData = false;
    for (let index = headerIndex + 1; index < rows.length; index += 1) {
      if (cellText(rows[index]?.[column]) !== '') {
        carriesData = true;
        break;
      }
    }
    if (!carriesData) continue;
    const label = cellText(header[column]);
    issues.push({
      code: 'UNMAPPED_COLUMN_WITH_DATA',
      row: null,
      field: label === '' ? null : label,
      severity: 'warning',
      message:
        label === ''
          ? `column ${column + 1} carries data but has no header - it was ignored`
          : `the column "${label}" carries data but is not a summary column this reader knows - it was ignored`,
    });
  }
}

// ---------------------------------------------------------------------------
// The period
// ---------------------------------------------------------------------------

const MONTH_NAMES: Readonly<Record<string, number>> = Object.freeze({
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
});

/** The month number of a month word, or null. */
function monthNumber(word: string): number | null {
  return MONTH_NAMES[word.toLowerCase()] ?? null;
}

/** `YYYY-MM` from a year text and a month number. */
function monthString(year: string, month: number): string {
  return `${year}-${String(month).padStart(2, '0')}`;
}

/**
 * The month a text names EXPLICITLY, as `YYYY-MM`, or null.
 *
 * Only forms that carry the year are read: `2026-12`, `2026-12-01`,
 * `December 2026`, `Dec-2026`, `2026 December`. `December` alone - or
 * `Dec-26` - is ambiguous, and an ambiguous month is NOT guessed.
 */
export function explicitMonthOf(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed === '') return null;

  // 2026-12, 2026/12, or a full 2026-12-01.
  const iso = /(?<!\d)(\d{4})[-/.](\d{1,2})(?!\d)/.exec(trimmed);
  if (iso) {
    const month = Number(iso[2]);
    if (month >= 1 && month <= 12) return monthString(iso[1]!, month);
  }

  // December 2026, Dec-2026, Dec 2026.
  const named = /([A-Za-z]{3,9})[\s,._/-]*(\d{4})(?!\d)/.exec(trimmed);
  if (named) {
    const month = monthNumber(named[1]!);
    if (month !== null) return monthString(named[2]!, month);
  }

  // 2026 December.
  const namedReverse = /(\d{4})[\s,._/-]*([A-Za-z]{3,9})/.exec(trimmed);
  if (namedReverse) {
    const month = monthNumber(namedReverse[2]!);
    if (month !== null) return monthString(namedReverse[1]!, month);
  }

  return null;
}

/** The month the top of the sheet names, and whether it names more than one. */
function readPeriodMonth(
  sheet: WorkbookSheet,
  headerIndex: number,
): { month: string | null; conflict: boolean } {
  const months = new Set<string>();
  for (let index = 0; index <= headerIndex; index += 1) {
    for (const cell of sheet.rows[index] ?? []) {
      const text = cellText(cell);
      if (text === '') continue;
      const month = explicitMonthOf(text);
      if (month !== null) months.add(month);
    }
  }
  if (months.size === 1) return { month: [...months][0]!, conflict: false };
  if (months.size > 1) return { month: null, conflict: true };
  return { month: null, conflict: false };
}

// ---------------------------------------------------------------------------
// Reading the rows
// ---------------------------------------------------------------------------

/** Is this row the header, again? A sheet pasted twice carries it inside. */
function isRepeatedHeader(rowTexts: readonly string[], headerTexts: readonly string[]): boolean {
  let nonEmpty = 0;
  let matching = 0;
  rowTexts.forEach((text, index) => {
    const key = foldLabel(text);
    if (key === '') return;
    nonEmpty += 1;
    if (foldLabel(headerTexts[index] ?? '') === key) matching += 1;
  });
  return nonEmpty > 0 && matching / nonEmpty >= REPEATED_HEADER_RATIO;
}

/**
 * Read the employee rows after the header.
 *
 * Blank rows are passed over in silence. A repeated header is skipped and
 * reported. A row with neither a code nor a name is skipped and reported -
 * it is not a record. Every count is checked, and the sheet's payable days
 * are compared with the components, never used to replace them.
 */
function readSummaryRows(
  sheet: WorkbookSheet,
  headerIndex: number,
  mapping: ColumnMapping,
  expectedDaysInPeriod: number | undefined,
): { rows: SummaryRow[]; issues: SummarySheetIssue[] } {
  const rows: SummaryRow[] = [];
  const issues: SummarySheetIssue[] = [];
  const headerTexts = (sheet.rows[headerIndex] ?? []).map((cell) => cellText(cell));

  for (let index = headerIndex + 1; index < sheet.rows.length; index += 1) {
    const row = sheet.rows[index] ?? [];
    const rowNumber = index + 1;
    const texts = row.map((cell) => cellText(cell));
    if (texts.every((text) => text === '')) continue;

    if (isRepeatedHeader(texts, headerTexts)) {
      issues.push({
        code: 'HEADER_REPEATED_SKIPPED',
        row: rowNumber,
        field: null,
        severity: 'warning',
        message: 'the header was repeated inside the data - the row was skipped',
      });
      continue;
    }

    const employeeCode = readText(row, mapping.byField.employeeCode);
    const employeeName = readText(row, mapping.byField.employeeName);
    if (employeeCode === null && employeeName === null) {
      issues.push({
        code: 'ROW_WITHOUT_PERSON',
        row: rowNumber,
        field: null,
        severity: 'warning',
        message: 'the row carries no employee code and no employee name - it was skipped',
      });
      continue;
    }

    const rowIssues: SummaryIssue[] = [];
    const readField = (field: SummaryField): number | null => {
      const column = mapping.byField[field];
      if (column === undefined) return null;
      const label = mapping.labelByColumn.get(column) ?? `column ${column + 1}`;
      const reading = readCount(row[column]);
      if (reading.kind === 'empty') return null;
      if (reading.kind === 'not-numeric') {
        rowIssues.push({
          code: 'COUNT_NOT_NUMERIC',
          field,
          severity: 'error',
          message: `the "${label}" cell is not a number - it was NOT read as 0`,
        });
        return null;
      }
      const value = reading.value;
      if (field !== 'leaveAdjustment' && value < 0) {
        rowIssues.push({
          code: 'COUNT_NEGATIVE',
          field,
          severity: 'error',
          message: `the "${label}" cell is negative - a day count cannot be negative`,
        });
      }
      if (!isWholeOrHalf(value)) {
        rowIssues.push({
          code: 'COUNT_FRACTION_UNUSUAL',
          field,
          severity: 'warning',
          message: `the "${label}" cell is not a whole or half day`,
        });
      }
      return value;
    };

    const workedDays = readField('workedDays');
    const weekend = readField('weekend');
    const holidays = readField('holidays');
    const paidOff = readField('paidOff');
    const leaves = readField('leaves');
    const leaveAdjustment = readField('leaveAdjustment');
    const lopDays = readField('lopDays');
    const payableDays = readField('payableDays');
    const monthDays = readField('monthDays');

    const components: (number | null)[] = [
      workedDays,
      weekend,
      holidays,
      paidOff,
      leaves,
      leaveAdjustment,
    ];
    const present = components.filter((value): value is number => value !== null);
    const componentsPresent = present.length;
    const computedPayableDays =
      componentsPresent === 0 ? null : present.reduce((sum, value) => sum + value, 0);

    // A component that could not be read is not a zero: while one is in
    // error the payable check is not run, because the sum would be a guess.
    const componentHasError = rowIssues.some(
      (issue) =>
        issue.severity === 'error' && issue.field !== null && COMPONENT_FIELDS.has(issue.field),
    );

    if (
      payableDays !== null &&
      computedPayableDays !== null &&
      !componentHasError &&
      Math.abs(payableDays - computedPayableDays) > 1e-9
    ) {
      rowIssues.push({
        code: 'PAYABLE_DAYS_MISMATCH',
        field: 'payableDays',
        severity: 'error',
        message:
          'the stated payable days do not equal worked + weekend + holidays + paidOff + leaves ' +
          '+ leaveAdjustment - both values were kept',
      });
    }

    if (payableDays !== null) {
      if (monthDays !== null && payableDays > monthDays) {
        rowIssues.push({
          code: 'PAYABLE_EXCEEDS_MONTH_DAYS',
          field: 'payableDays',
          severity: 'warning',
          message: 'the stated payable days are more than the days in the month',
        });
      }
      if (expectedDaysInPeriod !== undefined && payableDays > expectedDaysInPeriod) {
        rowIssues.push({
          code: 'PAYABLE_EXCEEDS_MONTH_DAYS',
          field: 'payableDays',
          severity: 'warning',
          message: 'the stated payable days are more than the days in the period',
        });
      }
    }

    if (componentsPresent === 0 && payableDays === null && lopDays === null) {
      rowIssues.push({
        code: 'ROW_WITHOUT_COUNTS',
        field: null,
        severity: 'warning',
        message: 'the row carries an employee but no day counts',
      });
    }

    const hasError = rowIssues.some((issue) => issue.severity === 'error');
    rows.push({
      row: rowNumber,
      employeeCode,
      employeeName,
      workedDays,
      weekend,
      holidays,
      paidOff,
      leaves,
      leaveAdjustment,
      lopDays,
      payableDays,
      monthDays,
      computedPayableDays,
      componentsPresent,
      usableAsInput: !hasError && (workedDays !== null || componentsPresent > 0),
      issues: rowIssues,
    });
  }

  return { rows, issues };
}

/** The coverage of a sheet that carried nothing. */
function emptyCoverage(): SummaryCoverage {
  return { rows: 0, usableRows: 0, payableStatements: 0, payableMismatches: 0, rowsWithoutCounts: 0 };
}

// ---------------------------------------------------------------------------
// The reader
// ---------------------------------------------------------------------------

/**
 * Read a summary attendance sheet.
 *
 * The sheet's own `Payable Days` is a CHECK: the stated value and the sum of
 * the day-count columns are both returned on the row, and a disagreement is
 * a `PAYABLE_DAYS_MISMATCH` error that makes the row unusable as input. A
 * count that is not a number is reported, never read as 0.
 */
export function parseSummaryAttendance(
  sheet: WorkbookSheet,
  options: SummaryParseOptions = {},
): SummaryParseResult {
  const found = findSummaryHeader(sheet);
  if (found.kind !== 'summary') {
    return {
      kind: 'NOT_SUMMARY',
      headerRow: null,
      rows: [],
      issues: [],
      coverage: emptyCoverage(),
    };
  }

  const headerIndex = found.candidate.rowIndex;
  const headerRow = headerIndex + 1;
  const mapping = resolveColumns(found.candidate.recognised, headerRow);
  const issues: SummarySheetIssue[] = [...mapping.issues];

  const period = readPeriodMonth(sheet, headerIndex);
  if (period.conflict) {
    issues.push({
      code: 'PERIOD_MONTH_AMBIGUOUS',
      row: headerRow,
      field: null,
      severity: 'warning',
      message: 'more than one month is named above the header - the period was not guessed',
    });
  }

  reportUnmappedColumns(sheet, headerIndex, mapping, issues);

  const read = readSummaryRows(sheet, headerIndex, mapping, options.expectedDaysInPeriod);
  issues.push(...read.issues);
  const rows = read.rows;

  const coverage: SummaryCoverage = {
    rows: rows.length,
    usableRows: rows.filter((row) => row.usableAsInput).length,
    payableStatements: rows.filter((row) => row.payableDays !== null).length,
    payableMismatches: rows.filter((row) =>
      row.issues.some((issue) => issue.code === 'PAYABLE_DAYS_MISMATCH'),
    ).length,
    rowsWithoutCounts: rows.filter(
      (row) => row.componentsPresent === 0 && row.payableDays === null,
    ).length,
  };

  const result: SummaryParseResult = { kind: 'SUMMARY', headerRow, rows, issues, coverage };
  if (period.month !== null) result.periodMonth = period.month;
  return result;
}
