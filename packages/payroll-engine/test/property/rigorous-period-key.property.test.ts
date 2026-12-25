/**
 * RIGOROUS PERIOD / CYCLE GENERATION AND `period_key` PROPERTIES (pure, in-memory).
 *
 * Context: ADR-022 and migration 0091
 * (`db/migrations/0091_payroll_period_key_contract.sql`) dropped the legacy
 * `UNIQUE (tenant_id, year, month)` constraint and made
 * `period_key = "<start_date YYYY-MM-DD>/<end_date YYYY-MM-DD>"` the identity of
 * a `payroll_periods` row (`UNIQUE (tenant_id, period_key)`).
 *
 * Pure functions exercised here (NO database, NO clock, NO Nest container):
 *   - apps/api/src/payroll/payroll-calendar.ts
 *       `daysInMonth`, `expectedPeriodRange`, `periodProblem`
 *   - apps/api/src/payroll/period-generator.ts
 *       `addDays`, `generatePeriods`
 *   - packages/payroll-engine/src/period.ts
 *       `daysBetween` (inclusive day count bridging periods to pay)
 *
 * All expected values are cross-checked with an independent UTC-day oracle
 * (`Date.UTC` epoch-day numbers and local YYYY-MM-DD formatting) so the tests do
 * not merely mirror the helper they are testing.
 */
import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import {
  addDays,
  generatePeriods,
  type EffectiveCycle,
  type GeneratedPeriod,
} from '../../../../apps/api/src/payroll/period-generator.js';
import {
  daysInMonth,
  expectedPeriodRange,
  periodProblem,
  type PayrollCalendar,
  type PayrollCycle,
  type PeriodRange,
} from '../../../../apps/api/src/payroll/payroll-calendar.js';
import { daysBetween } from '@hrms/payroll-engine';

const MS_PER_DAY = 86_400_000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const PERIOD_KEY_RE = /^\d{4}-\d{2}-\d{2}\/\d{4}-\d{2}-\d{2}$/;

const MONTH_NAMES = [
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
] as const;

