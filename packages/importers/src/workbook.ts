/**
 * The workbook itself.
 *
 * The employee importer reads a REAL `.xlsx` file, not a CSV that somebody
 * saved out of Excel, so it needs three things from the file:
 *
 *   • the cells, with their types: a date is a date, a number is a number,
 *     and a cell that holds nothing says so instead of saying "0";
 *   • the header, in a shape that can be compared: "Employee Code",
 *     "employee_code" and "EMPLOYEE  CODE" are the same column, and a
 *     header that was corrupted into a number or a date must not look like
 *     an empty header;
 *   • a fingerprint of the layout, so the same file is recognised as the
 *     same file and a file with a different layout is not mistaken for it.
 *
 * A sheet that repeats its header inside the data is a sheet somebody
 * pasted twice: the second copy of the header is a row of text, not an
 * employee. And a sheet that carries a column called "password" is a sheet
 * that was exported from somewhere it should not have been.
 */
import { createHash } from 'node:crypto';
import { strFromU8, unzipSync } from 'fflate';
import readXlsxFile from 'read-excel-file/node';

export type CellKind = 'EMPTY' | 'TEXT' | 'NUMBER' | 'DATE' | 'BOOLEAN' | 'ERROR_TEXT';

export type WorkbookSheetState = 'visible' | 'hidden' | 'veryHidden';

export interface WorkbookCell {
  /** The value exactly as the file held it. */
  raw: unknown;
  kind: CellKind;
  /** A trimmed string form of the value. */
  text: string;
}

export interface WorkbookSheet {
  name: string;
  rows: WorkbookCell[][];
  /**
   * Sheet visibility from xl/workbook.xml. Absent when the metadata could
   * not be read; callers that care about hidden sheets treat it as visible.
   */
  state?: WorkbookSheetState;
}

/** The error tokens a spreadsheet shows in a cell. */
const ERROR_TOKENS = new Set([
  '#N/A',
  '#VALUE!',
  '#REF!',
  '#DIV/0!',
  '#NAME?',
  '#NULL!',
  '#NUM!',
]);

/**
 * The words that mean a column carries a secret.
 *
 * A whole word only: "passport number" is not a password, and "pin code"
 * is.
 */
const CREDENTIAL_WORDS = new Set([
  'pass',
  'password',
  'pwd',
  'otp',
  'pin',
  'secret',
  'token',
  'credential',
  'apikey',
]);

/** A header row repeated inside the data: this much of it is the header. */
const REPEATED_HEADER_RATIO = 0.6;

/**
 * Read every sheet of a workbook.
 *
 * The rows are NOT trimmed: a row number in an error report has to be the
 * row number in the file, and a row that was dropped on the way here makes
 * every number after it wrong. Trailing empty rows and trailing empty cells
 * are therefore kept exactly as the file had them.
 *
 * A single bad cell never stops the read: the reading of each cell is
 * guarded, so one cell that cannot be classified is carried as text and
 * the rest of the workbook still arrives. A workbook that cannot be read at
 * all is a different matter - that is the file's fault, not a cell's, and
 * it is reported as an error.
 */
export async function readWorkbook(
  data: Buffer | Uint8Array | ArrayBuffer,
): Promise<WorkbookSheet[]> {
  const bytes = asBytes(data);
  let sheets: Awaited<ReturnType<typeof readXlsxFile>>;
  try {
    sheets = await readXlsxFile(data);
  } catch {
    // The library's own message can name internal zip paths and is prefixed
    // again by callers. Report one friendly, PII-safe sentence instead.
    throw new Error(describeWorkbookReadError(bytes));
  }

  const states = readWorkbookSheetStates(bytes);
  return sheets.map((sheet) => ({
    name: sheet.sheet,
    state: states.get(sheet.sheet) ?? 'visible',
    rows: (sheet.data ?? []).map((row) => row.map((cell) => classifySafely(cell))),
  }));
}

