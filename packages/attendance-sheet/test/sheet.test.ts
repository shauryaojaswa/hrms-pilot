import { describe, expect, it } from 'vitest';
import { buildSheet, lopDaysFromSheet, summarizeSheet, type ShiftDef } from '@hrms/attendance-sheet';

const generalShift: ShiftDef = {
  code: 'GEN',
  startTime: '09:00',
  endTime: '18:00',
  breakMinutes: 60,
  fullDayMinutes: 480,
  halfDayMinutes: 240,
  otEligible: true,
  otRoundingMinutes: 30,
  maxOtMinutesPerDay: 240,
  dayBoundaryHour: 4,
};

const calendar = [
  { date: '2026-11-02', isWeeklyOff: false, isHoliday: false },
  { date: '2026-11-03', isWeeklyOff: false, isHoliday: false },
  { date: '2026-11-04', isWeeklyOff: false, isHoliday: false, leave: 'PAID_LEAVE' as const },
  { date: '2026-11-05', isWeeklyOff: false, isHoliday: false },
  { date: '2026-11-06', isWeeklyOff: false, isHoliday: true },
  { date: '2026-11-07', isWeeklyOff: true, isHoliday: false },
];

function build(punches: Parameters<typeof buildSheet>[0]['punches']) {
  return buildSheet({
    punches,
    shifts: {},
    defaultShift: generalShift,
    employeeCodes: ['E001'],
    calendar,
    periodStart: '2026-11-02',
    periodEnd: '2026-11-07',
  });
}

describe('biometric punches → attendance sheet', () => {
  it('derives a present day with rounded overtime', () => {
    const rows = build([
      { employeeCode: 'E001', timestamp: '2026-11-02T09:02' },
      { employeeCode: 'E001', timestamp: '2026-11-02T18:40' },
    ]);
    const row = rows.find((r) => r.date === '2026-11-02')!;
    expect(row.status).toBe('PRESENT');
    // 09:02 → 18:40 = 578 min − 60 break = 518 worked; OT 38 → rounded down to 30.
    expect(row.workedMinutes).toBe(518);
    expect(row.otMinutes).toBe(30);
    expect(row.anomalies).toEqual([]);
  });

  it('classifies a short day as a half day', () => {
    const rows = build([
      { employeeCode: 'E001', timestamp: '2026-11-02T09:00' },
      { employeeCode: 'E001', timestamp: '2026-11-02T14:30' },
    ]);
    // 330 min − 60 break = 270 → above the 240 half-day floor, below 480.
    expect(rows.find((r) => r.date === '2026-11-02')!.status).toBe('HALF_DAY');
  });

  it('marks a too-short day absent and flags a single punch', () => {
    const rows = build([{ employeeCode: 'E001', timestamp: '2026-11-02T09:00' }]);
    const row = rows.find((r) => r.date === '2026-11-02')!;
    expect(row.status).toBe('ABSENT');
    expect(row.anomalies).toContain('SINGLE_PUNCH');
  });

  it('falls back to the calendar when there are no punches', () => {
    const rows = build([]);
    const byDate = new Map(rows.map((r) => [r.date, r.status]));
    expect(byDate.get('2026-11-02')).toBe('ABSENT');
    expect(byDate.get('2026-11-04')).toBe('PAID_LEAVE');
    expect(byDate.get('2026-11-06')).toBe('HOLIDAY');
    expect(byDate.get('2026-11-07')).toBe('WEEKLY_OFF');
  });

  it('assigns an after-midnight punch to the previous shift day', () => {
    // 22:00 → 06:00 = 480 min, no unpaid break → a full present day.
    const nightShift: ShiftDef = {
      ...generalShift,
      code: 'NIGHT',
      startTime: '22:00',
      endTime: '06:00',
      breakMinutes: 0,
      dayBoundaryHour: 12,
    };
    const rows = buildSheet({
      punches: [
        { employeeCode: 'E002', timestamp: '2026-11-02T22:00' },
        { employeeCode: 'E002', timestamp: '2026-11-03T06:00' },
      ],
      shifts: { E002: nightShift },
      defaultShift: generalShift,
      calendar,
      periodStart: '2026-11-02',
      periodEnd: '2026-11-07',
    });
    const row = rows.find((r) => r.employeeCode === 'E002' && r.date === '2026-11-02')!;
    expect(row.status).toBe('PRESENT');
    expect(row.workedMinutes).toBe(480);
    // No punch may land on 3 Nov: the after-midnight OUT belongs to 2 Nov's shift.
    expect(rows.find((r) => r.employeeCode === 'E002' && r.date === '2026-11-03')!.status).toBe('ABSENT');
  });

  it('summarises the sheet into the payroll attendance contract', () => {
    const rows = build([
      { employeeCode: 'E001', timestamp: '2026-11-02T09:00' },
      { employeeCode: 'E001', timestamp: '2026-11-02T18:30' },
      { employeeCode: 'E001', timestamp: '2026-11-03T09:00' },
      { employeeCode: 'E001', timestamp: '2026-11-03T14:00' },
    ]);
    const { summary, days } = summarizeSheet(rows, 'E001');
    expect(summary.presentDays).toBe(1);
    expect(summary.halfDays).toBe(1);
    expect(summary.absentDays).toBe(1); // 5 Nov — no punches, working day
    expect(summary.paidLeaveDays).toBe(1);
    expect(summary.holidayDays).toBe(1);
    expect(summary.weeklyOffDays).toBe(1);
    expect(days).toHaveLength(6);
    // The payroll engine's LOP view of the same sheet.
    expect(lopDaysFromSheet(rows, 'E001')).toBe(1.5);
  });
});
