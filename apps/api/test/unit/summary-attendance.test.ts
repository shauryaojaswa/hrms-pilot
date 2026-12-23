/**
 * The client's summary attendance format, read.
 *
 * The owner's workbook carries a SUMMARY sheet beside the wide matrix: one
 * row per employee, a column per count of the month (worked days, weekend,
 * holidays, paid off, leaves, the leave adjustment and the payable days).
 *
 * These tests use SYNTHETIC sheets - the owner's header spellings and made-up
 * employee codes. No employee of the client is in here.
 */
import { describe, expect, it } from 'vitest';
import { classifyCell, type WorkbookCell, type WorkbookSheet } from '@hrms/importers';
import {
  explicitMonthOf,
  looksLikeSummaryAttendance,
  parseSummaryAttendance,
} from '../../src/attendance/summary-attendance.js';

/** One cell, exactly as `readWorkbook` would carry it. */
const cell = (value: unknown): WorkbookCell => classifyCell(value);

/** A sheet of plain values, classified like a workbook's cells. */
function sheet(name: string, rows: unknown[][]): WorkbookSheet {
  return { name, rows: rows.map((row) => row.map((value) => cell(value))) };
}

/** The header the owner's summary sheets carry. */
const HEADER = [
  'Emp Code',
  'Employee Name',
  'Worked Days',
  'Weekend',
  'Holidays',
  'Paid Off',
  'Leaves',
  'Payable Days',
  'M_Days',
];

/** A header row per day of the month, as a wide matrix writes it. */
function wideDates(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `2026-12-${String(index + 1).padStart(2, '0')}`);
}

describe('finding a summary sheet', () => {
  it('recognises a clean summary sheet under a title row, by its shape', () => {
    const clean = sheet('Whatever the owner called it', [
      ['December 2026 - Attendance Summary'],
      [],
      HEADER,
      ['E-001', 'Person One', 22, 4, 1, 0, 1, 28, 31],
      ['E-002', 'Person Two', 20.5, 4, 1, 0.5, 0, 26, 31],
    ]);

    expect(looksLikeSummaryAttendance(clean)).toEqual({
      isSummary: true,
      headerRow: 3,
      reason: 'SUMMARY',
    });

    const result = parseSummaryAttendance(clean);
    expect(result.kind).toBe('SUMMARY');
    expect(result.headerRow).toBe(3);
    expect(result.periodMonth).toBe('2026-12');
    expect(result.rows).toHaveLength(2);
    // The blank row and the title row are passed over in silence.
    expect(result.issues).toHaveLength(0);

    const first = result.rows[0]!;
    expect(first.row).toBe(4);
    expect(first.employeeCode).toBe('E-001');
    expect(first.employeeName).toBe('Person One');
    expect(first.usableAsInput).toBe(true);
    // The stated payable days are preserved exactly as the sheet states them.
    expect(first.payableDays).toBe(28);
    expect(first.computedPayableDays).toBe(28);
    expect(first.issues).toHaveLength(0);

    // A half day is a normal day count, not a fraction to warn about.
    const second = result.rows[1]!;
    expect(second.workedDays).toBe(20.5);
    expect(second.paidOff).toBe(0.5);
    expect(second.usableAsInput).toBe(true);
    expect(second.issues).toHaveLength(0);

    expect(result.coverage.rows).toBe(2);
    expect(result.coverage.usableRows).toBe(2);
    expect(result.coverage.payableStatements).toBe(2);
  });

  it('reads the owner spellings of the summary columns', () => {
    const result = parseSummaryAttendance(
      sheet('Summary', [
        ['Code', 'Name', 'Worked Days', 'Weekly Off', 'H', 'WO', 'Paid Leave', 'Payable Days'],
        ['E-080', 'Person Eighty', 22, 4, 1, 0, 1, 28],
      ]),
    );

    const row = result.rows[0]!;
    expect(row.employeeCode).toBe('E-080');
    expect(row.employeeName).toBe('Person Eighty');
    expect(row.weekend).toBe(4);
    expect(row.holidays).toBe(1);
    expect(row.paidOff).toBe(0);
    expect(row.leaves).toBe(1);
    expect(row.payableDays).toBe(28);
  });

  it('refuses a wide date matrix, even when its totals carry summary words', () => {
    const wide = sheet('Attendence', [
      [
        'Emp Code',
        'Employee Name',
        'Weekend',
        'Holidays',
        'Paid Off',
        'Leaves',
        ...wideDates(7),
      ],
      ['W-001', 'Person One', 'P', 'P', 'P', 'P', 'P', 'P', 'P'],
    ]);

    expect(looksLikeSummaryAttendance(wide)).toEqual({
      isSummary: false,
      headerRow: null,
      reason: 'WIDE_DATE_MATRIX',
    });

    const parsed = parseSummaryAttendance(wide);
    expect(parsed.kind).toBe('NOT_SUMMARY');
    expect(parsed.headerRow).toBeNull();
    expect(parsed.rows).toHaveLength(0);
  });

  it('refuses a wide matrix whose dates are in the row below the labels', () => {
    const wide = sheet('Attendence', [
      ['Emp Code', 'Employee Name', 'Weekend', 'Holidays', 'Paid Off', 'Leaves', 'Day 1', 'Day 2', 'Day 3', 'Day 4', 'Day 5', 'Day 6', 'Day 7'],
      ['', '', '', '', '', '', ...wideDates(7)],
      ['W-001', 'Person One', 1, 1, 0, 0, 'P', 'P', 'P', 'P', 'P', 'P', 'P'],
    ]);

    expect(looksLikeSummaryAttendance(wide).reason).toBe('WIDE_DATE_MATRIX');
    expect(parseSummaryAttendance(wide).kind).toBe('NOT_SUMMARY');
  });

  it('is not a summary when nothing in the first rows looks like one', () => {
    const notes = sheet('Cover', [['Some notes'], ['about the month']]);
    expect(looksLikeSummaryAttendance(notes)).toEqual({
      isSummary: false,
      headerRow: null,
      reason: 'NO_SUMMARY_HEADER',
    });
  });
});

