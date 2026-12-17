/**
 * Period arithmetic: the bridge between an attendance sheet and money.
 *
 * The attendance summary is expressed in DAYS; this module converts it into a
 * proration factor under an explicit, auditable model, and — when day-level
 * rows exist — computes payable days per RULE-PACK SEGMENT, which is what makes
 * a mid-period law change (17 Sep 2026 PF ceiling) exact rather than averaged.
 */
import { Decimal } from '@hrms/money';
import type {
  AttendanceDay,
  AttendanceSummary,
  DayStatus,
  EmployeeSnapshot,
  PayrollPolicy,
  PeriodContext,
} from './types.js';

const MS_PER_DAY = 86_400_000;

function toUtc(date: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) throw new Error(`Invalid date "${date}" (expected YYYY-MM-DD)`);
  return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
}

function fromUtc(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Inclusive day count between two YYYY-MM-DD dates. */
export function daysBetween(start: string, end: string): number {
  const diff = (toUtc(end) - toUtc(start)) / MS_PER_DAY;
  return diff < 0 ? 0 : Math.round(diff) + 1;
}

export function monthOf(date: string): number {
  return Number(date.slice(5, 7));
}

/** LOP weight of a day: how much pay that day costs. */
export function lopWeight(status: DayStatus): Decimal {
  switch (status) {
    case 'HALF_DAY':
      return new Decimal('0.5');
    case 'ABSENT':
    case 'LOP_LEAVE':
      return new Decimal(1);
    default:
      return new Decimal(0);
  }
}

export interface PeriodMath {
  daysInPeriod: number;
  /** Days of the period during which the employee was actually in service. */
  serviceDays: number;
  nonServiceDays: number;
  /** LOP days derived from the attendance summary (half days count 0.5). */
  lopDays: Decimal;
  /** lopDays + days outside service (pre-join / post-exit). */
  effectiveLopDays: Decimal;
  payableDays: Decimal;
  /** 0..1 multiplier applied to proratable earnings. */
  factor: Decimal;
  /** Sum of all day counts on the sheet — must equal serviceDays. */
  attendanceDayCount: Decimal;
  attendanceMatches: boolean;
  otHours: Decimal;
}

export function computeAttendanceLopDays(attendance: AttendanceSummary): Decimal {
  return new Decimal(attendance.absentDays)
    .plus(attendance.lopLeaveDays)
    .plus(new Decimal(attendance.halfDays).mul('0.5'));
}

export function computePeriodMath(
  period: PeriodContext,
  snapshot: EmployeeSnapshot,
  policy: PayrollPolicy,
): PeriodMath {
  const daysInPeriod = daysBetween(period.periodStart, period.periodEnd);

  const serviceStart = snapshot.joinDate > period.periodStart ? snapshot.joinDate : period.periodStart;
  const exitDate = snapshot.exitDate;
  const serviceEnd = exitDate && exitDate < period.periodEnd ? exitDate : period.periodEnd;
  const serviceDays = serviceStart <= serviceEnd ? daysBetween(serviceStart, serviceEnd) : 0;
  const nonServiceDays = daysInPeriod - serviceDays;

  // When day-level rows exist, derive LOP days, OT minutes and the attendance
  // day count ONLY from days that fall inside the service window, so a
  // mid-month joiner/leaver is never charged LOP or overtime for days outside
  // service (pre-join / post-exit) even if the sheet carries rows for them.
  let lopDays = computeAttendanceLopDays(snapshot.attendance);
  let otMinutes = snapshot.attendance.otMinutes;
  let attendanceDayCount = new Decimal(snapshot.attendance.presentDays)
    .plus(snapshot.attendance.halfDays)
    .plus(snapshot.attendance.absentDays)
    .plus(snapshot.attendance.lopLeaveDays)
    .plus(snapshot.attendance.paidLeaveDays)
    .plus(snapshot.attendance.weeklyOffDays)
    .plus(snapshot.attendance.holidayDays)
    .plus(snapshot.attendance.onDutyDays);

  if (snapshot.days) {
    let filteredLop = new Decimal(0);
    let filteredOt = 0;
    let filteredCount = 0;
    for (const day of snapshot.days) {
      const inService =
        day.date >= snapshot.joinDate &&
        (snapshot.exitDate === null || day.date <= snapshot.exitDate) &&
        day.date >= period.periodStart &&
        day.date <= period.periodEnd;
      if (!inService) continue;
      filteredCount += 1;
      filteredLop = filteredLop.plus(lopWeight(day.status));
      filteredOt += Number(day.otMinutes ?? 0);
    }
    lopDays = filteredLop;
    otMinutes = filteredOt;
    attendanceDayCount = new Decimal(filteredCount);
  }

  const effectiveLopDays = lopDays.plus(nonServiceDays);
  const payableDays = new Decimal(daysInPeriod).minus(effectiveLopDays);

  const factor = (() => {
    if (policy.lopModel === 'CALENDAR_DAYS') {
      return new Decimal(daysInPeriod).minus(effectiveLopDays).div(daysInPeriod);
    }
    // FIXED_DIVISOR: the monthly salary is fixed; each LOP day costs 1/divisor.
    return new Decimal(1).minus(effectiveLopDays.div(policy.lopDivisor));
  })();
  const clampedFactor = factor.lt(0) ? new Decimal(0) : factor.gt(1) ? new Decimal(1) : factor;

  return {
    daysInPeriod,
    serviceDays,
    nonServiceDays,
    lopDays,
    effectiveLopDays,
    payableDays,
    factor: clampedFactor,
    attendanceDayCount,
    attendanceMatches: attendanceDayCount.eq(serviceDays),
    otHours: new Decimal(otMinutes).div(60),
  };
}

export interface SegmentPayableDays {
  payableDays: Decimal;
  /** false when we had to apportion proportionally instead of using day rows. */
  exact: boolean;
}

/**
 * Payable days falling inside [from, to]. Uses day-level rows when available
 * (exact); otherwise apportions the period total by day count (approximate,
 * and the caller raises a warning).
 */
export function computeSegmentPayableDays(args: {
  days: readonly AttendanceDay[] | null;
  from: string;
  to: string;
  joinDate: string;
  exitDate: string | null;
  totalPayableDays: Decimal;
  daysInPeriod: number;
}): SegmentPayableDays {
  const spanDays = daysBetween(args.from, args.to);
  if (args.days === null) {
    return {
      payableDays: args.totalPayableDays.mul(spanDays).div(args.daysInPeriod),
      exact: false,
    };
  }

  const byDate = new Map(args.days.map((day) => [day.date, day]));
  let payable = new Decimal(0);
  for (let ms = toUtc(args.from); ms <= toUtc(args.to); ms += MS_PER_DAY) {
    const date = fromUtc(ms);
    const inService = date >= args.joinDate && (args.exitDate === null || date <= args.exitDate);
    if (!inService) continue; // non-service days are never payable
    const day = byDate.get(date);
    if (!day) continue; // outside the sheet's coverage
    payable = payable.plus(new Decimal(1).minus(lopWeight(day.status)));
  }
  return { payableDays: payable, exact: true };
}
