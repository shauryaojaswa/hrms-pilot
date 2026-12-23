/**
 * THE TAX CERTIFICATE PDF.
 *
 * A rendering of the certificate's CONTENT (the same `Form16Model` the HTML
 * rendering prints) and nothing else. The renderer computes no rupee and
 * invents no section: every amount is in the model, and every word about the
 * signature is the model's own label and disclaimer.
 *
 * IT SAYS UNVERIFIED AT THE TOP
 *
 * The layout of a statutory certificate has never been validated against the
 * Income Tax Department portal, and no FVU validation has been run over this
 * statutory family. The first thing on the first page is the UNVERIFIED
 * banner and its note - not a footnote.
 *
 * IT IS A SIBLING OF THE PAYSLIP AND THE OFFER LETTER
 *
 * Same technique as `@hrms/payslip` and `@hrms/letters`: PDFKit, the same
 * Noto font, the same pinned creation date, the same uncompressed streams -
 * so the same model produces the same BYTES and the certificate can be
 * hashed, archived and compared.
 *
 * PAGINATION
 *
 * The document is a FLOW: every section, field row, table row and the
 * signature block ask for the room they need and start a new page when there
 * is none. A declaration with thirty claims must not lose its totals or its
 * signature off the bottom of a page.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import PDFKit from 'pdfkit';
import { formatINR, paise } from '@hrms/money';
import type { Form16Claim, Form16Model } from './model.js';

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
const FIELD_WIDTH = (CONTENT_WIDTH - COLUMN_GAP * 2) / 3;

const INK = '#111827';
const MUTED = '#6b7280';
const RULE = '#d1d5db';
const AMBER_BORDER = '#b54708';
const AMBER_BG = '#fffaeb';
const SIGNATURE_BORDER = '#374151';

/**
 * The creation date of every certificate PDF.
 *
 * A fixed instant, NOT the moment the PDF was made: the date is part of the
 * document info, the XMP metadata and the file id, so a moving date would
 * make two renders of the same certificate differ.
 */
const FIXED_DATE = new Date('2020-01-01T00:00:00Z');

const FONT_ASSETS = {
  regular: 'NotoSans-Regular.ttf',
  bold: 'NotoSans-Bold.ttf',
} as const;

const fontBuffers = new Map<string, Buffer>();

function loadFont(asset: string): Buffer {
  const cached = fontBuffers.get(asset);
  if (cached) return cached;
  const override = process.env.FORM16_PDF_FONT;
  const path = override
    ? override
    : fileURLToPath(new URL(`../assets/${asset}`, import.meta.url));
  const buffer = readFileSync(path);
  fontBuffers.set(asset, buffer);
  return buffer;
}

const inr = (value: string | null | undefined): string => {
  if (value === null || value === undefined || !/^-?\d+$/.test(String(value).trim())) return '-';
  return formatINR(paise(String(value).trim()));
};

const dash = (value: string | null | undefined): string =>
  value === null || value === undefined || value === '' ? '-' : value;

/** The drawing surface: the document and the place on the page the flow is at. */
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
    this.doc.font(options.bold ? 'cert-bold' : 'cert');
    const height = this.doc.heightOfString(value, { width });
    this.doc.font('cert');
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
    doc.font(options.bold ? 'cert-bold' : 'cert');
    doc.text(value, x, y, {
      width: options.width ?? CONTENT_WIDTH,
      align: options.align ?? 'left',
      lineGap: options.lineGap ?? 1,
    });
    doc.font('cert');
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

  /** A stroked rectangle (the signature block). */
  box(y: number, height: number, x = MARGIN, width = CONTENT_WIDTH, color = SIGNATURE_BORDER): void {
    const doc = this.doc;
    doc.save();
    doc.strokeColor(color);
    doc.lineWidth(0.8);
    doc.rect(x, y, width, height).stroke();
    doc.restore();
  }

  /** A filled, stroked rectangle (the UNVERIFIED banner). */
  bannerBox(y: number, height: number, fill: string, border: string): void {
    const doc = this.doc;
    doc.save();
    doc.rect(MARGIN, y, CONTENT_WIDTH, height).fillAndStroke(fill, border);
    doc.restore();
  }
}