describe('the payable days are a check, never an input', () => {
  it('reports a disagreement by row, and keeps BOTH numbers', () => {
    const result = parseSummaryAttendance(
      sheet('Summary', [
        HEADER,
        // 20 + 4 + 1 + 0 + 1 = 26, but the sheet states 24.
        ['E-003', 'Person Three', 20, 4, 1, 0, 1, 24, 31],
      ]),
    );

    const row = result.rows[0]!;
    const mismatch = row.issues.find((issue) => issue.code === 'PAYABLE_DAYS_MISMATCH');
    expect(mismatch).toBeDefined();
    expect(mismatch!.severity).toBe('error');
    expect(mismatch!.field).toBe('payableDays');
    expect(row.usableAsInput).toBe(false);

    // Neither value was overwritten with the other.
    expect(row.payableDays).toBe(24);
    expect(row.computedPayableDays).toBe(26);
    expect(row.workedDays).toBe(20);
    expect(row.weekend).toBe(4);
    expect(row.holidays).toBe(1);
    expect(row.paidOff).toBe(0);
    expect(row.leaves).toBe(1);

    expect(result.coverage.payableMismatches).toBe(1);
  });

  it('reports payable days larger than the month, and than the expected period', () => {
    const result = parseSummaryAttendance(
      sheet('Summary', [
        HEADER,
        // 26 + 4 + 1 + 0 + 1 = 32, agreeing with the stated payable days.
        ['E-070', 'Person Seventy', 26, 4, 1, 0, 1, 32, 31],
      ]),
      { expectedDaysInPeriod: 30 },
    );

    const row = result.rows[0]!;
    expect(row.issues.filter((issue) => issue.code === 'PAYABLE_EXCEEDS_MONTH_DAYS')).toHaveLength(2);
    // A warning does not make the row unusable.
    expect(row.usableAsInput).toBe(true);
  });
});

