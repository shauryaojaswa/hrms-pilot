/**
 * THE GENERIC TABULAR EXPORT.
 *
 * A columns spec and rows, and three ways to read them: CSV, XLSX and PDF.
 * Every report in the product goes through here, because a report that wrote
 * its own CSV is a report where one column escaped the formula guard, and a
 * report that wrote its own PDF is a report whose totals do not tie.
 *
 * The rules this module enforces once:
 *
 *   - no formula injection. A string cell whose first character is `=`,
 *     `+`, `-`, `@`, tab or carriage return is written as TEXT (prefixed with
 *     an apostrophe in CSV and PDF; written with `type: String` in XLSX so a
 *     spreadsheet never evaluates it).
 *   - money is integer paise (`format: 'paise'`), never a float. In the PDF it
 *     is printed with Indian grouping and two decimals (`1,23,456.78`); in
 *     the XLSX it is a NUMBER with two decimals so a formula over the column
 *     works.
 *   - a bounds check: more than `maxRows` rows is REFUSED, with the count and
 *     the limit in the message. No silent truncation.
 *   - determinism: the XLSX zip entries and workbook timestamps are pinned to
 *     a fixed instant, and the PDF uses a pinned creation date and
 *     uncompressed streams. The same model rendered twice gives the same
 *     BYTES, so a locked run's file hashes to the same hash every time.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import PDFKit from 'pdfkit';
import { zipSync, unzipSync } from 'fflate';
import writeXlsxFile from 'write-excel-file/node';
import { formatINR, paise } from '@hrms/money';

/** The content types, exported so controllers do not spell them by hand. */
export const CSV_CONTENT_TYPE = 'text/csv';
export const XLSX_CONTENT_TYPE =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
export const PDF_CONTENT_TYPE = 'application/pdf';

export interface TabularColumn {
  key: string;
  header: string;
  /** Money columns are paise strings; integers are whole numbers; else text. */
  format?: 'text' | 'paise' | 'integer';
  align?: 'left' | 'right';
  /** Relative width in the PDF; default 1. */
  weight?: number;
}

export interface TabularModel {
  title: string;
  /** Subtitle, printed under the title on every page's header block. */
  subtitle?: string;
  /** Filter state and provenance, printed on the file and in the CSV header. */
  metaLines?: string[];
  /** A visible watermark on every PDF page and in the CSV header (e.g. DRAFT). */
  watermark?: string;
  columns: TabularColumn[];
  rows: Array<Record<string, unknown>>;
  /** Optional total row: per column key, a paise string or number. */
  totals?: Record<string, unknown>;
  /** The company name on the PDF header. */
  companyName?: string;
  /**
   * Optional company logo (PNG or JPEG bytes) drawn in the PDF header block
   * on every page. Embedded at fixed coordinates inside a fixed 96x32 fit
   * box so the same model and logo bytes render byte-identical PDFs. When
   * absent (or not a PNG/JPEG), layout is unchanged byte-for-byte.
   */
  logo?: { bytes: Uint8Array };
  /** Provenance lines at the bottom of the first page (run id, hash, finalizer). */
  footerLines?: string[];
}

/** The largest row set this stack renders. A run's own refusal stays 2,000. */
export const MAX_EXPORT_ROWS = 10_000;

/** A fixed instant: never `now`, or two renders would differ. */
const FIXED_DATE = new Date('2020-01-01T00:00:00Z');

const FORMULA_START = /^[=+\-@\t\r]/;

export function assertExportable(model: TabularModel, maxRows = MAX_EXPORT_ROWS): void {
  if (!Array.isArray(model.columns) || model.columns.length === 0) {
    throw new Error('a tabular export needs at least one column');
  }
  if (!Array.isArray(model.rows)) {
    throw new Error('a tabular export needs a list of rows');
  }
  if (model.rows.length > maxRows) {
    throw new ExportTooLargeError(model.rows.length, maxRows);
  }
}

export class ExportTooLargeError extends Error {
  readonly status = 400;
  constructor(count: number, maxRows: number, noun = 'rows') {
    super(
      `this export holds ${count} ${noun} and the limit is ${maxRows}; narrow the period or filters so the file can be rendered inside one request`,
    );
    this.name = 'ExportTooLargeError';
  }
}

