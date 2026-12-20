/**
 * The payslip PDF.
 *
 * The PDF is a RENDERING of the same `PayslipModel` the HTML and the plain-text
 * renderer use - it never recomputes a rupee and never invents a section. The
 * layout follows the HTML document section for section: header, employee
 * details, earnings/deductions, employer contributions/statutory summary,
 * information, totals (with the amount in words), attendance, warnings and the
 * rule-pack footer.
 *
 * DETERMINISM. The same model must produce the same BYTES, because a payslip
 * is evidence: the PDF is hashed, archived and attached to an email. Three
 * things would otherwise make two renders differ:
 *
 *   1. the creation date - PDFKit writes `new Date()` into the document info,
 *      the XMP metadata AND the file `/ID` (an MD5 over the info), so the
 *      whole document changes every second. The date is pinned.
 *   2. compression - zlib output can differ between builds, so the streams are
 *      left uncompressed. A payslip is small; a reproducible one is worth
 *      more than a small one.
 *   3. the font - the rupee sign and non-ASCII names are NOT in PDFKit's
 *      standard Helvetica (they are silently mangled into other characters),
 *      so a Unicode font is embedded. It is a fixed file in this package, and
 *      PDFKit embeds a deterministic subset of it.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import PDFKit from 'pdfkit';
import { formatINR, paise } from '@hrms/money';
import type { PayslipLine, PayslipModel } from './model.js';
import { formatIndianWords } from './text.js';

/** The @types/pdfkit typings describe the default export as an instance. */
type PdfDocument = PDFKit.PDFDocument;
type PdfDocumentConstructor = new (options: PDFKit.PDFDocumentOptions) => PdfDocument;
const PdfDocumentCtor = PDFKit as unknown as PdfDocumentConstructor;

/** A4 in points, minus the margins: the printable width. */
const PAGE_WIDTH = 595.28;
const MARGIN = 40;
const CONTENT_WIDTH = PAGE_WIDTH - MARGIN * 2;
const COLUMN_GAP = 16;
const COLUMN_WIDTH = (CONTENT_WIDTH - COLUMN_GAP) / 2;

const INK = '#111827';
const MUTED = '#6b7280';
const RULE = '#d1d5db';
const WARNING_BORDER = '#f59e0b';
const WARNING_INK = '#92400e';

/**
 * The creation date of every payslip PDF.
 *
 * A fixed instant, NOT the moment the PDF was made: the date is part of the
 * document info, the XMP metadata and the file id, so a moving date would
 * make two renders of the same payslip differ.
 */
const FIXED_DATE = new Date('2020-01-01T00:00:00Z');

/**
 * The embedded font.
 *
 * Noto Sans (SIL Open Font License 1.1) covers the rupee sign, the Latin
 * alphabet and the punctuation an Indian payslip uses. PDFKit's standard
 * Helvetica is WinAnsi-encoded: `₹` (U+20B9) has no code point there and
 * would be printed as a different character entirely.
 *
 * The file lives in `assets/` next to this module and is copied into the
 * runtime image; `PAYSLIP_PDF_FONT` overrides the path for an operator who
 * wants a different family.
 */
const FONT_ASSETS = {
  regular: 'NotoSans-Regular.ttf',
  bold: 'NotoSans-Bold.ttf',
} as const;

const fontBuffers = new Map<string, Buffer>();

function loadFont(asset: string): Buffer {
  const cached = fontBuffers.get(asset);
  if (cached) return cached;
  const override = process.env.PAYSLIP_PDF_FONT;
  const path = override
    ? override
    : fileURLToPath(new URL(`../assets/${asset}`, import.meta.url));
  const buffer = readFileSync(path);
  fontBuffers.set(asset, buffer);
  return buffer;
}

const inr = (value: bigint): string => formatINR(paise(value));

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The statutory labels, in the order the HTML document prints them. */
const STATUTORY_LABELS: ReadonlyArray<[keyof PayslipModel['statutory'], string]> = [
  ['pfEmployeePaise', 'PF (Employee)'],
  ['pfEmployerPaise', 'PF (Employer)'],
  ['esiEmployeePaise', 'ESI (Employee)'],
  ['esiEmployerPaise', 'ESI (Employer)'],
  ['ptPaise', 'Professional Tax'],
  ['lwfEmployeePaise', 'LWF (Employee)'],
  ['lwfEmployerPaise', 'LWF (Employer)'],
];

/** A small drawing helper: the document is laid out with absolute positions. */
class Sheet {
  readonly doc: PdfDocument;
  constructor(doc: PdfDocument) {
    this.doc = doc;
  }

