import { describe, expect, it } from 'vitest';
import writeXlsxFile, { type CellObject, type Row } from 'write-excel-file/node';

/** A sheet to write. write-excel-file calls the rows of a sheet "data". */
interface WorkbookSheetSpec {
  sheet: string;
  data: Row[];
}
import { parseEmployeeSheet, parseOnboardingWorkbook } from '../src/onboarding/parse.js';
import { headerFingerprint } from '../src/workbook.js';
import { readWorkbook } from '../src/workbook.js';

/** A date cell, the way a person fills one in. */
function dateCell(iso: string): CellObject {
  return { value: new Date(`${iso}T00:00:00Z`), type: Date, format: 'yyyy-mm-dd' };
}

const REGISTER_HEADER: Row = [
  'S.N',
  'Name of Employee',
  'DOB',
  'DOJ',
  'Gender',
  'UAN No',
];

const ATTENDANCE_HEADER: Row = [
  'S.N',
  'Emp Code',
  'Name',
  '01-Jan-2024',
  '02-Jan-2024',
  '03-Jan-2024',
  '04-Jan-2024',
  '05-Jan-2024',
  '06-Jan-2024',
  '07-Jan-2024',
];

describe('onboarding workbook: every sheet is classified', () => {
  it('reads the employee sheet and leaves the other two alone', async () => {
    const sheets: WorkbookSheetSpec[] = [
      {
        sheet: 'Register',
        data: [
          REGISTER_HEADER,
          ['E001', 'Test Person', dateCell('1990-05-04'), dateCell('2020-01-01'), 'Male', '100000000000'],
        ],
      },
      { sheet: 'January', data: [ATTENDANCE_HEADER, ['E001', 'E001', 'Test Person']] },
      { sheet: 'Notes', data: [['Alpha', 'Beta', 'Gamma']] },
    ];
    const buffer = await writeXlsxFile(sheets).toBuffer();
    const workbook = await readWorkbook(buffer);

    const parsed = parseOnboardingWorkbook(workbook);

    expect(parsed.sheets.map((sheet) => sheet.kind)).toEqual(['EMPLOYEE', 'ATTENDANCE', 'OTHER']);
    expect(parsed.sheets[0]!.rows).toHaveLength(1);
    expect(parsed.sheets[0]!.rows[0]!.fullName).toBe('Test Person');
    expect(parsed.sheets[1]!.rows).toHaveLength(0);
    expect(parsed.sheets[2]!.rows).toHaveLength(0);

    const attendance = parsed.sheets[1]!.issues.filter(
      (issue) => issue.code === 'SHEET_SKIPPED_ATTENDANCE',
    );
    expect(attendance).toHaveLength(1);

    const unknown = parsed.sheets[2]!.issues.filter((issue) => issue.code === 'SHEET_NOT_RECOGNISED');
    expect(unknown).toHaveLength(1);
  });

  it('never reads an attendance sheet as a list of employees', async () => {
    const sheets: WorkbookSheetSpec[] = [
      { sheet: 'January', data: [ATTENDANCE_HEADER, ['E001', 'E001', 'Test Person']] },
    ];
    const buffer = await writeXlsxFile(sheets).toBuffer();
    const workbook = await readWorkbook(buffer);

    const parsed = parseEmployeeSheet(workbook[0]!);

    expect(parsed.kind).toBe('ATTENDANCE');
    expect(parsed.rows).toHaveLength(0);
    expect(parsed.columns).toHaveLength(0);
  });

  it('never reads a sheet it understands nothing about', async () => {
    const sheets: WorkbookSheetSpec[] = [{ sheet: 'Notes', data: [['Alpha', 'Beta', 'Gamma']] }];
    const buffer = await writeXlsxFile(sheets).toBuffer();
    const workbook = await readWorkbook(buffer);

    const parsed = parseEmployeeSheet(workbook[0]!);

    expect(parsed.kind).toBe('OTHER');
    expect(parsed.headerRow).toBeNull();
    expect(parsed.headerFingerprint).toBeNull();
    expect(parsed.rows).toHaveLength(0);
  });

  it('remembers the shape of the header it read', async () => {
    const sheets: WorkbookSheetSpec[] = [
      {
        sheet: 'Register',
        data: [
          REGISTER_HEADER,
          ['E001', 'Test Person', dateCell('1990-05-04'), dateCell('2020-01-01'), 'Male', '100000000000'],
        ],
      },
    ];
    const buffer = await writeXlsxFile(sheets).toBuffer();
    const workbook = await readWorkbook(buffer);

    const parsed = parseEmployeeSheet(workbook[0]!);

    expect(parsed.headerFingerprint).toBe(headerFingerprint(REGISTER_HEADER));
    expect(parsed.headerFingerprint).toMatch(/^[0-9a-f]{16}$/);
  });

  it('gives the same answer for the same file, every time', async () => {
    const sheets: WorkbookSheetSpec[] = [
      {
        sheet: 'Register',
        data: [
          REGISTER_HEADER,
          ['E001', 'Test Person', dateCell('1990-05-04'), dateCell('2020-01-01'), 'Male', '100000000000'],
        ],
      },
    ];
    const buffer = await writeXlsxFile(sheets).toBuffer();
    const workbook = await readWorkbook(buffer);

    const first = parseOnboardingWorkbook(workbook);
    const second = parseOnboardingWorkbook(workbook);

    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });
});