/** One label/value field. Returns the y below the field. */
function drawField(
  sheet: Sheet,
  x: number,
  y: number,
  width: number,
  label: string,
  value: string,
): number {
  const labelBottom = sheet.text(label.toUpperCase(), x, y, {
    size: 7,
    color: MUTED,
    width,
  });
  return sheet.text(value, x, labelBottom + 1, { size: 9, width, bold: false });
}

/** A row of up to three fields, paginating when the row does not fit. */
function drawFieldGrid(sheet: Sheet, fields: Array<[string, string]>): void {
  const rows: Array<Array<[string, string]>> = [];
  for (let i = 0; i < fields.length; i += 3) rows.push(fields.slice(i, i + 3));

  for (const row of rows) {
    const rowHeight =
      Math.max(
        ...row.map(
          ([, value]) => 9 + 2 + sheet.heightOf(value, FIELD_WIDTH, { size: 9 }) + 4,
        ),
      ) + 1;
    sheet.ensure(rowHeight);
    const top = sheet.y;
    let bottom = top;
    row.forEach(([label, value], column) => {
      const x = MARGIN + column * (FIELD_WIDTH + COLUMN_GAP);
      bottom = Math.max(bottom, drawField(sheet, x, top, FIELD_WIDTH, label, value));
    });
    sheet.y = Math.max(bottom, top + rowHeight - 4) + 4;
  }
}

/** A list of address lines under a field label; nothing when there is no address. */
function drawAddress(sheet: Sheet, lines: readonly string[]): void {
  if (lines.length === 0) return;
  const value = lines.join(', ');
  const needed = 9 + 2 + sheet.heightOf(value, CONTENT_WIDTH, { size: 9 }) + 6;
  sheet.ensure(needed);
  sheet.y = drawField(sheet, MARGIN, sheet.y, CONTENT_WIDTH, 'Address', value) + 6;
}

function sectionHeading(sheet: Sheet, title: string, subtitle: string): void {
  sheet.ensure(34);
  sheet.y = sheet.text(title.toUpperCase(), MARGIN, sheet.y, {
    size: 10,
    width: CONTENT_WIDTH,
    bold: true,
  });
  sheet.y = sheet.text(subtitle, MARGIN, sheet.y, {
    size: 8,
    color: MUTED,
    width: CONTENT_WIDTH,
  });
  sheet.rule(sheet.y + 2);
  sheet.y += 8;
}

/** The claims table: Declared | Amount, or the sentence that nothing was declared. */
function drawClaims(sheet: Sheet, claims: readonly Form16Claim[]): void {
  sheet.ensure(18);
  if (claims.length === 0) {
    sheet.y = sheet.text('No exemption or deduction was declared.', MARGIN, sheet.y, {
      size: 8,
      color: MUTED,
      width: CONTENT_WIDTH,
    });
    sheet.y += 6;
    return;
  }

  const labelWidth = CONTENT_WIDTH * 0.7;
  const amountWidth = CONTENT_WIDTH - labelWidth;
  const header = (): void => {
    const bottom = Math.max(
      sheet.text('DECLARED', MARGIN, sheet.y, { size: 7, color: MUTED, width: labelWidth }),
      sheet.text('AMOUNT', MARGIN + labelWidth, sheet.y, {
        size: 7,
        color: MUTED,
        width: amountWidth,
        align: 'right',
      }),
    );
    sheet.y = bottom + 2;
    sheet.rule(sheet.y);
    sheet.y += 4;
  };
  header();

  for (const claim of claims) {
    const height =
      Math.max(
        sheet.heightOf(claim.label, labelWidth, { size: 9 }),
        sheet.heightOf(inr(claim.paise), amountWidth, { size: 9 }),
      ) + 6;
    if (sheet.y + height > sheet.bottom) {
      sheet.doc.addPage();
      sheet.y = MARGIN;
      header();
    }
    const bottom = Math.max(
      sheet.text(claim.label, MARGIN, sheet.y, { size: 9, width: labelWidth }),
      sheet.text(inr(claim.paise), MARGIN + labelWidth, sheet.y, {
        size: 9,
        width: amountWidth,
        align: 'right',
      }),
    );
    sheet.y = bottom + 2;
    sheet.rule(sheet.y, MARGIN, CONTENT_WIDTH, '#e5e7eb', 0.4);
    sheet.y += 4;
  }
  sheet.y += 4;
}

