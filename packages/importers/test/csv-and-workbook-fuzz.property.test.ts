/**
 * Property-based adversarial fuzzing for CSV parsing and in-memory workbook
 * reading. Pure in-memory, no DB / network / ports.
 */
import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import writeXlsxFile from 'write-excel-file/node';
import { parseCsv, toObjects } from '../src/csv.js';
import { cellToString, readSheetContents } from '../src/xlsx.js';
import { readWorkbook, normalizeHeader, classifyCell } from '../src/workbook.js';

const loneSurrogateRe = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;

const safeStringArb = fc.string({ minLength: 0, maxLength: 25 }).filter((s) => !loneSurrogateRe.test(s));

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

const specialStringArb = fc.array(specialCharArb, { minLength: 1, maxLength: 8 }).map((cs) => cs.join(''));

const cellArb = fc.oneof(safeStringArb, specialStringArb);

const matrixArb = fc
  .array(fc.array(cellArb, { minLength: 1, maxLength: 6 }), { minLength: 1, maxLength: 8 })
  .filter((m) => m.every((row) => row.some((c) => String(c).trim() !== '')))
  .filter((m) => m.length <= 1 || !m[m.length - 1]!.every((c) => String(c).trim() === ''));

function isXlsxSafe(s: string): boolean {
  if (s.includes('\u0000')) return false;
  return ![...s].some((ch) => {
    const code = ch.charCodeAt(0);
    return code < 0x20 && ch !== '\t' && ch !== '\n' && ch !== '\r';
  });
}

const xlsxCellArb = cellArb.filter(isXlsxSafe);

const xlsxUniformMatrixArb = fc
  .integer({ min: 1, max: 5 })
  .chain((w) =>
    fc
      .array(fc.array(xlsxCellArb, { minLength: w, maxLength: w }), { minLength: 1, maxLength: 6 })
      .filter((m) => m.every((row) => row.some((c) => String(c).trim() !== '')))
      .filter((m) => m.every((row) => String(row[row.length - 1]).trim() !== ''))
      .filter((m) => m.length <= 1 || !m[m.length - 1]!.every((c) => String(c).trim() === '')),
  );