/** True when a spreadsheet would read this value as a formula. */
export function isFormula(value: unknown): boolean {
  return typeof value === 'string' && FORMULA_START.test(value.trim());
}

/** Text with any leading formula character made inert. */
export function safeText(value: unknown): string {
  if (value === null || value === undefined) return '';
  const text = String(value);
  return isFormula(text) ? `'${text}` : text;
}

/** Money as integer paise -> '1,23,456.78' (no currency symbol, table-safe). */
export function paiseToDisplay(value: unknown): string {
  if (value === null || value === undefined || value === '') return '';
  const text = String(value).trim();
  if (!/^-?\d+$/.test(text)) return safeText(text);
  return formatINR(paise(text), false);
}

/** Money as a number of rupees with two decimals for XLSX cells. */
function paiseToNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const text = String(value).trim();
  if (!/^-?\d+$/.test(text)) return null;
  // Paise are integers; divide by 100 and round to 2 decimals to keep the
  // float representation exact to the displayed figure.
  return Math.round(Number(text)) / 100;
}

function displayValue(column: TabularColumn, row: Record<string, unknown>): string {
  const value = row[column.key];
  if (column.format === 'paise') return paiseToDisplay(value);
  if (value === null || value === undefined) return '';
  return safeText(value);
}

// ---------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------