/** A byte view over whatever buffer shape the caller handed us. */
function asBytes(data: Buffer | Uint8Array | ArrayBuffer): Uint8Array {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

const OLE_SIGNATURE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

function hasBytes(data: Uint8Array, expected: readonly number[]): boolean {
  if (data.length < expected.length) return false;
  return expected.every((byte, i) => data[i] === byte);
}

function isZip(data: Uint8Array): boolean {
  return data.length >= 2 && data[0] === 0x50 && data[1] === 0x4b;
}

/** Small metadata entries read from a zip without inflating the whole file. */
function readZipMetadata(
  data: Uint8Array,
  names: readonly string[],
): Record<string, Uint8Array> {
  const wanted = new Set(names);
  const maxEntryBytes = 2 * 1024 * 1024;
  return unzipSync(data, {
    filter: (file) => wanted.has(file.name) && file.originalSize <= maxEntryBytes,
  });
}

/**
 * A friendly reason why an upload is not a readable .xlsx workbook.
 *
 * Decided from the file's own bytes (OLE header, zip entries, ODS mimetype)
 * rather than from library error text, which mentions internal paths and is
 * not written for the person uploading the file. The cell values never enter
 * the message.
 */
function describeWorkbookReadError(data: Uint8Array): string {
  if (data.length === 0) return 'the file is empty; upload an .xlsx workbook';
  if (hasBytes(data, OLE_SIGNATURE)) {
    return 'the file is a legacy .xls workbook or a password-protected workbook; open it in Excel and save an unencrypted copy as .xlsx, then upload again';
  }
  if (isZip(data)) {
    let entries: Record<string, Uint8Array>;
    try {
      entries = readZipMetadata(data, ['mimetype', '[Content_Types].xml', 'xl/workbook.xml']);
    } catch {
      return 'the .xlsx file is damaged or incomplete (it could not be unzipped); open it in Excel, save a fresh copy as .xlsx, and upload again';
    }
    const mime = entries.mimetype ? strFromU8(entries.mimetype).trim() : '';
    if (mime === 'application/vnd.oasis.opendocument.spreadsheet') {
      return 'the file is an OpenDocument spreadsheet (.ods); save it as Excel .xlsx and upload again';
    }
    if (mime.startsWith('application/vnd.oasis.opendocument')) {
      return 'the file is an OpenDocument file, not an Excel .xlsx workbook; save it as Excel .xlsx and upload again';
    }
    if (!entries['[Content_Types].xml'] || !entries['xl/workbook.xml']) {
      return 'the file is a ZIP archive, not an Excel .xlsx workbook; upload an .xlsx file';
    }
    return 'the .xlsx workbook is damaged or uses unsupported features; open it in Excel, save a fresh copy as .xlsx, and upload again';
  }
  return 'the file is not an Excel .xlsx workbook; open it in Excel and save it as .xlsx, then upload again';
}

/**
 * Sheet visibility from xl/workbook.xml.
 *
 * read-excel-file returns the rows of hidden and veryHidden sheets the same
 * way as visible ones, so the state is read straight from the package's
 * metadata. Best-effort: a workbook whose metadata cannot be read keeps every
 * sheet visible, which is the pre-existing behaviour.
 */
function readWorkbookSheetStates(data: Uint8Array): Map<string, WorkbookSheetState> {
  const states = new Map<string, WorkbookSheetState>();
  if (!isZip(data)) return states;
  try {
    const entries = readZipMetadata(data, ['xl/workbook.xml']);
    const xmlBytes = entries['xl/workbook.xml'];
    if (!xmlBytes) return states;
    const xml = strFromU8(xmlBytes);
    const tag = /<sheet\b([^>]*)\/?>/g;
    let match: RegExpExecArray | null;
    while ((match = tag.exec(xml)) !== null) {
      const attrs = parseXmlAttributes(match[1] ?? '');
      const name = attrs.name;
      if (!name) continue;
      const raw = (attrs.state ?? 'visible').toLowerCase();
      const state: WorkbookSheetState =
        raw === 'hidden' ? 'hidden' : raw === 'veryhidden' ? 'veryHidden' : 'visible';
      states.set(name, state);
    }
  } catch {
    // Visibility metadata is optional: never fail a readable workbook over it.
  }
  return states;
}

function parseXmlAttributes(source: string): Record<string, string> {
  const out: Record<string, string> = {};
  const attr = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match: RegExpExecArray | null;
  while ((match = attr.exec(source)) !== null) {
    out[match[1]!] = decodeXmlEntities(match[2] ?? match[3] ?? '');
  }
  return out;
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** Classify a cell, and never throw while doing it. */
function classifySafely(cell: unknown): WorkbookCell {
  try {
    return classifyCell(cell);
  } catch {
    return { raw: cell, kind: 'TEXT', text: safeText(cell) };
  }
}

/**
 * What a cell holds, and what it says.
 *
 * An empty cell is EMPTY and not "0": a salary of zero and a salary that
 * was never filled in are not the same thing, and only one of them is paid.
 */
export function classifyCell(cell: unknown): WorkbookCell {
  if (cell === null || cell === undefined) return { raw: cell, kind: 'EMPTY', text: '' };

  if (cell instanceof Date) {
    if (Number.isNaN(cell.getTime())) return { raw: cell, kind: 'EMPTY', text: '' };
    return { raw: cell, kind: 'DATE', text: isoDate(cell) };
  }

  if (typeof cell === 'number') {
    if (!Number.isFinite(cell)) return { raw: cell, kind: 'EMPTY', text: '' };
    return { raw: cell, kind: 'NUMBER', text: String(cell) };
  }

  if (typeof cell === 'boolean') {
    return { raw: cell, kind: 'BOOLEAN', text: cell ? 'true' : 'false' };
  }

  if (typeof cell === 'string') {
    const trimmed = cell.trim();
    if (trimmed === '') return { raw: cell, kind: 'EMPTY', text: '' };
    if (ERROR_TOKENS.has(trimmed)) return { raw: cell, kind: 'ERROR_TEXT', text: trimmed };
    return { raw: cell, kind: 'TEXT', text: trimmed };
  }

  return { raw: cell, kind: 'TEXT', text: safeText(cell) };
}

/**
 * The header of a column, in one shape.
 *
 * "Employee Code", "employee_code" and "EMPLOYEE  CODE" are the same
 * column. A header that was corrupted into a number or a date still
 * normalises to something that is NOT empty - a blank header is a column
 * nobody named, and a corrupted header must not look like one.
 */
export function normalizeHeader(cell: unknown): string {
  if (cell === null || cell === undefined) return '';

  let source: string;
  if (cell instanceof Date) {
    source = Number.isNaN(cell.getTime()) ? 'date' : `date ${isoDate(cell)}`;
  } else if (typeof cell === 'number') {
    source = Number.isFinite(cell) ? `number ${String(cell)}` : 'number';
  } else if (typeof cell === 'boolean') {
    source = `boolean ${cell ? 'true' : 'false'}`;
  } else if (typeof cell === 'string') {
    source = cell;
  } else {
    const error = (cell as { error?: unknown }).error;
    source = typeof error === 'string' ? `error ${error}` : 'cell value';
  }

  return normalizeHeaderText(source);
}

/** The same shape for every header: lowercase words, nothing else. */
function normalizeHeaderText(source: string): string {
  const withoutInvisible = source
    // A byte order mark, and the zero-width characters that hide inside a
    // header copied out of a web page.
    .replace(/[\uFEFF\u200B\u200C\u200D\u2060]/g, '')
    .trim()
    .toLowerCase();
  return withoutInvisible.replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/**
 * A short, stable mark of a header layout.
 *
 * The same layout always gives the same mark, and a layout with a column
 * added, removed or renamed gives a different one - which is how an
 * importer knows the file in front of it is not the file it was built for.
 */
export function headerFingerprint(headers: ReadonlyArray<unknown>): string {
  const normalized = headers.map((header) => normalizeHeader(header));
  // The count of columns is part of the mark: two layouts with the same
  // headers but a different number of columns are different layouts.
  const payload = JSON.stringify({ columns: normalized.length, headers: normalized });
  return createHash('sha256').update(payload, 'utf8').digest('hex').slice(0, 16);
}

/**
 * Does this column carry a secret?
 *
 * A file that arrives with a password column in it was exported from
 * somewhere it should not have been, and it is worth saying so before the
 * file is read any further.
 */
export function looksLikeCredentialHeader(header: unknown): boolean {
  const normalized = normalizeHeader(header);
  if (normalized === '') return false;
  // "api key" is two words, so it is looked for as a phrase.
  if (normalized.includes('api key')) return true;
  return normalized.split(' ').some((word) => CREDENTIAL_WORDS.has(word));
}

/**
 * Is this row the header, again?
 *
 * A sheet pasted twice carries its header in the middle of the data. The
 * row is recognised when enough of its cells are the header's cells.
 */
export function isRepeatedHeaderRow(
  row: ReadonlyArray<unknown>,
  headers: ReadonlyArray<unknown>,
): boolean {
  const normalizedHeaders = headers.map((header) => normalizeHeader(header));

  let nonEmpty = 0;
  let matching = 0;
  row.forEach((cell, index) => {
    const normalized = normalizeHeader(cell);
    if (normalized === '') return;
    nonEmpty++;
    if (normalizedHeaders[index] !== undefined && normalizedHeaders[index] === normalized) {
      matching++;
    }
  });

  if (nonEmpty === 0) return false;
  return matching / nonEmpty >= REPEATED_HEADER_RATIO;
}

/** 'YYYY-MM-DD' from the UTC parts of a date. */
function isoDate(date: Date): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** The text of a value that is not a string, without throwing. */
function safeText(cell: unknown): string {
  try {
    return String(cell).trim();
  } catch {
    return '';
  }
}
