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

/** The columns of the eligibility register, in the order the file has them. */
const REGISTER_HEADER: Row = [
  'S.N',
  'PF Account No',
  'Name of Employee',
  'Father Name',
  'DOB',
  'DOJ',
  'DOL',
  'Gender',
  'UAN No',
  'Bank Account No',
  'IFSC Code',
  'Aadhar Card No',
  'Pan No',
  'Other Documents',
  'Mobile No',
  'KYC Status',
  'ESIC N0',
  'Entity',
];

/** A row of the register, by 1-based column number. */
function registerRow(cells: Record<number, string | number | CellObject | null>): Row {
  const width = Math.max(REGISTER_HEADER.length, ...Object.keys(cells).map((key) => Number(key)));
  const row: Row = new Array(width).fill(null);
  for (const [column, value] of Object.entries(cells)) {
    row[Number(column) - 1] = value as Row[number];
  }
  return row;
}

/** A row of the register, with the obvious values filled in. */
function person(code: string, overrides: Record<number, string | number | CellObject | null> = {}): Row {
  const digits = (code.replace(/\D/g, '') || '1').padStart(4, '0').slice(-4);
  return registerRow({
    1: code,
    2: `TESTPF${digits}`,
    3: 'Test Person',
    4: 'Test Father',
    5: dateCell('1990-05-04'),
    6: dateCell('2020-01-01'),
    8: 'Male',
    9: `1${digits}0000000`,
    10: `0001234${digits}`,
    11: 'TEST0000001',
    12: `12345678${digits}`,
    13: `ABCDE${digits}F`,
    15: '9876543210',
    18: 'Test Vertical',
    ...overrides,
  });
}

async function readRegister(
  rows: Row[],
  options: { header?: Row; title?: Row } = {},
): Promise<Awaited<ReturnType<typeof readWorkbook>>> {
  const data: Row[] = [];
  if (options.title) data.push(options.title);
  data.push(options.header ?? REGISTER_HEADER);
  data.push(...rows);
  const sheets: WorkbookSheetSpec[] = [{ sheet: 'Register', data }];
  const buffer = await writeXlsxFile(sheets).toBuffer();
  return readWorkbook(buffer);
}

