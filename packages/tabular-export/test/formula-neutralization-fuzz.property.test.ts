/**
 * Property-based adversarial fuzzing for formula neutralisation in tabular export.
 * Pure in-memory, no DB / network / ports.
 */
import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import readXlsxFile from 'read-excel-file/node';
import { parseCsv } from '../../importers/src/csv.js';
import {
  renderTableCsv,
  renderTableXlsx,
  isFormula,
  safeText,
  type TabularModel,
} from '../src/index.js';

const loneSurrogateRe = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;

const safeStringArb = fc.string({ minLength: 0, maxLength: 20 }).filter((s) => !loneSurrogateRe.test(s));

const specialCharArb = fc.constantFrom(
  ',',
  '"',
  '\r',
  '\n',
  '\t',
  '\u0000',
  '=',
  '+',
  '-',
  '@',
  '😀',
  '🎉',
  '中',
  '文',
  'देव',
);

const specialStringArb = fc.array(specialCharArb, { minLength: 1, maxLength: 6 }).map((cs) => cs.join(''));

const cellArb = fc.oneof(safeStringArb, specialStringArb);

function hasBadXlsxChar(s: string): boolean {
  return [...s].some((ch) => {
    const code = ch.charCodeAt(0);
    return code < 0x20 && ch !== '\t' && ch !== '\n' && ch !== '\r';
  });
}

const xlsxCellArb = cellArb.filter((s) => !s.includes('\u0000') && !hasBadXlsxChar(s));

const xlsxMatrixArb = fc
  .array(fc.array(xlsxCellArb, { minLength: 1, maxLength: 4 }), { minLength: 1, maxLength: 6 })
  .filter((m) => m.every((r) => r.length === m[0]!.length))
  .filter((m) => m.length <= 1 || !m[m.length - 1]!.every((c) => String(c).trim() === ''));

const matrixArb = fc
  .array(fc.array(cellArb, { minLength: 1, maxLength: 4 }), { minLength: 1, maxLength: 6 })
  .filter((m) => m.every((r) => r.length === m[0]!.length))
  .filter((m) => m.length <= 1 || !m[m.length - 1]!.every((c) => String(c).trim() === ''));

describe('formula-neutralization-fuzz: isFormula / safeText', () => {
  it('isFormula matches the documented trigger set', async () => {
    await fc.assert(
      fc.property(fc.string(), (s) => {
        const trimmed = s.trim();
        const expected = trimmed.length > 0 && /^[=+\-@\t\r]/.test(trimmed);
        expect(isFormula(s)).toBe(expected);
        expect(isFormula(123)).toBe(false);
        expect(isFormula(null)).toBe(false);
      }),
      { numRuns: 300 },
    );
  });

  it('safeText prefixes exactly one apostrophe to formula strings', async () => {
    await fc.assert(
      fc.property(fc.string(), (s) => {
        if (isFormula(s)) expect(safeText(s)).toBe(`'${s}`);
        else expect(safeText(s)).toBe(s);
      }),
      { numRuns: 300 },
    );
  });
});