  text(
    value: string,
    x: number,
    y: number,
    options: {
      size?: number;
      width?: number;
      align?: 'left' | 'center' | 'right';
      color?: string;
      bold?: boolean;
      lineGap?: number;
    } = {},
  ): number {
    const doc = this.doc;
    doc.fontSize(options.size ?? 9);
    doc.fillColor(options.color ?? INK);
    if (options.bold) doc.font('payslip-bold');
    else doc.font('payslip');
    doc.text(value, x, y, {
      width: options.width ?? CONTENT_WIDTH,
      align: options.align ?? 'left',
      lineGap: options.lineGap ?? 1,
    });
    doc.font('payslip');
    // PDFKit's `text()` returns the document for chaining; the y below the
    // text it just wrote is what the layout needs.
    return doc.y;
  }

  rule(y: number, x = MARGIN, width = CONTENT_WIDTH, color = RULE, thickness = 0.6): void {
    const doc = this.doc;
    doc.save();
    doc.strokeColor(color);
    doc.lineWidth(thickness);
    doc.moveTo(x, y).lineTo(x + width, y).stroke();
    doc.restore();
  }
}

/**
 * One printed table: the component code, its label and the amount.
 *
 * The HTML document prints three columns in this order; the PDF prints the
 * same three, with the amount right-aligned in its own column.
 */
function drawLineTable(sheet: Sheet, x: number, y: number, width: number, lines: readonly PayslipLine[]): number {
  const codeWidth = width * 0.26;
  const amountWidth = width * 0.3;
  const labelWidth = width - codeWidth - amountWidth;

  let cursor = sheet.text('Code', x, y, { size: 7, color: MUTED, width: codeWidth });
  cursor = Math.max(cursor, sheet.text('Component', x + codeWidth, y, { size: 7, color: MUTED, width: labelWidth }));
  cursor = Math.max(
    cursor,
    sheet.text('Amount', x + codeWidth + labelWidth, y, {
      size: 7,
      color: MUTED,
      width: amountWidth,
      align: 'right',
    }),
  );
  let bottom = cursor + 3;
  sheet.rule(bottom, x, width);
  bottom += 4;

  if (lines.length === 0) {
    bottom = sheet.text('No items', x, bottom, { size: 8, color: MUTED, width }) + 4;
    return bottom;
  }

  for (const line of lines) {
    const rowTop = bottom;
    const afterCode = sheet.text(line.code, x, rowTop, { size: 8, color: MUTED, width: codeWidth });
    const afterLabel = sheet.text(line.label, x + codeWidth, rowTop, { size: 8, width: labelWidth });
    const afterAmount = sheet.text(inr(line.amountPaise), x + codeWidth + labelWidth, rowTop, {
      size: 8,
      width: amountWidth,
      align: 'right',
    });
    bottom = Math.max(afterCode, afterLabel, afterAmount) + 2;
    sheet.rule(bottom, x, width, '#e5e7eb', 0.4);
    bottom += 2;
  }
  return bottom;
}

/** A labelled panel with a title, as the HTML document's `.panel` boxes. */
function drawPanel(sheet: Sheet, x: number, y: number, width: number, title: string): number {
  const bottom = sheet.text(title.toUpperCase(), x, y, { size: 8, color: MUTED, width, bold: true });
  return bottom + 4;
}

/** The label/value pairs the HTML document prints in its definition lists. */
function drawField(
  sheet: Sheet,
  x: number,
  y: number,
  width: number,
  label: string,
  value: string,
): number {
  const afterLabel = sheet.text(label.toUpperCase(), x, y, { size: 7, color: MUTED, width });
  const afterValue = sheet.text(value, x, afterLabel + 1, { size: 9, width, bold: true });
  return afterValue + 4;
}

/**
 * Render the payslip as a PDF.
 *
 * Returns the PDF bytes. The result is byte-identical for the same model.
 */