function csvQuote(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

export function renderTableCsv(model: TabularModel, maxRows = MAX_EXPORT_ROWS): string {
  assertExportable(model, maxRows);
  const lines: string[] = [];
  lines.push(csvQuote(`# ${safeText(model.title)}`));
  for (const meta of model.metaLines ?? []) lines.push(csvQuote(`# ${safeText(meta)}`));
  if (model.watermark) lines.push(csvQuote(`# WATERMARK: ${safeText(model.watermark)}`));
  lines.push('');
  lines.push(model.columns.map((c) => csvQuote(safeText(c.header))).join(','));
  for (const row of model.rows) {
    lines.push(
      model.columns
        .map((c) => {
          const raw = row[c.key];
          // A numeric paise value is emitted as a plain number (rupees), so a
          // spreadsheet reads a number and never a formula; everything else
          // is text with any formula lead neutralised.
          if (c.format === 'paise' && raw !== null && raw !== undefined && String(raw).trim() !== '') {
            const n = paiseToNumber(raw);
            if (n !== null) return String(n.toFixed(2));
          }
          if (c.format === 'integer' && raw !== null && raw !== undefined && /^-?\d+$/.test(String(raw).trim())) {
            return String(raw);
          }
          return csvQuote(safeText(raw));
        })
        .join(','),
    );
  }
  if (model.totals) {
    lines.push(
      model.columns
        .map((c, index) => {
          if (!(c.key in model.totals!)) return index === 0 ? csvQuote('Total') : '';
          const raw = model.totals![c.key];
          if (c.format === 'paise') {
            const n = paiseToNumber(raw);
            if (n !== null) return n.toFixed(2);
          }
          return csvQuote(safeText(raw));
        })
        .join(','),
    );
  }
  return `${lines.join('\r\n')}\r\n`;
}

// ---------------------------------------------------------------------
// XLSX
// ---------------------------------------------------------------------

export async function renderTableXlsx(model: TabularModel, sheetName = 'Report', maxRows = MAX_EXPORT_ROWS): Promise<Buffer> {
  assertExportable(model, maxRows);
  const headerStyle = { fontWeight: 'bold' as const, backgroundColor: '#f3f4f6' };
  const headerRow = model.columns.map((c) => ({
    value: safeText(c.header),
    type: String,
    ...headerStyle,
  }));
  const rows = model.rows.map((row) =>
    model.columns.map((c) => {
      const raw = row[c.key];
      if (c.format === 'paise') {
        const n = paiseToNumber(raw);
        return n === null ? { value: '', type: String } : { value: n, type: Number, format: '#,##0.00' };
      }
      if (c.format === 'integer') {
        const n = raw === null || raw === undefined || String(raw) === '' ? null : Number(String(raw));
        return n === null || !Number.isFinite(n) ? { value: safeText(raw), type: String } : { value: n, type: Number };
      }
      return { value: safeText(raw), type: String };
    }),
  );
  if (model.totals) {
    rows.push(
      model.columns.map((c, index) => {
        if (!(c.key in model.totals!)) {
          return index === 0 ? { value: 'Total', type: String, fontWeight: 'bold' as const } : { value: '', type: String };
        }
        const raw = model.totals![c.key];
        if (c.format === 'paise') {
          const n = paiseToNumber(raw);
          return n === null
            ? { value: '', type: String }
            : { value: n, type: Number, format: '#,##0.00', fontWeight: 'bold' as const };
        }
        return { value: safeText(raw), type: String, fontWeight: 'bold' as const };
      }),
    );
  }

  // Metadata lines go on their OWN first sheet or rows? Putting a title block
  // above the header makes the sheet's header not row 1. Instead the filter
  // state is on a second sheet named "About", so the main sheet is a clean
  // table and the file still says what it is a report OF.
  const aboutRows: Array<Array<{ value: string; type: StringConstructor }>> = [
    [{ value: safeText(model.title), type: String }],
    ...(model.subtitle ? [[{ value: safeText(model.subtitle), type: String }]] : []),
    ...(model.watermark ? [[{ value: `WATERMARK: ${safeText(model.watermark)}`, type: String }]] : []),
    ...(model.metaLines ?? []).map((line) => [{ value: safeText(line), type: String }]),
    ...(model.footerLines ?? []).map((line) => [{ value: safeText(line), type: String }]),
  ];

  const rawBuffer = await writeXlsxFile(
    [
      { sheet: 'About', data: aboutRows, columns: [{ width: 110 }] },
      {
        sheet: sheetName.slice(0, 31) || 'Report',
        data: [headerRow, ...rows],
        columns: model.columns.map((c) => ({ width: Math.max(12, Math.min(40, c.header.length + 4)) })),
      },
    ],
  ).toBuffer();

  return pinZipTimestamps(Buffer.from(rawBuffer));
}

/**
 * `write-excel-file` stamps the current time into every zip entry header.
 * Two downloads of the same locked run then hash differently - which would
 * break "re-downloading yields identical bytes". The entry CONTENTS are
 * already identical, so re-zipping with a fixed mtime and a fixed order is
 * enough to make the archive deterministic.
 */
export function pinZipTimestamps(buffer: Buffer): Buffer {
  const entries = unzipSync(new Uint8Array(buffer));
  const fixedIso = FIXED_DATE.toISOString();
  const out: Record<string, [Uint8Array, { mtime: Date }]> = {};
  for (const name of Object.keys(entries).sort()) {
    let data = entries[name]!;
    if (name === 'docProps/core.xml') {
      const text = Buffer.from(data).toString('utf8');
      const pinned = text.replace(
        /(<dcterms:(?:created|modified)[^>]*>)[^<]*(<\/dcterms:(?:created|modified)>)/g,
        `$1${fixedIso}$2`,
      );
      data = new TextEncoder().encode(pinned);
    }
    out[name] = [data, { mtime: FIXED_DATE }];
  }
  return Buffer.from(zipSync(out));
}

/**
 * Build a deterministic ZIP archive from ready-made files (e.g. payslip PDFs).
 *
 * Entries are sorted by name, stored (not re-compressed — PDFs are already
 * compressed streams) and stamped with `FIXED_DATE`, so the same inputs always
 * produce byte-identical archive bytes. Entry names must be flat filenames
 * (no `/`, `\` or `..`) so an archive can never be written with a path
 * traversal entry (zip-slip).
 */
export function renderStoredZip(
  files: ReadonlyArray<{ name: string; content: Uint8Array }>,
  maxFiles = 1000,
): Uint8Array {
  if (files.length === 0) throw new Error('a zip archive needs at least one file');
  if (files.length > maxFiles) {
    throw new ExportTooLargeError(files.length, maxFiles, 'files');
  }
  const entries: Record<string, [Uint8Array, { mtime: Date; level: 0 }]> = {};
  for (const file of files) {
    if (
      !file.name ||
      file.name.includes('/') ||
      file.name.includes('\\') ||
      file.name.includes('..') ||
      /[\r\n"]/.test(file.name)
    ) {
      throw new Error('zip entry names must be plain filenames');
    }
    if (entries[file.name]) throw new Error(`duplicate zip entry name: ${file.name}`);
    entries[file.name] = [file.content, { mtime: FIXED_DATE, level: 0 }];
  }
  const sorted: typeof entries = {};
  for (const name of Object.keys(entries).sort()) sorted[name] = entries[name]!;
  return zipSync(sorted);
}

// ---------------------------------------------------------------------
// PDF
// ---------------------------------------------------------------------

/** @types/pdfkit typings describe the default export as an instance. */
type PdfDocument = PDFKit.PDFDocument;
type PdfDocumentConstructor = new (options: PDFKit.PDFDocumentOptions) => PdfDocument;
const PdfDocumentCtor = PDFKit as unknown as PdfDocumentConstructor;

const INK = '#111827';
const MUTED = '#6b7280';
const RULE = '#d1d5db';
const AMBER = '#b54708';

const fontCache = new Map<string, Buffer>();
function loadFont(name: string): Buffer {
  const cached = fontCache.get(name);
  if (cached) return cached;
  const buffer = readFileSync(fileURLToPath(new URL(`../assets/${name}`, import.meta.url)));
  fontCache.set(name, buffer);
  return buffer;
}

export function renderTablePdf(model: TabularModel, maxRows = MAX_EXPORT_ROWS): Promise<Buffer> {
  assertExportable(model, maxRows);

  const landscape = model.columns.length > 6;
  const width = landscape ? 841.89 : 595.28;
  const height = landscape ? 595.28 : 841.89;
  const margin = 28;
  const contentWidth = width - margin * 2;
  const bottom = height - margin - 16;

  const doc = new PdfDocumentCtor({
    size: landscape ? 'A4' : 'A4',
    layout: landscape ? 'landscape' : 'portrait',
    margin,
    bufferPages: true,
    compress: false,
    info: {
      CreationDate: FIXED_DATE,
      ModDate: FIXED_DATE,
      Title: `${model.title}${model.watermark ? ` - ${model.watermark}` : ''}`,
      Author: model.companyName ?? 'HRMS',
      Subject: model.subtitle ?? model.title,
      Keywords: '',
      Creator: 'HRMS',
      Producer: 'HRMS',
    },
  });

  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  doc.registerFont('tbl', loadFont('NotoSans-Regular.ttf'));
  doc.registerFont('tbl-bold', loadFont('NotoSans-Bold.ttf'));
  doc.font('tbl');

  const weights = model.columns.map((c) => c.weight ?? 1);
  const totalWeight = weights.reduce((a, b) => a + b, 0);
  const colWidths = weights.map((w) => (w / totalWeight) * contentWidth);
  const fontSize = landscape ? 7.5 : 7.5;

  function drawText(
    text: string,
    x: number,
    y: number,
    options: { width: number; size?: number; bold?: boolean; align?: 'left' | 'right'; color?: string },
  ): number {
    doc.fontSize(options.size ?? fontSize);
    doc.fillColor(options.color ?? INK);
    doc.font(options.bold ? 'tbl-bold' : 'tbl');
    doc.text(text, x, y, { width: options.width, align: options.align ?? 'left', lineBreak: true, lineGap: 1 });
    return doc.y;
  }

  function drawHeader(): number {
    let y = margin;
    const headerTop = y;
    let logoW = 0;
    if (model.logo) {
      const b = model.logo.bytes;
      const isPng = b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
      const isJpeg = b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
      if (isPng || isJpeg) {
        try {
          doc.image(Buffer.from(b), margin, headerTop, { fit: [96, 32] });
          logoW = 96;
        } catch {
          logoW = 0; // unreadable image bytes: text-only header, never a failed report
        }
      }
    }
    const tx = logoW ? margin + logoW + 10 : margin;
    const tw = logoW ? contentWidth - logoW - 10 : contentWidth;
    if (model.companyName) {
      y = drawText(safeText(model.companyName), tx, y, { width: tw, size: 9, bold: true, color: MUTED }) + 2;
    }
    y = drawText(safeText(model.title), tx, y, { width: tw, size: 13, bold: true }) + 2;
    if (model.subtitle) y = drawText(safeText(model.subtitle), tx, y, { width: tw, size: 8, color: MUTED }) + 2;
    if (model.watermark) {
      y = drawText(safeText(model.watermark), tx, y, { width: tw, size: 10, bold: true, color: AMBER }) + 2;
    }
    if (logoW) y = Math.max(y, headerTop + 36);
    for (const line of model.metaLines ?? []) {
      y = drawText(safeText(line), margin, y, { width: contentWidth, size: 7.5, color: MUTED }) + 1;
    }
    return y + 6;
  }

  function drawTableHeader(y: number): number {
    const rowHeight = 22;
    doc.save();
    doc.rect(margin, y, contentWidth, rowHeight).fillAndStroke('#f3f4f6', RULE);
    doc.restore();
    let x = margin;
    model.columns.forEach((c, i) => {
      drawText(safeText(c.header), x + 3, y + 5, {
        width: colWidths[i]! - 6,
        size: fontSize,
        bold: true,
        align: c.align ?? (c.format === 'paise' ? 'right' : 'left'),
      });
      x += colWidths[i]!;
    });
    return y + rowHeight;
  }

  function drawRow(y: number, values: string[], bold = false): number {
    // Every cell wraps inside its own column; the row is as tall as the tallest.
    let maxHeight = 0;
    for (let i = 0; i < model.columns.length; i++) {
      doc.fontSize(fontSize);
      doc.font(bold ? 'tbl-bold' : 'tbl');
      const h = doc.heightOfString(values[i] ?? '', { width: colWidths[i]! - 6 });
      if (h > maxHeight) maxHeight = h;
    }
    const rowHeight = Math.max(14, maxHeight + 6);
    let x = margin;
    model.columns.forEach((c, i) => {
      drawText(values[i] ?? '', x + 3, y + 3, {
        width: colWidths[i]! - 6,
        bold,
        align: c.align ?? (c.format === 'paise' ? 'right' : 'left'),
      });
      x += colWidths[i]!;
    });
    doc.save();
    doc.strokeColor(RULE).lineWidth(0.5).moveTo(margin, y + rowHeight).lineTo(margin + contentWidth, y + rowHeight).stroke();
    doc.restore();
    return y + rowHeight;
  }

  let y = drawHeader();
  y = drawTableHeader(y);
  for (const row of model.rows) {
    const values = model.columns.map((c) => displayValue(c, row));
    if (y + 20 > bottom) {
      doc.addPage();
      y = drawHeader();
      y = drawTableHeader(y);
    }
    y = drawRow(y, values);
  }

  if (model.totals) {
    const values = model.columns.map((c, index) => {
      if (!(c.key in model.totals!)) return index === 0 ? 'Total' : '';
      const raw = model.totals![c.key];
      return c.format === 'paise' ? paiseToDisplay(raw) : safeText(raw);
    });
    if (y + 24 > bottom) {
      doc.addPage();
      y = drawHeader();
      y = drawTableHeader(y);
    }
    y = drawRow(y, values, true);
  }

  if (model.footerLines && model.footerLines.length > 0) {
    if (y + model.footerLines.length * 11 > bottom) {
      doc.addPage();
      y = margin;
    }
    y += 8;
    for (const line of model.footerLines) {
      y = drawText(safeText(line), margin, y, { width: contentWidth, size: 7.5, color: MUTED }) + 1;
    }
  }

  // Page numbers, stamped after every page exists.
  const range = doc.bufferedPageRange();
  for (let page = range.start; page < range.start + range.count; page++) {
    doc.switchToPage(page);
    const label = `Page ${page + 1} of ${range.count}`;
    doc.font('tbl').fontSize(7).fillColor(MUTED);
    doc.text(label, width - margin - 90, height - margin + 2, { width: 90, align: 'right', lineBreak: false });
  }

  doc.end();
  return done;
}