describe('onboarding register: the standard shape', () => {
  it('reads a row of the register into canonical fields', async () => {
    const sheets = await readRegister([person('E001')]);

    const parsed = parseEmployeeSheet(sheets[0]!);

    expect(parsed.kind).toBe('EMPLOYEE');
    expect(parsed.headerRow).toBe(1);
    expect(parsed.rows).toHaveLength(1);

    const row = parsed.rows[0]!;
    expect(row.row).toBe(2);
    expect(row.employeeCode).toBe('E001');
    expect(row.fullName).toBe('Test Person');
    expect(row.fatherName).toBe('Test Father');
    expect(row.dateOfBirth).toBe('1990-05-04');
    expect(row.dateOfJoining).toBe('2020-01-01');
    expect(row.dateOfExit).toBeNull();
    expect(row.gender).toBe('MALE');
    expect(row.uan).toBe('100010000000');
    expect(row.pfAccountNumber).toBe('TESTPF0001');
    expect(row.bankAccountNumber).toBe('00012340001');
    expect(row.ifsc).toBe('TEST0000001');
    expect(row.aadhaar).toBe('123456780001');
    expect(row.pan).toBe('ABCDE0001F');
    expect(row.mobile).toBe('9876543210');
    // The Entity column is a client or a vertical, not a legal entity.
    expect(row.entityRaw).toBe('Test Vertical');
    expect(row.otherDocuments).toBeNull();
    expect(row.issues).toHaveLength(0);
  });

  it('skips a title row above the header and reports it once', async () => {
    const sheets = await readRegister([person('E001')], {
      title: registerRow({ 1: 'EPF Code :', 2: 'Name of Establishment' }),
    });

    const parsed = parseEmployeeSheet(sheets[0]!);

    expect(parsed.headerRow).toBe(2);
    expect(parsed.rows).toHaveLength(1);
    expect(parsed.rows[0]!.row).toBe(3);

    const skipped = parsed.issues.filter((issue) => issue.code === 'TITLE_ROW_SKIPPED');
    expect(skipped).toHaveLength(1);
    expect(skipped[0]!.row).toBe(1);
    expect(skipped[0]!.message).toContain('row 1');
  });

  it('repairs a name heading that is a date, and says so', async () => {
    const header: Row = [...REGISTER_HEADER];
    header[2] = dateCell('2024-01-01');
    const sheets = await readRegister([person('E001')], { header });

    const parsed = parseEmployeeSheet(sheets[0]!);

    const repaired = parsed.issues.filter((issue) => issue.code === 'HEADER_REPAIRED');
    expect(repaired).toHaveLength(1);
    expect(repaired[0]!.row).toBe(1);
    expect(repaired[0]!.column).toBe(3);
    expect(repaired[0]!.field).toBe('fullName');

    // The name was still read, from the column it belongs to.
    expect(parsed.rows).toHaveLength(1);
    expect(parsed.rows[0]!.fullName).toBe('Test Person');
    expect(parsed.rows[0]!.sourceColumns.fullName).toBe(3);

    // The message never carries the value of the cell.
    expect(repaired[0]!.message).not.toContain('2024-01-01');
  });

  it('ignores the helper block that repeats data after the entity column', async () => {
    const header: Row = [...REGISTER_HEADER, 'S.N', 'PF No', 'Aadhar Card No', 'Mobile No'];

    // The helper block repeats the row's own data in four more columns.
    const sheets = await readRegister(
      [person('E001', { 19: 'E001', 20: 'TESTPF0001', 21: '123456780001', 22: '9876543210' })],
      { header },
    );

    const parsed = parseEmployeeSheet(sheets[0]!);

    const helpers = parsed.issues.filter((issue) => issue.code === 'HELPER_COLUMN_IGNORED');
    expect(helpers).toHaveLength(4);
    expect(helpers.map((issue) => issue.column)).toEqual([19, 20, 21, 22]);

    // Nothing of the helper block was read: the row has one of each value.
    expect(parsed.rows).toHaveLength(1);
    expect(parsed.rows[0]!.employeeCode).toBe('E001');
    expect(parsed.rows[0]!.mobile).toBe('9876543210');
    expect(parsed.rows[0]!.aadhaar).toBe('123456780001');

    // The helper columns are not mapped to anything.
    expect(parsed.columns.filter((column) => column.index > 18).map((column) => column.field)).toEqual([
      null,
      null,
      null,
      null,
    ]);
  });

  it('reports the KYC column as unmapped and never reads it as a mobile column', async () => {
    const sheets = await readRegister([
      person('E001', { 16: '9999999999', 15: '9876543210' }),
    ]);

    const parsed = parseEmployeeSheet(sheets[0]!);

    const unmapped = parsed.issues.filter((issue) => issue.code === 'UNMAPPED_COLUMN_WITH_DATA');
    expect(unmapped).toHaveLength(1);
    expect(unmapped[0]!.column).toBe(16);
    expect(unmapped[0]!.message).toContain('KYC Status');

    // The mobile number came from the mobile column, not from the KYC one.
    expect(parsed.rows[0]!.mobile).toBe('9876543210');
    expect(unmapped[0]!.message).not.toContain('9999999999');
  });

  it('reads a placeholder in the ESIC column as nothing, with a warning', async () => {
    const sheets = await readRegister([
      person('E001', { 17: 'No ESIC' }),
      person('E002', { 17: 'Out of ESIC' }),
      person('E003', { 17: '0' }),
      person('E004', { 17: '1234567890' }),
    ]);

    const parsed = parseEmployeeSheet(sheets[0]!);

    expect(parsed.rows).toHaveLength(4);
    expect(parsed.rows[0]!.esicNumber).toBeNull();
    expect(parsed.rows[1]!.esicNumber).toBeNull();
    expect(parsed.rows[2]!.esicNumber).toBeNull();
    expect(parsed.rows[3]!.esicNumber).toBe('1234567890');

    const placeholders = parsed.rows
      .flatMap((row) => row.issues)
      .filter((issue) => issue.code === 'IDENTIFIER_PLACEHOLDER');
    expect(placeholders).toHaveLength(3);
    expect(placeholders.every((issue) => issue.severity === 'warning')).toBe(true);
    expect(placeholders.every((issue) => issue.field === 'esicNumber')).toBe(true);
    expect(placeholders.every((issue) => issue.message.includes('ESIC number'))).toBe(true);
  });
});