function serialize(rows: string[][]): string {
  return rows
    .map((row) =>
      row
        .map((cell) => (/[",\r\n]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell))
        .join(','),
    )
    .join('\r\n');
}

function dropTrailingBlank(rows: string[][]): string[][] {
  const out = rows.map((r) => [...r]);
  while (out.length > 0 && out[out.length - 1]!.every((c) => c.trim() === '')) out.pop();
  return out;
}

describe('csv-and-workbook-fuzz: CSV round trip', () => {
  it('parseCsv(serialize(matrix)) recovers the matrix (RFC 4180 oracle)', async () => {
    await fc.assert(
      fc.property(matrixArb, (rows) => {
        const text = serialize(rows);
        const parsed = parseCsv(text);
        expect(parsed).toEqual(dropTrailingBlank(rows));
      }),
      { numRuns: 300 },
    );
  });

  it('parseCsv never throws on adversarial raw input', async () => {
    await fc.assert(
      fc.property(fc.string({ maxLength: 400 }), (raw) => {
        let result: unknown;
        expect(() => {
          result = parseCsv(raw);
        }).not.toThrow();
        expect(Array.isArray(result)).toBe(true);
      }),
      { numRuns: 300 },
    );
  });

  it('parseCsv handles a 5000-char cell', async () => {
    const big = 'a'.repeat(5000);
    const text = serialize([[big]]);
    const parsed = parseCsv(text);
    expect(parsed).toEqual([[big]]);
  });

  it('parseCsv does not throw on CR-only / mixed line endings', async () => {
    await fc.assert(
      fc.property(fc.array(cellArb, { minLength: 1, maxLength: 6 }), (cells) => {
        const raw = cells.join('\r') + '\r' + cells.join('\n');
        expect(() => parseCsv(raw)).not.toThrow();
      }),
      { numRuns: 200 },
    );
  });

  it('parseCsv does not throw on NUL bytes', async () => {
    await fc.assert(
      fc.property(fc.string({ maxLength: 200 }), (s) => {
        const raw = s + '\u0000' + s;
        expect(() => parseCsv(raw)).not.toThrow();
      }),
      { numRuns: 200 },
    );
  });

  it('toObjects never throws on adversarial parsed rows', async () => {
    await fc.assert(
      fc.property(fc.string({ maxLength: 200 }), (raw) => {
        const rows = parseCsv(raw);
        expect(() => {
          toObjects(rows);
        }).not.toThrow();
      }),
      { numRuns: 200 },
    );
  });
});

describe('csv-and-workbook-fuzz: workbook round trip', () => {
  it('readWorkbook round-trips a small string matrix', async () => {
    await fc.assert(
      fc.asyncProperty(xlsxUniformMatrixArb, async (matrix) => {
        const buf = await writeXlsxFile(matrix as any).toBuffer();
        const sheets = await readWorkbook(buf);
        expect(sheets).toHaveLength(1);
        const rows = sheets[0]!.rows;
        expect(rows.length).toBe(matrix.length);
        for (let r = 0; r < matrix.length; r++) {
          for (let c = 0; c < matrix[r]!.length; c++) {
            const expected = String(matrix[r]![c]!).trim();
            const actual = rows[r]?.[c];
            const actualText = actual === undefined ? '' : actual.text;
            expect(actualText).toBe(expected);
            if (expected === '') expect(actual?.kind ?? 'EMPTY').toBe('EMPTY');
            else expect(actual?.kind).toBe('TEXT');
          }
        }
        for (const h of matrix[0]!) {
          expect(() => normalizeHeader(h)).not.toThrow();
          expect(typeof normalizeHeader(h)).toBe('string');
        }
      }),
      { numRuns: 200 },
    );
  });

  it('readSheetContents round-trips strings via cellToString', async () => {
    await fc.assert(
      fc.asyncProperty(xlsxUniformMatrixArb, async (matrix) => {
        const headers = matrix[0]!.map((c) => String(c).trim());
        // readSheetContents keys records by header; require unique headers.
        if (new Set(headers).size !== headers.length) return;
        const buf = await writeXlsxFile(matrix as any).toBuffer();
        const contents = await readSheetContents(buf);
        expect(contents.headers.map((h) => h.trim())).toEqual(headers);
        // data row count (readSheetContents drops entirely-empty rows)
        const expectedData = matrix.slice(1).filter((row) => !row.every((c) => String(c).trim() === ''));
        expect(contents.records.length).toBe(expectedData.length);
        for (let r = 0; r < expectedData.length; r++) {
          const srcRow = expectedData[r]!;
          const rec = contents.records[r]!;
          for (let c = 0; c < matrix[0]!.length; c++) {
            const header = headers[c]!;
            const expected = String(srcRow[c] ?? '').trim();
            expect(String(rec[header] ?? '').trim()).toBe(expected);
          }
        }
      }),
      { numRuns: 200 },
    );
  });

  it('round-trips __proto__/constructor/prototype headers as own string data properties in XLSX and CSV', async () => {
    const specialHeaders = ['__proto__', 'constructor', 'prototype'];
    await fc.assert(
      fc.asyncProperty(
        fc.array(safeStringArb.filter((s) => s.trim().length > 0), { minLength: 3, maxLength: 3 }),
        fc.array(safeStringArb, { minLength: 2, maxLength: 6 }),
        async (vals, extras) => {
          const recXlsx = await readSheetContents(await writeXlsxFile([specialHeaders, ...extras.map((_, i) => [vals[i % vals.length]!, extras[i]!, extras[(i + 1) % extras.length]!])], { sheet: 'S' }).toBuffer());
          expect(recXlsx.headers).toEqual(specialHeaders);
          expect(recXlsx.records.length).toBe(extras.length);
          for (const rec of recXlsx.records) {
            for (const h of specialHeaders) {
              expect(Object.prototype.hasOwnProperty.call(rec, h)).toBe(true);
              expect(typeof rec[h]).toBe('string');
            }
            expect(Object.getPrototypeOf(rec)).toBe(Object.prototype);
          }
          expect(recXlsx.records[0]!['__proto__']).toBe(vals[0]!.trim());

          const csvRows = [['__proto__', 'constructor', 'prototype'], ...extras.map((_, i) => [vals[i % vals.length]!, extras[i]!, extras[(i + 1) % extras.length]!])];
          const { records: recCsv } = toObjects(csvRows);
          for (const rec of recCsv) {
            for (const h of specialHeaders) expect(Object.prototype.hasOwnProperty.call(rec, h)).toBe(true);
            expect(Object.getPrototypeOf(rec)).toBe(Object.prototype);
          }
          expect(recCsv[0]!['__proto__']).toBe(vals[0]!.trim());
        },
      ),
      { numRuns: 150 },
    );
  });

  it('normalizeHeader never throws on arbitrary values', async () => {
    await fc.assert(
      fc.property(fc.anything(), (v) => {
        expect(() => normalizeHeader(v)).not.toThrow();
        expect(typeof normalizeHeader(v)).toBe('string');
      }),
      { numRuns: 300 },
    );
  });

  it('classifyCell never throws on arbitrary values', async () => {
    await fc.assert(
      fc.property(fc.anything(), (v) => {
        expect(() => classifyCell(v)).not.toThrow();
      }),
      { numRuns: 300 },
    );
  });

  it('readWorkbook reports a non-workbook as an error (never silent)', async () => {
    await expect(readWorkbook(Buffer.from('not a workbook at all'))).rejects.toThrow();
  });
});

// cellToString direct property
describe('csv-and-workbook-fuzz: cellToString', () => {
  it('cellToString is total and trims strings', async () => {
    await fc.assert(
      fc.property(fc.anything(), (v) => {
        const out = cellToString(v);
        expect(typeof out).toBe('string');
        if (typeof v === 'string') expect(out).toBe(v.trim());
        if (v === null || v === undefined) expect(out).toBe('');
      }),
      { numRuns: 300 },
    );
  });
});
