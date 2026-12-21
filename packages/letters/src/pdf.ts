/**
 * THE OFFER LETTER PDF.
 *
 * A rendering of the letter's CONTENT and its SIGNATURE - and nothing else.
 * The renderer computes no rupee and invents no section: every amount it
 * prints is in the content, and every word about the signature is the
 * signature's own label.
 *
 * IT IS A SIBLING OF THE PAYSLIP, NOT A SECOND DOCUMENT TYPE
 *
 * The payslip package is a payslip (design §3.3: "the offer letter is not a
 * payslip; do not overload the payslip package with a second document type").
 * This is a separate package with its own model, its own renderer and its
 * own tests. What it SHARES with the payslip is the technique: PDFKit, the
 * same Noto font, the same pinned creation date, the same uncompressed
 * streams.
 *
 * DETERMINISM
 *
 * The same content and the same signature produce the same BYTES, because a
 * letter is evidence: it is stored, hashed, shown to an employee and signed.
 * Three things would otherwise make two renders differ:
 *
 *   1. the creation date - PDFKit writes `new Date()` into the document info,
 *      the XMP metadata AND the file `/ID`, so the whole document changes
 *      every second. The date is pinned.
 *   2. compression - zlib output can differ between builds, so the streams
 *      are left uncompressed.
 *   3. the font - the rupee sign and non-ASCII names are NOT in PDFKit's
 *      standard Helvetica, so a Unicode font is embedded.
 *
 * PAGINATION
 *
 * The document is a FLOW: every section asks for the room it needs and
 * starts a new page when there is none. A letter with forty salary
 * components must not lose its totals off the bottom of a page.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import PDFKit from 'pdfkit';
import { formatINR, paise } from '@hrms/money';
import {
  linesOfKind,
  paiseOf,
  sumLines,
  type OfferLetterContent,
  type OfferLetterLine,
} from './model.js';
import type { LetterSignature } from './signature.js';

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

/** The room a table row needs. */
const ROW_HEIGHT = 12;
/** The room a field (a label and its value) needs. */
const FIELD_HEIGHT = 26;

const INK = '#111827';
const MUTED = '#6b7280';
const RULE = '#d1d5db';
const SIGNATURE_BORDER = '#374151';

/**
 * The creation date of every letter PDF.
 *
 * A fixed instant, NOT the moment the PDF was made: the date is part of the
 * document info, the XMP metadata and the file id, so a moving date would
 * make two renders of the same letter differ.
 */
const FIXED_DATE = new Date('2020-01-01T00:00:00Z');

/**
 * The embedded font.
 *
 * Noto Sans (SIL Open Font License 1.1) covers the rupee sign, the Latin
 * alphabet and the punctuation an Indian letter uses. PDFKit's standard
 * Helvetica is WinAnsi-encoded: `₹` (U+20B9) has no code point there and
 * would be printed as a different character entirely.
 *
 * The file lives in `assets/` next to this module, copied from the payslip
 * package's copy (the design allows either), and `LETTER_PDF_FONT`
 * overrides the path for an operator who wants a different family.
 */
const FONT_ASSETS = {
  regular: 'NotoSans-Regular.ttf',
  bold: 'NotoSans-Bold.ttf',
} as const;

const fontBuffers = new Map<string, Buffer>();

function loadFont(asset: string): Buffer {
  const cached = fontBuffers.get(asset);
  if (cached) return cached;
  const override = process.env.LETTER_PDF_FONT;
  const path = override
    ? override
    : fileURLToPath(new URL(`../assets/${asset}`, import.meta.url));
  const buffer = readFileSync(path);
  fontBuffers.set(asset, buffer);
  return buffer;
}

const inr = (value: bigint): string => formatINR(paise(value));

/**
 * The drawing surface: the document and the place on the page the flow is at.
 */
class Sheet {
  readonly doc: PdfDocument;
  y = MARGIN;

  constructor(doc: PdfDocument) {
    this.doc = doc;
  }

  get bottom(): number {
    return PAGE_HEIGHT - MARGIN;
  }

  /** Make room for `height` points, starting a new page when there is none. */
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
    this.doc.font(options.bold ? 'letter-bold' : 'letter');
    const height = this.doc.heightOfString(value, { width });
    this.doc.font('letter');
    return height;
  }

  /** Write one line of text and return the y below it. */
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
    doc.font(options.bold ? 'letter-bold' : 'letter');
    doc.text(value, x, y, {
      width: options.width ?? CONTENT_WIDTH,
      align: options.align ?? 'left',
      lineGap: options.lineGap ?? 1,
    });
    doc.font('letter');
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

  /** A rectangle, used for the signature block. */
  box(y: number, height: number, x = MARGIN, width = CONTENT_WIDTH, color = SIGNATURE_BORDER): void {
    const doc = this.doc;
    doc.save();
    doc.strokeColor(color);
    doc.lineWidth(0.8);
    doc.rect(x, y, width, height).stroke();
    doc.restore();
  }
}