describe('onboarding register: the values that cannot be read', () => {
  it('refuses an eleven digit aadhaar and never pads it', async () => {
    const sheets = await readRegister([person('E001', { 12: '12345678001' })]);

    const parsed = parseEmployeeSheet(sheets[0]!);

    const row = parsed.rows[0]!;
    expect(row.aadhaar).toBeNull();
    expect(row.aadhaar).not.toBe('012345678001');

    const failure = row.issues.find((issue) => issue.field === 'aadhaar');
    expect(failure).toBeDefined();
    expect(failure!.severity).toBe('error');
    expect(failure!.code).toBe('AADHAAR_LENGTH');
    expect(failure!.column).toBe(12);
    expect(failure!.message).not.toContain('12345678001');
  });

  it('reports a date that can be read two ways, and says which reading was used', async () => {
    const sheets = await readRegister([person('E001', { 5: '03/04/1990' })]);

    const parsed = parseEmployeeSheet(sheets[0]!);

    const row = parsed.rows[0]!;
    expect(row.dateOfBirth).toBe('1990-04-03');

    const ambiguous = row.issues.find((issue) => issue.code === 'DATE_AMBIGUOUS');
    expect(ambiguous).toBeDefined();
    expect(ambiguous!.severity).toBe('warning');
    expect(ambiguous!.field).toBe('dateOfBirth');
    expect(ambiguous!.column).toBe(5);
    expect(ambiguous!.message).not.toContain('03/04/1990');
  });

  it('reads the other way when the caller asks for it', async () => {
    const sheets = await readRegister([person('E001', { 5: '03/04/1990' })]);

    const parsed = parseEmployeeSheet(sheets[0]!, { dateOrder: 'MONTH_FIRST' });

    expect(parsed.rows[0]!.dateOfBirth).toBe('1990-03-04');
    expect(parsed.rows[0]!.issues.some((issue) => issue.code === 'DATE_AMBIGUOUS')).toBe(true);
  });

  it('reports a date of birth that is after the date of joining', async () => {
    const sheets = await readRegister([
      person('E001', { 5: dateCell('2021-05-04'), 6: dateCell('2020-01-01') }),
    ]);

    const parsed = parseEmployeeSheet(sheets[0]!);

    const warning = parsed.rows[0]!.issues.find((issue) => issue.code === 'DOB_AFTER_DOJ');
    expect(warning).toBeDefined();
    expect(warning!.severity).toBe('warning');
  });

  it('reports an employee who would be under 18 on the joining date', async () => {
    const sheets = await readRegister([
      person('E001', { 5: dateCell('2010-05-04'), 6: dateCell('2020-01-01') }),
    ]);

    const parsed = parseEmployeeSheet(sheets[0]!);

    const warning = parsed.rows[0]!.issues.find((issue) => issue.code === 'AGE_UNDER_18');
    expect(warning).toBeDefined();
    expect(warning!.severity).toBe('warning');
  });

  it('reports a date of exit that is before the date of joining', async () => {
    const sheets = await readRegister([
      person('E001', { 6: dateCell('2020-01-01'), 7: dateCell('2019-12-31') }),
    ]);

    const parsed = parseEmployeeSheet(sheets[0]!);

    const warning = parsed.rows[0]!.issues.find((issue) => issue.code === 'EXIT_BEFORE_JOIN');
    expect(warning).toBeDefined();
    expect(warning!.severity).toBe('warning');
  });

  it('reports a gender it does not understand and leaves it empty', async () => {
    const sheets = await readRegister([person('E001', { 8: 'Not Sure' })]);

    const parsed = parseEmployeeSheet(sheets[0]!);

    expect(parsed.rows[0]!.gender).toBeNull();
    const failure = parsed.rows[0]!.issues.find((issue) => issue.field === 'gender');
    expect(failure!.severity).toBe('error');
  });

  it('reads every spelling of a gender', async () => {
    const sheets = await readRegister([
      person('E001', { 8: 'm' }),
      person('E002', { 8: 'Female' }),
      person('E003', { 8: 'o' }),
    ]);

    const parsed = parseEmployeeSheet(sheets[0]!);

    expect(parsed.rows.map((row) => row.gender)).toEqual(['MALE', 'FEMALE', 'OTHER']);
  });

  it('skips a row that repeats the header', async () => {
    const sheets = await readRegister([person('E001'), REGISTER_HEADER, person('E002')]);

    const parsed = parseEmployeeSheet(sheets[0]!);

    expect(parsed.rows).toHaveLength(2);
    expect(parsed.rows.map((row) => row.row)).toEqual([2, 4]);

    const repeated = parsed.issues.filter((issue) => issue.code === 'REPEATED_HEADER_ROW');
    expect(repeated).toHaveLength(1);
    expect(repeated[0]!.row).toBe(3);
  });
});

