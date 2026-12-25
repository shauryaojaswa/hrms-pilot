/**
 * Pure property tests (Lane D): payroll calendar triple — daysInMonth, expectedPeriodRange, periodProblem.
 *
 * Pure in-memory only: no DB, no HTTP, no Nest app, no ports, no files.
 * fast-check@5: every fc.assert returns a Promise and is awaited inside an async `it`.
 */
import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import {
  daysInMonth,
  expectedPeriodRange,
  periodProblem,
  type PayrollCalendar,
  type PayrollCycle,
  type PeriodRange,
} from '../src/payroll/payroll-calendar.js';

const RUNS = 300;
const DAY_MS = 86_400_000;

// ---------------------------------------------------------------------------
// Independent calendar / ISO helpers (never call the module under test)
// ---------------------------------------------------------------------------

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function isLeapYear(y: number): boolean {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
}

function indepDaysInMonth(y: number, m: number): number {
  switch (m) {
    case 1:
      return 31;
    case 2:
      return isLeapYear(y) ? 29 : 28;
    case 3:
      return 31;
    case 4:
      return 30;
    case 5:
      return 31;
    case 6:
      return 30;
    case 7:
      return 31;
    case 8:
      return 31;
    case 9:
      return 30;
    case 10:
      return 31;
    case 11:
      return 30;
    case 12:
      return 31;
    default:
      return 0;
  }
}

function iso(y: number, m: number, d: number): string {
  return `${String(y).padStart(4, '0')}-${pad2(m)}-${pad2(d)}`;
}

function monthStartOf(y: number, m: number): string {
  return iso(y, m, 1);
}

function isRealDate(y: number, m: number, d: number): boolean {
  if (!Number.isInteger(y) || y < 1 || y > 9999) return false;
  if (!Number.isInteger(m) || m < 1 || m > 12) return false;
  if (!Number.isInteger(d) || d < 1) return false;
  return d <= indepDaysInMonth(y, m);
}

function utcMs(isoDate: string): number {
  const y = Number(isoDate.slice(0, 4));
  const m = Number(isoDate.slice(5, 7));
  const d = Number(isoDate.slice(8, 10));
  return Date.UTC(y, m - 1, d);
}