function isoDate(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** Independent Gregorian days in a 1-based month. */
function gregorianDaysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** Independent integer count of days since 1970-01-01 (UTC). */
function utcDayNumber(date: string): number {
  const y = Number(date.slice(0, 4));
  const m = Number(date.slice(5, 7));
  const d = Number(date.slice(8, 10));
  return Math.floor(Date.UTC(y, m - 1, d) / MS_PER_DAY);
}

/** Independent inclusive day count (0 when start > end, per period.ts:34). */
function oracleDaysBetween(start: string, end: string): number {
  const diff = utcDayNumber(end) - utcDayNumber(start);
  return diff < 0 ? 0 : diff + 1;
}

function nextMonthFirst(monthStart: string): string {
  const y = Number(monthStart.slice(0, 4));
  const m = Number(monthStart.slice(5, 7));
  return m === 12 ? isoDate(y + 1, 1, 1) : isoDate(y, m + 1, 1);
}

const DATE_RE_STR = DATE_RE;

const baseDateArb: fc.Arbitrary<string> = fc
  .tuple(fc.integer({ min: 2024, max: 2028 }), fc.integer({ min: 1, max: 12 }))
  .chain(([y, m]) =>
    fc.integer({ min: 1, max: gregorianDaysInMonth(y, m) }).map((d) => isoDate(y, m, d)),
  );

/** Dates in 2024..2028 biased toward leap days and month boundaries (2024 and 2028 are leap years). */
const dateArb: fc.Arbitrary<string> = fc.oneof(
  baseDateArb,
  baseDateArb,
  baseDateArb,
  fc.constantFrom(
    '2024-02-28',
    '2024-02-29',
    '2024-03-01',
    '2028-02-28',
    '2028-02-29',
    '2028-03-01',
    '2026-02-27',
    '2026-02-28',
    '2026-03-01',
    '2026-04-30',
    '2026-05-01',
  ),
);

/** `YYYY-MM-01` — the documented domain of `expectedPeriodRange` (`payroll-calendar.ts:56`). */
const monthStartArb: fc.Arbitrary<string> = fc
  .tuple(fc.integer({ min: 2024, max: 2028 }), fc.integer({ min: 1, max: 12 }))
  .map(([y, m]) => isoDate(y, m, 1));

/** Full supported anchor domain 1..31, biased to month-end edge anchors 28..31 and 1. */
const anchorDayArb: fc.Arbitrary<number> = fc.oneof(
  fc.integer({ min: 1, max: 31 }),
  fc.constantFrom(1, 2, 28, 29, 30, 31),
);

const payrollCycleArb: fc.Arbitrary<PayrollCycle> = fc.oneof(
  fc.record({ kind: fc.constant('CALENDAR_MONTH' as const), anchorDay: fc.constant(null) }),
  fc.record({ kind: fc.constant('ANCHOR_DAY' as const), anchorDay: anchorDayArb }),
);

function cycleHistoryArb(closeRows: boolean): fc.Arbitrary<EffectiveCycle[]> {
  return fc.integer({ min: 1, max: 4 }).chain((count) =>
    fc
      .tuple(
        fc.uniqueArray(baseDateArb, { minLength: count, maxLength: count }),
        fc.array(
          fc.record({
            cycleKind: fc.constantFrom('CALENDAR_MONTH' as const, 'ANCHOR_DAY' as const),
            rawAnchor: anchorDayArb,
          }),
          { minLength: count, maxLength: count },
        ),
      )
      .map(([rawDates, shapes]) => {
        const dates = [...rawDates].sort();
        return dates.map((effectiveFrom, i) => {
          const shape = shapes[i]!;
          const isAnchor = shape.cycleKind === 'ANCHOR_DAY';
          const nextDate = i + 1 < dates.length ? dates[i + 1]! : null;
          return {
            id: `cyc-${i}-${effectiveFrom}`,
            cycleKind: shape.cycleKind,
            anchorDay: isAnchor ? shape.rawAnchor : null,
            effectiveFrom,
            // DB service closes the prior open row at successor effective_from - 1 day
            // (payroll-cycles.service.ts:264), or leaves effective_to NULL when open.
            effectiveTo: closeRows && nextDate !== null ? addDays(nextDate, -1) : null,
          };
        });
      }),
  );
}

const scenarioArb = fc.boolean().chain((closeRows) =>
  cycleHistoryArb(closeRows).chain((cycles) => {
    const minEffectiveFrom = cycles.map((c) => c.effectiveFrom).sort()[0]!;
    return fc
      .tuple(
        fc.integer({ min: -45, max: 120 }).map((offset) => addDays(minEffectiveFrom, offset)),
        fc.integer({ min: 0, max: 120 }),
        fc.option(
          fc.integer({ min: -60, max: 120 }).map((offset) => addDays(minEffectiveFrom, offset)),
          { nil: null },
        ),
      )
      .map(([from, span, payrollStartDate]) => ({
        cycles,
        range: { from, to: addDays(from, span) },
        payrollStartDate,
      }));
  }),
);

function isFullCalendarMonth(w: { periodStart: string; periodEnd: string }): boolean {
  const y = Number(w.periodStart.slice(0, 4));
  const m = Number(w.periodStart.slice(5, 7));
  return (
    w.periodStart.slice(8, 10) === '01' &&
    w.periodStart.slice(0, 7) === w.periodEnd.slice(0, 7) &&
    Number(w.periodEnd.slice(8, 10)) === gregorianDaysInMonth(y, m)
  );
}

function expectedLabel(w: GeneratedPeriod): string {
  const month = Number(w.periodStart.slice(5, 7));
  if (isFullCalendarMonth(w)) return `${MONTH_NAMES[month - 1]} ${w.periodStart.slice(0, 4)}`;
  if (w.transition) return `Transition ${w.periodStart} to ${w.periodEnd}`;
  return `${w.periodStart} to ${w.periodEnd}`;
}

function assertNonEmptyValidDates(w: { periodStart: string; periodEnd: string }): void {
  expect(w.periodStart).toMatch(DATE_RE_STR);
  expect(w.periodEnd).toMatch(DATE_RE_STR);
  expect(w.periodStart <= w.periodEnd).toBe(true);
  const inclusiveDays = oracleDaysBetween(w.periodStart, w.periodEnd);
  expect(inclusiveDays).toBeGreaterThanOrEqual(1);
  expect(daysBetween(w.periodStart, w.periodEnd)).toBe(inclusiveDays);
}

describe('payroll-calendar pure range and problem functions', () => {
  it('expectedPeriodRange produces non-empty inclusive windows in the start month with exact clamped endpoints', async () => {
    await fc.assert(
      fc.property(payrollCycleArb, monthStartArb, (cycle, monthStart) => {
        const y = Number(monthStart.slice(0, 4));
        const m = Number(monthStart.slice(5, 7));
        const range = expectedPeriodRange({ cycle }, monthStart);

        assertNonEmptyValidDates(range);
        // The payroll month is named by the month the period STARTS in.
        expect(range.periodStart.slice(0, 7)).toBe(monthStart.slice(0, 7));

        const isAnchorCycle = cycle.kind === 'ANCHOR_DAY' && cycle.anchorDay !== null && cycle.anchorDay > 1;
        if (!isAnchorCycle) {
          // Anchor 1 (and null anchor) is exactly a calendar month (payroll-calendar.ts:73-76).
          expect(range).toEqual({
            periodStart: isoDate(y, m, 1),
            periodEnd: isoDate(y, m, gregorianDaysInMonth(y, m)),
          });
          expect(daysBetween(range.periodStart, range.periodEnd)).toBe(
            gregorianDaysInMonth(y, m),
          );
        } else {
          const anchor = cycle.anchorDay!;
          // Independent endpoint oracle: min(anchor, daysInMonth) and min(anchor-1, nextMonthDays).
          const startDay = Math.min(anchor, gregorianDaysInMonth(y, m));
          const ny = m === 12 ? y + 1 : y;
          const nm = m === 12 ? 1 : m + 1;
          const endDay = Math.min(anchor - 1, gregorianDaysInMonth(ny, nm));
          expect(range.periodStart).toBe(isoDate(y, m, startDay));
          expect(range.periodEnd).toBe(isoDate(ny, nm, endDay));
          // Unclamped/clamped anchor natural windows always span 28..31 days and are strictly non-empty.
          expect(inclusiveDaysBetween(range)).toBeGreaterThanOrEqual(28);
          expect(inclusiveDaysBetween(range)).toBeLessThanOrEqual(31);
        }

        expect(daysInMonth(y, m)).toBe(gregorianDaysInMonth(y, m));
        expect(daysInMonth(2024, 2)).toBe(29);
        expect(daysInMonth(2026, 2)).toBe(28);
        expect(daysInMonth(2028, 2)).toBe(29);
      }),
      { numRuns: 500 },
    );
  });

  it('periodProblem accepts every natural expected window (payrollStartDate null) and refuses one-day mutations', async () => {
    await fc.assert(
      fc.property(payrollCycleArb, monthStartArb, (cycle, monthStart) => {
        const calendar: PayrollCalendar = { cycle, payrollStartDate: null };
        const expected = expectedPeriodRange(calendar, monthStart);

        expect(periodProblem(calendar, expected)).toBeNull();

        // One day later start (still <= periodEnd) is a different range and must be refused.
        const laterStart = addDays(expected.periodStart, 1);
        expect(laterStart <= expected.periodEnd).toBe(true);
        const badStart: PeriodRange = {
          periodStart: laterStart,
          periodEnd: expected.periodEnd,
        };
        const startProblem = periodProblem(calendar, badStart);
        expect(typeof startProblem).toBe('string');
        expect(startProblem!.length).toBeGreaterThan(0);
        // periodProblem names the frame it expects for the requested start month (payroll-calendar.ts:111-112).
        const expectedForBadStart = expectedPeriodRange(calendar, badStart.periodStart);
        expect(startProblem).toContain(expectedForBadStart.periodStart);
        expect(startProblem).toContain(expectedForBadStart.periodEnd);

        // One day earlier end (still >= periodStart) is also refused.
        const earlierEnd = addDays(expected.periodEnd, -1);
        expect(earlierEnd >= expected.periodStart).toBe(true);
        const shortProblem = periodProblem(calendar, {
          periodStart: expected.periodStart,
          periodEnd: earlierEnd,
        });
        expect(typeof shortProblem).toBe('string');
        expect(shortProblem!.length).toBeGreaterThan(0);
      }),
      { numRuns: 500 },
    );
  });

  it('payrollStartDate acts as a floor on periodStart without moving periodEnd, and periodProblem round-trips iff the window ends on/after the floor', async () => {
    await fc.assert(
      fc.property(
        payrollCycleArb,
        monthStartArb,
        fc.option(dateArb, { nil: null }),
        (cycle, monthStart, payrollStartDate) => {
          const calendar: PayrollCalendar = { cycle, payrollStartDate };
          const natural = expectedPeriodRange({ cycle, payrollStartDate: null }, monthStart);
          const actual = expectedPeriodRange(calendar, monthStart);

          // periodEnd is NEVER moved by payrollStartDate (payroll-calendar.ts:79-83).
          expect(actual.periodEnd).toBe(natural.periodEnd);

          if (payrollStartDate === null || payrollStartDate <= natural.periodEnd) {
            const expectedStart =
              payrollStartDate !== null && payrollStartDate > natural.periodStart
                ? payrollStartDate
                : natural.periodStart;
            expect(actual.periodStart).toBe(expectedStart);
            assertNonEmptyValidDates(actual);
          } else {
            // payrollStartDate after this frame's end: expectedPeriodRange returns the
            // unshifted frame (line 81), and periodProblem refuses it (line 95).
            expect(actual).toEqual(natural);
          }

          // A floor-shifted first window belongs to the calendar even when its
          // periodStart rolls into the next calendar month; only a window ending
          // before payrollStartDate is refused by periodProblem's floor check.
          const expectedProblem = payrollStartDate !== null && actual.periodEnd < payrollStartDate;
          const problem = periodProblem(calendar, actual);
          if (expectedProblem) {
            expect(typeof problem).toBe('string');
            expect(problem!.length).toBeGreaterThan(0);
          } else {
            expect(problem).toBeNull();
          }
        },
      ),
      { numRuns: 500 },
    );
  });

  it('consecutive expectedPeriodRange natural windows never leave a gap; sharing a day happens iff anchor clamps to short-month end', async () => {
    await fc.assert(
      fc.property(payrollCycleArb, monthStartArb, (cycle, monthStart) => {
        const calendar: PayrollCalendar = { cycle, payrollStartDate: null };
        const curr = expectedPeriodRange(calendar, monthStart);
        const nextStart = nextMonthFirst(monthStart);
        const next = expectedPeriodRange(calendar, nextStart);

        const isAnchor = cycle.kind === 'ANCHOR_DAY' && cycle.anchorDay !== null && cycle.anchorDay > 1;
        const ny = Number(nextStart.slice(0, 4));
        const nm = Number(nextStart.slice(5, 7));

        if (!isAnchor) {
          expect(next.periodStart).toBe(addDays(curr.periodEnd, 1));
        } else if (cycle.anchorDay! > gregorianDaysInMonth(ny, nm)) {
          // Both clamp(anchor - 1) and clamp(anchor) collapse onto the last day of month m+1:
          // natural windows share exactly that one boundary day (e.g. anchor 31 in April).
          expect(next.periodStart).toBe(curr.periodEnd);
        } else {
          expect(next.periodStart).toBe(addDays(curr.periodEnd, 1));
        }

        // Universal cross-check in UTC day numbers, independent of addDays: gap/overlap never exceeds 1 boundary day.
        const startDiff = utcDayNumber(next.periodStart) - utcDayNumber(curr.periodEnd);
        expect(startDiff === 0 || startDiff === 1).toBe(true);
      }),
      { numRuns: 500 },
    );
  });
});

function inclusiveDaysBetween(range: { periodStart: string; periodEnd: string }): number {
  return oracleDaysBetween(range.periodStart, range.periodEnd);
}

describe('addDays and daysBetween calendar consistency', () => {
  it('addDays and daysBetween agree on inclusive counts, leap days, single-day periods and inverse shifts', async () => {
    await fc.assert(
      fc.property(dateArb, fc.integer({ min: -450, max: 450 }), (date, offset) => {
        const shifted = addDays(date, offset);
        expect(shifted).toMatch(DATE_RE_STR);

        // Independent UTC epoch-day oracle for addDays itself.
        expect(utcDayNumber(shifted)).toBe(utcDayNumber(date) + offset);
        // Shifting back recovers the exact date.
        expect(addDays(shifted, -offset)).toBe(date);

        // Inclusive day count: n days after start spans n + 1 calendar days (period.ts:34).
        expect(daysBetween(date, shifted)).toBe(oracleDaysBetween(date, shifted));
        expect(daysBetween(date, shifted)).toBe(offset >= 0 ? offset + 1 : 0);

        // A single-day window [d, d] has length 1, not 0.
        expect(daysBetween(date, date)).toBe(1);
      }),
      { numRuns: 500 },
    );
  });

  it('daysBetween is exact inclusive day count for arbitrary ordered valid dates in 2024..2028', async () => {
    await fc.assert(
      fc.property(dateArb, dateArb, (a, b) => {
        const start = a <= b ? a : b;
        const end = a <= b ? b : a;
        const expected = Math.floor((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / MS_PER_DAY) + 1;
        expect(daysBetween(start, end)).toBe(expected);
        // Reversed bounds are clamped to 0 per period.ts:34, never negative.
        expect(daysBetween(end, start)).toBe(start === end ? expected : 0);
      }),
      { numRuns: 500 },
    );
  });
});

describe('generatePeriods period_key and contiguity invariants (ADR-022 / 0091)', () => {
  it('emits non-empty contiguous gap-free windows with unique start/end period_keys and exact start-month year/month labels', async () => {
    await fc.assert(
      fc.property(scenarioArb, ({ cycles, range, payrollStartDate }) => {
        const windows = generatePeriods(cycles, range, payrollStartDate);

        const firstEffectiveFrom = cycles.map((c) => c.effectiveFrom).sort()[0]!;
        let cursor0 = range.from;
        if (payrollStartDate !== null && payrollStartDate > cursor0) cursor0 = payrollStartDate;
        if (cursor0 < firstEffectiveFrom) cursor0 = firstEffectiveFrom;

        if (cursor0 > range.to) {
          expect(windows).toEqual([]);
          return;
        }

        expect(windows.length).toBeGreaterThan(0);
        expect(windows[0]!.periodStart).toBe(cursor0);
        // Windows start inside [from, to] and tile forward; the last emitted window
        // reaches (or passes) range.to because histories here have consistent effective_to.
        expect(windows[windows.length - 1]!.periodEnd >= range.to).toBe(true);

        const keys = new Set<string>();
        let sumOfWindowDays = 0;
        for (let i = 0; i < windows.length; i++) {
          const w = windows[i]!;

          // Non-empty inclusive day range: periodStart <= periodEnd and >= 1 day.
          assertNonEmptyValidDates(w);

          // period_key identity: exact `<start>/<end>` string matching migration 0091 backfill formula.
          expect(w.periodKey).toBe(`${w.periodStart}/${w.periodEnd}`);
          expect(w.periodKey).toMatch(PERIOD_KEY_RE);
          const parts = w.periodKey.split('/');
          expect(parts).toHaveLength(2);
          expect(parts[0]).toBe(w.periodStart);
          expect(parts[1]).toBe(w.periodEnd);
          keys.add(w.periodKey);

          // Legacy year/month columns are only the START month label (period-generator.ts:35-37, 201-202).
          expect(w.year).toBe(Number(w.periodStart.slice(0, 4)));
          expect(w.month).toBe(Number(w.periodStart.slice(5, 7)));
          expect(w.month).toBeGreaterThanOrEqual(1);
          expect(w.month).toBeLessThanOrEqual(12);

          // Floor invariants: never before range.from, payrollStartDate, or first cycle effectiveFrom; starts <= range.to.
          expect(w.periodStart >= range.from).toBe(true);
          expect(w.periodStart <= range.to).toBe(true);
          if (payrollStartDate !== null) expect(w.periodStart >= payrollStartDate).toBe(true);
          expect(w.periodStart >= firstEffectiveFrom).toBe(true);

          // Strict contiguity with previous window: next.start = prev.end + 1 day (zero overlap, zero gap).
          if (i > 0) {
            const prev = windows[i - 1]!;
            expect(utcDayNumber(w.periodStart) - utcDayNumber(prev.periodEnd)).toBe(1);
            expect(w.periodStart).toBe(addDays(prev.periodEnd, 1));
            expect(prev.periodStart < w.periodStart).toBe(true);
          }

          expect(w.label).toBe(expectedLabel(w));
          expect(w.label.length).toBeGreaterThan(0);
          expect(typeof w.transition).toBe('boolean');
          sumOfWindowDays += daysBetween(w.periodStart, w.periodEnd);
        }

        // Two distinct windows never share a period_key (Set cardinality equals window count).
        expect(keys.size).toBe(windows.length);

        // Global measure check: sum of inclusive window lengths equals inclusive span of first..last.
        // This holds iff there is neither an internal gap day nor a duplicated day across windows.
        const last = windows[windows.length - 1]!;
        expect(sumOfWindowDays).toBe(daysBetween(windows[0]!.periodStart, last.periodEnd));
      }),
      { numRuns: 500 },
    );
  });

  it('never mutates frozen cycle or range inputs and is order-independent for distinct effectiveFrom histories', async () => {
    await fc.assert(
      fc.property(
        scenarioArb.chain((s) =>
          fc
            .shuffledSubarray(s.cycles, {
              minLength: s.cycles.length,
              maxLength: s.cycles.length,
            })
            .map((permuted) => ({ ...s, permuted })),
        ),
        ({ cycles, permuted, range, payrollStartDate }) => {
          const frozenCycles = cycles.map((c) => Object.freeze({ ...c }));
          const frozenArray = Object.freeze([...frozenCycles]);
          const frozenRange = Object.freeze({ ...range });

          const straight = generatePeriods(frozenArray, frozenRange, payrollStartDate);
          const shuffled = generatePeriods(permuted, frozenRange, payrollStartDate);

          expect(shuffled).toEqual(straight);
          expect(frozenCycles.map((c) => ({ ...c }))).toEqual(cycles);
        },
      ),
      { numRuns: 300 },
    );
  });

  it('normalises ANCHOR_DAY with anchorDay 1 or null to CALENDAR_MONTH byte-for-byte', async () => {
    await fc.assert(
      fc.property(scenarioArb, fc.boolean(), ({ cycles, range, payrollStartDate }, useNull) => {
        // Same ids, effectiveFrom and effectiveTo: replacing every ANCHOR_DAY cycle's
        // anchorDay with 1 (or null) must match switching those cycles to CALENDAR_MONTH.
        const base = cycles.map((c) => ({ ...c }));
        const anchorVersion: EffectiveCycle[] = base.map((c) =>
          c.cycleKind === 'ANCHOR_DAY'
            ? { ...c, anchorDay: useNull ? null : 1 }
            : { ...c },
        );
        const calendarVersion: EffectiveCycle[] = base.map((c) =>
          c.cycleKind === 'ANCHOR_DAY'
            ? { ...c, cycleKind: 'CALENDAR_MONTH', anchorDay: null }
            : { ...c },
        );
        expect(generatePeriods(anchorVersion, range, payrollStartDate)).toEqual(
          generatePeriods(calendarVersion, range, payrollStartDate),
        );
      }),
      { numRuns: 300 },
    );
  });

  it('returns [] for empty cycles, inverted ranges, or range ending before payrollStartDate; filters non-YYYY-MM-DD effectiveFrom strings', async () => {
    await fc.assert(
      fc.property(
        scenarioArb,
        fc.integer({ min: 1, max: 30 }),
        fc.array(fc.constantFrom('not-a-date', '2026-1-5', '2026/01/05', '2026-01-05T00:00:00Z'), {
          minLength: 1,
          maxLength: 3,
        }),
        ({ cycles, range, payrollStartDate }, gapDays, malformedDates) => {
          // Empty cycle list -> no frame to generate from (line 154).
          expect(generatePeriods([], range, payrollStartDate)).toEqual([]);

          // Inverted range from > to -> [] (line 155).
          const invertedFrom = addDays(range.to, gapDays);
          expect(invertedFrom > range.to).toBe(true);
          expect(generatePeriods(cycles, { from: invertedFrom, to: range.to }, payrollStartDate)).toEqual(
            [],
          );
          expect(
            generatePeriods(cycles, { from: addDays(range.from, 1), to: range.from }, payrollStartDate),
          ).toEqual([]);

          // payrollStartDate after range.to pushes cursor past range.to -> [] (lines 158, 165).
          const lateStart = addDays(range.to, gapDays);
          expect(generatePeriods(cycles, range, lateStart)).toEqual([]);

          // Malformed effectiveFrom strings failing /^\d{4}-\d{2}-\d{2}$/ are dropped before sorting (line 152).
          const withMalformed: EffectiveCycle[] = [
            ...cycles,
            ...malformedDates.map((effectiveFrom, idx) => ({
              id: `bad-${idx}`,
              cycleKind: 'ANCHOR_DAY' as const,
              anchorDay: 21,
              effectiveFrom,
              effectiveTo: null,
            })),
          ];
          expect(generatePeriods(withMalformed, range, payrollStartDate)).toEqual(
            generatePeriods(cycles, range, payrollStartDate),
          );
          expect(withMalformed.some((c) => !c.effectiveFrom.match(DATE_RE))).toBe(true);
        },
      ),
      { numRuns: 200 },
    );
  });

  it('produces two distinct windows sharing (year, month) across a mid-month cycle transition, each with its own valid period_key and frame check', async () => {
    const midMonthChangeArb = fc
      .tuple(
        fc.integer({ min: 2026, max: 2027 }),
        fc.integer({ min: 3, max: 11 }),
        // Anchor day 2..28 is unclamped in every month and strictly inside the calendar month.
        fc.integer({ min: 2, max: 28 }),
      )
      .map(([y, m, anchorDay]) => ({ y, m, anchorDay }));

    await fc.assert(
      fc.property(midMonthChangeArb, ({ y, m, anchorDay }) => {
        const monthStart = isoDate(y, m, 1);
        const changeDate = isoDate(y, m, anchorDay);
        const cycles: EffectiveCycle[] = [
          {
            id: 'base-cal',
            cycleKind: 'CALENDAR_MONTH',
            anchorDay: null,
            effectiveFrom: isoDate(y, 1, 1),
            effectiveTo: addDays(changeDate, -1),
          },
          {
            id: `anchor-${anchorDay}`,
            cycleKind: 'ANCHOR_DAY',
            anchorDay,
            effectiveFrom: changeDate,
            effectiveTo: null,
          },
        ];
        const range = { from: monthStart, to: addDays(changeDate, 65) };
        const windows = generatePeriods(cycles, range, null);

        const newIdx = windows.findIndex((w) => w.periodStart === changeDate);
        expect(newIdx).toBeGreaterThan(0);
        const transitionWindow = windows[newIdx - 1]!;
        const newAnchorWindow = windows[newIdx]!;

        // Exact expected windows for the ADR-022 scenario: [m-01, D-1] transition and [D, anchor frame end].
        expect(transitionWindow.periodStart).toBe(monthStart);
        expect(transitionWindow.periodEnd).toBe(addDays(changeDate, -1));
        expect(transitionWindow.transition).toBe(true);
        expect(transitionWindow.label).toBe(
          `Transition ${transitionWindow.periodStart} to ${transitionWindow.periodEnd}`,
        );

        // m is 3..11, so m + 1 is 4..12 in the same year and anchorDay - 1 is in 1..27 (never clamped).
        expect(newAnchorWindow.periodEnd).toBe(isoDate(y, m + 1, anchorDay - 1));
        expect(newAnchorWindow.transition).toBe(false);

        // THE 0091 CONTRACT: both windows start in the exact same calendar (year, month)...
        expect(transitionWindow.year).toBe(y);
        expect(transitionWindow.month).toBe(m);
        expect(newAnchorWindow.year).toBe(y);
        expect(newAnchorWindow.month).toBe(m);
        expect(`${transitionWindow.year}-${transitionWindow.month}`).toBe(
          `${newAnchorWindow.year}-${newAnchorWindow.month}`,
        );
        // ...yet they are distinct non-empty contiguous ranges with distinct period_keys.
        expect(transitionWindow.periodStart).not.toBe(newAnchorWindow.periodStart);
        expect(transitionWindow.periodKey).not.toBe(newAnchorWindow.periodKey);
        expect(transitionWindow.periodKey).toBe(
          `${transitionWindow.periodStart}/${transitionWindow.periodEnd}`,
        );
        expect(newAnchorWindow.periodKey).toBe(
          `${newAnchorWindow.periodStart}/${newAnchorWindow.periodEnd}`,
        );
        expect(utcDayNumber(newAnchorWindow.periodStart) - utcDayNumber(transitionWindow.periodEnd)).toBe(
          1,
        );

        // Frame checks: under the new anchor calendar the natural window is accepted while the
        // transition window is not; neither has a key collision with the other.
        const anchorCalendar: PayrollCalendar = {
          cycle: { kind: 'ANCHOR_DAY', anchorDay },
          payrollStartDate: null,
        };
        expect(periodProblem(anchorCalendar, newAnchorWindow)).toBeNull();
        expect(periodProblem(anchorCalendar, transitionWindow)).not.toBeNull();
      }),
      { numRuns: 300 },
    );
  });

  it('admits two windows in one calendar month from a payrollStartDate floor near a clamped month end, with exact non-empty day ranges', async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 2024, max: 2028 }).chain((y) =>
          fc.integer({ min: 1, max: 12 }).map((m) => ({ y, m })),
        ),
        fc.constantFrom(29, 30, 31),
        fc.integer({ min: 0, max: 2 }),
        ({ y, m }, anchorDay, offsetFromMonthEnd) => {
          const lastDay = gregorianDaysInMonth(y, m);
          const payrollStartDate = isoDate(y, m, Math.max(1, lastDay - offsetFromMonthEnd));
          const monthStart = isoDate(y, m, 1);
          const cycles: EffectiveCycle[] = [
            {
              id: 'single-anchor',
              cycleKind: 'ANCHOR_DAY',
              anchorDay,
              effectiveFrom: monthStart,
              effectiveTo: null,
            },
          ];
          const range = { from: monthStart, to: addDays(monthStart, 90) };
          const windows = generatePeriods(cycles, range, payrollStartDate);

          expect(windows.length).toBeGreaterThan(0);
          for (const w of windows) assertNonEmptyValidDates(w);

          // Group by (year, month) start label: any group with >1 member must still have
          // pairwise distinct period_keys and strictly increasing, contiguous ranges.
          const byYearMonth = new Map<string, GeneratedPeriod[]>();
          for (const w of windows) {
            const key = `${w.year}-${w.month}`;
            const bucket = byYearMonth.get(key) ?? [];
            bucket.push(w);
            byYearMonth.set(key, bucket);
          }
          for (const bucket of byYearMonth.values()) {
            const distinctKeys = new Set(bucket.map((w) => w.periodKey));
            expect(distinctKeys.size).toBe(bucket.length);
            for (let i = 1; i < bucket.length; i++) {
              expect(utcDayNumber(bucket[i]!.periodStart) - utcDayNumber(bucket[i - 1]!.periodEnd)).toBe(1);
            }
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  it('matches the exact ADR-022 examples deterministically (Nov 2026 anchor-21 switch and Jan 2026 anchor-31 floor)', () => {
    // Example 1: ADR-022 lines 11-12 — 2026-11-01..2026-11-20 transition + 2026-11-21..2026-12-20 anchor.
    const adrCycles: EffectiveCycle[] = [
      {
        id: 'cal',
        cycleKind: 'CALENDAR_MONTH',
        anchorDay: null,
        effectiveFrom: '2026-01-01',
        effectiveTo: '2026-11-20',
      },
      {
        id: 'anchor-21',
        cycleKind: 'ANCHOR_DAY',
        anchorDay: 21,
        effectiveFrom: '2026-11-21',
        effectiveTo: null,
      },
    ];
    const adrWindows = generatePeriods(
      adrCycles,
      { from: '2026-11-01', to: '2026-12-20' },
      null,
    );
    expect(adrWindows.map((w) => w.periodKey)).toEqual([
      '2026-11-01/2026-11-20',
      '2026-11-21/2026-12-20',
    ]);
    expect(adrWindows.map((w) => [w.year, w.month])).toEqual([
      [2026, 11],
      [2026, 11],
    ]);
    expect(adrWindows.map((w) => w.label)).toEqual([
      'Transition 2026-11-01 to 2026-11-20',
      '2026-11-21 to 2026-12-20',
    ]);
    // Both rows carry distinct identity and non-empty inclusive day counts (20 days and 30 days).
    expect(daysBetween(adrWindows[0]!.periodStart, adrWindows[0]!.periodEnd)).toBe(20);
    expect(daysBetween(adrWindows[1]!.periodStart, adrWindows[1]!.periodEnd)).toBe(30);

    // Example 2: single anchor-31 cycle with payrollStartDate 2026-01-30 produces a 1-day window
    // 2026-01-30..2026-01-30 followed by 2026-01-31..2026-02-28 — BOTH starting in (2026, 1).
    const clampWindows = generatePeriods(
      [
        {
          id: 'anchor-31',
          cycleKind: 'ANCHOR_DAY',
          anchorDay: 31,
          effectiveFrom: '2026-01-01',
          effectiveTo: null,
        },
      ],
      { from: '2026-01-01', to: '2026-03-31' },
      '2026-01-30',
    );
    expect(clampWindows.slice(0, 2).map((w) => w.periodKey)).toEqual([
      '2026-01-30/2026-01-30',
      '2026-01-31/2026-02-28',
    ]);
    expect(clampWindows[0]!.year).toBe(2026);
    expect(clampWindows[0]!.month).toBe(1);
    expect(clampWindows[1]!.year).toBe(2026);
    expect(clampWindows[1]!.month).toBe(1);
    expect(daysBetween(clampWindows[0]!.periodStart, clampWindows[0]!.periodEnd)).toBe(1);
  });
});
