/**
 * Real workbooks, in and out.
 *
 * The importer used to read "CSV saved from Excel", which asks the HR team to
 * re-save their file; and the ESI file was a CSV, while the portal is said to
 * want a spreadsheet. Both are fixed here, and the tests are about the DATA:
 * the same rows, the same amounts and the same row-level errors.
 */
import { describe, expect, it } from 'vitest';
import writeXlsxFile from 'write-excel-file/node';
import { readSheet } from 'read-excel-file/node';
import { importXlsx, sheetToRecords, cellToString } from '@hrms/importers';
import { buildEsiSpreadsheet, esiMembers } from '../../src/exports/export-builders.js';
import type { ExportEmployee, ExportRun } from '../../src/exports/exports.types.js';

async function workbook(
  rows: Array<Array<string | number | Date | { value: Date; type: DateConstructor; format: string } | null>>,
): Promise<Buffer> {
  return writeXlsxFile(rows as never, { sheet: 'Employees' }).toBuffer();
}

const HEADER = [
  'employee_code',
  'name',
  'date_of_joining',
  'ctc',
  'account_number',
  'ifsc',
  'bank_name',
];

describe('reading a real workbook', () => {
  it('imports the employees, their salary version and their bank account', async () => {
    const file = await workbook([
      HEADER,
      ['XL-001', 'Workbook Employee', '2026-05-01', 180000, '123456789012', 'HDFC0001234', 'HDFC Bank'],
    ]);

    const result = await importXlsx(file);

    expect(result.errors).toEqual([]);
    expect(result.employees).toHaveLength(1);
    expect(result.employees[0]!.employeeCode).toBe('XL-001');
    expect(result.employees[0]!.name).toBe('Workbook Employee');
    expect(result.salaryVersions).toHaveLength(1);
    // 180,000 rupees becomes 18,000,000 paise - exactly, with BigInt.
    expect(result.salaryVersions[0]!.ctcPaise).toBe('18000000');
    expect(result.bankAccounts).toHaveLength(1);
    expect(result.bankAccounts[0]!.ifsc).toBe('HDFC0001234');
  });

  it('reads a date cell as the date the file states', async () => {
    const file = await workbook([
      HEADER,
      [
        'XL-002',
        'Dated Employee',
        { value: new Date(Date.UTC(2026, 4, 1)), type: Date, format: 'yyyy-mm-dd' },
        180000,
        null,
        null,
        null,
      ],
    ]);

    const result = await importXlsx(file);

    expect(result.errors).toEqual([]);
    expect(result.employees[0]!.dateOfJoining).toBe('2026-05-01');
  });

  it('keeps the row-level errors, and numbers them by the row of the sheet', async () => {
    const file = await workbook([
      HEADER,
      ['XL-003', 'Good Employee', '2026-05-01', 180000, null, null, null],
      ['XL-004', 'Bad CTC', '2026-05-01', 'not a number', null, null, null],
    ]);

    const result = await importXlsx(file);

    expect(result.employees).toHaveLength(2);
    expect(result.errors).toHaveLength(1);
    // The header is row 1, so the bad row is row 3.
    expect(result.errors[0]!.row).toBe(3);
    expect(result.errors[0]!.message).toContain('CTC');
  });

  it('keeps the row that names no branch, so the API can refuse it', async () => {
    // The directory lookup belongs to the API (it is a rule about the tenant's
    // money, not about the file format), so the package hands the row on and
    // the API reports it. What matters here is that the row SURVIVES the
    // workbook: it is not swallowed by a typed cell.
    const file = await workbook([
      HEADER,
      ['XL-005', 'Unknown Branch', '2026-05-01', 180000, '123456789012', 'HDFC0000000', 'HDFC Bank'],
    ]);

    const result = await importXlsx(file);

    expect(result.bankAccounts).toHaveLength(1);
    expect(result.bankAccounts[0]!.ifsc).toBe('HDFC0000000');
  });

  it('gives the same answer as the CSV importer for the same rows', async () => {
    const rows = [
      HEADER,
      ['XL-006', 'Same Employee', '2026-05-01', 180000, '123456789012', 'HDFC0001234', 'HDFC Bank'],
    ];
    const file = await workbook(rows);

    const fromWorkbook = await importXlsx(file);

    const csv = [
      HEADER.join(','),
      'XL-006,Same Employee,2026-05-01,180000,123456789012,HDFC0001234,HDFC Bank',
    ].join('\n');
    const { importExcel } = await import('@hrms/importers');
    const fromCsv = importExcel(csv);

    expect(fromWorkbook.employees).toEqual(fromCsv.employees);
    expect(fromWorkbook.salaryVersions).toEqual(fromCsv.salaryVersions);
    expect(fromWorkbook.bankAccounts).toEqual(fromCsv.bankAccounts);
    expect(fromWorkbook.errors).toEqual(fromCsv.errors);
  });
});

