import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import readXlsxFile from 'read-excel-file/node';
import { extractPdfText, pdfText } from '@hrms/payslip';
import { unzipSync } from 'fflate';
import {
  ExportTooLargeError,
  renderStoredZip,
  renderTableCsv,
  renderTablePdf,
  renderTableXlsx,
  type TabularModel,
} from '../src/index.js';

function model(overrides: Partial<TabularModel> = {}): TabularModel {
  return {
    title: 'Salary register',
    subtitle: '2026-11',
    companyName: 'Example Company Pvt Ltd',
    metaLines: ['filters: period=2026-11'],
    columns: [
      { key: 'code', header: 'Employee code' },
      { key: 'name', header: 'Employee name' },
      { key: 'net', header: 'Net pay', format: 'paise' },
    ],
    rows: [
      { code: 'E001', name: 'Asha Rao', net: '12345678' },
      { code: 'E002', name: 'Ravi Kumar', net: '5000000' },
    ],
    totals: { net: '17345678' },
    footerLines: ['run id: run-1', 'run hash: abc'],
    ...overrides,
  };
}

const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

describe('the generic tabular export', () => {
  it('writes paise as numbers in XLSX with two decimals', async () => {
    const bytes = await renderTableXlsx(model());
    const sheets = await readXlsxFile(bytes);
    const report = sheets.find((s) => s.sheet !== 'About')!;
    // Header row, then two rows; net pay is a NUMBER (rupees), not text.
    expect(report.data[0]).toEqual(['Employee code', 'Employee name', 'Net pay']);
    expect(report.data[1]?.[2]).toBeCloseTo(123456.78, 2);
    expect(report.data[2]?.[2]).toBeCloseTo(50000, 2);
    // And a totals row whose figure equals the sum of the column.
    const total = report.data[report.data.length - 1];
    expect(total?.[0]).toBe('Total');
    expect(Number(total?.[2])).toBeCloseTo(173456.78, 2);
    // The filter state is on the About sheet.
    const about = sheets.find((s) => s.sheet === 'About')!;
    expect(JSON.stringify(about.data)).toContain('filters: period=2026-11');
  });

  it('is byte-identical on re-download for CSV, XLSX and PDF', async () => {
    const m = model({ watermark: 'DRAFT - not final' });
    const csv1 = renderTableCsv(m);
    const xlsx1 = await renderTableXlsx(m);
    const pdf1 = await renderTablePdf(m);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    const csv2 = renderTableCsv(m);
    const xlsx2 = await renderTableXlsx(m);
    const pdf2 = await renderTablePdf(m);
    expect(sha256(csv2)).toBe(sha256(csv1));
    expect(sha256(xlsx2)).toBe(sha256(xlsx1));
    expect(sha256(pdf2)).toBe(sha256(pdf1));
  }, 30_000);

  it('never lets a formula run in CSV or XLSX', async () => {
    const m = model({
      rows: [
        { code: '=HYPERLINK("http://evil","x")', name: '+1+1', net: '100' },
        { code: '@cmd', name: '-2+3', net: '200' },
      ],
    });
    const csv = renderTableCsv(m);
    expect(csv).toContain(`"'=HYPERLINK`);
    // No comma or quote in '+1+1, so RFC 4180 leaves it unquoted; the leading
    // apostrophe is what makes a spreadsheet treat it as text.
    expect(csv.split('\r\n').some((line) => line.startsWith(`"'=HYPERLINK`) && line.includes(",'+1+1,"))).toBe(true);

    const bytes = await renderTableXlsx(m);
    const sheets = await readXlsxFile(bytes);
    const report = sheets.find((s) => s.sheet !== 'About')!;
    // The cell value is TEXT beginning with an apostrophe - never a formula.
    expect(report.data[1]?.[0]).toBe(`'=HYPERLINK("http://evil","x")`);
    expect(report.data[1]?.[1]).toBe("'+1+1");
  });

  it('formats money with Indian grouping and two decimals in the PDF', async () => {
    const text = pdfText(await renderTablePdf(model()));
    expect(text).toContain('1,23,456.78');
    expect(text).toContain('Salary register');
    expect(text).toContain('filters: period=2026-11');
    // Page numbers are stamped.
    expect(text).toMatch(/Page 1 of \d+/);
    expect(extractPdfText(await renderTablePdf(model())).length).toBeGreaterThan(0);
  });

  it('prints DRAFT on an unlocked export and not on a final one', async () => {
    const draft = pdfText(await renderTablePdf(model({ watermark: 'DRAFT - not final' })));
    const final = pdfText(await renderTablePdf(model({ watermark: undefined })));
    expect(draft).toContain('DRAFT - not final');
    expect(final).not.toContain('DRAFT - not final');
  });

  it('refuses past the row bound with a message that names the count and the limit', async () => {
    const rows = Array.from({ length: 5 }, (_, i) => ({ code: `E${i}`, name: `N${i}`, net: '100' }));
    expect(() => renderTableCsv(model({ rows }))).not.toThrow();
    try {
      renderTableCsv(model({ rows }), 3);
      expect.unreachable('should have refused');
    } catch (error) {
      expect(error).toBeInstanceOf(ExportTooLargeError);
      expect((error as Error).message).toContain('5');
      expect((error as Error).message).toContain('limit is 3');
    }
  });
});

describe('renderStoredZip', () => {
  it('is byte-identical for identical inputs, round-trips, and refuses traversal or duplicate names', () => {
    const files = [
      { name: 'b.pdf', content: new TextEncoder().encode('hello-b') },
      { name: 'a.pdf', content: new TextEncoder().encode('hello-a') },
    ];
    const one = renderStoredZip(files);
    const two = renderStoredZip(files);
    expect(Buffer.from(one).equals(Buffer.from(two))).toBe(true);
    const unz = unzipSync(one);
    expect(Object.keys(unz)).toEqual(['a.pdf', 'b.pdf']);
    expect(new TextDecoder().decode(unz['a.pdf'])).toBe('hello-a');
    expect(() => renderStoredZip([{ name: '../evil.pdf', content: new Uint8Array([1]) }])).toThrow(/plain filenames/);
    expect(() => renderStoredZip([files[0]!, files[0]!])).toThrow(/duplicate/);
    expect(() => renderStoredZip(files, 1)).toThrow(ExportTooLargeError);
  });
});