describe('onboarding register: the same identifier twice', () => {
  it('reports a UAN that is on two rows with different names, and keeps both', async () => {
    const sheets = await readRegister([
      person('E001', { 3: 'Test Person One', 9: '100000000000' }),
      person('E002', { 3: 'Test Person Two', 9: '100000000000' }),
    ]);

    const workbook = parseOnboardingWorkbook(sheets);
    const sheet = workbook.sheets[0]!;

    expect(sheet.rows).toHaveLength(2);

    const duplicates = workbook.issues.filter((issue) => issue.code === 'DUPLICATE_UAN');
    expect(duplicates).toHaveLength(2);
    expect(duplicates.map((issue) => issue.row)).toEqual([2, 3]);
    expect(duplicates.every((issue) => issue.severity === 'warning')).toBe(true);

    // Both rows carry the warning.
    for (const row of sheet.rows) {
      expect(row.issues.some((issue) => issue.code === 'DUPLICATE_UAN')).toBe(true);
    }

    // The message carries neither the identifier nor the names.
    for (const issue of duplicates) {
      expect(issue.message).not.toContain('100000000000');
      expect(issue.message).not.toContain('Test Person One');
      expect(issue.message).not.toContain('Test Person Two');
    }
  });

  it('reports a PF account number that is on two rows with different names', async () => {
    const sheets = await readRegister([
      person('E001', { 3: 'Test Person One', 2: 'TESTPF9999' }),
      person('E002', { 3: 'Test Person Two', 2: 'TESTPF9999' }),
    ]);

    const workbook = parseOnboardingWorkbook(sheets);
    const duplicates = workbook.issues.filter((issue) => issue.code === 'DUPLICATE_PF_ACCOUNT');

    expect(duplicates).toHaveLength(2);
    expect(duplicates[0]!.message).not.toContain('TESTPF9999');
  });

  it('reports an ESIC number that is on two rows with different names', async () => {
    const sheets = await readRegister([
      person('E001', { 3: 'Test Person One', 17: '1234567890' }),
      person('E002', { 3: 'Test Person Two', 17: '1234567890' }),
    ]);

    const workbook = parseOnboardingWorkbook(sheets);
    const duplicates = workbook.issues.filter((issue) => issue.code === 'DUPLICATE_ESIC');

    expect(duplicates).toHaveLength(2);
    expect(duplicates[0]!.message).not.toContain('1234567890');
  });

  it('says nothing about an identifier that is on two rows with the same name', async () => {
    const sheets = await readRegister([
      person('E001', { 3: 'Test Person', 9: '100000000000' }),
      person('E002', { 3: 'Test Person', 9: '100000000000' }),
    ]);

    const workbook = parseOnboardingWorkbook(sheets);

    expect(workbook.issues.filter((issue) => issue.code === 'DUPLICATE_UAN')).toHaveLength(0);
  });
});

describe('onboarding register: no message ever carries a value', () => {
  it('keeps every cell of the file out of every message', async () => {
    const sheets = await readRegister([
      person('E001', { 16: '9999999999', 17: 'No ESIC' }),
      person('E002', { 12: '12345678001', 5: '03/04/1990' }),
    ]);

    const workbook = parseOnboardingWorkbook(sheets);

    const values = sheets[0]!.rows
      .slice(1)
      .flatMap((row) => row.map((cell) => cell.text))
      .filter((text) => text.length >= 4);

    expect(values.length).toBeGreaterThan(10);

    for (const issue of workbook.issues) {
      for (const value of values) {
        expect(issue.message).not.toContain(value);
      }
    }
  });
});