describe('the cells of a workbook', () => {
  it('turns a cell into the string the importer works with', () => {
    expect(cellToString(null)).toBe('');
    expect(cellToString(undefined)).toBe('');
    expect(cellToString('  hello ')).toBe('hello');
    expect(cellToString(true)).toBe('true');
    expect(cellToString(180000)).toBe('180000');
    expect(cellToString(180000.5)).toBe('180000.5');
    expect(cellToString(new Date(Date.UTC(2026, 4, 1)))).toBe('2026-05-01');
  });

  it('drops the empty rows a workbook ends with', () => {
    const records = sheetToRecords([
      ['a', 'b'],
      ['1', '2'],
      ['', ''],
      [null, null],
    ]);
    expect(records).toEqual([{ a: '1', b: '2' }]);
  });
});

describe('the ESI workbook', () => {
  const employee = (overrides: Partial<ExportEmployee>): ExportEmployee => ({
    employeeCode: 'EMP001',
    fullName: 'Aarav Sharma',
    uan: null,
    esicIpNumber: '3100000001',
    pan: null,
    stateCode: 'MH',
    paidDays: 30,
    ncpDays: 0,
    grossPaise: '3000000',
    deductionsPaise: '400000',
    netPaise: '2600000',
    lines: [
      { code: 'ESI_EMPLOYEE', amountPaise: '22500' },
      { code: 'ESI_EMPLOYER', amountPaise: '97500' },
    ],
    pf: null,
    esiWagesPaise: '3000000',
    tds: null,
    ...overrides,
  });

  const run: ExportRun = {
    runId: '11111111-1111-4111-8111-111111111111',
    period: { periodStart: '2026-06-01', periodEnd: '2026-06-30', financialYear: '2026-27' },
    employees: [
      employee({}),
      employee({
        employeeCode: 'EMP002',
        fullName: 'Bhavna Rao',
        esicIpNumber: '3100000002',
        paidDays: 28,
        grossPaise: '2000000',
        deductionsPaise: '0',
        netPaise: '2000000',
        lines: [
          { code: 'ESI_EMPLOYEE', amountPaise: '15000' },
          { code: 'ESI_EMPLOYER', amountPaise: '65000' },
        ],
        esiWagesPaise: '2000000',
      }),
    ],
  };

  it('carries the same rows as the CSV, in the same order', () => {
    const { members, totals } = esiMembers(run);
    expect(members.map((member) => member.ipNumber)).toEqual(['3100000001', '3100000002']);
    expect(totals.days).toBe(58);
    expect(totals.wages).toBe(50000);
    expect(totals.employeeContribution).toBe(375);
    expect(totals.employerContribution).toBe(1625);
  });

  it('is a real workbook with the six columns and numeric money', async () => {
    const file = await buildEsiSpreadsheet(run);

    expect(file.filename).toBe('esi_2026-06.xlsx');
    expect(file.contentType).toBe(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    // A workbook is a ZIP: it starts with the local file header.
    expect(file.content.subarray(0, 2).toString('latin1')).toBe('PK');

    const rows = await readSheet(file.content);
    expect(rows[0]).toEqual([
      'IP Number',
      'IP Name',
      'No of Days',
      'Monthly Wages',
      'ESI Employee Contribution',
      'ESI Employer Contribution',
    ]);
    expect(rows[1]).toEqual(['3100000001', 'Aarav Sharma', 30, 30000, 225, 975]);
    expect(rows[2]).toEqual(['3100000002', 'Bhavna Rao', 28, 20000, 150, 650]);
    expect(rows[3]).toEqual(['TOTAL', null, 58, 50000, 375, 1625]);
  });
});
