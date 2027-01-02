import { describe, expect, it } from 'vitest';
import writeXlsxFile from 'write-excel-file/node';
import {
  classifyCell,
  headerFingerprint,
  isRepeatedHeaderRow,
  looksLikeCredentialHeader,
  normalizeHeader,
  readWorkbook,
} from '../src/workbook.js';

describe('workbook: what a cell holds', () => {
  it('reads an empty cell as EMPTY, and not as a zero', () => {
    for (const cell of [null, undefined, '', '   ']) {
      const classified = classifyCell(cell);
      expect(classified.kind).toBe('EMPTY');
      expect(classified.text).toBe('');
      expect(classified.raw).toBe(cell);
    }
  });

  it('reads a date as a date, and says which day it is', () => {
    const cell = new Date(Date.UTC(2024, 0, 1));
    const classified = classifyCell(cell);
    expect(classified.kind).toBe('DATE');
    expect(classified.text).toBe('2024-01-01');
    expect(classified.raw).toBe(cell);
  });

  it('reads a number as a number', () => {
    const classified = classifyCell(24000);
    expect(classified.kind).toBe('NUMBER');
    expect(classified.text).toBe('24000');
  });

  it('reads a number that is not a number as EMPTY', () => {
    expect(classifyCell(Number.NaN).kind).toBe('EMPTY');
    expect(classifyCell(Number.POSITIVE_INFINITY).kind).toBe('EMPTY');
  });

  it('reads a boolean as a boolean', () => {
    expect(classifyCell(true).kind).toBe('BOOLEAN');
    expect(classifyCell(true).text).toBe('true');
    expect(classifyCell(false).text).toBe('false');
  });

  it('reads a spreadsheet error as an error, and not as text', () => {
    for (const token of ['#N/A', '#VALUE!', '#REF!', '#DIV/0!', '#NAME?', '#NULL!', '#NUM!']) {
      const classified = classifyCell(token);
      expect(classified.kind).toBe('ERROR_TEXT');
      expect(classified.text).toBe(token);
    }
  });

  it('reads anything else as text', () => {
    expect(classifyCell('E001').kind).toBe('TEXT');
    expect(classifyCell('  E001  ').text).toBe('E001');
  });

  it('never throws, whatever the cell holds', () => {
    expect(() => classifyCell({ error: '#REF!' })).not.toThrow();
    expect(() => classifyCell(Symbol('x'))).not.toThrow();
  });
});

describe('workbook: the header of a column', () => {
  const headers: Array<[string, string]> = [
    ['Employee Code', 'employee code'],
    ['employee_code', 'employee code'],
    ['EMPLOYEE   CODE', 'employee code'],
    ['  Employee Code  ', 'employee code'],
    ['\uFEFFEmployee Code', 'employee code'],
    ['Employee\u200B Code', 'employee code'],
    ['Date of Joining', 'date of joining'],
    ['CTC (paise)', 'ctc paise'],
  ];

  it.each(headers)('normalises %s to %s', (header, expected) => {
    expect(normalizeHeader(header)).toBe(expected);
  });

  it('normalises a corrupted header to something that is NOT empty', () => {
    // A header that was corrupted into a date or a number must not look
    // like a column nobody named.
    expect(normalizeHeader(new Date(Date.UTC(2024, 0, 1)))).toBe('date 2024 01 01');
    expect(normalizeHeader(42)).toBe('number 42');
    expect(normalizeHeader(true)).toBe('boolean true');
    for (const corrupted of [new Date(Date.UTC(2024, 0, 1)), 42, true]) {
      expect(normalizeHeader(corrupted)).not.toBe('');
    }
  });

  it('normalises an empty header to nothing', () => {
    expect(normalizeHeader(null)).toBe('');
    expect(normalizeHeader(undefined)).toBe('');
    expect(normalizeHeader('')).toBe('');
  });
});