function addDays(isoDate: string, deltaDays: number): string {
  const y = Number(isoDate.slice(0, 4));
  const m = Number(isoDate.slice(5, 7));
  const d = Number(isoDate.slice(8, 10));
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return iso(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}

function diffDays(fromIso: string, toIso: string): number {
  return Math.round((utcMs(toIso) - utcMs(fromIso)) / DAY_MS);
}

function monthShift(year: number, month: number, deltaMonths: number): { year: number; month: number } {
  const total = year * 12 + (month - 1) + deltaMonths;
  return { year: Math.floor(total / 12), month: (total % 12) + 1 };
}

function shiftMonthStart(monthStart: string, deltaMonths: number): string {
  const y = Number(monthStart.slice(0, 4));
  const m = Number(monthStart.slice(5, 7));
  const s = monthShift(y, m, deltaMonths);
  return monthStartOf(s.year, s.month);
}

function indepNaturalFrame(
  cycle: PayrollCycle | null | undefined,
  monthStart: string,
): PeriodRange {
  const y = Number(monthStart.slice(0, 4));
  const m = Number(monthStart.slice(5, 7));
  if (cycle && cycle.kind === 'ANCHOR_DAY' && cycle.anchorDay !== null && cycle.anchorDay > 1) {
    const a = cycle.anchorDay;
    const next = monthShift(y, m, 1);
    const startDay = Math.min(a, indepDaysInMonth(y, m));
    const endDay = Math.min(a - 1, indepDaysInMonth(next.year, next.month));
    return { periodStart: iso(y, m, startDay), periodEnd: iso(next.year, next.month, endDay) };
  }
  return { periodStart: monthStartOf(y, m), periodEnd: iso(y, m, indepDaysInMonth(y, m)) };
}

function indepExpectedRange(calendar: PayrollCalendar, monthStart: string): PeriodRange {
  const natural = indepNaturalFrame(calendar.cycle ?? null, monthStart);
  const floor = calendar.payrollStartDate ?? null;
  if (floor !== null && floor !== '') {
    if (floor <= natural.periodEnd && floor > natural.periodStart) {
      return { periodStart: floor, periodEnd: natural.periodEnd };
    }
  }
  return { periodStart: natural.periodStart, periodEnd: natural.periodEnd };
}

type ProblemKind = 'floor' | 'ok' | 'cycle';

function indepProblemKind(calendar: PayrollCalendar, p: PeriodRange): ProblemKind {
  const floor = calendar.payrollStartDate ?? null;
  if (floor !== null && floor !== '' && p.periodEnd < floor) return 'floor';

  const y = Number(p.periodStart.slice(0, 4));
  const m = Number(p.periodStart.slice(5, 7));
  const curMs = monthStartOf(y, m);
  const prevMs = shiftMonthStart(curMs, -1);
  const cur = indepExpectedRange(calendar, curMs);
  const prev = indepExpectedRange(calendar, prevMs);
  const matches = (r: PeriodRange) =>
    r.periodStart === p.periodStart && r.periodEnd === p.periodEnd;
  return matches(cur) || matches(prev) ? 'ok' : 'cycle';
}

function assertProblemContract(
  calendar: PayrollCalendar,
  p: PeriodRange,
  problem: string | null,
): void {
  const kind = indepProblemKind(calendar, p);
  const floor = calendar.payrollStartDate ?? null;

  if (kind === 'floor') {
    expect(typeof problem).toBe('string');
    const msg = problem as string;
    expect(msg.length).toBeGreaterThan(0);
    expect(msg).toBe(
      `the period ${p.periodStart}..${p.periodEnd} ends before the company's ` +
        `payroll start date ${floor ?? ''}`,
    );
    expect(msg).toContain(`${p.periodStart}..${p.periodEnd}`);
    expect(msg).toContain(String(floor));
    return;
  }

  if (kind === 'ok') {
    expect(problem).toBeNull();
    return;
  }

  expect(typeof problem).toBe('string');
  const msg = problem as string;
  expect(msg.length).toBeGreaterThan(0);
  const y = Number(p.periodStart.slice(0, 4));
  const m = Number(p.periodStart.slice(5, 7));
  const cur = indepExpectedRange(calendar, monthStartOf(y, m));
  expect(msg).toContain(`${p.periodStart}..${p.periodEnd}`);
  expect(msg).toContain(`${cur.periodStart}..${cur.periodEnd}`);
  expect(msg).toContain(`starts in ${p.periodStart.slice(0, 7)}`);

  const cycle = calendar.cycle ?? { kind: 'CALENDAR_MONTH', anchorDay: null };
  const label =
    cycle.kind === 'ANCHOR_DAY' && cycle.anchorDay !== null
      ? `ANCHOR_DAY ${cycle.anchorDay}`
      : 'CALENDAR_MONTH';
  expect(msg).toContain(`the company's payroll cycle is ${label},`);
}

// ---------------------------------------------------------------------------
// Arbitraries
// ---------------------------------------------------------------------------

const cycleArb: fc.Arbitrary<PayrollCycle> = fc.oneof(
  fc.constant({ kind: 'CALENDAR_MONTH' as const, anchorDay: null }),
  fc
    .integer({ min: 1, max: 31 })
    .map((anchorDay) => ({ kind: 'ANCHOR_DAY' as const, anchorDay })),
);

const cycleFieldArb: fc.Arbitrary<PayrollCycle | null | undefined> = fc.oneof(
  { weight: 8, arbitrary: cycleArb },
  { weight: 1, arbitrary: fc.constant(null) },
  { weight: 1, arbitrary: fc.constant(undefined) },
);

function isoDateArbIn(yMin: number, yMax: number) {
  return fc
    .tuple(
      fc.integer({ min: yMin, max: yMax }),
      fc.integer({ min: 1, max: 12 }),
      fc.integer({ min: 1, max: 31 }),
    )
    .filter(([y, m, d]) => isRealDate(y, m, d))
    .map(([y, m, d]) => iso(y, m, d));
}

function monthStartArbIn(yMin: number, yMax: number) {
  return fc
    .tuple(fc.integer({ min: yMin, max: yMax }), fc.integer({ min: 1, max: 12 }))
    .map(([y, m]) => monthStartOf(y, m));
}

function calendarArbIn(floorMinYear: number, floorMaxYear: number) {
  return fc
    .tuple(cycleFieldArb, fc.option(isoDateArbIn(floorMinYear, floorMaxYear), { nil: null }))
    .map(([cycle, payrollStartDate]) => ({ cycle, payrollStartDate }) as PayrollCalendar);
}

type Pair = { calendar: PayrollCalendar; monthStart: string };

/**
 * Mixes uniform floors with frame-targeted floors so every interesting region
 * (in-frame shortening, next-month roll, exact boundary, past end, null floor)
 * is hit many times within numRuns.
 */
function pairArbWithFloors(floorMinYear = 2022, floorMaxYear = 2033): fc.Arbitrary<Pair> {
  return fc
    .tuple(
      cycleFieldArb,
      monthStartArbIn(2023, 2032),
      fc.integer({ min: 0, max: 7 }),
      fc.integer({ min: 0, max: 80 }),
      fc.integer({ min: 0, max: 100_000 }),
    )
    .map(([cycle, monthStart, mode, smallOff, largeOff]) => {
      const natural = indepNaturalFrame(cycle ?? null, monthStart);
      const frameDays = diffDays(natural.periodStart, natural.periodEnd) + 1;
      let floor: string | null;
      switch (mode) {
        case 0:
          floor = null;
          break;
        case 1:
          floor = addDays(natural.periodStart, smallOff % frameDays);
          break;
        case 2:
          floor = addDays(natural.periodStart, -1 - (smallOff % 25));
          break;
        case 3:
          floor = addDays(natural.periodEnd, 1 + (smallOff % 40));
          break;
        case 4:
          floor = natural.periodEnd;
          break;
        case 5:
          floor = addDays(natural.periodEnd, 1);
          break;
        case 6:
          floor = natural.periodStart;
          break;
        default: {
          const base = `${floorMinYear}-01-01`;
          const totalDays = diffDays(base, `${floorMaxYear}-12-31`) + 1;
          floor = addDays(base, largeOff % totalDays);
          break;
        }
      }
      return { calendar: { cycle, payrollStartDate: floor }, monthStart };
    });
}

function isDeepFrozenValue(v: unknown, seen = new Set<object>()): void {
  if (v !== null && typeof v === 'object' && !seen.has(v)) {
    seen.add(v);
    Object.freeze(v);
    for (const val of Object.values(v)) isDeepFrozenValue(val, seen);
  }
}

// ---------------------------------------------------------------------------

describe('daysInMonth properties', () => {
  it('matches independent Gregorian month lengths across leap and century years', async () => {
    const arb = fc.tuple(
      fc.integer({ min: 1900, max: 2200 }),
      fc.oneof(fc.integer({ min: 1, max: 12 }), fc.constant(2)),
    );
    await fc.assert(
      fc.property(arb, ([year, month]) => {
        const d = daysInMonth(year, month);
        expect(d).toBe(indepDaysInMonth(year, month));
        expect(d).toBeGreaterThanOrEqual(month === 2 ? 28 : 30);
        expect(d).toBeLessThanOrEqual(31);
      }),
      { numRuns: RUNS },
    );
  });
});

describe('expectedPeriodRange properties', () => {
  it('matches independent frame+floor oracle, keeps natural periodEnd and periodStart <= periodEnd', async () => {
    await fc.assert(
      fc.property(pairArbWithFloors(2022, 2033), ({ calendar, monthStart }) => {
        const r = expectedPeriodRange(calendar, monthStart);
        const natural = indepNaturalFrame(calendar.cycle ?? null, monthStart);

        expect(r).toEqual(indepExpectedRange(calendar, monthStart));
        expect(r.periodEnd).toBe(natural.periodEnd);
        expect(
          r.periodEnd,
        ).toBe(
          expectedPeriodRange(
            { cycle: calendar.cycle ?? null, payrollStartDate: null },
            monthStart,
          ).periodEnd,
        );
        expect(r.periodStart <= r.periodEnd).toBe(true);
        expect(r.periodStart).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(r.periodEnd).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(
          isRealDate(
            Number(r.periodStart.slice(0, 4)),
            Number(r.periodStart.slice(5, 7)),
            Number(r.periodStart.slice(8, 10)),
          ),
        ).toBe(true);
        // Floor can never move periodStart into a month earlier than the frame month.
        expect(r.periodStart.slice(0, 7) >= monthStart.slice(0, 7)).toBe(true);

        // Anchor 1 is documented to be exactly a calendar month.
        const calMonth = expectedPeriodRange(
          {
            cycle: { kind: 'CALENDAR_MONTH', anchorDay: null },
            payrollStartDate: calendar.payrollStartDate ?? null,
          },
          monthStart,
        );
        expect(
          expectedPeriodRange(
            {
              cycle: { kind: 'ANCHOR_DAY', anchorDay: 1 },
              payrollStartDate: calendar.payrollStartDate ?? null,
            },
            monthStart,
          ),
        ).toEqual(calMonth);
      }),
      { numRuns: RUNS },
    );
  });

  it('satisfies the three-way iff contract with periodProblem on expected ranges', async () => {
    await fc.assert(
      fc.property(pairArbWithFloors(2022, 2033), ({ calendar, monthStart }) => {
        const r = expectedPeriodRange(calendar, monthStart);
        const payrollStartDate = calendar.payrollStartDate ?? null;
        const floorRefused =
          payrollStartDate !== null && r.periodEnd < payrollStartDate;

        const problem = periodProblem(calendar, r);
        expect(problem === null).toBe(!floorRefused);
        assertProblemContract(calendar, r, problem);
      }),
      { numRuns: RUNS },
    );
  });

  it('applies the exact floor partition: before start -> natural OK, inside -> floor start OK, after end -> floor refusal', async () => {
    await fc.assert(
      fc.property(
        fc.tuple(
          cycleArb,
          monthStartArbIn(2023, 2032),
          isoDateArbIn(2020, 2040),
        ),
        ([cycle, monthStart, floor]) => {
          const calendar: PayrollCalendar = { cycle, payrollStartDate: floor };
          const natural = indepNaturalFrame(cycle, monthStart);
          const r = expectedPeriodRange(calendar, monthStart);

          expect(() => periodProblem(calendar, r)).not.toThrow();
          const problem = periodProblem(calendar, r);
          expect(r.periodEnd).toBe(natural.periodEnd);

          if (floor < natural.periodStart) {
            expect(r).toEqual(natural);
            expect(problem).toBeNull();
          } else if (floor > natural.periodEnd) {
            expect(r).toEqual(natural);
            expect(problem).not.toBeNull();
            expect(typeof problem).toBe('string');
            expect((problem as string).length).toBeGreaterThan(0);
            expect(problem).toContain(floor);
            expect(problem).toContain(`${r.periodStart}..${r.periodEnd}`);
          } else {
            expect(r).toEqual({ periodStart: floor, periodEnd: natural.periodEnd });
            expect(problem).toBeNull();
          }
        },
      ),
      { numRuns: RUNS },
    );
  });
});

describe('Finding A regression: floor-shifted windows rolling into the next calendar month', () => {
  const rolledPairArb: fc.Arbitrary<{ calendar: PayrollCalendar; monthStart: string; maxOffset: number }> =
    fc
      .tuple(
        fc.integer({ min: 2, max: 31 }),
        fc.integer({ min: 2023, max: 2032 }),
        fc.integer({ min: 1, max: 12 }),
        fc.integer({ min: 0, max: 60 }),
      )
      .map(([anchorDay, year, month, k]) => {
        const cycle: PayrollCycle = { kind: 'ANCHOR_DAY', anchorDay };
        const monthStart = monthStartOf(year, month);
        const natural = indepNaturalFrame(cycle, monthStart);
        const firstOfNextMonth = shiftMonthStart(monthStart, 1);
        const maxOffset = diffDays(firstOfNextMonth, natural.periodEnd); // >= 0
        const floor = addDays(firstOfNextMonth, k % (maxOffset + 1));
        return {
          calendar: { cycle, payrollStartDate: floor },
          monthStart,
          maxOffset,
        };
      });

  it('accepts 100% of rolled first windows whose periodStart lands in the next calendar month', async () => {
    await fc.assert(
      fc.property(rolledPairArb, ({ calendar, monthStart, maxOffset }) => {
        const floor = calendar.payrollStartDate as string;
        const r = expectedPeriodRange(calendar, monthStart);
        const nextMonthPrefix = shiftMonthStart(monthStart, 1).slice(0, 7);

        expect(maxOffset).toBeGreaterThanOrEqual(0);
        expect(r.periodStart).toBe(floor);
        expect(r.periodStart.slice(0, 7)).toBe(nextMonthPrefix);
        expect(r.periodStart.slice(0, 7)).not.toBe(monthStart.slice(0, 7));
        expect(r.periodStart <= r.periodEnd).toBe(true);
        expect(r).toEqual(indepExpectedRange(calendar, monthStart));

        expect(periodProblem(calendar, r)).toBeNull();
      }),
      { numRuns: RUNS },
    );
  });

  it('still refuses near-miss mutations of the rolled first window per the independent frame oracle', async () => {
    await fc.assert(
      fc.property(rolledPairArb, ({ calendar, monthStart }) => {
        const r = expectedPeriodRange(calendar, monthStart);
        const variants: PeriodRange[] = [
          { periodStart: addDays(r.periodStart, 1), periodEnd: r.periodEnd },
          { periodStart: addDays(r.periodStart, -1), periodEnd: r.periodEnd },
          { periodStart: r.periodStart, periodEnd: addDays(r.periodEnd, -1) },
          { periodStart: r.periodStart, periodEnd: addDays(r.periodEnd, 1) },
        ];

        for (const m of variants) {
          const problem = periodProblem(calendar, m);
          assertProblemContract(calendar, m, problem);
          if (indepProblemKind(calendar, m) !== 'ok') {
            expect(typeof problem).toBe('string');
            expect((problem as string).length).toBeGreaterThan(0);
          }
        }
      }),
      { numRuns: RUNS },
    );
  });
});

describe('periodProblem mutation, message, purity and oracle properties', () => {
  it('refuses one-day mutations that match no nearby frame and names requested/expected ranges in messages', async () => {
    type Delta = [number, number];
    const deltas: Delta[] = [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
      [1, -1],
      [-1, 1],
    ];

    const nearbyKeys = (calendar: PayrollCalendar, m: PeriodRange): Set<string> => {
      const y = Number(m.periodStart.slice(0, 4));
      const month = Number(m.periodStart.slice(5, 7));
      const curMs = monthStartOf(y, month);
      const keys = new Set<string>();
      for (const d of [-2, -1, 0, 1, 2]) {
        const r = expectedPeriodRange(calendar, shiftMonthStart(curMs, d));
        keys.add(`${r.periodStart}..${r.periodEnd}`);
      }
      return keys;
    };

    const caseArb = fc
      .tuple(pairArbWithFloors(2022, 2033), fc.constantFrom(...deltas))
      .map(([pair, [ds, de]]) => {
        const r = expectedPeriodRange(pair.calendar, pair.monthStart);
        const m: PeriodRange = {
          periodStart: addDays(r.periodStart, ds),
          periodEnd: addDays(r.periodEnd, de),
        };
        return { calendar: pair.calendar, m };
      })
      .filter(({ calendar, m }) => !nearbyKeys(calendar, m).has(`${m.periodStart}..${m.periodEnd}`));

    await fc.assert(
      fc.property(caseArb, ({ calendar, m }) => {
        const problem = periodProblem(calendar, m);
        expect(problem).not.toBeNull();
        expect(typeof problem).toBe('string');
        expect((problem as string).length).toBeGreaterThan(0);
        assertProblemContract(calendar, m, problem);
      }),
      { numRuns: RUNS },
    );
  });

  it('honours the strict floor boundary at exact payrollStartDate and one day before', async () => {
    type BoundaryCase = {
      calendar: PayrollCalendar;
      p: PeriodRange;
      expectFloorRefusal: boolean;
    };
    const arb: fc.Arbitrary<BoundaryCase> = fc
      .tuple(
        cycleArb,
        isoDateArbIn(2022, 2033),
        fc.constantFrom('equal', 'oneBefore', 'oneAfter'),
      )
      .chain(([cycle, floor, mode]) => {
        return isoDateArbIn(2022, 2033).map((start) => {
          const calendar: PayrollCalendar = { cycle, payrollStartDate: floor };
          if (mode === 'oneBefore') {
            return {
              calendar,
              p: { periodStart: start, periodEnd: addDays(floor, -1) },
              expectFloorRefusal: true,
            };
          }
          if (mode === 'oneAfter') {
            return {
              calendar,
              p: { periodStart: start, periodEnd: addDays(floor, 1) },
              expectFloorRefusal: false,
            };
          }
          return {
            calendar,
            p: { periodStart: start, periodEnd: floor },
            expectFloorRefusal: false,
          };
        });
      });

    await fc.assert(
      fc.property(arb, ({ calendar, p, expectFloorRefusal }) => {
        const problem = periodProblem(calendar, p);
        assertProblemContract(calendar, p, problem);
        if (expectFloorRefusal) {
          expect(problem).not.toBeNull();
          expect(problem).toContain(calendar.payrollStartDate as string);
          expect(problem).toContain('ends before');
        } else {
          expect(problem === null || !(problem as string).includes('ends before')).toBe(true);
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('matches the independent oracle on arbitrary PeriodRange pairs (ordered, unordered, cross-year spans)', async () => {
    const arb = fc.tuple(
      calendarArbIn(2020, 2040),
      isoDateArbIn(2020, 2040),
      isoDateArbIn(2020, 2040),
      fc.boolean(),
    );
    await fc.assert(
      fc.property(arb, ([calendar, a, b, orderAsGiven]) => {
        const p: PeriodRange = orderAsGiven
          ? { periodStart: a, periodEnd: b }
          : { periodStart: a <= b ? a : b, periodEnd: a <= b ? b : a };
        const problem = periodProblem(calendar, p);
        assertProblemContract(calendar, p, problem);
      }),
      { numRuns: RUNS },
    );
  });

  it('is deterministic and pure (never mutates deeply frozen inputs or returned ranges)', async () => {
    const arb = fc.tuple(
      calendarArbIn(2020, 2040),
      monthStartArbIn(2023, 2032),
      isoDateArbIn(2020, 2040),
      isoDateArbIn(2020, 2040),
    );

    await fc.assert(
      fc.property(arb, ([rawCal, monthStart, s, e]) => {
        const calendar: PayrollCalendar = {
          cycle: rawCal.cycle ? { ...rawCal.cycle } : rawCal.cycle,
          payrollStartDate: rawCal.payrollStartDate ?? null,
        };
        const p: PeriodRange = { periodStart: s, periodEnd: e };
        isDeepFrozenValue(calendar);
        isDeepFrozenValue(p);

        const p1 = periodProblem(calendar, p);
        const p2 = periodProblem(calendar, p);
        const p3 = periodProblem(calendar, p);
        expect(p2).toBe(p1);
        expect(p3).toBe(p1);
        expect(p1 === null || (typeof p1 === 'string' && p1.length > 0)).toBe(true);
        assertProblemContract(calendar, p, p1);

        const r1 = expectedPeriodRange(calendar, monthStart);
        const r2 = expectedPeriodRange(calendar, monthStart);
        expect(r2).toEqual(r1);
        expect(Object.keys(r1).sort()).toEqual(['periodEnd', 'periodStart']);
        // Mutating a returned range must not affect subsequent computations.
        r1.periodStart = 'mutated';
        r1.periodEnd = 'mutated';
        expect(expectedPeriodRange(calendar, monthStart)).toEqual(r2);
      }),
      { numRuns: RUNS },
    );
  });

  it('accepts or floor-refuses preceding-month frames consistently across January/December boundaries', async () => {
    const monthArb = fc.oneof(
      fc.integer({ min: 1, max: 12 }),
      fc.constant(1),
      fc.constant(12),
      fc.constant(2),
    );
    const arb = fc.tuple(
      calendarArbIn(2022, 2033),
      fc.integer({ min: 2023, max: 2032 }),
      monthArb,
    );

    await fc.assert(
      fc.property(arb, ([calendar, year, month]) => {
        const monthStart = monthStartOf(year, month);
        const prevMs = shiftMonthStart(monthStart, -1);
        const expectedPrevMs = monthShift(year, month, -1);
        expect(prevMs).toBe(monthStartOf(expectedPrevMs.year, expectedPrevMs.month));

        expect(expectedPeriodRange(calendar, prevMs)).toEqual(
          indepExpectedRange(calendar, prevMs),
        );
        const prevR = expectedPeriodRange(calendar, prevMs);
        const floor = calendar.payrollStartDate ?? null;
        const prevProblem = periodProblem(calendar, prevR);
        expect(prevProblem === null).toBe(!(floor !== null && prevR.periodEnd < floor));
        assertProblemContract(calendar, prevR, prevProblem);

        // The current month frame itself follows the same three-way contract.
        const curR = expectedPeriodRange(calendar, monthStart);
        const curProblem = periodProblem(calendar, curR);
        expect(curProblem === null).toBe(!(floor !== null && curR.periodEnd < floor));
        assertProblemContract(calendar, curR, curProblem);
      }),
      { numRuns: RUNS },
    );
  });

  it('treats default/null cycles and anchor-1 cycles equivalently for period acceptance', async () => {
    const arb = fc.tuple(
      fc.option(isoDateArbIn(2022, 2033), { nil: null }),
      monthStartArbIn(2023, 2032),
      isoDateArbIn(2020, 2040),
      isoDateArbIn(2020, 2040),
    );

    await fc.assert(
      fc.property(arb, ([payrollStartDate, monthStart, s, e]) => {
        const variants: PayrollCalendar[] = [
          { cycle: { kind: 'CALENDAR_MONTH', anchorDay: null }, payrollStartDate },
          { cycle: { kind: 'ANCHOR_DAY', anchorDay: 1 }, payrollStartDate },
          { cycle: { kind: 'ANCHOR_DAY', anchorDay: null }, payrollStartDate },
          { cycle: null, payrollStartDate },
          { payrollStartDate },
        ];
        const baseR = expectedPeriodRange(variants[0]!, monthStart);
        for (const v of variants) {
          expect(expectedPeriodRange(v, monthStart)).toEqual(baseR);
        }

        const requested: PeriodRange[] = [
          baseR,
          { periodStart: s, periodEnd: e },
          { periodStart: e, periodEnd: s },
        ];
        for (const req of requested) {
          const baseProblem = periodProblem(variants[0]!, req);
          for (const v of variants) {
            const problem = periodProblem(v, req);
            expect(problem === null).toBe(baseProblem === null);
            assertProblemContract(v, req, problem);
          }
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('never throws on arbitrary requested strings and always applies the string floor rule first', async () => {
    const weirdStringArb = fc.oneof(
      fc.string({ maxLength: 30 }),
      fc.constantFrom(
        '',
        'abc',
        '2026',
        '2026-13-40',
        '2026-01-01T00:00:00Z',
        '0000-00-00',
        '9999-12-31',
        ' 2026-05-10 ',
      ),
    );
    const arb = fc.tuple(
      calendarArbIn(2020, 2040),
      weirdStringArb,
      weirdStringArb,
    );

    await fc.assert(
      fc.property(arb, ([calendar, periodStart, periodEnd]) => {
        const requested: PeriodRange = { periodStart, periodEnd };
        const problem = periodProblem(calendar, requested);
        expect(problem === null || (typeof problem === 'string' && problem.length > 0)).toBe(true);

        const floor = calendar.payrollStartDate ?? null;
        if (floor !== null && periodEnd < floor) {
          expect(typeof problem).toBe('string');
          expect(problem).toContain(floor);
          expect(problem).toContain(`${periodStart}..${periodEnd}`);
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('checks adjacent frames (monthStart +/- 3) and their mutations against the independent cur/prev frame rule', async () => {
    type Delta = [number, number];
    const deltas: Delta[] = [
      [0, 0],
      [0, 0],
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
      [2, 0],
      [0, -2],
    ];

    const arb = fc
      .tuple(
        pairArbWithFloors(2022, 2033),
        fc.constantFrom(-3, -2, -1, 0, 1, 2, 3),
        fc.constantFrom(...deltas),
      )
      .map(([pair, frameOffset, [ds, de]]) => {
        const frameMs = shiftMonthStart(pair.monthStart, frameOffset);
        const base = expectedPeriodRange(pair.calendar, frameMs);
        const p: PeriodRange = {
          periodStart: addDays(base.periodStart, ds),
          periodEnd: addDays(base.periodEnd, de),
        };
        return { calendar: pair.calendar, p, isExactOriginalFrame: ds === 0 && de === 0 };
      });

    await fc.assert(
      fc.property(arb, ({ calendar, p, isExactOriginalFrame }) => {
        const problem = periodProblem(calendar, p);
        expect(problem).toBe(periodProblem(calendar, p));
        assertProblemContract(calendar, p, problem);

        if (isExactOriginalFrame) {
          const floor = calendar.payrollStartDate ?? null;
          expect(problem === null).toBe(!(floor !== null && p.periodEnd < floor));
        }
      }),
      { numRuns: RUNS },
    );
  });
});
