/**
 * The client's wide attendance format, read.
 *
 * The client sends a MATRIX: one row per employee, a column per day, the
 * status of the day in the cell. The sheet is called whatever the month was
 * called, so it is found BY ITS SHAPE.
 *
 * These tests use a SYNTHETIC sheet in the client's shape - the same header
 * names, the same date columns, the same letters, the same trailing totals.
 * No employee of the client's is in here: the codes are made up.
 */
import { describe, expect, it } from 'vitest';
import {
  MIN_WIDE_DAY_COLUMNS,
  WIDE_DAY_STATUS,
  detectWideAttendanceSheet,
  parseWideDayDate,
  readWideAttendance,
  readWideDayCell,
  summaryCode,
  type WideSheet,
} from '../../src/attendance/wide-attendance.js';

/** The client's day letters, in the order the sheets list them. */
const LETTERS = ['P', 'A', 'O', 'H', 'HD', 'V', 'L'];

/** One employee of a synthetic sheet. */
interface SyntheticEmployee {
  name: string;
  code: string;
  days: string[];
  /** What the sheet's own totals say about this row. */
  totals?: unknown[];
}

/**
 * A sheet in the client's shape.
 *
 * The header carries the identity columns, then a column per day, then the
 * sheet's own totals - exactly as the client's sheets do.
 */
function wideSheet(options: {
  name?: string;
  dates?: string[];
  summaries?: string[];
  employees: SyntheticEmployee[];
}): WideSheet {
  const dates = options.dates ?? ['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04'];
  const summaries = options.summaries ?? ['Total P', 'Total A', 'Total O', 'Total H'];
  const header = ['Name', 'Emp Code', ...dates, ...summaries];
  const rows = options.employees.map((employee) => [
    employee.name,
    employee.code,
    ...employee.days,
    ...(employee.totals ?? []),
  ]);
  return { name: options.name ?? 'Attendence', rows: [header, ...rows] };
}

describe('the client day codes', () => {
  it('maps every letter onto the engine vocabulary', () => {
    // The engine's own DayStatus - no status is invented here.
    expect(WIDE_DAY_STATUS['P']).toBe('PRESENT');
    expect(WIDE_DAY_STATUS['A']).toBe('ABSENT');
    expect(WIDE_DAY_STATUS['O']).toBe('WEEKLY_OFF');
    expect(WIDE_DAY_STATUS['H']).toBe('HOLIDAY');
    expect(WIDE_DAY_STATUS['HD']).toBe('HALF_DAY');
    // The client's "leave" is the leave availed from the leave balance: their
    // own payroll sheet counts it as paid days.
    expect(WIDE_DAY_STATUS['L']).toBe('PAID_LEAVE');
    // The client's "vacant" day is the one their paid days EXCLUDE.
    expect(WIDE_DAY_STATUS['V']).toBe('LOP_LEAVE');
  });

  it('reads a letter whatever its case, its spaces and its brackets', () => {
    expect(readWideDayCell('P')).toEqual({ kind: 'code', code: 'P', status: 'PRESENT' });
    expect(readWideDayCell(' p ')).toEqual({ kind: 'code', code: 'P', status: 'PRESENT' });
    expect(readWideDayCell('hd')).toEqual({ kind: 'code', code: 'HD', status: 'HALF_DAY' });
    expect(readWideDayCell('(L)')).toEqual({ kind: 'code', code: 'L', status: 'PAID_LEAVE' });
    expect(readWideDayCell('(O)')).toEqual({ kind: 'code', code: 'O', status: 'WEEKLY_OFF' });
  });

  it('NEVER reads an unknown letter as present', () => {
    const reading = readWideDayCell('X');
    expect(reading.kind).toBe('unreadable');
    expect(reading.kind === 'unreadable' && reading.text).toBe('X');
    // A number is not a day status either.
    expect(readWideDayCell(1).kind).toBe('unreadable');
    // An empty cell is empty, not unreadable.
    expect(readWideDayCell('').kind).toBe('empty');
    expect(readWideDayCell(null).kind).toBe('empty');
  });
});

describe('the day columns', () => {
  it('reads the dates the client writes', () => {
    expect(parseWideDayDate('2026-11-01')).toBe('2026-11-01');
    expect(parseWideDayDate(new Date(Date.UTC(2026, 10, 1)))).toBe('2026-11-01');
    // A day that cannot be a day is month-first: the thirteenth of November.
    expect(parseWideDayDate('11/13/2026')).toBe('2026-11-13');
    // The client's own files write day-first.
    expect(parseWideDayDate('19-11-2026')).toBe('2026-11-19');
    expect(parseWideDayDate('01.12.2025')).toBe('2025-12-01');
  });

  it('does not read a spreadsheet zero date as a day', () => {
    expect(parseWideDayDate(new Date(Date.UTC(1899, 11, 31)))).toBeNull();
    expect(parseWideDayDate('1899-12-31')).toBeNull();
    expect(parseWideDayDate('not a date')).toBeNull();
    expect(parseWideDayDate('2026-02-30')).toBeNull();
  });
});