/** The quarterly table, with the totals row from the model. */
function drawQuarters(sheet: Sheet, model: Form16Model): void {
  const widths = [CONTENT_WIDTH * 0.4, CONTENT_WIDTH * 0.2, CONTENT_WIDTH * 0.2, CONTENT_WIDTH * 0.2];
  const xs = [MARGIN, MARGIN + widths[0]!, MARGIN + widths[0]! + widths[1]!, MARGIN + widths[0]! + widths[1]! + widths[2]!];
  const titles = ['QUARTER', 'SALARY PAID', 'TAXABLE INCOME', 'TDS DEDUCTED'];
  const totalRow = [
    'Total',
    inr(model.totals.salaryPaise),
    model.taxableIncomePaise === null ? '-' : inr(model.taxableIncomePaise),
    inr(model.totals.tdsPaise),
  ];

  const drawRow = (
    cells: readonly string[],
    bold: boolean,
    color: string,
    size: number,
  ): void => {
    const height =
      Math.max(...cells.map((cell, i) => sheet.heightOf(cell, widths[i]! - 4, { size, bold }))) + 6;
    sheet.ensure(height);
    const bottom = Math.max(
      ...cells.map((cell, i) =>
        sheet.text(cell, xs[i]!, sheet.y, {
          size,
          width: widths[i]! - (i === 0 ? 0 : 4),
          align: i === 0 ? 'left' : 'right',
          color,
          bold,
        }),
      ),
    );
    sheet.y = bottom + 2;
    if (bold) {
      sheet.rule(sheet.y, MARGIN, CONTENT_WIDTH, INK, 1);
    } else {
      sheet.rule(sheet.y, MARGIN, CONTENT_WIDTH, '#e5e7eb', 0.4);
    }
    sheet.y += 4;
  };

  // Keep the header and the first row together; the table has at most four
  // quarter rows and then the totals row.
  sheet.ensure(54);
  drawRow(titles, false, MUTED, 7);
  for (const quarter of model.quarters) {
    drawRow(
      [
        quarter.label,
        inr(quarter.salaryPaise),
        quarter.taxablePaise === null ? '-' : inr(quarter.taxablePaise),
        inr(quarter.tdsPaise),
      ],
      false,
      INK,
      9,
    );
  }
  if (model.quarters.length === 0) {
    sheet.ensure(18);
    sheet.y = sheet.text('No quarters recorded.', MARGIN, sheet.y, {
      size: 9,
      color: MUTED,
      width: CONTENT_WIDTH,
    });
    sheet.y += 4;
  }
  drawRow(totalRow, true, INK, 10);
  sheet.y += 6;
}

/** The signature block: a recorded signer, a placeholder, and what it is not. */
function drawSignature(sheet: Sheet, model: Form16Model): void {
  const signerName =
    model.signature.signerName ?? 'Not recorded - the certificate has not been issued';
  const signedAt = model.signature.signedAt
    ? model.signature.signedAt.slice(0, 10)
    : 'Not issued';
  const lines: Array<[string, string, number, boolean, string]> = [
    ['label', model.signature.label, 9, true, INK],
    [
      'prepared',
      `Prepared by: ${signerName}${
        model.signature.signerRole ? ` (${model.signature.signerRole})` : ''
      }`,
      8,
      false,
      INK,
    ],
    ['date', `Date: ${signedAt}`, 8, false, INK],
    ['placeholder', '[ signature placeholder - no signature applied ]', 9, false, MUTED],
    ['disclaimer', model.signature.disclaimer, 7, false, MUTED],
  ];

  // Measure the block first so the box never leaves its last line on the
  // following page.
  let height = 20;
  for (const [, value, size, bold] of lines) {
    height += sheet.heightOf(value, CONTENT_WIDTH - 20, { size, bold }) + 4;
  }
  sheet.ensure(height + 6);
  const top = sheet.y;
  let cursor = top + 8;
  for (const [kind, value, size, bold, color] of lines) {
    cursor = sheet.text(value, MARGIN + 10, cursor, {
      size,
      width: CONTENT_WIDTH - 20,
      bold,
      color,
    });
    cursor += kind === 'placeholder' ? 5 : 3;
  }
  sheet.y = cursor + 4;
  sheet.box(top, sheet.y - top);
}