describe('formula-neutralization-fuzz: CSV export', () => {
  it('CSV export neutralises a single formula-leading cell exactly', async () => {
    await fc.assert(
      fc.property(cellArb, (v) => {
        const model: TabularModel = {
          title: 'T',
          columns: [{ key: 'v', header: 'V' }],
          rows: [{ v }],
        };
        const csv = renderTableCsv(model);
        const parsed = parseCsv(csv);
        const expected = safeText(v);
        if (expected.trim() === '') {
          // A whitespace-only data row is dropped by the parser as a trailing blank row.
          expect(parsed.length).toBeLessThanOrEqual(3);
        } else {
          const dataRow = parsed[parsed.length - 1]!;
          expect(dataRow[0]).toBe(expected);
        }
      }),
      { numRuns: 300 },
    );
  });

  it('CSV export neutralises every cell in a matrix', async () => {
    await fc.assert(
      fc.property(matrixArb, (matrix) => {
        const width = Math.max(1, ...matrix.map((r) => r.length));
        const columns = Array.from({ length: width }, (_, i) => ({ key: `c${i}`, header: `H${i}` }));
        const rows = matrix.slice(1).map((r) => {
          const rec: Record<string, unknown> = {};
          for (let i = 0; i < width; i++) rec[`c${i}`] = r[i] ?? '';
          return rec;
        });
        const model: TabularModel = { title: 'T', columns, rows };
        const csv = renderTableCsv(model);
        const parsed = parseCsv(csv);
        const headerIdx = parsed.findIndex(
          (row) => row.length === width && row.every((cell, i) => cell === `H${i}`),
        );
        const dataParsed = parsed.slice(headerIdx + 1);
        while (dataParsed.length > 0 && dataParsed[dataParsed.length - 1]!.every((c) => c.trim() === '')) {
          dataParsed.pop();
        }
        // Expected rows with trailing all-blank rendered rows dropped (parser behaviour).
        const expectedRows = [...rows];
        while (
          expectedRows.length > 0 &&
          Array.from({ length: width }, (_, i) => String(expectedRows[expectedRows.length - 1]![`c${i}`] ?? '').trim()).every(
            (t) => t === '',
          )
        ) {
          expectedRows.pop();
        }
        expect(dataParsed.length).toBe(expectedRows.length);
        for (let r = 0; r < expectedRows.length; r++) {
          for (let c = 0; c < width; c++) {
            const original = expectedRows[r]![`c${c}`] as string;
            expect(dataParsed[r]![c]).toBe(safeText(original));
          }
        }
      }),
      { numRuns: 200 },
    );
  });

  it('CSV export never throws on adversarial cells', async () => {
    await fc.assert(
      fc.property(cellArb, (v) => {
        const model: TabularModel = {
          title: 'T',
          columns: [{ key: 'v', header: 'V' }],
          rows: [{ v }],
        };
        expect(() => renderTableCsv(model)).not.toThrow();
      }),
      { numRuns: 300 },
    );
  });
});

describe('formula-neutralization-fuzz: XLSX export', () => {
  it('XLSX export never emits a live formula cell (single)', async () => {
    await fc.assert(
      fc.asyncProperty(xlsxCellArb, async (v) => {
        const model: TabularModel = {
          title: 'T',
          columns: [{ key: 'v', header: 'V' }],
          rows: [{ v }],
        };
        const bytes = await renderTableXlsx(model);
        const sheets = await readXlsxFile(bytes);
        const report = sheets.find((s) => s.sheet !== 'About')!;
        const got = report.data[1]?.[0];
        if (v.trim() !== '') expect(typeof got).toBe('string');
        const gotNorm = got === undefined || got === null ? '' : String(got);
        expect(gotNorm.trim()).toBe(String(safeText(v)).trim());
        if (isFormula(v)) {
          if (v.trim() !== '') expect(String(gotNorm).startsWith("'")).toBe(true);
        }
      }),
      { numRuns: 200 },
    );
  });

  it('XLSX export neutralises every cell in a matrix', async () => {
    await fc.assert(
      fc.asyncProperty(xlsxMatrixArb, async (matrix) => {
        const width = Math.max(1, ...matrix.map((r) => r.length));
        const columns = Array.from({ length: width }, (_, i) => ({ key: `c${i}`, header: `H${i}` }));
        const rows = matrix.slice(1).map((r) => {
          const rec: Record<string, unknown> = {};
          for (let i = 0; i < width; i++) rec[`c${i}`] = r[i] ?? '';
          return rec;
        });
        const model: TabularModel = { title: 'T', columns, rows };
        const bytes = await renderTableXlsx(model);
        const sheets = await readXlsxFile(bytes);
        const report = sheets.find((s) => s.sheet !== 'About')!;
        const dataRows = report.data.slice(1);
        // drop trailing fully-empty rows that the reader may omit
        while (dataRows.length > rows.length && dataRows[dataRows.length - 1]?.every((c) => String(c).trim() === '')) {
          dataRows.pop();
        }
        expect(dataRows.length).toBe(rows.length);
        for (let r = 0; r < rows.length; r++) {
          for (let c = 0; c < width; c++) {
            const original = rows[r]![`c${c}`] as string;
            const got = dataRows[r]?.[c];
            const gotNorm = got === undefined || got === null ? '' : String(got);
            expect(gotNorm.trim()).toBe(String(safeText(original)).trim());
            if (isFormula(original) && original.trim() !== '') expect(gotNorm.startsWith("'")).toBe(true);
          }
        }
      }),
      { numRuns: 200 },
    );
  });

  it('XLSX export never throws on adversarial cells', async () => {
    await fc.assert(
      fc.asyncProperty(xlsxCellArb, async (v) => {
        const model: TabularModel = {
          title: 'T',
          columns: [{ key: 'v', header: 'V' }],
          rows: [{ v }],
        };
        await expect(renderTableXlsx(model)).resolves.toBeTruthy();
      }),
      { numRuns: 200 },
    );
  });
});
