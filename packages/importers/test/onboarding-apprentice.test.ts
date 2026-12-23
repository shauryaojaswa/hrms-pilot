import { describe, expect, it } from 'vitest';

/** A sheet to write. write-excel-file calls the rows of a sheet "data". */
interface WorkbookSheetSpec {
  sheet: string;
  data: Row[];
}
import writeXlsxFile, { type CellObject, type Row } from 'write-excel-file/node';
import { parseEmployeeSheet, parseOnboardingWorkbook } from '../src/onboarding/parse.js';
import { readWorkbook } from '../src/workbook.js';

/** A date cell, the way a person fills one in. */
function dateCell(iso: string): CellObject {
  return { value: new Date(`${iso}T00:00:00Z`), type: Date, format: 'yyyy-mm-dd' };
}

/** The columns of the NAPS sheet. */
const NAPS_HEADER: Row = [
  'S.N',
  'Contract No',
  'Name of Employee',
  'Student ID',
  'Stipend',
  'Qualification',
  'DOB',
  'DOJ',
  'Gender',
  'Aadhar Card No',
  'Pan No',
  'Other Documents',
  'Mobile No',
  'Email',
];

/** The columns of the NATS sheet, with the column that must never be read. */
const NATS_HEADER: Row = [
  'S.N',
  'Contract No',
  'Name of Employee',
  'Student ID',
  'Stipend',
  'Designation',
  'DOB',
  'DOJ',
  'Gender',
  'Aadhar Card No',
  'Pan No',
  'Other Documents',
  'Mobile No',
  'Email',
  'Pass',
];

/** A row of the apprentice sheets, by 1-based column number. */
function apprenticeRow(
  header: Row,
  cells: Record<number, string | number | CellObject | null>,
): Row {
  const row: Row = new Array(header.length).fill(null);
  for (const [column, value] of Object.entries(cells)) {
    row[Number(column) - 1] = value as Row[number];
  }
  return row;
}

async function readSheet(name: string, header: Row, rows: Row[]) {
  const sheets: WorkbookSheetSpec[] = [{ sheet: name, data: [header, ...rows] }];
  const buffer = await writeXlsxFile(sheets).toBuffer();
  return readWorkbook(buffer);
}

describe('onboarding apprentice: the NAPS sheet', () => {
  it('is an apprentice sheet and says which kind it is', async () => {
    const sheets = await readSheet('NAPS', NAPS_HEADER, [
      apprenticeRow(NAPS_HEADER, {
        1: 1,
        2: 'NAPS2024-001',
        3: 'Test Person',
        4: 'STU0001',
        5: 5000,
        6: 'B.Com',
        7: dateCell('2003-05-04'),
        8: dateCell('2024-01-01'),
        9: 'Female',
        10: '123456789012',
        11: 'ABCDE1234F',
        13: '9876543210',
        14: 'test.person@example.com',
      }),
    ]);

    const parsed = parseEmployeeSheet(sheets[0]!);

    expect(parsed.kind).toBe('APPRENTICE');
    expect(parsed.rows).toHaveLength(1);

    const row = parsed.rows[0]!;
    expect(row.employmentTypeHint).toBe('APPRENTICE_NAPS');
    expect(row.fullName).toBe('Test Person');
    expect(row.contractNumber).toBe('NAPS2024-001');
    expect(row.studentId).toBe('STU0001');
    expect(row.qualification).toBe('B.Com');
    expect(row.dateOfBirth).toBe('2003-05-04');
    expect(row.dateOfJoining).toBe('2024-01-01');
    expect(row.gender).toBe('FEMALE');
    expect(row.aadhaar).toBe('123456789012');
    expect(row.pan).toBe('ABCDE1234F');
    expect(row.mobile).toBe('9876543210');
    expect(row.email).toBe('test.person@example.com');

    // The stipend is money, and money is paise.
    expect(row.stipendPaise).toBe('500000');
  });

  it('never reads the running number as an employee code', async () => {
    const sheets = await readSheet('NAPS', NAPS_HEADER, [
      apprenticeRow(NAPS_HEADER, { 1: 1, 3: 'Test Person', 4: 'STU0001', 5: 5000 }),
      apprenticeRow(NAPS_HEADER, { 1: 2, 3: 'Test Person Two', 4: 'STU0002', 5: 6000 }),
    ]);

    const parsed = parseEmployeeSheet(sheets[0]!);

    expect(parsed.rows).toHaveLength(2);
    for (const row of parsed.rows) {
      expect(row.employeeCode).toBeNull();
      const reported = row.issues.find((issue) => issue.code === 'CODE_MISSING_APPRENTICE');
      expect(reported).toBeDefined();
      expect(reported!.severity).toBe('warning');
      expect(reported!.column).toBe(1);
      expect(reported!.message).not.toContain('Test Person');
    }
  });

  it('reads a code that is not a number as a code', async () => {
    const sheets = await readSheet('NAPS', NAPS_HEADER, [
      apprenticeRow(NAPS_HEADER, { 1: 'AP001', 3: 'Test Person', 4: 'STU0001', 5: 5000 }),
    ]);

    const parsed = parseEmployeeSheet(sheets[0]!);

    expect(parsed.rows[0]!.employeeCode).toBe('AP001');
    expect(parsed.rows[0]!.issues.some((issue) => issue.code === 'CODE_MISSING_APPRENTICE')).toBe(
      false,
    );
  });

  it('reads a stipend written the way a person writes it', async () => {
    const sheets = await readSheet('NAPS', NAPS_HEADER, [
      apprenticeRow(NAPS_HEADER, { 1: 1, 3: 'Test Person', 4: 'STU0001', 5: '5,000.50' }),
    ]);

    const parsed = parseEmployeeSheet(sheets[0]!);

    expect(parsed.rows[0]!.stipendPaise).toBe('500050');
  });
});

