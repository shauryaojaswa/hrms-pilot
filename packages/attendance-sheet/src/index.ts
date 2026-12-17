/**
 * Biometric punches → attendance sheet → payroll input.
 *
 * This is the interim path that makes payroll work BEFORE the full attendance
 * module exists: a device export (or any punch CSV) is turned into a day-level
 * sheet, and the sheet is summarised into the AttendanceSummary the payroll
 * engine consumes. Pure functions — no database, no clock.
 *
 * The sheet is also what gives the engine exact per-segment payable days when
 * a rule-pack changes mid-period (the 17 Sep 2026 PF ceiling).
 */
import type { AttendanceDay, AttendanceSummary, DayStatus } from '@hrms/payroll-engine';

export interface Punch {
  employeeCode: string;
  /** Local time, 'YYYY-MM-DDTHH:mm' or 'YYYY-MM-DDTHH:mm:ss' */
  timestamp: string;
  /** Optional — most devices do not reliably report direction. */
  direction?: 'IN' | 'OUT';
  deviceId?: string;
}

export interface ShiftDef {
  code: string;
  /** 'HH:mm' local */
  startTime: string;
  endTime: string;
  /** Unpaid break subtracted from the worked span. */
  breakMinutes: number;
  /** Worked minutes needed for a full present day. */
  fullDayMinutes: number;
  /** Worked minutes needed for a half day (below this = absent). */
  halfDayMinutes: number;
  otEligible: boolean;
  /** OT is rounded down to a multiple of this many minutes. */
  otRoundingMinutes: number;
  maxOtMinutesPerDay: number;
  /**
   * A punch before this hour belongs to the PREVIOUS shift day. Night shifts
   * (e.g. 22:00–06:00) would otherwise be split across two calendar days.
   */
  dayBoundaryHour: number;
}

export interface CalendarDay {
  date: string;
  isWeeklyOff: boolean;
  isHoliday: boolean;
  /** Approved leave covering this day, if any. */
  leave?: 'PAID_LEAVE' | 'LOP_LEAVE';
  /** Employee was on duty outside the office (client site, travel). */
  onDuty?: boolean;
}

export interface SheetRow {
  employeeCode: string;
  date: string;
  status: DayStatus;
  firstIn: string | null;
  lastOut: string | null;
  workedMinutes: number;
  otMinutes: number;
  anomalies: string[];
}

export interface BuildSheetArgs {
  punches: readonly Punch[];
  /** Shift per employee code; employees without one use `defaultShift`. */
  shifts: Record<string, ShiftDef>;
  defaultShift: ShiftDef;
  /**
   * Roster for the period. Employees on the default shift have no entry in
   * `shifts`, so without this list they would silently get no rows on days
   * with no punches.
   */
  employeeCodes?: readonly string[];
  calendar: readonly CalendarDay[];
  periodStart: string;
  periodEnd: string;
}

const MS_PER_MINUTE = 60_000;

/**
 * Punch timestamps are WALL-CLOCK local times at the work location, supplied as
 * naive `YYYY-MM-DDTHH:mm[:ss]` strings. Date.UTC is used here purely as an
 * arithmetic device so that ordering and minute arithmetic are exact; it is NOT
 * a claim that the punch happened at that UTC instant. Consequences:
 *   • day/shift assignment is correct because every punch of a location shares
 *     one wall clock;
 *   • callers must NOT mix time zones in one sheet, and must NOT convert these
 *     values back to real instants without the location's offset.
 * Devices report local time; the gateway stores the string as received.
 */
function parseLocal(timestamp: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(timestamp.trim());
  if (!match) throw new Error(`Invalid punch timestamp "${timestamp}" (expected YYYY-MM-DDTHH:mm[:ss])`);
  return Date.UTC(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6] ?? 0),
  );
}

function dateOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Assign a punch to its SHIFT day, honouring the night-shift boundary. */
function shiftDateOf(ms: number, boundaryHour: number): string {
  const shifted = ms - boundaryHour * 60 * MS_PER_MINUTE;
  return dateOf(shifted);
}

function roundDownTo(value: number, unit: number): number {
  return unit <= 0 ? value : Math.floor(value / unit) * unit;
}

