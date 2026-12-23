import { describe, expect, it } from 'vitest';
import writeXlsxFile, { type CellObject, type Row } from 'write-excel-file/node';

/** A sheet to write. write-excel-file calls the rows of a sheet "data". */
interface WorkbookSheetSpec {
  sheet: string;
  data: Row[];
}
import { parseEmployeeSheet, parseOnboardingWorkbook } from '../src/onboarding/parse.js';
import { readWorkbook } from '../src/workbook.js';

/** A date cell, the way a person fills one in. */
function dateCell(iso: string): CellObject {
  return { value: new Date(`${iso}T00:00:00Z`), type: Date, format: 'yyyy-mm-dd' };
}

/** The sixteen columns of the owner's onboarding template. */
const TEMPLATE_HEADER: Row = [
  'Emp Code',
  "Employee's Name",
  "Father's Name",
  'DOB',
  'Gender',
  'Address',
  'City',
  'State',
  'Aadhaar No',
  'Pan No',
  'Bank Account no',
  'IFSC Code',
  'bank Name',
  'UAN',
  'ESIC',
  'Mobile',
];

/** A row of the template, by 1-based column number. */
function templateRow(cells: Record<number, string | number | CellObject | null>): Row {
  const row: Row = new Array(TEMPLATE_HEADER.length).fill(null);
  for (const [column, value] of Object.entries(cells)) {
    row[Number(column) - 1] = value as Row[number];
  }
  return row;
}

async function readTemplate(rows: Row[]): Promise<Awaited<ReturnType<typeof readWorkbook>>> {
  const sheets: WorkbookSheetSpec[] = [{ sheet: 'Onboarding', data: [TEMPLATE_HEADER, ...rows] }];
  const buffer = await writeXlsxFile(sheets).toBuffer();
  return readWorkbook(buffer);
}

describe('onboarding template: the instructions are not employees', () => {
  it('skips the two instruction rows and reads the data row', async () => {
    const sheets = await readTemplate([
      templateRow({ 1: 'Auto/Manual', 6: 'Permanent/present' }),
      templateRow({ 6: 'Tick if both are same' }),
      templateRow({
        1: 'E001',
        2: 'Test Person',
        3: 'Test Father',
        4: dateCell('1990-05-04'),
        5: 'Male',
        6: '12 Test Street\nTest Colony',
        7: 'Test City',
        8: 'Test State',
        9: '123456789012',
        10: 'ABCDE1234F',
        11: '000123456789',
        12: 'TEST0000001',
        13: 'Test Bank',
        14: '100000000000',
        15: '1234567890',
        16: '9876543210',
      }),
    ]);

    const parsed = parseEmployeeSheet(sheets[0]!);

    expect(parsed.kind).toBe('EMPLOYEE');
    expect(parsed.headerRow).toBe(1);
    expect(parsed.rows).toHaveLength(1);

    const row = parsed.rows[0]!;
    expect(row.row).toBe(4);
    expect(row.employeeCode).toBe('E001');
    expect(row.fullName).toBe('Test Person');
    expect(row.fatherName).toBe('Test Father');
    expect(row.dateOfBirth).toBe('1990-05-04');
    expect(row.gender).toBe('MALE');
    expect(row.city).toBe('Test City');
    expect(row.state).toBe('Test State');
    expect(row.aadhaar).toBe('123456789012');
    expect(row.pan).toBe('ABCDE1234F');
    expect(row.bankAccountNumber).toBe('000123456789');
    expect(row.ifsc).toBe('TEST0000001');
    expect(row.bankName).toBe('Test Bank');
    expect(row.uan).toBe('100000000000');
    expect(row.esicNumber).toBe('1234567890');
    expect(row.mobile).toBe('9876543210');

    // The address arrives as the lines the file had.
    expect(row.addressLines).toEqual(['12 Test Street', 'Test Colony']);

    // The columns are remembered, so the operator can see where a value came from.
    expect(row.sourceColumns.fullName).toBe(2);
    expect(row.sourceColumns.dateOfBirth).toBe(4);
    expect(row.sourceColumns.mobile).toBe(16);

    expect(row.issues).toHaveLength(0);
  });

  it('reports each instruction row it skipped', async () => {
    const sheets = await readTemplate([
      templateRow({ 1: 'Auto/Manual', 6: 'Permanent/present' }),
      templateRow({ 6: 'Tick if both are same' }),
    ]);

    const parsed = parseEmployeeSheet(sheets[0]!);

    expect(parsed.rows).toHaveLength(0);
    const skipped = parsed.issues.filter((issue) => issue.code === 'ROW_SKIPPED_INSTRUCTION');
    expect(skipped).toHaveLength(2);
    expect(skipped.map((issue) => issue.row)).toEqual([2, 3]);
    expect(skipped.every((issue) => issue.severity === 'warning')).toBe(true);
  });

  it('skips a row that is entirely empty without saying anything about it', async () => {
    const sheets = await readTemplate([
      templateRow({}),
      templateRow({ 1: 'E001', 2: 'Test Person' }),
    ]);

    const parsed = parseEmployeeSheet(sheets[0]!);

    expect(parsed.rows).toHaveLength(1);
    expect(parsed.issues).toHaveLength(0);
  });

  it('reports a row that holds neither a name nor a code', async () => {
    const sheets = await readTemplate([
      templateRow({ 7: 'Test City', 8: 'Test State' }),
    ]);

    const parsed = parseEmployeeSheet(sheets[0]!);

    expect(parsed.rows).toHaveLength(0);
    const reported = parsed.issues.filter((issue) => issue.code === 'ROW_WITHOUT_NAME');
    expect(reported).toHaveLength(1);
    expect(reported[0]!.row).toBe(2);
  });

  it('maps every column of the template and no other', async () => {
    const sheets = await readTemplate([templateRow({ 1: 'E001', 2: 'Test Person' })]);

    const parsed = parseEmployeeSheet(sheets[0]!);

    expect(parsed.columns).toHaveLength(16);
    expect(parsed.columns.map((column) => column.field)).toEqual([
      'employeeCode',
      'fullName',
      'fatherName',
      'dateOfBirth',
      'gender',
      'address',
      'city',
      'state',
      'aadhaar',
      'pan',
      'bankAccountNumber',
      'ifsc',
      'bankName',
      'uan',
      'esicNumber',
      'mobile',
    ]);
    expect(parsed.issues).toHaveLength(0);
  });
});

describe('onboarding template: through the whole workbook', () => {
  it('reads every sheet and keeps the sheet each row came from', async () => {
    const sheets: WorkbookSheetSpec[] = [
      {
        sheet: 'Onboarding',
        data: [
          TEMPLATE_HEADER,
          templateRow({ 1: 'Auto/Manual' }),
          templateRow({
            1: 'E001',
            2: 'Test Person',
            4: dateCell('1990-05-04'),
            5: 'Male',
          }),
        ],
      },
    ];
    const buffer = await writeXlsxFile(sheets).toBuffer();
    const workbook = await readWorkbook(buffer);

    const parsed = parseOnboardingWorkbook(workbook);

    expect(parsed.sheets).toHaveLength(1);
    expect(parsed.sheets[0]!.kind).toBe('EMPLOYEE');
    expect(parsed.sheets[0]!.rows).toHaveLength(1);
    expect(parsed.sheets[0]!.rows[0]!.sheet).toBe('Onboarding');
  });
});

