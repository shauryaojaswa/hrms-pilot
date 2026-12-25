/**
 * Real `.xlsx` workbooks.
 *
 * The importer used to read "CSV saved from Excel", which asks the HR team to
 * re-save their file before they can hand it over - and re-saving is where
 * quoting mistakes and rupee/paise mistakes enter. A real workbook is read
 * here, with its typed cells, and turned into the SAME rows a CSV carries, so
 * every column mapping, every conversion and every row-level error is
 * identical for both.
 *
 * The reading is done by read-excel-file (MIT).
 */
import { readSheet } from 'read-excel-file/node';
import { importRecords } from './excel.js';
import type { ImportResult } from './types.js';

/**
 * A cell as the importer reads it.
 *
 * The importer works on strings, because that is what a CSV carries and what
 * every column mapping expects. The conversion is exact:
 *
 *   • a date becomes 'YYYY-MM-DD' (the format every date column in this
 *     product uses);
 *   • a number becomes its shortest exact decimal form - an integer stays an
 *     integer, so a rupee amount never becomes a float on the way in;
 *   • a boolean becomes 'true'/'false';
 *   • an empty cell becomes an empty string.
 */
export function cellToString(cell: unknown): string {
  // Total conversion: a malformed date or object cell never aborts a whole
  // sheet read — it becomes '' and row-level validation reports it cleanly.
  try {
    if (cell === null || cell === undefined) return '';
    if (cell instanceof Date) {
      if (Number.isNaN(cell.getTime())) return '';
      const iso = cell.toISOString();
      return iso.slice(0, 10);
    }
    if (typeof cell === 'boolean') return cell ? 'true' : 'false';
    if (typeof cell === 'number') {
      if (!Number.isFinite(cell)) return '';
      // Number#toString is the shortest representation that round-trips, so an
      // integer amount stays an integer and a paise amount keeps both decimals.
      return String(cell);
    }
    return String(cell).trim();
  } catch {
    return '';
  }
}

/** The rows of a sheet: the header row and the records under it. */
export function sheetToRecords(
  rows: ReadonlyArray<ReadonlyArray<unknown>>,
): Record<string, string>[] {
  if (rows.length === 0) return [];
  const headers = rows[0]!.map((header) => cellToString(header));
  const records: Record<string, string>[] = [];
  for (const row of rows.slice(1)) {
    // A row that is entirely empty is not a record: a workbook usually ends
    // with a few of them, and the CSV path drops them too.
    if (row.every((cell) => cellToString(cell) === '')) continue;
    const record: Record<string, string> = {};
    headers.forEach((header, index) => {
      // Define an own data property: assigning record['__proto__'] hits the
      // prototype accessor, silently dropping string values for that header.
      Object.defineProperty(record, header, {
        value: cellToString(row[index]),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    });
    records.push(record);
  }
  return records;
}

/**
 * Read an employee file that is a real workbook.
 *
 * The result is the same shape the CSV importer returns, errors included: the
 * row numbers are the rows of the SHEET (the header is row 1).
 */
export async function importXlsx(data: Buffer | ArrayBuffer | Uint8Array): Promise<ImportResult> {
  const rows = await readSheet(data);
  return importRecords(sheetToRecords(rows));
}

/**
 * The rows of a sheet, with the header row kept apart.
 *
 * The attendance import needs the HEADER to say which columns the file
 * carries, and the RECORDS to be read exactly as the CSV import reads them -
 * one shape, two file formats. A workbook that says "Employee Code" and a CSV
 * that says "employee_code" are the same file to the importer.
 */
export interface SheetContents {
  headers: string[];
  records: Record<string, string>[];
}

export async function readSheetContents(
  data: Buffer | ArrayBuffer | Uint8Array,
): Promise<SheetContents> {
  const rows = await readSheet(data);
  return {
    headers: (rows[0] ?? []).map((header) => cellToString(header)),
    records: sheetToRecords(rows),
  };
}
