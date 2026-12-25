/**
 * The company's payroll calendar, applied.
 *
 * A company does not all pay on the same frame. `tenants.payroll_calendar`
 * records the cycle the owner chose when the company was created:
 *
 *   CALENDAR_MONTH  the 1st to the last day of the month (the default);
 *   ANCHOR_DAY n    the n-th of one month to the (n-1)-th of the next - a
 *                   company whose attendance closes on the 25th pays
 *                   26 Jan..25 Feb for "January".
 *
 * The payroll month is named by the month the period STARTS in, which is the
 * same month `payroll_periods.year/month` already stores. Anchor 1 is
 * therefore exactly a calendar month, and the two kinds agree at that point.
 *
 * A period that does not match the company's own calendar is REFUSED, not
 * quietly recomputed: the frame is what every money row of the month hangs on,
 * and a run on the wrong frame is a wrong payroll that looks right.
 */

export interface PayrollCycle {
  kind: 'CALENDAR_MONTH' | 'ANCHOR_DAY';
  anchorDay: number | null;
}

export interface PayrollCalendar {
  cycle?: PayrollCycle | null;
  payrollStartDate?: string | null;
}

export interface PeriodRange {
  periodStart: string;
  periodEnd: string;
}

/** The number of days in a month (month is 1-based). */
export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function iso(year: number, month: number, day: number): string {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** A day of a month, clamped to the last day when the month is shorter. */
function clampedDate(year: number, month: number, day: number): string {
  // Month arithmetic first (a month may be 0 or 13).
  const normalisedYear = year + Math.floor((month - 1) / 12);
  const normalisedMonth = ((((month - 1) % 12) + 12) % 12) + 1;
  const last = daysInMonth(normalisedYear, normalisedMonth);
  return iso(normalisedYear, normalisedMonth, Math.min(Math.max(day, 1), last));
}

/**
 * The range the company's calendar expects for the payroll month that starts
 * in `monthStart` (a YYYY-MM-DD date on the 1st).
 *
 * The first period of a company that began in the middle of one starts on
 * `payrollStartDate`, not before it - a company cannot pay for days before
 * its payroll started.
 */
export function expectedPeriodRange(calendar: PayrollCalendar, monthStart: string): PeriodRange {
  const year = Number(monthStart.slice(0, 4));
  const month = Number(monthStart.slice(5, 7));
  const cycle = calendar.cycle ?? { kind: 'CALENDAR_MONTH', anchorDay: null };

  let start: string;
  let end: string;
  if (cycle.kind === 'ANCHOR_DAY' && cycle.anchorDay !== null && cycle.anchorDay > 1) {
    start = clampedDate(year, month, cycle.anchorDay);
    end = clampedDate(year, month + 1, cycle.anchorDay - 1);
  } else {
    // Anchor 1 (and the calendar month) is the whole month: the day before
    // the 1st is the LAST day of the month, not day 0.
    start = iso(year, month, 1);
    end = iso(year, month, daysInMonth(year, month));
  }

  const payrollStartDate = calendar.payrollStartDate ?? null;
  if (payrollStartDate) {
    if (payrollStartDate > end) return { periodStart: start, periodEnd: end };
    if (payrollStartDate > start) start = payrollStartDate;
  }
  return { periodStart: start, periodEnd: end };
}

/**
 * What is wrong with a requested period, or null when nothing is.
 *
 * The message names the company's own cycle and the range it expects, so the
 * operator can correct the request without opening a document.
 */
export function periodProblem(calendar: PayrollCalendar, requested: PeriodRange): string | null {
  const payrollStartDate = calendar.payrollStartDate ?? null;
  if (payrollStartDate && requested.periodEnd < payrollStartDate) {
    return (
      `the period ${requested.periodStart}..${requested.periodEnd} ends before the company's ` +
      `payroll start date ${payrollStartDate}`
    );
  }
  // `expectedPeriodRange` takes a frame's month start (1st of month), and a
  // payrollStartDate floor can roll a frame's periodStart into the NEXT calendar
  // month (e.g. anchor 20 Nov frame 2026-11-20..2026-12-19 with floor 2026-12-05
  // becomes 2026-12-05..2026-12-19). Recomputing from requested.periodStart would
  // then look up December's frame and reject the calendar's own shortened first
  // window. Match by exact (periodStart, periodEnd) identity against the current
  // and preceding month frame candidates (the at most one-month shift a floor
  // can produce); floor refusal above still guards periods ending before floor.
  const y = Number(requested.periodStart.slice(0, 4));
  const m = Number(requested.periodStart.slice(5, 7));
  const curMonthStart = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-01`;
  const prevY = m === 1 ? y - 1 : y;
  const prevM = m === 1 ? 12 : m - 1;
  const prevMonthStart = `${String(prevY).padStart(4, '0')}-${String(prevM).padStart(2, '0')}-01`;
  const currentExpected = expectedPeriodRange(calendar, curMonthStart);
  const previousExpected = expectedPeriodRange(calendar, prevMonthStart);
  if (
    [currentExpected, previousExpected].some(
      (range) => range.periodStart === requested.periodStart && range.periodEnd === requested.periodEnd,
    )
  ) {
    return null;
  }
  const expected = currentExpected;
  const cycle = calendar.cycle ?? { kind: 'CALENDAR_MONTH', anchorDay: null };
  const described =
    cycle.kind === 'ANCHOR_DAY' && cycle.anchorDay !== null
      ? `ANCHOR_DAY ${cycle.anchorDay}`
      : 'CALENDAR_MONTH';
  return (
    `the company's payroll cycle is ${described}, so the period that starts in ` +
    `${requested.periodStart.slice(0, 7)} is ${expected.periodStart}..${expected.periodEnd}; ` +
    `this request asks for ${requested.periodStart}..${requested.periodEnd}`
  );
}