describe('the summary columns', () => {
  it('knows what each total counts', () => {
    expect(summaryCode('Total P')).toBe('P');
    expect(summaryCode('Total A')).toBe('A');
    expect(summaryCode('Total O')).toBe('O');
    expect(summaryCode('Total V')).toBe('V');
    expect(summaryCode('Total HD')).toBe('HD');
    expect(summaryCode('Total H')).toBe('H');
    expect(summaryCode('Total Absent')).toBe('A');
    expect(summaryCode('Present (P)')).toBe('P');
    expect(summaryCode('Leave (L)')).toBe('L');
    expect(summaryCode('Week Off (O)')).toBe('O');
    expect(summaryCode('H(Holiday)')).toBe('H');
  });

  it('does not mistake another column for a total', () => {
    expect(summaryCode('Actual P')).toBeNull();
    expect(summaryCode('Remarks')).toBeNull();
    expect(summaryCode('Final attendance from client')).toBeNull();
    expect(summaryCode('')).toBeNull();
  });
});

describe('finding the attendance sheet', () => {
  it('finds it whatever it is called', () => {
    for (const name of ['Attendence', 'Attendance', 'Sheet1', 'Sheet2', 'November 2026']) {
      const layout = detectWideAttendanceSheet([
        wideSheet({
          name,
          employees: [{ name: 'Person One', code: 'WIDE-001', days: ['P', 'A', 'O', 'H'] }],
        }),
      ]);
      expect(layout, name).not.toBeNull();
      expect(layout!.sheet.name).toBe(name);
      expect(layout!.dayColumns).toHaveLength(4);
      expect(layout!.codeColumnIndex).toBe(1);
    }
  });

  it('finds the attendance sheet among the other sheets of the workbook', () => {
    const cover: WideSheet = { name: 'Cover', rows: [['Some notes'], ['about the month']] };
    const pivot: WideSheet = {
      name: 'Pivot Table 2',
      rows: [['Emp Code', 'Jan', 'Feb'], ['WIDE-001', 10, 20]],
    };
    const layout = detectWideAttendanceSheet([
      cover,
      pivot,
      wideSheet({
        name: 'Sheet2',
        employees: [{ name: 'Person One', code: 'WIDE-001', days: ['P', 'A', 'O', 'H'] }],
      }),
    ]);
    expect(layout).not.toBeNull();
    expect(layout!.sheet.name).toBe('Sheet2');
  });

  it('does not mistake a salary sheet for an attendance sheet', () => {
    // A code column and a column per month, but the cells are amounts.
    const payroll: WideSheet = {
      name: 'Payroll',
      rows: [
        ['Emp Code', '2026-01-01', '2026-02-01', '2026-03-01'],
        ['WIDE-001', 1000, 2000, 3000],
      ],
    };
    expect(detectWideAttendanceSheet([payroll])).toBeNull();
  });

  it('does not mistake a sheet with no employee column for an attendance sheet', () => {
    const noCode: WideSheet = {
      name: 'Days',
      rows: [
        ['2026-11-01', '2026-11-02', '2026-11-03'],
        ['P', 'P', 'A'],
      ],
    };
    expect(detectWideAttendanceSheet([noCode])).toBeNull();
  });

  it('needs more than a couple of day columns', () => {
    const thin: WideSheet = {
      name: 'Thin',
      rows: [
        ['Emp Code', '2026-11-01', '2026-11-02'],
        ['WIDE-001', 'P', 'A'],
      ],
    };
    expect(detectWideAttendanceSheet([thin])).toBeNull();
    expect(MIN_WIDE_DAY_COLUMNS).toBeGreaterThan(2);
  });

  it('reads a sheet whose dates are in the row below the header', () => {
    // The client's own sheet: a label row, then a row of dates, then the days.
    const sheet: WideSheet = {
      name: 'Attendance',
      rows: [
        ['Name', 'Emp Code', 'Oct Attendance', '', '', '', 'Present', 'Week Off'],
        ['', '', '2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04', '(P)', '(O)'],
        ['Person One', 'WIDE-001', 'P', 'P', 'O', 'P', 3, 1],
      ],
    };
    const layout = detectWideAttendanceSheet([sheet]);
    expect(layout).not.toBeNull();
    expect(layout!.labelRowIndex).toBe(1);
    expect(layout!.dataStartRowIndex).toBe(2);
    expect(layout!.dayColumns.map((column) => column.date)).toEqual([
      '2026-11-01',
      '2026-11-02',
      '2026-11-03',
      '2026-11-04',
    ]);
    // The employee is on row 3 of the sheet, as a spreadsheet counts.
    const read = readWideAttendance(layout!);
    expect(read.rows).toHaveLength(1);
    expect(read.rows[0]!.row).toBe(3);
    expect(read.rows[0]!.code).toBe('WIDE-001');
    expect(read.rows[0]!.days).toHaveLength(4);
  });
});

