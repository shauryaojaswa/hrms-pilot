/**
 * What a sheet IS.
 *
 * The owner's register holds four different kinds of sheet in one file, and
 * the importer has to know which is which before it reads a single cell:
 *
 *   • an EMPLOYEE sheet - the register itself;
 *   • an APPRENTICE sheet - the NAPS/NATS shape, which carries a stipend
 *     and a contract instead of a salary;
 *   • an ATTENDANCE sheet - the wide matrix of days, which is NOT a list of
 *     employees and must never be read as one;
 *   • OTHER - a sheet this importer does not understand, which is reported
 *     and left alone.
 *
 * The sheet is classified by its SHAPE, never by its name: a sheet called
 * "Sheet1" that holds days is an attendance sheet, and a sheet called
 * "Employees" that holds nothing recognisable is not.
 *
 * The header row is looked for in the first five rows only, because a
 * register often carries a title above its header ("EPF Code :",
 * "Name of Establishment") and nobody keeps that title in row one.
 */
import { parseSpreadsheetDate } from '../dates.js';
import type { WorkbookSheet } from '../workbook.js';
import { normalizeHeader } from '../workbook.js';
import { canonicalFieldFor } from './headers.js';
import type { CanonicalField } from './headers.js';
import type { SheetKind } from './types.js';

/** The result of looking at a sheet. */
export interface SheetClassification {
  kind: SheetKind;
  /** 1-based row of the header, or null when no header was found. */
  headerRow: number | null;
  /** A sentence for the operator. Never carries a cell value. */
  reason: string;
}

/** How far down the header may be. A title row is one row; five is generous. */
const MAX_HEADER_SEARCH_ROWS = 5;

/** How many columns must make sense before a row is called the header. */
const MIN_CANONICAL_HEADERS = 3;

/** A sheet with this many date columns is a calendar, not a list of people. */
const ATTENDANCE_DATE_COLUMNS = 7;

/**
 * The headings of the owner's summary attendance shape. Two of them are
 * enough to say "this is attendance, not employees".
 */
const ATTENDANCE_KEYWORDS: readonly string[] = [
  'worked days',
  'weekend',
  'holidays',
  'paid off',
  'leaves',
  'payable days',
  'absent',
  'present',
  'total absent',
  'vacant',
  'leave adjustment from balance',
];

/**
 * Look at a sheet and say what it is.
 */
export function classifySheet(sheet: WorkbookSheet): SheetClassification {
  const headerRow = findCanonicalHeaderRow(sheet);
  const probeRow = headerRow ?? findLooseHeaderRow(sheet);
  const headers = probeRow === null ? [] : headerCells(sheet, probeRow);

  const dateColumns = headers.filter((header) => headerIsADate(header)).length;
  const keywords = matchedAttendanceKeywords(headers);

  if (dateColumns >= ATTENDANCE_DATE_COLUMNS || keywords.size >= 2) {
    return {
      kind: 'ATTENDANCE',
      headerRow: probeRow,
      reason:
        `the sheet has the shape of an attendance sheet (${dateColumns} column(s) whose heading is a date, ` +
        `${keywords.size} attendance heading(s)), so it is not read as a list of employees`,
    };
  }

  if (headerRow === null) {
    return {
      kind: 'OTHER',
      headerRow: null,
      reason: 'no row in the first five rows names three or more known columns, so the sheet is not understood',
    };
  }

  const fields = canonicalFieldsOf(sheet, headerRow);
  if (fields.has('studentId') || (fields.has('contractNumber') && fields.has('stipend'))) {
    return {
      kind: 'APPRENTICE',
      headerRow,
      reason: `the header on row ${headerRow} carries the apprentice columns, so the sheet holds apprentices`,
    };
  }

  return {
    kind: 'EMPLOYEE',
    headerRow,
    reason: `the header on row ${headerRow} carries the employee columns, so the sheet holds employees`,
  };
}

/**
 * The first row that names three or more known columns.
 */
function findCanonicalHeaderRow(sheet: WorkbookSheet): number | null {
  const limit = Math.min(sheet.rows.length, MAX_HEADER_SEARCH_ROWS);
  for (let index = 0; index < limit; index += 1) {
    const cells = sheet.rows[index] ?? [];
    let known = 0;
    for (const cell of cells) {
      if (canonicalFieldFor(cell.raw) !== null) known += 1;
    }
    if (known >= MIN_CANONICAL_HEADERS) return index + 1;
  }
  return null;
}

/**
 * The first row that says anything at all - used only to look for an
 * attendance shape, which may not name a single employee column.
 */
function findLooseHeaderRow(sheet: WorkbookSheet): number | null {
  const limit = Math.min(sheet.rows.length, MAX_HEADER_SEARCH_ROWS);
  for (let index = 0; index < limit; index += 1) {
    const cells = sheet.rows[index] ?? [];
    let filled = 0;
    for (const cell of cells) {
      if (cell.text !== '') filled += 1;
    }
    if (filled >= MIN_CANONICAL_HEADERS) return index + 1;
  }
  return null;
}

/** The raw values of a row. */
function headerCells(sheet: WorkbookSheet, rowNumber: number): unknown[] {
  const row = sheet.rows[rowNumber - 1] ?? [];
  return row.map((cell) => cell.raw);
}

/** The canonical fields the header row names. */
function canonicalFieldsOf(sheet: WorkbookSheet, headerRow: number): Set<CanonicalField> {
  const fields = new Set<CanonicalField>();
  for (const header of headerCells(sheet, headerRow)) {
    const field = canonicalFieldFor(header);
    if (field !== null) fields.add(field);
  }
  return fields;
}

/**
 * Does this heading read as a date?
 *
 * The wide attendance matrix names its days: "01-Jan-2024", or a date cell
 * written into the heading. A day number ("1") is NOT a date - it is an
 * Excel serial that lands in 1899 - and is not counted.
 */
function headerIsADate(header: unknown): boolean {
  const parsed = parseSpreadsheetDate(header);
  return parsed.status === 'OK' || parsed.status === 'AMBIGUOUS';
}

/** The attendance headings the sheet carries. */
function matchedAttendanceKeywords(headers: unknown[]): Set<string> {
  const matched = new Set<string>();
  for (const header of headers) {
    const normalized = normalizeHeader(header);
    if (normalized === '') continue;
    for (const keyword of ATTENDANCE_KEYWORDS) {
      if (normalized.includes(keyword)) matched.add(keyword);
    }
  }
  return matched;
}