/**
 * Render the tax certificate as a PDF.
 *
 * Returns the PDF bytes. The result is byte-identical for the same model.
 */
export function renderForm16Pdf(model: Form16Model): Promise<Buffer> {
  const doc = new PdfDocumentCtor({
    size: 'A4',
    margin: MARGIN,
    // Uncompressed streams: a zlib build must never change the bytes of a
    // certificate that is hashed, archived and signed.
    compress: false,
    info: {
      CreationDate: FIXED_DATE,
      ModDate: FIXED_DATE,
      Title: `${model.formLabel} ${model.financialYear} - ${model.employee.fullName}`,
      Author: model.employer.name,
      Subject: `Certificate of tax deducted at source - section ${model.section}, ${model.statute}`,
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

  drawCertificate(doc, model);
  doc.end();
  return done;
}

/** The document itself, drawn onto `doc`. */
function drawCertificate(doc: PdfDocument, model: Form16Model): void {
  doc.registerFont('cert', loadFont(FONT_ASSETS.regular));
  doc.registerFont('cert-bold', loadFont(FONT_ASSETS.bold));
  doc.font('cert');

  const sheet = new Sheet(doc);

  // ── the UNVERIFIED banner, first on the page ─────────────────────────────
  const bannerTitle = `${model.verification.status} - not a validated statutory document`;
  const bannerText = model.verification.note;
  const bannerHeight =
    8 +
    sheet.heightOf(bannerTitle, CONTENT_WIDTH - 20, { size: 9, bold: true }) +
    2 +
    sheet.heightOf(bannerText, CONTENT_WIDTH - 20, { size: 8 }) +
    8;
  sheet.ensure(bannerHeight);
  sheet.bannerBox(sheet.y, bannerHeight, AMBER_BG, AMBER_BORDER);
  let cursor = sheet.y + 8;
  cursor = sheet.text(bannerTitle, MARGIN + 10, cursor, {
    size: 9,
    width: CONTENT_WIDTH - 20,
    bold: true,
    color: AMBER_BORDER,
  });
  cursor = sheet.text(bannerText, MARGIN + 10, cursor + 2, {
    size: 8,
    width: CONTENT_WIDTH - 20,
    color: AMBER_BORDER,
  });
  sheet.y = Math.max(sheet.y + bannerHeight, cursor) + 10;

  // ── header: the employer on the left, the form and period on the right ──
  const rightWidth = 190;
  const leftWidth = CONTENT_WIDTH - rightWidth;
  const rightX = MARGIN + leftWidth;
  const headerTop = sheet.y;
  let leftBottom = sheet.text(model.formLabel, MARGIN, headerTop, {
    size: 16,
    width: leftWidth,
    bold: true,
  });
  leftBottom = sheet.text('Certificate of tax deducted at source on salary', MARGIN, leftBottom, {
    size: 8,
    color: MUTED,
    width: leftWidth,
  });
  leftBottom = sheet.text(
    `${model.employer.name}${model.employer.entityName ? ` - ${model.employer.entityName}` : ''}`,
    MARGIN,
    leftBottom,
    { size: 9, width: leftWidth },
  );
  let rightBottom = sheet.text(model.financialYear, rightX, headerTop, {
    size: 12,
    width: rightWidth,
    align: 'right',
    bold: true,
  });
  rightBottom = sheet.text(`${model.periodFrom} to ${model.periodTo}`, rightX, rightBottom, {
    size: 8,
    color: MUTED,
    width: rightWidth,
    align: 'right',
  });
  rightBottom = sheet.text(`Section ${model.section}, ${model.statute}`, rightX, rightBottom, {
    size: 8,
    color: MUTED,
    width: rightWidth,
    align: 'right',
  });
  sheet.y = Math.max(leftBottom, rightBottom) + 6;
  sheet.rule(sheet.y, MARGIN, CONTENT_WIDTH, INK, 1.2);
  sheet.y += 10;

  // ── Part A: the employee and their declaration ───────────────────────────
  sectionHeading(
    sheet,
    "Part A - Employee's declaration",
    'What the employee declared for this financial year.',
  );
  drawFieldGrid(sheet, [
    ['Employee code', model.employee.employeeCode],
    ['Name', model.employee.fullName],
    ['PAN', dash(model.employee.pan)],
    ['Designation', dash(model.employee.designation)],
    ['Date of joining', dash(model.employee.dateOfJoining)],
  ]);
  drawAddress(sheet, model.employee.addressLines);

  if (model.declaration.present) {
    drawFieldGrid(sheet, [
      ['Tax regime', model.declaration.regimeLabel],
      ['Declared on', dash(model.declaration.declaredOn)],
      ['Effective from', dash(model.declaration.validFrom)],
      ['Children', String(model.declaration.childrenCount)],
      [
        'House rent paid',
        model.declaration.hraMonthlyRentPaise === null
          ? '-'
          : `${inr(model.declaration.hraMonthlyRentPaise)} a month${
              model.declaration.hraCity ? ` (${model.declaration.hraCity})` : ''
            }`,
      ],
      ['Previous employer income', inr(model.declaration.previousEmployerIncomePaise)],
      ['Previous employer TDS', inr(model.declaration.previousEmployerTdsPaise)],
      ['Employer NPS contribution', inr(model.declaration.employerNpsPaise)],
    ]);
    drawClaims(sheet, model.declaration.claims);
  } else {
    const note =
      "The employee has not submitted a declaration for this financial year. This certificate " +
      "therefore states the employer's figures only, and the employee's own declaration is not on file.";
    const height = sheet.heightOf(note, CONTENT_WIDTH, { size: 9 }) + 8;
    sheet.ensure(height);
    sheet.y = sheet.text(note, MARGIN, sheet.y, { size: 9, width: CONTENT_WIDTH }) + 8;
  }

  // ── Part B: the employer and the deducted figures ────────────────────────
  sheet.y += 4;
  sectionHeading(
    sheet,
    "Part B - Employer's certificate",
    "What the employer deducted at source, and where it came from.",
  );
  drawFieldGrid(sheet, [
    ['Employer', model.employer.name],
    ['PAN', dash(model.employer.pan)],
    ['TAN', dash(model.employer.tan)],
    ['GSTIN', dash(model.employer.gstin)],
  ]);
  drawAddress(sheet, model.employer.addressLines);

  drawQuarters(sheet, model);

  const noteHeight = sheet.heightOf(model.ledger.note, CONTENT_WIDTH, { size: 8 }) + 6;
  sheet.ensure(noteHeight);
  sheet.y =
    sheet.text(model.ledger.note, MARGIN, sheet.y, {
      size: 8,
      color: MUTED,
      width: CONTENT_WIDTH,
    }) + 8;

  drawSignature(sheet, model);

  // ── footer ───────────────────────────────────────────────────────────────
  const footer: string[] = [
    `${model.formLabel} - ${model.financialYear} - ${model.employee.employeeCode}`,
    `Generated ${model.generatedOn}`,
    model.verification.status,
  ];
  if (model.signature.digest) footer.push(`Tamper-evident digest: ${model.signature.digest}`);
  const footerText = footer.join('   |   ');
  const footerHeight = sheet.heightOf(footerText, CONTENT_WIDTH, { size: 7 }) + 12;
  sheet.ensure(footerHeight);
  sheet.rule(sheet.y, MARGIN, CONTENT_WIDTH, RULE, 0.5);
  sheet.y += 4;
  sheet.y = sheet.text(footerText, MARGIN, sheet.y, {
    size: 7,
    color: MUTED,
    width: CONTENT_WIDTH,
  });
}