export function renderPayslipPdf(model: PayslipModel): Promise<Buffer> {
  const doc = new PdfDocumentCtor({
    size: 'A4',
    margin: MARGIN,
    // Uncompressed streams: a zlib build must never change the bytes of a
    // payslip that is hashed, archived and attached to an email.
    compress: false,
    info: {
      CreationDate: FIXED_DATE,
      ModDate: FIXED_DATE,
      Title: `${model.company.name} payslip ${model.period.label}`,
      Author: model.company.name,
      Subject: `Payslip ${model.period.label}`,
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

  doc.registerFont('payslip', loadFont(FONT_ASSETS.regular));
  doc.registerFont('payslip-bold', loadFont(FONT_ASSETS.bold));

  const sheet = new Sheet(doc);
  doc.font('payslip');

  // ── header: the company on the left, the period on the right ──────────
  let y = MARGIN;
  const rightWidth = 190;
  const leftWidth = CONTENT_WIDTH - rightWidth;

  y = sheet.text(model.company.name, MARGIN, y, { size: 15, width: leftWidth, bold: true });
  for (const line of model.company.addressLines ?? []) {
    y = sheet.text(line, MARGIN, y, { size: 8, color: MUTED, width: leftWidth });
  }
  const companyIds: string[] = [];
  if (model.company.gstin) companyIds.push(`GSTIN ${model.company.gstin}`);
  if (model.company.pan) companyIds.push(`PAN ${model.company.pan}`);
  if (model.company.pfCode) companyIds.push(`PF Code ${model.company.pfCode}`);
  if (model.company.esiCode) companyIds.push(`ESI Code ${model.company.esiCode}`);
  if (companyIds.length > 0) {
    y = sheet.text(companyIds.join('   '), MARGIN, y, { size: 8, color: MUTED, width: leftWidth });
  }

  const periodTop = MARGIN;
  const rightX = MARGIN + leftWidth;
  let periodBottom = sheet.text('PAYSLIP', rightX, periodTop, {
    size: 13,
    width: rightWidth,
    align: 'right',
    bold: true,
  });
  periodBottom = sheet.text(model.period.label, rightX, periodBottom, {
    size: 10,
    width: rightWidth,
    align: 'right',
    bold: true,
  });
  periodBottom = sheet.text(
    `${model.period.periodStart} to ${model.period.periodEnd}`,
    rightX,
    periodBottom,
    { size: 8, color: MUTED, width: rightWidth, align: 'right' },
  );

  y = Math.max(y, periodBottom) + 6;
  sheet.rule(y, MARGIN, CONTENT_WIDTH, INK, 1.2);
  y += 10;

  // ── employee details ──────────────────────────────────────────────────
  const employeeFields: Array<[string, string | undefined]> = [
    ['Employee Code', model.employee.employeeCode],
    ['Name', model.employee.fullName],
    ['Designation', model.employee.designation],
    ['Department', model.employee.department],
    ['Location', model.employee.location],
    ['Date of Joining', model.employee.dateOfJoining],
    ['Bank A/C', model.employee.bankAccountLast4 ? `XXXX${model.employee.bankAccountLast4}` : undefined],
  ];
  const present = employeeFields.filter(([, value]) => Boolean(value));
  const fieldWidth = (CONTENT_WIDTH - COLUMN_GAP * 2) / 3;
  let fieldBottom = y;
  for (let index = 0; index < present.length; index += 1) {
    const column = index % 3;
    const row = Math.floor(index / 3);
    const x = MARGIN + column * (fieldWidth + COLUMN_GAP);
    const rowY = y + row * 30;
    const bottom = drawField(sheet, x, rowY, fieldWidth, present[index]![0], present[index]![1]!);
    fieldBottom = Math.max(fieldBottom, bottom);
  }
  y = fieldBottom + 6;

  // ── earnings and deductions, side by side ─────────────────────────────
  const earningsTitle = drawPanel(sheet, MARGIN, y, COLUMN_WIDTH, 'Earnings');
  const deductionsTitle = drawPanel(sheet, MARGIN + COLUMN_WIDTH + COLUMN_GAP, y, COLUMN_WIDTH, 'Deductions');
  const earningsBottom = drawLineTable(
    sheet,
    MARGIN,
    Math.max(earningsTitle, deductionsTitle),
    COLUMN_WIDTH,
    model.earnings,
  );
  const deductionsBottom = drawLineTable(
    sheet,
    MARGIN + COLUMN_WIDTH + COLUMN_GAP,
    Math.max(earningsTitle, deductionsTitle),
    COLUMN_WIDTH,
    model.deductions,
  );
  y = Math.max(earningsBottom, deductionsBottom) + 12;

  // ── employer contributions and the statutory summary ───────────────────
  const contributionsTitle = drawPanel(
    sheet,
    MARGIN,
    y,
    COLUMN_WIDTH,
    'Employer Contributions',
  );
  const statutoryTitle = drawPanel(
    sheet,
    MARGIN + COLUMN_WIDTH + COLUMN_GAP,
    y,
    COLUMN_WIDTH,
    'Statutory Summary',
  );
  const contributionsBottom = drawLineTable(
    sheet,
    MARGIN,
    Math.max(contributionsTitle, statutoryTitle),
    COLUMN_WIDTH,
    model.employerContributions,
  );

  const statutoryX = MARGIN + COLUMN_WIDTH + COLUMN_GAP;
  let statutoryBottom = Math.max(contributionsTitle, statutoryTitle);
  const statutoryValues = STATUTORY_LABELS.filter(([key]) => model.statutory[key] !== undefined);
  if (statutoryValues.length === 0) {
    statutoryBottom = sheet.text('No statutory components.', statutoryX, statutoryBottom, {
      size: 8,
      color: MUTED,
      width: COLUMN_WIDTH,
    });
  } else {
    for (const [key, label] of statutoryValues) {
      statutoryBottom = drawField(
        sheet,
        statutoryX,
        statutoryBottom,
        COLUMN_WIDTH,
        label,
        inr(model.statutory[key]!),
      );
    }
  }
  y = Math.max(contributionsBottom, statutoryBottom) + 12;

  // ── information ────────────────────────────────────────────────────────
  if (model.informational.length > 0) {
    const title = drawPanel(sheet, MARGIN, y, CONTENT_WIDTH, 'Information');
    y = drawLineTable(sheet, MARGIN, title, CONTENT_WIDTH, model.informational) + 12;
  }

  // ── totals ─────────────────────────────────────────────────────────────
  sheet.rule(y, MARGIN, CONTENT_WIDTH, INK, 1.2);
  y += 8;
  const totalsLabelWidth = CONTENT_WIDTH * 0.5;
  const totalsAmountWidth = CONTENT_WIDTH - totalsLabelWidth;
  const totalRows: Array<[string, bigint, boolean]> = [
    ['Gross Earnings', model.totals.grossPaise, false],
    ['Total Deductions', model.totals.totalDeductionsPaise, false],
    ['Net Payable', model.totals.netPaise, true],
  ];
  for (const [label, amount, strong] of totalRows) {
    const afterLabel = sheet.text(label, MARGIN, y, {
      size: strong ? 11 : 9,
      width: totalsLabelWidth,
      bold: strong,
    });
    const afterAmount = sheet.text(inr(amount), MARGIN + totalsLabelWidth, y, {
      size: strong ? 11 : 9,
      width: totalsAmountWidth,
      align: 'right',
      bold: strong,
    });
    y = Math.max(afterLabel, afterAmount) + (strong ? 4 : 2);
  }
  y = sheet.text(`Net Payable in words: ${formatIndianWords(model.totals.netPaise)}`, MARGIN, y, {
    size: 8,
    color: MUTED,
    width: CONTENT_WIDTH,
  });
  y += 12;

  // ── attendance ─────────────────────────────────────────────────────────
  const attendanceTitle = drawPanel(sheet, MARGIN, y, CONTENT_WIDTH, 'Attendance');
  let attendanceBottom = attendanceTitle;
  attendanceBottom = drawField(sheet, MARGIN, attendanceBottom, fieldWidth, 'Payable Days', model.attendance.payableDays);
  attendanceBottom = drawField(
    sheet,
    MARGIN + fieldWidth + COLUMN_GAP,
    attendanceBottom,
    fieldWidth,
    'LOP Days',
    model.attendance.lopDays,
  );
  attendanceBottom = drawField(
    sheet,
    MARGIN + (fieldWidth + COLUMN_GAP) * 2,
    attendanceBottom,
    fieldWidth,
    'Factor',
    model.attendance.factor,
  );
  y = attendanceBottom + 10;

  // ── warnings ──────────────────────────────────────────────────────────
  if (model.warnings.length > 0) {
    const top = y;
    let bottom = sheet.text('WARNINGS', MARGIN + 8, top + 6, { size: 8, color: WARNING_INK, bold: true });
    for (const warning of model.warnings) {
      bottom = sheet.text(`- ${warning}`, MARGIN + 8, bottom + 1, {
        size: 8,
        color: WARNING_INK,
        width: CONTENT_WIDTH - 16,
      });
    }
    sheet.rule(top, MARGIN, CONTENT_WIDTH, WARNING_BORDER, 1);
    sheet.rule(bottom + 6, MARGIN, CONTENT_WIDTH, WARNING_BORDER, 1);
    sheet.rule(top, MARGIN, 0.8, WARNING_BORDER, 1);
    y = bottom + 16;
  }

  // ── footer: the rule packs the numbers came from ──────────────────────
  sheet.rule(y, MARGIN, CONTENT_WIDTH);
  y += 5;
  const versions = Object.entries(model.rulePackVersions).sort(([a], [b]) => compareText(a, b));
  const versionText =
    versions.length > 0
      ? `Rule pack versions: ${versions.map(([code, version]) => `${code} ${version}`).join(', ')}`
      : 'Rule pack versions: none';
  sheet.text(versionText, MARGIN, y, { size: 7, color: MUTED, width: CONTENT_WIDTH });

  doc.end();
  return done;
}

/**
 * The file name of a payslip document.
 *
 * The HTML, the text, the JSON and the PDF of ONE payslip must be named the
 * same way, so the name is built once, here.
 */
export function payslipFileName(model: PayslipModel, extension: string): string {
  const month = String(model.period.month).padStart(2, '0');
  return `payslip-${model.employee.employeeCode}-${model.period.year}-${month}.${extension}`;
}