describe('reading the days', () => {
  it('reads what the cells say', () => {
    const layout = detectWideAttendanceSheet([
      wideSheet({
        employees: [
          { name: 'Person One', code: 'WIDE-001', days: ['P', 'A', 'O', 'H'], totals: [1, 1, 1, 1] },
          { name: 'Person Two', code: 'WIDE-002', days: ['P', 'P', 'V', 'HD'], totals: [2, 0, 0, 0] },
        ],
      }),
    ])!;
    const read = readWideAttendance(layout);

    expect(read.rows).toHaveLength(2);
    expect(read.rows[0]!.days.map((day) => day.status)).toEqual([
      'PRESENT',
      'ABSENT',
      'WEEKLY_OFF',
      'HOLIDAY',
    ]);
    expect(read.rows[1]!.days.map((day) => day.status)).toEqual([
      'PRESENT',
      'PRESENT',
      'LOP_LEAVE',
      'HALF_DAY',
    ]);
    expect(read.errors).toHaveLength(0);
  });

  it('reports a total that disagrees with the cells it counts', () => {
    const layout = detectWideAttendanceSheet([
      wideSheet({
        employees: [
          // The sheet says one present and one absent; the cells say one
          // present and three absent.
          { name: 'Person One', code: 'WIDE-001', days: ['P', 'A', 'A', 'A'], totals: [1, 1, 0, 0] },
        ],
      }),
    ])!;
    const read = readWideAttendance(layout);

    expect(read.summaryMismatches).toBe(1);
    expect(read.errors).toHaveLength(1);
    expect(read.errors[0]!.row).toBe(2);
    expect(read.errors[0]!.message).toContain('Total A');
    expect(read.errors[0]!.message).toContain('says 1');
    expect(read.errors[0]!.message).toContain('count 3');
    // The day cells are still imported: the totals are a check, not an input.
    expect(read.rows[0]!.days).toHaveLength(4);
  });

  it('reports an unreadable cell and never reads it as present', () => {
    const layout = detectWideAttendanceSheet([
      wideSheet({
        employees: [
          { name: 'Person One', code: 'WIDE-001', days: ['P', 'X', 'P', 'P'], totals: [3, 0, 0, 0] },
        ],
      }),
    ])!;
    const read = readWideAttendance(layout);

    expect(read.unreadableCells).toBe(1);
    expect(read.errors.some((error) => error.message.includes('unreadable status "X"'))).toBe(true);
    expect(read.errors[0]!.row).toBe(2);
    expect(read.errors[0]!.message).toContain('2026-11-02');
    // The three readable days are still there - and the unreadable one is not.
    expect(read.rows[0]!.days.map((day) => day.date)).toEqual([
      '2026-11-01',
      '2026-11-03',
      '2026-11-04',
    ]);
  });

  it('reports a row with no employee code and imports nothing of it', () => {
    const layout = detectWideAttendanceSheet([
      wideSheet({
        employees: [
          { name: 'Person One', code: 'WIDE-001', days: ['P', 'P', 'P', 'P'] },
          { name: 'No Code', code: '', days: ['P', 'P', 'P', 'P'] },
        ],
      }),
    ])!;
    const read = readWideAttendance(layout);

    expect(read.rows).toHaveLength(1);
    expect(read.errors.some((error) => error.message.includes('missing employee code'))).toBe(true);
  });

  it('passes over a row that carries no day at all', () => {
    const layout = detectWideAttendanceSheet([
      wideSheet({
        employees: [{ name: 'Person One', code: 'WIDE-001', days: ['P', 'P', 'P', 'P'] }],
      }),
    ])!;
    const sheet = layout.sheet;
    const read = readWideAttendance({
      ...layout,
      sheet: { name: sheet.name, rows: [...sheet.rows, ['', '', '', '', '', '', '', '', '']] },
    });

    expect(read.rows).toHaveLength(1);
    expect(read.errors).toHaveLength(0);
  });

  it('reads every letter the client writes', () => {
    const layout = detectWideAttendanceSheet([
      wideSheet({
        dates: ['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06', '2026-11-07'],
        summaries: [],
        employees: [{ name: 'Person One', code: 'WIDE-001', days: LETTERS }],
      }),
    ])!;
    const read = readWideAttendance(layout);
    expect(read.rows[0]!.days.map((day) => day.status)).toEqual([
      'PRESENT',
      'ABSENT',
      'WEEKLY_OFF',
      'HOLIDAY',
      'HALF_DAY',
      'LOP_LEAVE',
      'PAID_LEAVE',
    ]);
    expect(read.unreadableCells).toBe(0);
  });
});