/** One printed table: the component code, its label and the amount. */
interface Column {
  x: number;
  width: number;
  title: string;
  lines: readonly OfferLetterLine[];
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
function drawTableRow(sheet: Sheet, column: Column, line: OfferLetterLine | null): number {
  const layout = rowLayout(column.width);
  if (!line) return sheet.y;
  const rowBottom = Math.max(
    sheet.text(line.code, column.x, sheet.y, { size: 8, color: MUTED, width: layout.code }),
    sheet.text(line.label, column.x + layout.code, sheet.y, { size: 8, width: layout.label }),
    sheet.text(inr(paiseOf(line.amountPaise)), column.x + layout.code + layout.label, sheet.y, {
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

/** Two tables side by side, as the payslip prints them. */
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
 * Render the offer letter as a PDF.
 *
 * Returns the PDF bytes. The result is byte-identical for the same content
 * and the same signature.
 */
export function renderOfferLetterPdf(
  content: OfferLetterContent,
  signature: LetterSignature,
): Promise<Buffer> {
  const doc = new PdfDocumentCtor({
    size: 'A4',
    margin: MARGIN,
    // Uncompressed streams: a zlib build must never change the bytes of a
    // letter that is hashed, archived and signed.
    compress: false,
    info: {
      CreationDate: FIXED_DATE,
      ModDate: FIXED_DATE,
      Title: `${content.company.name} offer letter ${content.letterNumber}`,
      Author: content.company.name,
      Subject: `Offer letter ${content.letterNumber}`,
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

  drawOfferLetter(doc, content, signature);
  doc.end();
  return done;
}

/** The document itself, drawn onto `doc`. */
function drawOfferLetter(
  doc: PdfDocument,
  content: OfferLetterContent,
  signature: LetterSignature,
): void {
  doc.registerFont('letter', loadFont(FONT_ASSETS.regular));
  doc.registerFont('letter-bold', loadFont(FONT_ASSETS.bold));

  const sheet = new Sheet(doc);
  doc.font('letter');

  // ── header: the company on the left, the letter on the right ──────────
  const rightWidth = 190;
  const leftWidth = CONTENT_WIDTH - rightWidth;
  const rightX = MARGIN + leftWidth;

  const headerTop = sheet.y;
  let leftBottom = sheet.text(content.company.name, MARGIN, headerTop, {
    size: 15,
    width: leftWidth,
    bold: true,
  });
  for (const line of content.company.addressLines ?? []) {
    leftBottom = sheet.text(line, MARGIN, leftBottom, { size: 8, color: MUTED, width: leftWidth });
  }
  const companyIds: string[] = [];
  if (content.company.gstin) companyIds.push(`GSTIN ${content.company.gstin}`);
  if (content.company.pan) companyIds.push(`PAN ${content.company.pan}`);
  if (companyIds.length > 0) {
    leftBottom = sheet.text(companyIds.join('   '), MARGIN, leftBottom, {
      size: 8,
      color: MUTED,
      width: leftWidth,
    });
  }

  let rightBottom = sheet.text('OFFER LETTER', rightX, headerTop, {
    size: 13,
    width: rightWidth,
    align: 'right',
    bold: true,
  });
  rightBottom = sheet.text(content.letterNumber, rightX, rightBottom, {
    size: 10,
    width: rightWidth,
    align: 'right',
    bold: true,
  });
  rightBottom = sheet.text(`Issued on ${content.issuedOn}`, rightX, rightBottom, {
    size: 8,
    color: MUTED,
    width: rightWidth,
    align: 'right',
  });

  sheet.y = Math.max(leftBottom, rightBottom) + 6;
  sheet.rule(sheet.y, MARGIN, CONTENT_WIDTH, INK, 1.2);
  sheet.y += 10;

  // ── the employee ──────────────────────────────────────────────────────
  const employeeFields: Array<[string, string | undefined]> = [
    ['Employee Code', content.employee.employeeCode],
    ['Name', content.employee.fullName],
    ['Designation', content.employee.designation],
    ['Department', content.employee.department],
    ['Location', content.employee.location],
    ['Date of Joining', content.employee.dateOfJoining],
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

  // ── the compensation, and where it came from ──────────────────────────
  sheet.ensure(40);
  sheet.text('COMPENSATION', MARGIN, sheet.y, {
    size: 8,
    color: MUTED,
    width: CONTENT_WIDTH,
    bold: true,
  });
  sheet.y += 4;
  sheet.text(
    `These figures are the effective salary version of ${content.salary.validFrom} ` +
      `(structure: ${content.salary.structureName}). They are the employer's actual offer, not a ` +
      'figure typed into a form.',
    MARGIN,
    sheet.y,
    { size: 8, color: MUTED, width: CONTENT_WIDTH },
  );
  sheet.y += 4;
  sheet.ensure(FIELD_HEIGHT);
  sheet.y =
    drawField(
      sheet,
      MARGIN,
      sheet.y,
      fieldWidth,
      'Annual cost to company',
      inr(paiseOf(content.salary.annualCtcPaise)),
    ) + 4;

  // ── the monthly table and the employer's contributions ────────────────
  const earnings = linesOfKind(content.salary.monthly, 'EARNING');
  const deductions = linesOfKind(content.salary.monthly, 'DEDUCTION');
  const employer = linesOfKind(content.salary.monthly, 'EMPLOYER');
  drawTables(
    sheet,
    { x: MARGIN, width: COLUMN_WIDTH, title: 'Monthly earnings', lines: earnings },
    { x: MARGIN + COLUMN_WIDTH + COLUMN_GAP, width: COLUMN_WIDTH, title: 'Monthly deductions', lines: deductions },
  );
  sheet.y += 12;

  if (employer.length > 0) {
    sheet.ensure(24);
    sheet.text("EMPLOYER'S CONTRIBUTIONS", MARGIN, sheet.y, {
      size: 8,
      color: MUTED,
      width: CONTENT_WIDTH,
      bold: true,
    });
    sheet.y += 4;
    const layout = rowLayout(CONTENT_WIDTH);
    for (const line of employer) {
      const rowBottom = Math.max(
        sheet.text(line.code, MARGIN, sheet.y, { size: 8, color: MUTED, width: layout.code }),
        sheet.text(line.label, MARGIN + layout.code, sheet.y, { size: 8, width: layout.label }),
        sheet.text(inr(paiseOf(line.amountPaise)), MARGIN + layout.code + layout.label, sheet.y, {
          size: 8,
          width: layout.amount,
          align: 'right',
        }),
      );
      sheet.y = rowBottom + 2;
      sheet.rule(sheet.y, MARGIN, CONTENT_WIDTH, '#e5e7eb', 0.4);
      sheet.y += 3;
    }
    sheet.y += 8;
  }

  // ── the totals ────────────────────────────────────────────────────────
  sheet.ensure(60);
  sheet.rule(sheet.y, MARGIN, CONTENT_WIDTH, INK, 1.2);
  sheet.y += 8;
  const totalsLabelWidth = CONTENT_WIDTH * 0.6;
  const totalsAmountWidth = CONTENT_WIDTH - totalsLabelWidth;
  const totalRows: Array<[string, bigint, boolean]> = [
    ['Monthly gross (earnings)', sumLines(earnings), false],
    ['Monthly deductions', sumLines(deductions), false],
    ["Monthly employer's contributions", sumLines(employer), false],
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
  sheet.y += 10;

  // ── the terms ─────────────────────────────────────────────────────────
  if (content.terms.length > 0) {
    sheet.ensure(24);
    sheet.text('TERMS', MARGIN, sheet.y, {
      size: 8,
      color: MUTED,
      width: CONTENT_WIDTH,
      bold: true,
    });
    sheet.y += 4;
    for (const term of content.terms) {
      const needed = sheet.heightOf(`- ${term}`, CONTENT_WIDTH, { size: 8 }) + 10;
      sheet.ensure(needed);
      sheet.text(`- ${term}`, MARGIN, sheet.y, { size: 8, width: CONTENT_WIDTH });
      sheet.y += 3;
    }
    sheet.y += 8;
  }

  // ── the signature block ───────────────────────────────────────────────
  //
  // The words here are the whole point of the block: they say what the
  // record IS, and what it is NOT. A reader who has only this page must not
  // be able to mistake it for a signature produced by a licensed provider.
  sheet.ensure(120);
  const blockTop = sheet.y;
  const signatureText: Array<[string, string]> = [
    ['Signature', signature.label],
    ['Signed by', `${signature.signerId} (${signature.signerRole})`],
    ['Signed at', signature.signedAt],
    ['Content digest (SHA-256)', signature.contentSha256],
    ['Signature digest (SHA-256)', signature.digest],
    ['Signature method', signature.method],
  ];
  let blockBottom = blockTop + 8;
  for (const [label, value] of signatureText) {
    blockBottom = Math.max(
      blockBottom,
      drawField(sheet, MARGIN + 10, blockBottom, CONTENT_WIDTH - 20, label, value),
    );
  }
  const disclaimerBottom = sheet.text(signature.disclaimer, MARGIN + 10, blockBottom + 2, {
    size: 7,
    color: MUTED,
    width: CONTENT_WIDTH - 20,
  });
  sheet.y = disclaimerBottom + 10;
  sheet.box(blockTop, sheet.y - blockTop - 4);
}

/**
 * The file name of an offer letter.
 *
 * Built once, here, so the name in the bucket and the name in the download
 * are the same name.
 */
export function offerLetterFileName(content: OfferLetterContent, extension = 'pdf'): string {
  return `offer-letter-${content.employee.employeeCode}-${content.letterNumber}.${extension}`;
}