describe('counts are read, never invented', () => {
  it('rejects N/A as a count instead of reading it as 0', () => {
    const result = parseSummaryAttendance(
      sheet('Summary', [HEADER, ['E-004', 'Person Four', 'N/A', 4, 1, 0, 1, 26, 31]]),
    );

    const row = result.rows[0]!;
    expect(row.workedDays).toBeNull();
    expect(row.workedDays).not.toBe(0);
    expect(
      row.issues.some(
        (issue) =>
          issue.code === 'COUNT_NOT_NUMERIC' &&
          issue.field === 'workedDays' &&
          issue.severity === 'error',
      ),
    ).toBe(true);
    expect(row.usableAsInput).toBe(false);
    // The stated payable days stay visible beside the unreadable count.
    expect(row.payableDays).toBe(26);
  });

  it('rejects a dash as a count instead of reading it as 0', () => {
    const result = parseSummaryAttendance(
      sheet('Summary', [HEADER, ['E-005', 'Person Five', 20, '-', 1, 0, 1, 22, 31]]),
    );

    const row = result.rows[0]!;
    expect(row.weekend).toBeNull();
    expect(
      row.issues.some((issue) => issue.code === 'COUNT_NOT_NUMERIC' && issue.field === 'weekend'),
    ).toBe(true);
    expect(row.usableAsInput).toBe(false);
  });

  it('accepts half days, refuses negative counts, allows a negative adjustment', () => {
    const result = parseSummaryAttendance(
      sheet('Summary', [
        [
          'Emp Code',
          'Employee Name',
          'Worked Days',
          'Weekend',
          'Holidays',
          'Paid Off',
          'Leaves',
          'LEAVE ADJUSTMENT FROM BALANCE',
          'Payable Days',
        ],
        ['E-010', 'Half Day', 20.5, 4, 1, 0.5, 0, 0, 26],
        ['E-011', 'Negative Worked', -2, 4, 1, 0, 0, 0, 3],
        ['E-012', 'Negative Adjustment', 22, 4, 1, 0, 0, -1, 26],
        ['E-013', 'Quarter Day', 20.25, 4, 1, 0, 0, 0, 25.25],
      ]),
    );

    const [half, negative, adjustment, quarter] = result.rows;

    expect(half!.workedDays).toBe(20.5);
    expect(half!.paidOff).toBe(0.5);
    expect(half!.issues).toHaveLength(0);
    expect(half!.usableAsInput).toBe(true);

    expect(
      negative!.issues.some(
        (issue) => issue.code === 'COUNT_NEGATIVE' && issue.field === 'workedDays',
      ),
    ).toBe(true);
    expect(negative!.usableAsInput).toBe(false);

    // The leave adjustment is signed: a negative one is allowed.
    expect(adjustment!.leaveAdjustment).toBe(-1);
    expect(adjustment!.issues.filter((issue) => issue.severity === 'error')).toHaveLength(0);
    expect(adjustment!.computedPayableDays).toBe(26);
    expect(adjustment!.payableDays).toBe(26);
    expect(adjustment!.usableAsInput).toBe(true);

    // A quarter day is not a whole or half day: reported, but not an error.
    expect(
      quarter!.issues.some(
        (issue) => issue.code === 'COUNT_FRACTION_UNUSUAL' && issue.severity === 'warning',
      ),
    ).toBe(true);
  });
});

describe('the P_Days header means two things', () => {
  it('reads a lone P_Days as payable days and reports that worked days is missing', () => {
    const result = parseSummaryAttendance(
      sheet('Summary', [
        ['Emp Code', 'Employee Name', 'P_Days', 'Weekend', 'Holidays', 'Paid Off', 'Leaves'],
        ['E-040', 'Person Forty', 26, 4, 1, 0, 0],
      ]),
    );

    const row = result.rows[0]!;
    expect(row.payableDays).toBe(26);
    expect(row.workedDays).toBeNull();
    expect(result.issues.some((issue) => issue.code === 'P_DAYS_AMBIGUOUS')).toBe(true);
    expect(result.issues.some((issue) => issue.code === 'WORKED_DAYS_MISSING')).toBe(true);
  });

  it('keeps Worked Days as worked days when both headers are there', () => {
    const result = parseSummaryAttendance(
      sheet('Summary', [
        ['Emp Code', 'Employee Name', 'Worked Days', 'P_Days', 'Weekend', 'Holidays'],
        ['E-041', 'Person Forty-One', 21, 26, 4, 1],
      ]),
    );

    const row = result.rows[0]!;
    expect(row.workedDays).toBe(21);
    expect(row.payableDays).toBe(26);
    expect(result.issues.some((issue) => issue.code === 'WORKED_DAYS_MISSING')).toBe(false);
  });

  it('ignores P_Days when Payable Days is already mapped', () => {
    const result = parseSummaryAttendance(
      sheet('Summary', [
        ['Emp Code', 'Employee Name', 'Payable Days', 'P_Days', 'Weekend', 'Holidays'],
        ['E-042', 'Person Forty-Two', 26, 26, 4, 1],
      ]),
    );

    expect(result.rows[0]!.payableDays).toBe(26);
    expect(result.issues.some((issue) => issue.code === 'P_DAYS_AMBIGUOUS')).toBe(true);
  });
});

