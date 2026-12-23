/**
 * GENERATING PAYROLL PERIOD WINDOWS FROM THE COMPANY'S CYCLE.
 *
 * The cycle is effective-dated configuration (`payroll_cycles`): a company
 * may switch from a calendar month to the 21st-to-20th frame, and the switch
 * happens on a date that is not necessarily a boundary of the old frame.
 *
 * The one invariant this module exists for: the generated windows never
 * overlap and never leave a gap. A period ends the day before the next one
 * begins - including the TRANSITION period [old period start, day before the
 * new cycle] that a mid-period cycle change creates.
 *
 * PURE: dates in, windows out. No clock, no database. The API service feeds it
 * the stored cycle rows (or the tenant calendar fallback) and writes the rows.
 */
import { expectedPeriodRange, type PayrollCycle } from './payroll-calendar.js';

export interface EffectiveCycle {
  /** The payroll_cycles row id, or null for a synthesized fallback row. */
  id: string | null;
  cycleKind: 'CALENDAR_MONTH' | 'ANCHOR_DAY';
  anchorDay: number | null;
  effectiveFrom: string;
  effectiveTo?: string | null;
}

export interface GeneratedPeriod {
  periodStart: string;
  periodEnd: string;
  /** `start/end` - the period's identity (UNIQUE (tenant_id, period_key)). */
  periodKey: string;
  label: string;
  /** The payroll_cycles row this window was generated from (null for fallback). */
  cycleId: string | null;
  /** The month the period STARTS in - the `payroll_periods.year/month` label. */
  year: number;
  month: number;
  /** True when a cycle change cut this window short (a transition period). */
  transition: boolean;
}

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

const MS_PER_DAY = 86_400_000;

function toUtc(date: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) throw new Error(`Invalid date "${date}" (expected YYYY-MM-DD)`);
  return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
}

function fromUtc(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** The date `days` after `date` (negative moves backwards). */
export function addDays(date: string, days: number): string {
  return fromUtc(toUtc(date) + days * MS_PER_DAY);
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function iso(year: number, month: number, day: number): string {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** A day of a month, clamped to the last day when the month is shorter. */
function clampedDate(year: number, month: number, day: number): string {
  const normalisedYear = year + Math.floor((month - 1) / 12);
  const normalisedMonth = ((((month - 1) % 12) + 12) % 12) + 1;
  const last = daysInMonth(normalisedYear, normalisedMonth);
  return iso(normalisedYear, normalisedMonth, Math.min(Math.max(day, 1), last));
}

/** The cycle's shape, with anchor 1 (and a missing anchor) normalised to a calendar month. */
function normalised(cycle: EffectiveCycle): PayrollCycle {
  if (cycle.cycleKind === 'ANCHOR_DAY' && cycle.anchorDay !== null && cycle.anchorDay > 1) {
    return { kind: 'ANCHOR_DAY', anchorDay: cycle.anchorDay };
  }
  return { kind: 'CALENDAR_MONTH', anchorDay: null };
}

/** The latest frame boundary at or before `date`. */
function boundaryAtOrBefore(cycle: PayrollCycle, date: string): string {
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7));
  if (cycle.kind === 'ANCHOR_DAY' && cycle.anchorDay !== null) {
    const thisMonth = clampedDate(year, month, cycle.anchorDay);
    if (thisMonth <= date) return thisMonth;
    return clampedDate(year, month - 1, cycle.anchorDay);
  }
  return iso(year, month, 1);
}

/**
 * The window the cycle expects around `date` - the same frame
 * `expectedPeriodRange` applies to a month, reused so the generator and the
 * run-time calendar check can never disagree about where a period starts.
 */
function windowContaining(cycle: PayrollCycle, date: string): { start: string; end: string } {
  const boundary = boundaryAtOrBefore(cycle, date);
  const monthStart = `${boundary.slice(0, 7)}-01`;
  const range = expectedPeriodRange({ cycle, payrollStartDate: null }, monthStart);
  return { start: range.periodStart, end: range.periodEnd };
}

/** The cycle in force on `date`: the last version that began on or before it. */
function cycleAt(cycles: readonly EffectiveCycle[], date: string): EffectiveCycle | undefined {
  let found: EffectiveCycle | undefined;
  for (const cycle of cycles) {
    if (cycle.effectiveFrom <= date) found = cycle;
    else break;
  }
  return found;
}

/**
 * The period windows of `cycles` overlapping [range.from, range.to].
 *
 * Rules, in order:
 *   - no window starts before `payrollStartDate` (a company that began
 *     mid-month gets a short first window), and none before the first cycle's
 *     effective date (there is no frame to generate from earlier);
 *   - each window starts where the previous one ended + 1 day: no overlap,
 *     no gap;
 *   - a cycle change at D cuts the running window at D-1 (the transition
 *     window) and the new cycle's first window begins on D;
 *   - a window that starts inside [from, to] is emitted whole, even when it
 *     ends after `to`: a truncated window would be a wrong period_key.
 */
export function generatePeriods(
  cycles: readonly EffectiveCycle[],
  range: { from: string; to: string },
  payrollStartDate?: string | null,
): GeneratedPeriod[] {
  const ordered = [...cycles]
    .filter((cycle) => /^\d{4}-\d{2}-\d{2}$/.test(cycle.effectiveFrom))
    .sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom));
  if (ordered.length === 0) return [];
  if (range.from > range.to) return [];

  let cursor = range.from;
  if (payrollStartDate && payrollStartDate > cursor) cursor = payrollStartDate;
  // No frame exists before the first cycle version.
  if (cursor < ordered[0]!.effectiveFrom) cursor = ordered[0]!.effectiveFrom;

  const out: GeneratedPeriod[] = [];
  // A runaway anchor would otherwise loop forever; 200 years of months is
  // far beyond any real range.
  for (let guard = 0; guard < 2400 && cursor <= range.to; guard++) {
    const cycle = cycleAt(ordered, cursor);
    if (!cycle) break;
    const shape = normalised(cycle);
    const natural = windowContaining(shape, cursor);

    let end = natural.end;
    let transition = false;
    // The next cycle version, if it begins inside this window: the old frame
    // runs up to the day before it, and the new one starts on it.
    const next = ordered.find((candidate) => candidate.effectiveFrom > cursor);
    if (next && next.effectiveFrom <= end) {
      end = addDays(next.effectiveFrom, -1);
      transition = true;
    }
    // A closed cycle with no successor ends at its own effective_to.
    if (cycle.effectiveTo && cycle.effectiveTo < end) end = cycle.effectiveTo;
    if (end < cursor) break;

    const start = cursor;
    const fullMonth =
      start.slice(8, 10) === '01' &&
      start.slice(0, 7) === end.slice(0, 7) &&
      Number(end.slice(8, 10)) === daysInMonth(Number(start.slice(0, 4)), Number(start.slice(5, 7)));
    const label = fullMonth
      ? `${MONTHS[Number(start.slice(5, 7)) - 1]} ${start.slice(0, 4)}`
      : transition
        ? `Transition ${start} to ${end}`
        : `${start} to ${end}`;

    out.push({
      periodStart: start,
      periodEnd: end,
      periodKey: `${start}/${end}`,
      label,
      cycleId: cycle.id,
      year: Number(start.slice(0, 4)),
      month: Number(start.slice(5, 7)),
      transition,
    });
    cursor = addDays(end, 1);
  }
  return out;
}