describe('workbook: the fingerprint of a layout', () => {
  it('gives the same mark to the same layout, whatever the spelling', () => {
    expect(headerFingerprint(['Employee Code', 'Date of Joining'])).toBe(
      headerFingerprint(['employee_code', 'DATE OF JOINING']),
    );
  });

  it('gives a different mark to a different layout', () => {
    expect(headerFingerprint(['Employee Code', 'Date of Joining'])).not.toBe(
      headerFingerprint(['Employee Code', 'Date of Birth']),
    );
    expect(headerFingerprint(['Employee Code'])).not.toBe(
      headerFingerprint(['Employee Code', 'Date of Joining']),
    );
    expect(headerFingerprint(['A', 'B'])).not.toBe(headerFingerprint(['B', 'A']));
  });

  it('is a short, stable string', () => {
    const fingerprint = headerFingerprint(['Employee Code', 'Date of Joining']);
    expect(fingerprint).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe('workbook: a column that carries a secret', () => {
  const credentials = [
    'pass',
    'Password',
    'pwd',
    'OTP',
    'pin',
    'PIN Code',
    'secret',
    'token',
    'credential',
    'api key',
    'api_key',
    'apikey',
  ];

  it.each(credentials)('spots %s', (header) => {
    expect(looksLikeCredentialHeader(header)).toBe(true);
  });

  const ordinary = [
    'Employee Code',
    'Bank Account',
    'Passport Number',
    'Date of Joining',
    'Basic Salary',
    '',
  ];

  it.each(ordinary)('leaves %s alone', (header) => {
    expect(looksLikeCredentialHeader(header)).toBe(false);
  });
});

describe('workbook: a header repeated inside the data', () => {
  const headers = ['Employee Code', 'Date of Joining', 'Basic', 'Status'];

  it('spots the header when it is repeated', () => {
    expect(isRepeatedHeaderRow(['Employee Code', 'Date of Joining', 'Basic', 'Status'], headers)).toBe(
      true,
    );
  });

  it('spots the header when it is repeated with the spelling changed', () => {
    expect(
      isRepeatedHeaderRow(['employee code', 'DATE OF JOINING', 'basic', 'status'], headers),
    ).toBe(true);
  });

  it('leaves a row of data alone', () => {
    expect(isRepeatedHeaderRow(['E001', '2024-01-01', '24000', 'Active'], headers)).toBe(false);
  });

  it('leaves an empty row alone', () => {
    expect(isRepeatedHeaderRow(['', null, undefined], headers)).toBe(false);
  });

  it('needs most of the row to be the header', () => {
    // Three of four cells are the header: that is the header.
    expect(isRepeatedHeaderRow(['Employee Code', 'Date of Joining', 'Basic', 'Active'], headers)).toBe(
      true,
    );
    // Two of five: that is data.
    expect(
      isRepeatedHeaderRow(['Employee Code', 'Date of Joining', '24000', 'Active', 'note'], headers),
    ).toBe(false);
  });
});

describe('workbook: reading a workbook', () => {
  it('reads every sheet, with the cells as they are', async () => {
    const buffer = await writeXlsxFile([
      {
        sheet: 'Employees',
        data: [
          ['Employee Code', 'Date of Joining', 'Basic', 'Status'],
          [
            'E001',
            { value: new Date(Date.UTC(2024, 0, 1)), type: Date, format: 'yyyy-mm-dd' },
            24000,
            'Active',
          ],
          ['E002', null, null, null],
        ],
      },
      { sheet: 'Notes', data: [['a note']] },
    ]).toBuffer();

    const sheets = await readWorkbook(buffer);

    expect(sheets).toHaveLength(2);
    expect(sheets[0]!.name).toBe('Employees');
    expect(sheets[1]!.name).toBe('Notes');

    const rows = sheets[0]!.rows;
    expect(rows).toHaveLength(3);
    expect(rows[0]![0]!.kind).toBe('TEXT');
    expect(rows[0]![0]!.text).toBe('Employee Code');

    // The date cell is a date, and the number cell is a number.
    expect(rows[1]![1]!.kind).toBe('DATE');
    expect(rows[1]![1]!.raw).toBeInstanceOf(Date);
    expect(rows[1]![1]!.text).toBe('2024-01-01');
    expect(rows[1]![2]!.kind).toBe('NUMBER');
    expect(rows[1]![2]!.text).toBe('24000');
    expect(rows[1]![2]!.raw).toBe(24000);
    expect(rows[1]![3]!.kind).toBe('TEXT');
    expect(rows[1]![3]!.text).toBe('Active');

    // The empty cells of the last row are kept: the row numbers in an
    // error report have to be the row numbers in the file.
    expect(rows[2]).toHaveLength(4);
    expect(rows[2]![1]!.kind).toBe('EMPTY');
    expect(rows[2]![3]!.kind).toBe('EMPTY');
  });

  it('reports a file that is not a workbook', async () => {
    await expect(readWorkbook(Buffer.from('not a workbook'))).rejects.toThrow();
  });
});

describe('workbook: sheet visibility and friendly read errors', () => {
  it('reads hidden and veryHidden sheet states from xl/workbook.xml without losing visible rows', async () => {
    const { strFromU8, strToU8, unzipSync, zipSync } = await import('fflate');
    const raw = await writeXlsxFile([
      { sheet: 'New Staff', data: [['Emp Code'], ['E001']] },
      { sheet: 'Old & Draft', data: [['Emp Code'], ['OLD1']] },
      { sheet: 'Staging', data: [['Emp Code'], ['STG1']] },
    ]).toBuffer();
    const entries = unzipSync(new Uint8Array(raw));
    let xml = strFromU8(entries['xl/workbook.xml']!);
    const addState = (tag: string, state: string) =>
      tag.endsWith('/>') ? `${tag.slice(0, -2)} state="${state}"/>` : tag.replace('>', ` state="${state}">`);
    xml = xml
      .replace(/<sheet\b[^>]*name="Old &amp; Draft"[^>]*>/, (m) => addState(m, 'hidden'))
      .replace(/<sheet\b[^>]*name="Staging"[^>]*>/, (m) => addState(m, 'veryHidden'));
    entries['xl/workbook.xml'] = strToU8(xml);
    const patched = Buffer.from(zipSync(entries));

    const sheets = await readWorkbook(patched);
    expect(sheets.map((s) => [s.name, s.state])).toEqual([
      ['New Staff', 'visible'],
      ['Old & Draft', 'hidden'],
      ['Staging', 'veryHidden'],
    ]);
    expect(sheets[1]!.rows[1]![0]!.text).toBe('OLD1');
  });

  it('gives one friendly, PII-safe reason per file kind and never quotes file bytes', async () => {
    const { strToU8, zipSync } = await import('fflate');
    const cases: Array<[string, Buffer, RegExp]> = [
      ['empty', Buffer.alloc(0), /file is empty/],
      ['ole', Buffer.concat([Buffer.from('D0CF11E0A1B11AE1', 'hex'), Buffer.alloc(512)]), /legacy \.xls/],
      ['garbage', Buffer.from('Emp Code,Emp Name\nSECRET-PAN,123456789012', 'utf8'), /not an Excel \.xlsx workbook/],
      ['zip-other', Buffer.from(zipSync({ 'hello.txt': strToU8('SECRETVALUE') })), /ZIP archive, not an Excel/],
      ['ods-mime', Buffer.from(zipSync({ mimetype: strToU8('application/vnd.oasis.opendocument.spreadsheet') })), /OpenDocument spreadsheet \(\.ods\)/],
    ];
    for (const [, bytes, pattern] of cases) {
      let message = '';
      try {
        await readWorkbook(bytes);
      } catch (err) {
        message = err instanceof Error ? err.message : String(err);
      }
      expect(message).toMatch(pattern);
      expect(message).not.toContain('the workbook could not be read');
      expect(message).not.toContain('SECRET');
    }
    // A truncated real .xlsx fails with the damaged/incomplete sentence.
    const real = Buffer.from(await writeXlsxFile([['Emp Code', 'Emp Name'], ['E1', 'A Person']], { sheet: 'S1' }).toBuffer());
    await expect(readWorkbook(real.subarray(0, Math.floor(real.length * 0.6)))).rejects.toThrow(/damaged or incomplete/);
  });
});