describe('onboarding apprentice: the NATS sheet', () => {
  it('is an apprentice sheet and says which kind it is', async () => {
    const sheets = await readSheet('NATS', NATS_HEADER, [
      apprenticeRow(NATS_HEADER, {
        1: 1,
        2: 'NATS2024-001',
        3: 'Test Person',
        4: 'STU0002',
        5: 7000,
        6: 'Helper',
        7: dateCell('2002-05-04'),
        8: dateCell('2024-01-01'),
        9: 'Male',
        10: '123456789012',
        11: 'ABCDE1234F',
        13: '9876543210',
        14: 'test.person@example.com',
      }),
    ]);

    const parsed = parseEmployeeSheet(sheets[0]!);

    expect(parsed.kind).toBe('APPRENTICE');
    expect(parsed.rows[0]!.employmentTypeHint).toBe('APPRENTICE_NATS');
    expect(parsed.rows[0]!.designation).toBe('Helper');
    expect(parsed.rows[0]!.qualification).toBeNull();
  });

  it('never maps the column that looks like a secret, and never reads it', async () => {
    const sheets = await readSheet('NATS', NATS_HEADER, [
      apprenticeRow(NATS_HEADER, {
        1: 1,
        3: 'Test Person',
        4: 'STU0002',
        5: 7000,
        15: 'not-a-real-secret-value',
      }),
    ]);

    const parsed = parseEmployeeSheet(sheets[0]!);

    const ignored = parsed.issues.filter((issue) => issue.code === 'CREDENTIAL_COLUMN_IGNORED');
    expect(ignored).toHaveLength(1);
    expect(ignored[0]!.column).toBe(15);
    expect(ignored[0]!.message).not.toContain('not-a-real-secret-value');

    // The column is not mapped to anything.
    const passColumn = parsed.columns.find((column) => column.index === 15);
    expect(passColumn).toBeDefined();
    expect(passColumn!.field).toBeNull();

    // And nothing of it was stored.
    expect(JSON.stringify(parsed.rows[0])).not.toContain('not-a-real-secret-value');
  });
});

describe('onboarding apprentice: a workbook of both', () => {
  it('reads each sheet as its own kind', async () => {
    const sheets: WorkbookSheetSpec[] = [
      {
        sheet: 'NAPS',
        data: [
          NAPS_HEADER,
          apprenticeRow(NAPS_HEADER, { 1: 1, 3: 'Test Person', 4: 'STU0001', 5: 5000 }),
        ],
      },
      {
        sheet: 'NATS',
        data: [
          NATS_HEADER,
          apprenticeRow(NATS_HEADER, { 1: 1, 3: 'Test Person Two', 4: 'STU0002', 5: 7000 }),
        ],
      },
    ];
    const buffer = await writeXlsxFile(sheets).toBuffer();
    const workbook = await readWorkbook(buffer);

    const parsed = parseOnboardingWorkbook(workbook);

    expect(parsed.sheets.map((sheet) => sheet.kind)).toEqual(['APPRENTICE', 'APPRENTICE']);
    expect(parsed.sheets[0]!.rows[0]!.employmentTypeHint).toBe('APPRENTICE_NAPS');
    expect(parsed.sheets[1]!.rows[0]!.employmentTypeHint).toBe('APPRENTICE_NATS');
  });
});

