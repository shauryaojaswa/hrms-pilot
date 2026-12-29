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
 *
 * PAGINATION. The document is a FLOW: every section asks for the room it needs
 * and starts a new page when there is none. A payslip with sixty salary
 * components must not lose its totals off the bottom of a page - the money is
 * the whole point of the document.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import PDFKit from 'pdfkit';
import { formatINR, paise } from '@hrms/money';
import type { PayslipLine, PayslipModel } from './model.js';
import { encryptedPdfOpens } from './security.js';
import { formatIndianWords } from './text.js';

/** The @types/pdfkit typings describe the default export as an instance. */
type PdfDocument = PDFKit.PDFDocument;
type PdfDocumentConstructor = new (options: PDFKit.PDFDocumentOptions) => PdfDocument;
const PdfDocumentCtor = PDFKit as unknown as PdfDocumentConstructor;

/** A4 in points. */
const PAGE_WIDTH = 595.28;
const PAGE_HEIGHT = 841.89;
const MARGIN = 40;
const CONTENT_WIDTH = PAGE_WIDTH - MARGIN * 2;
const COLUMN_GAP = 16;
const COLUMN_WIDTH = (CONTENT_WIDTH - COLUMN_GAP) / 2;

/** The room a table row needs before it is drawn. */
const ROW_HEIGHT = 12;
/** The room a field (a label and its value) needs. */
const FIELD_HEIGHT = 26;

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
// One parsed fontkit font per (font file / PAYSLIP_PDF_FONT override) per process.
// PDFKit's _fontFamilies/_fontsBySource caches are PER DOCUMENT, so handing it a
// raw Buffer re-parses every TTF table with fontkit on EVERY payslip (~260ms CPU
// per payslip; >90s for 112 payslips on a 0.5 vCPU Fargate task). PDFKit's font
// loader explicitly accepts a pre-opened fontkit font (`src.layout` function)
// and still wraps it in a FRESH per-document EmbeddedFont + TTFSubset, so every
// PDF gets its own subset and bytes stay deterministic.
const openedFonts = new Map<string, object>();

