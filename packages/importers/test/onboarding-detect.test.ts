import { describe, expect, it } from 'vitest';

/** A sheet to write. write-excel-file calls the rows of a sheet "data". */
interface WorkbookSheetSpec {
  sheet: string;
  data: Row[];
}
import writeXlsxFile, { type CellObject, type Row } from 'write-excel-file/node';
import { classifySheet } from '../src/onboarding/detect.js';
import { readWorkbook } from '../src/workbook.js';

/** A date cell, the way a person fills one in. */
function dateCell(iso: string): CellObject {
  return { value: new Date(`${iso}T00:00:00Z`), type: Date, format: 'yyyy-mm-dd' };
}

/** Write a workbook and read it back, exactly as an upload would. */
async function roundTrip(sheets: WorkbookSheetSpec[]): Promise<Awaited<ReturnType<typeof readWorkbook>>> {
  const buffer = await writeXlsxFile(sheets).toBuffer();
  return readWorkbook(buffer);
}

describe('onboarding detect: what a sheet is', () => {
  it('calls a sheet of days an attendance sheet', async () => {
    const header: Row = [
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
    const sheets = await roundTrip([{ sheet: 'January', data: [header] }]);

    const classified = classifySheet(sheets[0]!);
    expect(classified.kind).toBe('ATTENDANCE');
    expect(classified.reason).toMatch(/attendance/i);
  });

  it('calls a sheet of working days an attendance sheet', async () => {
    const header: Row = [
      'S.N',
      'Emp Code',
      'Name',
      'Worked Days',
      'Weekend',
      'Holidays',
      'Paid Off',
      'Leaves',
      'Payable Days',
    ];
    const sheets = await roundTrip([{ sheet: 'Summary', data: [header] }]);

    expect(classifySheet(sheets[0]!).kind).toBe('ATTENDANCE');
  });

  it('calls the register an employee sheet', async () => {
    const header: Row = [
      'S.N',
      'PF Account No',
      'Name of Employee',
      'Father Name',
      'DOB',
      'DOJ',
      'Gender',
      'UAN No',
    ];
    const sheets = await roundTrip([{ sheet: 'Register', data: [header] }]);

    const classified = classifySheet(sheets[0]!);
    expect(classified.kind).toBe('EMPLOYEE');
    expect(classified.headerRow).toBe(1);
  });

  it('finds the header under a title row', async () => {
    const title: Row = ['EPF Code :', 'Name of Establishment'];
    const header: Row = ['S.N', 'Name of Employee', 'DOB', 'Gender', 'UAN No'];
    const sheets = await roundTrip([{ sheet: 'Register', data: [title, header] }]);

    const classified = classifySheet(sheets[0]!);
    expect(classified.kind).toBe('EMPLOYEE');
    expect(classified.headerRow).toBe(2);
  });

  it('calls the apprentice shape an apprentice sheet', async () => {
    const header: Row = ['S.N', 'Contract No', 'Name of Employee', 'Student ID', 'Stipend', 'DOB'];
    const sheets = await roundTrip([{ sheet: 'NAPS', data: [header] }]);

    expect(classifySheet(sheets[0]!).kind).toBe('APPRENTICE');
  });

  it('calls an apprentice sheet an apprentice sheet on the contract alone', async () => {
    const header: Row = ['Contract Id', 'Name of Employee', 'Stipend', 'DOB', 'Gender'];
    const sheets = await roundTrip([{ sheet: 'NATS', data: [header] }]);

    expect(classifySheet(sheets[0]!).kind).toBe('APPRENTICE');
  });

  it('calls a sheet it understands nothing about OTHER', async () => {
    const sheets = await roundTrip([
      { sheet: 'Notes', data: [['Alpha', 'Beta', 'Gamma'], ['Delta', 'Epsilon', 'Zeta']] },
    ]);

    const classified = classifySheet(sheets[0]!);
    expect(classified.kind).toBe('OTHER');
    expect(classified.headerRow).toBeNull();
  });

  it('calls an empty sheet OTHER', async () => {
    const sheets = await roundTrip([{ sheet: 'Empty', data: [[]] }]);

    expect(classifySheet(sheets[0]!).kind).toBe('OTHER');
  });

  it('never lets a credential column stand in for a known one', async () => {
    // "Pass" is a secret, not a column; the sheet still has enough known
    // columns to be an employee sheet.
    const header: Row = ['S.N', 'Name of Employee', 'Pass', 'DOB', 'Gender'];
    const sheets = await roundTrip([{ sheet: 'NATS', data: [header] }]);

    const classified = classifySheet(sheets[0]!);
    expect(classified.kind).toBe('EMPLOYEE');
    expect(classified.headerRow).toBe(1);
  });

  it('reads a date heading written as a date cell', async () => {
    const header: Row = ['S.N', 'Name of Employee', dateCell('2024-01-01'), 'Gender', 'UAN No'];
    const sheets = await roundTrip([{ sheet: 'Register', data: [header] }]);

    expect(classifySheet(sheets[0]!).kind).toBe('EMPLOYEE');
  });
});