export function buildSheet(args: BuildSheetArgs): SheetRow[] {
  const calendarByDate = new Map(args.calendar.map((day) => [day.date, day]));
  const punchesByEmployeeDay = new Map<string, Punch[]>();

  for (const punch of args.punches) {
    const shift = args.shifts[punch.employeeCode] ?? args.defaultShift;
    const ms = parseLocal(punch.timestamp);
    const date = shiftDateOf(ms, shift.dayBoundaryHour);
    const key = `${punch.employeeCode}::${date}`;
    const bucket = punchesByEmployeeDay.get(key);
    if (bucket) bucket.push(punch);
    else punchesByEmployeeDay.set(key, [punch]);
  }

  const employeeCodes = new Set<string>([
    ...(args.employeeCodes ?? []),
    ...args.punches.map((p) => p.employeeCode),
    ...Object.keys(args.shifts),
  ]);

  const rows: SheetRow[] = [];
  for (const employeeCode of [...employeeCodes].sort()) {
    const shift = args.shifts[employeeCode] ?? args.defaultShift;
    for (let ms = parseLocal(`${args.periodStart}T00:00`); ms <= parseLocal(`${args.periodEnd}T00:00`); ms += 86_400_000) {
      const date = dateOf(ms);
      const calendar = calendarByDate.get(date);
      const dayPunches = (punchesByEmployeeDay.get(`${employeeCode}::${date}`) ?? [])
        .slice()
        .sort((a, b) => parseLocal(a.timestamp) - parseLocal(b.timestamp));

      const anomalies: string[] = [];
      let status: DayStatus;
      let workedMinutes = 0;
      let otMinutes = 0;
      let firstIn: string | null = null;
      let lastOut: string | null = null;

      if (dayPunches.length === 0) {
        if (calendar?.leave) status = calendar.leave;
        else if (calendar?.onDuty) status = 'ON_DUTY';
        else if (calendar?.isHoliday) status = 'HOLIDAY';
        else if (calendar?.isWeeklyOff) status = 'WEEKLY_OFF';
        else status = 'ABSENT';
      } else {
        firstIn = dayPunches[0]!.timestamp;
        lastOut = dayPunches[dayPunches.length - 1]!.timestamp;
        if (dayPunches.length === 1) anomalies.push('SINGLE_PUNCH');

        const spanMinutes = Math.round((parseLocal(lastOut) - parseLocal(firstIn)) / MS_PER_MINUTE);
        if (spanMinutes > 16 * 60) anomalies.push('SPAN_OVER_16H');
        workedMinutes = Math.max(0, spanMinutes - shift.breakMinutes);

        if (workedMinutes >= shift.fullDayMinutes) status = 'PRESENT';
        else if (workedMinutes >= shift.halfDayMinutes) status = 'HALF_DAY';
        else status = 'ABSENT';

        if (shift.otEligible) {
          const rawOt = workedMinutes - shift.fullDayMinutes;
          if (rawOt > 0) {
            otMinutes = Math.min(shift.maxOtMinutesPerDay, roundDownTo(rawOt, shift.otRoundingMinutes));
          }
        }
      }

      rows.push({ employeeCode, date, status, firstIn, lastOut, workedMinutes, otMinutes, anomalies });
    }
  }
  return rows;
}

/** Aggregate sheet rows into the payroll engine's attendance contract. */
export function summarizeSheet(
  rows: readonly SheetRow[],
  employeeCode: string,
): { summary: AttendanceSummary; days: AttendanceDay[] } {
  const mine = rows.filter((row) => row.employeeCode === employeeCode);
  const summary: AttendanceSummary = {
    presentDays: 0,
    halfDays: 0,
    absentDays: 0,
    lopLeaveDays: 0,
    paidLeaveDays: 0,
    weeklyOffDays: 0,
    holidayDays: 0,
    onDutyDays: 0,
    otMinutes: 0,
  };

  for (const row of mine) {
    switch (row.status) {
      case 'PRESENT':
        summary.presentDays++;
        break;
      case 'HALF_DAY':
        summary.halfDays++;
        break;
      case 'ABSENT':
        summary.absentDays++;
        break;
      case 'LOP_LEAVE':
        summary.lopLeaveDays++;
        break;
      case 'PAID_LEAVE':
        summary.paidLeaveDays++;
        break;
      case 'WEEKLY_OFF':
        summary.weeklyOffDays++;
        break;
      case 'HOLIDAY':
        summary.holidayDays++;
        break;
      case 'ON_DUTY':
      case 'WFH':
      case 'MATERNITY':
        summary.onDutyDays++;
        break;
    }
    summary.otMinutes += row.otMinutes;
  }

  return {
    summary,
    days: mine.map((row) => ({
      date: row.date,
      status: row.status,
      workedMinutes: row.workedMinutes,
      otMinutes: row.otMinutes,
    })),
  };
}

/** LOP days implied by a sheet — the number payroll will actually charge. */
export function lopDaysFromSheet(rows: readonly SheetRow[], employeeCode: string): number {
  const { summary } = summarizeSheet(rows, employeeCode);
  return summary.absentDays + summary.lopLeaveDays + summary.halfDays * 0.5;
}
