import { describe, expect, it } from 'vitest';
import { isValidDayStatus, summarizeAttendanceDays } from '../../src/attendance/attendance.service.js';
import { parseCsv } from '../../../../packages/importers/src/csv.js';

describe('attendance status validation', () => {
  it('accepts all DayStatus values', () => {
    for (const s of ['PRESENT','HALF_DAY','ABSENT','WEEKLY_OFF','HOLIDAY','PAID_LEAVE','LOP_LEAVE','ON_DUTY','WFH','MATERNITY']) {
      expect(isValidDayStatus(s)).toBe(true);
    }
  });
  it('rejects unknown', () => {
    expect(isValidDayStatus('FOO')).toBe(false);
    expect(isValidDayStatus('')).toBe(false);
  });
});

describe('csv parsing', () => {
  it('quoted fields and CRLF', () => {
    const csv = 'employee_code,date,status\r\n"E01","2026-01-01","PRESENT"\r\nE02,2026-01-02,ABSENT\r\n';
    const rows = parseCsv(csv);
    expect(rows.length).toBe(3);
    expect(rows[1]).toEqual(['E01','2026-01-01','PRESENT']);
  });
});

describe('summary counting', () => {
  it('counts statuses', () => {
    const s = summarizeAttendanceDays([
      { status: 'PRESENT', otMinutes: 30 },
      { status: 'WFH', otMinutes: 0 },
      { status: 'HALF_DAY', otMinutes: 0 },
    ] as any);
    expect(s.presentDays).toBe(1);
    expect(s.onDutyDays).toBe(1);
    expect(s.halfDays).toBe(1);
    expect(s.otMinutes).toBe(30);
  });
});