describe('the rows that are not records', () => {
  it('skips a row with neither a code nor a name, and reports it', () => {
    const result = parseSummaryAttendance(
      sheet('Summary', [
        ['Emp Code', 'Employee Name', 'Worked Days', 'Weekend', 'Holidays', 'Paid Off', 'Leaves', 'Payable Days'],
        ['E-020', 'Person Twenty', 22, 4, 1, 0, 1, 28],
        [null, null, 10, 2, 0, 0, 0, 12],
      ]),
    );

    expect(result.rows).toHaveLength(1);
    expect(result.issues.some((issue) => issue.code === 'ROW_WITHOUT_PERSON' && issue.row === 3)).toBe(
      true,
    );
  });

  it('skips a header repeated inside the data, and reports it', () => {
    const result = parseSummaryAttendance(
      sheet('Summary', [
        ['Emp Code', 'Employee Name', 'Worked Days', 'Weekend', 'Holidays', 'Paid Off', 'Leaves', 'Payable Days'],
        ['E-050', 'Person Fifty', 22, 4, 1, 0, 1, 28],
        ['Emp Code', 'Employee Name', 'Worked Days', 'Weekend', 'Holidays', 'Paid Off', 'Leaves', 'Payable Days'],
        ['E-051', 'Person Fifty-One', 20, 4, 1, 0, 0, 25],
      ]),
    );

    expect(result.rows).toHaveLength(2);
    expect(
      result.issues.some((issue) => issue.code === 'HEADER_REPEATED_SKIPPED' && issue.row === 3),
    ).toBe(true);
  });
});

describe('columns that are not understood', () => {
  it('reports an unmapped column by name, and never leaks its cell values', () => {
    const secret = 'SECRET_MARKER_999';
    const result = parseSummaryAttendance(
      sheet('Summary', [
        [
          'Emp Code',
          'Employee Name',
          'Worked Days',
          'Weekend',
          'Holidays',
          'Paid Off',
          'Leaves',
          'Payable Days',
          '__MACOSX',
        ],
        ['E-030', 'Person Thirty', 22, 4, 1, 0, 1, 28, secret],
      ]),
    );

    const unmapped = result.issues.filter((issue) => issue.code === 'UNMAPPED_COLUMN_WITH_DATA');
    expect(unmapped).toHaveLength(1);
    expect(unmapped[0]!.field).toBe('__MACOSX');

    const messages = [...result.issues, ...result.rows.flatMap((row) => row.issues)].map(
      (issue) => issue.message,
    );
    expect(messages.some((message) => message.includes(secret))).toBe(false);
    // The junk column does not spoil the employee row.
    expect(result.rows[0]!.usableAsInput).toBe(true);
  });
});

describe('the period is read only when it is explicit', () => {
  it('reads the month forms that carry a year', () => {
    expect(explicitMonthOf('December 2026')).toBe('2026-12');
    expect(explicitMonthOf('Dec-2026')).toBe('2026-12');
    expect(explicitMonthOf('2026-12')).toBe('2026-12');
    expect(explicitMonthOf('Attendance 2026-12-01 to 2026-12-31')).toBe('2026-12');
    expect(explicitMonthOf('2026 December')).toBe('2026-12');
  });

  it('never guesses a year', () => {
    expect(explicitMonthOf('December')).toBeNull();
    expect(explicitMonthOf('Dec-26')).toBeNull();
    expect(explicitMonthOf('Attendance sheet')).toBeNull();
  });

  it('leaves the period undefined when the sheet only names the month', () => {
    const result = parseSummaryAttendance(
      sheet('Summary', [
        ['Attendance for December'],
        ['Emp Code', 'Employee Name', 'Worked Days', 'Weekend', 'Holidays', 'Paid Off', 'Leaves', 'Payable Days'],
        ['E-060', 'Person Sixty', 22, 4, 1, 0, 1, 28],
      ]),
    );

    expect(result.periodMonth).toBeUndefined();
  });
});