function loadFont(asset: string): object {
  const override = process.env.PAYSLIP_PDF_FONT;
  const cacheKey = override ? `override:${override}` : asset;
  const cached = openedFonts.get(cacheKey);
  if (cached) return cached;

  let buffer = fontBuffers.get(cacheKey);
  if (!buffer) {
    const path = override
      ? override
      : fileURLToPath(new URL(`../assets/${asset}`, import.meta.url));
    buffer = readFileSync(path);
    fontBuffers.set(cacheKey, buffer);
  }

  // Parse once via PDFKit's own font pipeline so we never depend on fontkit as a
  // direct package import, and fall back to the raw Buffer if a future PDFKit
  // stops exposing the fontkit font on `_font.font`.
  const probe = new PdfDocumentCtor({ size: 'A4', margin: MARGIN });
  probe.on('data', () => undefined);
  probe.font(buffer);
  const parsed = (probe as unknown as { _font?: { font?: { layout?: unknown } } })._font?.font;
  probe.end();

  const value: object =
    parsed && typeof parsed.layout === 'function' ? (parsed as object) : buffer;
  openedFonts.set(cacheKey, value);
  return value;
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

/**
 * The drawing surface: the document and the place on the page the flow is at.
 *
 * `y` is the flow: every section draws at `y` and moves it down by what it
 * drew. When a section does not fit, `ensure` starts a new page.
 */
class Sheet {
  readonly doc: PdfDocument;
  /** Where the flow is on the current page. */
  y = MARGIN;

  constructor(doc: PdfDocument) {
    this.doc = doc;
  }

  /** The lowest y a line of text may sit on. */
  get bottom(): number {
    return PAGE_HEIGHT - MARGIN;
  }

  /**
   * Make room for `height` points.
   *
   * When there is none, a new page is started and the flow returns to the top
   * margin. Nothing is ever drawn off the bottom of a page, where it would be
   * silently lost.
   */
  ensure(height: number): number {
    if (this.y + height > this.bottom) {
      this.doc.addPage();
      this.y = MARGIN;
    }
    return this.y;
  }

  /** The height `value` needs in `width` points, with the font in use. */
  heightOf(value: string, width: number, options: { size?: number; bold?: boolean } = {}): number {
    this.doc.fontSize(options.size ?? 9);
    this.doc.font(options.bold ? 'payslip-bold' : 'payslip');
    const height = this.doc.heightOfString(value, { width });
    this.doc.font('payslip');
    return height;
  }

  /**
   * Write one line of text and return the y below it.
   *
   * PDFKit's `text()` returns the document for chaining; the y below the text
   * it just wrote is what the layout needs.
   */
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
    doc.font(options.bold ? 'payslip-bold' : 'payslip');
    doc.text(value, x, y, {
      width: options.width ?? CONTENT_WIDTH,
      align: options.align ?? 'left',
      lineGap: options.lineGap ?? 1,
    });
    doc.font('payslip');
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

/** One printed table: the component code, its label and the amount. */
interface Column {
  x: number;
  width: number;
  title: string;
  lines: readonly PayslipLine[];
}

/** The three columns of a table row, and the width of each. */
function rowLayout(width: number): { code: number; label: number; amount: number } {
  const code = width * 0.26;
  const amount = width * 0.3;
  return { code, label: width - code - amount, amount };
}

/** The header row of a table: Code, Component, Amount. */
function drawTableHeader(sheet: Sheet, column: Column): number {
  const layout = rowLayout(column.width);
  const headerBottom = Math.max(
    sheet.text('Code', column.x, sheet.y, { size: 7, color: MUTED, width: layout.code }),
    sheet.text('Component', column.x + layout.code, sheet.y, {
      size: 7,
      color: MUTED,
      width: layout.label,
    }),
    sheet.text('Amount', column.x + layout.code + layout.label, sheet.y, {
      size: 7,
      color: MUTED,
      width: layout.amount,
      align: 'right',
    }),
  );
  sheet.y = headerBottom + 3;
  sheet.rule(sheet.y, column.x, column.width);
  sheet.y += 4;
  return sheet.y;
}

/** One row of a table. */
function drawTableRow(sheet: Sheet, column: Column, line: PayslipLine | null): number {
  const layout = rowLayout(column.width);
  if (!line) return sheet.y;
  const rowBottom = Math.max(
    sheet.text(line.code, column.x, sheet.y, { size: 8, color: MUTED, width: layout.code }),
    sheet.text(line.label, column.x + layout.code, sheet.y, { size: 8, width: layout.label }),
    sheet.text(inr(line.amountPaise), column.x + layout.code + layout.label, sheet.y, {
      size: 8,
      width: layout.amount,
      align: 'right',
    }),
  );
  sheet.y = rowBottom + 2;
  sheet.rule(sheet.y, column.x, column.width, '#e5e7eb', 0.4);
  sheet.y += 3;
  return sheet.y;
}

/**
 * Two tables side by side, as the HTML document prints them.
 *
 * The rows of the two tables advance together: a row that does not fit starts
 * a new page for BOTH, so the two columns stay side by side on every page.
 */
function drawTables(sheet: Sheet, left: Column, right: Column): void {
  sheet.ensure(24);
  const titleY = sheet.y;
  const leftTitle = sheet.text(left.title.toUpperCase(), left.x, titleY, {
    size: 8,
    color: MUTED,
    width: left.width,
    bold: true,
  });
  const rightTitle = sheet.text(right.title.toUpperCase(), right.x, titleY, {
    size: 8,
    color: MUTED,
    width: right.width,
    bold: true,
  });
  sheet.y = Math.max(leftTitle, rightTitle) + 4;

  const rows = Math.max(left.lines.length, right.lines.length);
  if (rows === 0) {
    sheet.ensure(ROW_HEIGHT);
    drawTableHeader(sheet, left);
    drawTableHeader(sheet, right);
    sheet.text('No items', left.x, sheet.y, { size: 8, color: MUTED, width: left.width });
    sheet.text('No items', right.x, sheet.y, { size: 8, color: MUTED, width: right.width });
    sheet.y += ROW_HEIGHT;
    return;
  }

  for (let index = 0; index < rows; index += 1) {
    const leftLine = left.lines[index] ?? null;
    const rightLine = right.lines[index] ?? null;
    const needed =
      Math.max(
        sheet.heightOf(leftLine?.label ?? '', rowLayout(left.width).label, { size: 8 }),
        sheet.heightOf(rightLine?.label ?? '', rowLayout(right.width).label, { size: 8 }),
      ) + ROW_HEIGHT;
    sheet.ensure(needed);
    if (index === 0) {
      drawTableHeader(sheet, left);
      drawTableHeader(sheet, right);
    }
    const rowY = sheet.y;
    drawTableRow(sheet, left, leftLine);
    const afterLeft = sheet.y;
    sheet.y = rowY;
    drawTableRow(sheet, right, rightLine);
    sheet.y = Math.max(afterLeft, sheet.y);
  }
}

/** A labelled field: a small caption and its value. */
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

  drawPayslip(doc, model);
  doc.end();
  return done;
}

/**
 * How a protected payslip is protected.
 *
 * `userPassword` is the password the employee types to open the document.
 * `ownerPassword` is the server's: it opens the document without the
 * restrictions the employee is under, and it is never shown to anyone.
 */
export interface PayslipProtection {
  /** The password the employee types to open the document. */
  userPassword: string;
  /** The owner's password. The server's alone; it is never shown to anyone. */
  ownerPassword: string;
  /** What a reader may do with the document opened with the user's password. */
  permissions?: PDFKit.DocumentPermissions;
}

/**
 * Render the payslip as a PDF the standard security handler has locked.
 *
 * The document is the SAME document `renderPayslipPdf` writes - the same
 * model, the same sections and the same amounts - with the PDF `Encrypt`
 * dictionary written around it, so the file carries no readable text until
 * the password opens it.
 *
 * THE ENCRYPTION IS PDFKIT'S OWN. `doc.encrypt()` does not exist in this
 * version of the library; the standard security handler is switched on
 * through the document options (`userPassword`, `ownerPassword`,
 * `permissions` and `pdfVersion`), and PDFKit writes the `Encrypt`
 * dictionary and encrypts every string and stream itself.
 *
 * REVISION 4 (AES-128). The revision-2 handler is RC4 with a 40-bit key,
 * which is broken - the key can be recovered from the file itself, so the
 * password would not matter. Revision 4 is AES-128 and is what every reader
 * since 2008 opens.
 *
 * THE BYTES ARE NOT THE SAME TWICE. The revision-4 handler draws a random
 * initialisation vector for every object, so two renders of the same model
 * are the same DOCUMENT and different BYTES. The unencrypted render stays
 * byte-identical, and its golden digest stays pinned; the encrypted one is
 * proved by its properties instead (see `security.ts`).
 *
 * THE CONTAINER IS PDF 1.6. The revision-4 handler is defined for PDF 1.6 and
 * later, so a protected payslip carries that header while the plain one
 * stays at 1.3 - the plain render's bytes are pinned by a golden digest and
 * are not moved for this.
 */
export async function renderPayslipPdfEncrypted(
  model: PayslipModel,
  protection: PayslipProtection,
): Promise<Buffer> {
  const doc = new PdfDocumentCtor({
    size: 'A4',
    margin: MARGIN,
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
    // The revision-4 security handler is PDF 1.6 and later.
    pdfVersion: '1.6',
    userPassword: protection.userPassword,
    ownerPassword: protection.ownerPassword,
    permissions: protection.permissions ?? DEFAULT_PROTECTION_PERMISSIONS,
  });

  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  drawPayslip(doc, model);
  doc.end();
  return done;
}

/**
 * What an employee may do with their own payslip.
 *
 * Printing is allowed at full resolution - an employee prints a payslip for a
 * bank, a loan application or a visa - and accessibility is allowed, because a
 * payslip nobody can read with a screen reader is not much of a document to
 * the person it belongs to. Copying, modifying, annotating and assembling are
 * refused: a payslip is evidence, and it must not be able to leave the device
 * as editable text.
 */
export const DEFAULT_PROTECTION_PERMISSIONS: PDFKit.DocumentPermissions = {
  printing: 'highResolution',
  copying: false,
  modifying: false,
  annotating: false,
  fillingForms: false,
  contentAccessibility: true,
  documentAssembly: false,
};

/**
 * A protected payslip, and whether it really is protected.
 *
 * `protected` is false when the document could not be proven to open with the
 * password, and the plain document was served instead. A payslip an employee
 * cannot open is worse than a payslip that is not protected, so the fallback
 * is towards the open document - and the caller is told, so the failure is
 * never silent.
 */
export interface ProtectedPayslipPdf {
  /** The bytes to serve. */
  bytes: Buffer;
  /** Whether the bytes are protected. */
  protected: boolean;
}

/**
 * Render the payslip, protected, and PROVE that it opens.
 *
 * The proof is not decoration: the employee is told a password, and a file
 * that does not open with it is a file they cannot read. So the protected
 * document is opened again with the password it is about to be given, and if
 * that fails the plain document is served instead.
 */
export async function renderProtectedPayslipPdf(
  model: PayslipModel,
  protection: PayslipProtection,
  options: { opens?: (bytes: Buffer, password: string) => boolean } = {},
): Promise<ProtectedPayslipPdf> {
  const bytes = await renderPayslipPdfEncrypted(model, protection);
  const opens = options.opens ?? encryptedPdfOpens;
  if (opens(bytes, protection.userPassword)) return { bytes, protected: true };
  return { bytes: await renderPayslipPdf(model), protected: false };
}

/**
 * The document itself, drawn onto `doc`.
 *
 * Both renders share this: the plain one and the protected one are the same
 * document, and only the wrapper around it differs.
 */
function drawPayslip(doc: PdfDocument, model: PayslipModel): void {
  doc.registerFont('payslip', loadFont(FONT_ASSETS.regular) as unknown as Buffer);
  doc.registerFont('payslip-bold', loadFont(FONT_ASSETS.bold) as unknown as Buffer);

  const sheet = new Sheet(doc);
  doc.font('payslip');

  // ── header: the company on the left, the period on the right ──────────
  const rightWidth = 190;
  const leftWidth = CONTENT_WIDTH - rightWidth;
  const rightX = MARGIN + leftWidth;

  const headerTop = sheet.y;
  let leftBottom = sheet.text(model.company.name, MARGIN, headerTop, {
    size: 15,
    width: leftWidth,
    bold: true,
  });
  for (const line of model.company.addressLines ?? []) {
    leftBottom = sheet.text(line, MARGIN, leftBottom, { size: 8, color: MUTED, width: leftWidth });
  }
  const companyIds: string[] = [];
  if (model.company.gstin) companyIds.push(`GSTIN ${model.company.gstin}`);
  if (model.company.pan) companyIds.push(`PAN ${model.company.pan}`);
  if (model.company.pfCode) companyIds.push(`PF Code ${model.company.pfCode}`);
  if (model.company.esiCode) companyIds.push(`ESI Code ${model.company.esiCode}`);
  if (companyIds.length > 0) {
    leftBottom = sheet.text(companyIds.join('   '), MARGIN, leftBottom, {
      size: 8,
      color: MUTED,
      width: leftWidth,
    });
  }

  let rightBottom = sheet.text('PAYSLIP', rightX, headerTop, {
    size: 13,
    width: rightWidth,
    align: 'right',
    bold: true,
  });
  rightBottom = sheet.text(model.period.label, rightX, rightBottom, {
    size: 10,
    width: rightWidth,
    align: 'right',
    bold: true,
  });
  rightBottom = sheet.text(
    `${model.period.periodStart} to ${model.period.periodEnd}`,
    rightX,
    rightBottom,
    { size: 8, color: MUTED, width: rightWidth, align: 'right' },
  );

  sheet.y = Math.max(leftBottom, rightBottom) + 6;
  sheet.rule(sheet.y, MARGIN, CONTENT_WIDTH, INK, 1.2);
  sheet.y += 10;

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
  const fieldRows = Math.ceil(present.length / 3);
  sheet.ensure(fieldRows * FIELD_HEIGHT + 6);
  const fieldsTop = sheet.y;
  let fieldsBottom = fieldsTop;
  present.forEach(([label, value], index) => {
    const column = index % 3;
    const row = Math.floor(index / 3);
    const x = MARGIN + column * (fieldWidth + COLUMN_GAP);
    const bottom = drawField(sheet, x, fieldsTop + row * FIELD_HEIGHT, fieldWidth, label, value!);
    fieldsBottom = Math.max(fieldsBottom, bottom);
  });
  sheet.y = fieldsBottom + 6;

  // ── earnings and deductions, side by side ─────────────────────────────
  drawTables(
    sheet,
    { x: MARGIN, width: COLUMN_WIDTH, title: 'Earnings', lines: model.earnings },
    { x: MARGIN + COLUMN_WIDTH + COLUMN_GAP, width: COLUMN_WIDTH, title: 'Deductions', lines: model.deductions },
  );
  sheet.y += 12;

  // ── employer contributions and the statutory summary ───────────────────
  const statutoryValues = STATUTORY_LABELS.filter(([key]) => model.statutory[key] !== undefined);
  const statutoryHeight =
    20 + statutoryValues.length * FIELD_HEIGHT + (statutoryValues.length === 0 ? ROW_HEIGHT : 0);
  sheet.ensure(Math.max(statutoryHeight, ROW_HEIGHT * (model.employerContributions.length + 2)));

  const statutoryX = MARGIN + COLUMN_WIDTH + COLUMN_GAP;
  const sectionTop = sheet.y;
  const contributionsTitle = sheet.text('EMPLOYER CONTRIBUTIONS', MARGIN, sectionTop, {
    size: 8,
    color: MUTED,
    width: COLUMN_WIDTH,
    bold: true,
  });
  const statutoryTitle = sheet.text('STATUTORY SUMMARY', statutoryX, sectionTop, {
    size: 8,
    color: MUTED,
    width: COLUMN_WIDTH,
    bold: true,
  });
  sheet.y = Math.max(contributionsTitle, statutoryTitle) + 4;

  // The employer contributions are a table in the left column; the statutory
  // summary is a list of fields in the right one. They are drawn side by side
  // from the same flow position, as the HTML document prints them.
  const contributionsLayout = rowLayout(COLUMN_WIDTH);
  drawTableHeader(sheet, { x: MARGIN, width: COLUMN_WIDTH, title: '', lines: [] });
  let statutoryBottom = sheet.y;
  if (statutoryValues.length === 0) {
    statutoryBottom = sheet.text('No statutory components.', statutoryX, sheet.y, {
      size: 8,
      color: MUTED,
      width: COLUMN_WIDTH,
    });
  } else {
    for (const [key, label] of statutoryValues) {
      const bottom = drawField(
        sheet,
        statutoryX,
        sheet.y,
        COLUMN_WIDTH,
        label,
        inr(model.statutory[key]!),
      );
      statutoryBottom = Math.max(statutoryBottom, bottom);
    }
  }
  const contributionsTop = sheet.y;
  for (const line of model.employerContributions) {
    const rowBottom = Math.max(
      sheet.text(line.code, MARGIN, sheet.y, {
        size: 8,
        color: MUTED,
        width: contributionsLayout.code,
      }),
      sheet.text(line.label, MARGIN + contributionsLayout.code, sheet.y, {
        size: 8,
        width: contributionsLayout.label,
      }),
      sheet.text(inr(line.amountPaise), MARGIN + contributionsLayout.code + contributionsLayout.label, sheet.y, {
        size: 8,
        width: contributionsLayout.amount,
        align: 'right',
      }),
    );
    sheet.y = rowBottom + 2;
    sheet.rule(sheet.y, MARGIN, COLUMN_WIDTH, '#e5e7eb', 0.4);
    sheet.y += 3;
  }
  void contributionsTop;
  sheet.y = Math.max(sheet.y, statutoryBottom) + 12;

  // ── information ────────────────────────────────────────────────────────
  if (model.informational.length > 0) {
    sheet.ensure(24);
    sheet.text('INFORMATION', MARGIN, sheet.y, {
      size: 8,
      color: MUTED,
      width: CONTENT_WIDTH,
      bold: true,
    });
    sheet.y += 4;
    drawTables(
      sheet,
      { x: MARGIN, width: CONTENT_WIDTH, title: '', lines: model.informational },
      { x: MARGIN + CONTENT_WIDTH + COLUMN_GAP, width: 0, title: '', lines: [] },
    );
    sheet.y += 12;
  }

  // ── totals ─────────────────────────────────────────────────────────────
  sheet.ensure(80);
  sheet.rule(sheet.y, MARGIN, CONTENT_WIDTH, INK, 1.2);
  sheet.y += 8;
  const totalsLabelWidth = CONTENT_WIDTH * 0.5;
  const totalsAmountWidth = CONTENT_WIDTH - totalsLabelWidth;
  const totalRows: Array<[string, bigint, boolean]> = [
    ['Gross Earnings', model.totals.grossPaise, false],
    ['Total Deductions', model.totals.totalDeductionsPaise, false],
    ['Net Payable', model.totals.netPaise, true],
  ];
  for (const [label, amount, strong] of totalRows) {
    const afterLabel = sheet.text(label, MARGIN, sheet.y, {
      size: strong ? 11 : 9,
      width: totalsLabelWidth,
      bold: strong,
    });
    const afterAmount = sheet.text(inr(amount), MARGIN + totalsLabelWidth, sheet.y, {
      size: strong ? 11 : 9,
      width: totalsAmountWidth,
      align: 'right',
      bold: strong,
    });
    sheet.y = Math.max(afterLabel, afterAmount) + (strong ? 4 : 2);
  }
  sheet.y = sheet.text(`Net Payable in words: ${formatIndianWords(model.totals.netPaise)}`, MARGIN, sheet.y, {
    size: 8,
    color: MUTED,
    width: CONTENT_WIDTH,
  });
  sheet.y += 12;

  // ── attendance ─────────────────────────────────────────────────────────
  sheet.ensure(FIELD_HEIGHT + 24);
  sheet.text('ATTENDANCE', MARGIN, sheet.y, {
    size: 8,
    color: MUTED,
    width: CONTENT_WIDTH,
    bold: true,
  });
  sheet.y += 4;
  const attendanceTop = sheet.y;
  const attendanceBottom = Math.max(
    drawField(sheet, MARGIN, attendanceTop, fieldWidth, 'Payable Days', model.attendance.payableDays),
    drawField(
      sheet,
      MARGIN + fieldWidth + COLUMN_GAP,
      attendanceTop,
      fieldWidth,
      'LOP Days',
      model.attendance.lopDays,
    ),
    drawField(
      sheet,
      MARGIN + (fieldWidth + COLUMN_GAP) * 2,
      attendanceTop,
      fieldWidth,
      'Factor',
      model.attendance.factor,
    ),
  );
  sheet.y = attendanceBottom + 10;

  // ── warnings ──────────────────────────────────────────────────────────
  if (model.warnings.length > 0) {
    sheet.ensure(24);
    sheet.text('WARNINGS', MARGIN, sheet.y, {
      size: 8,
      color: WARNING_INK,
      width: CONTENT_WIDTH,
      bold: true,
    });
    sheet.y += 4;
    for (const warning of model.warnings) {
      const needed = sheet.heightOf(`- ${warning}`, CONTENT_WIDTH, { size: 8 }) + 12;
      sheet.ensure(needed);
      sheet.text('- ' + warning, MARGIN, sheet.y, {
        size: 8,
        color: WARNING_INK,
        width: CONTENT_WIDTH,
      });
      sheet.y += 4;
    }
    sheet.y += 4;
    sheet.rule(sheet.y, MARGIN, CONTENT_WIDTH, WARNING_BORDER, 1);
    sheet.y += 10;
  }

  // ── footer: the rule packs the numbers came from ──────────────────────
  sheet.ensure(20);
  sheet.rule(sheet.y, MARGIN, CONTENT_WIDTH);
  sheet.y += 5;
  const versions = Object.entries(model.rulePackVersions).sort(([a], [b]) => compareText(a, b));
  const versionText =
    versions.length > 0
      ? `Rule pack versions: ${versions.map(([code, version]) => `${code} ${version}`).join(', ')}`
      : 'Rule pack versions: none';
  sheet.text(versionText, MARGIN, sheet.y, { size: 7, color: MUTED, width: CONTENT_WIDTH });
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
