/**
 * RIGOROUS PAISA / MONEY AND PURE ENGINE ARITHMETIC PROPERTIES (in-memory only).
 *
 * Pure functions exercised (no DB, no network, no wall clock):
 *   - @hrms/money (`packages/money/src/index.ts`):
 *       paise, rupeesToPaise, paiseToRupeeString, formatINR, toDecimal, fromDecimal,
 *       round, roundToRupee, roundToTenRupees, roundDecimalToRupee,
 *       roundDecimalToTenRupees, sum, mulRate, div, MoneyError, RoundingMode.
 *   - @hrms/payroll-engine pure helpers:
 *       period.ts: lopWeight, computePeriodMath, computeSegmentPayableDays, daysBetween
 *       wages.ts: computeStatutoryWages, classOfCharacter (s.2(y)/s.2(88) 50% rule)
 *       arrears.ts: diffPayrollResults, arrearsToOneTimeEntries
 *   - computeEmployeePayroll on a SMALL budget (numRuns: 150) applied to real
 *     windows produced by the pure `generatePeriods` cycle generator, covering
 *     BALANCE vs COMPONENT_SUM and the opt-in short-period credit.
 *
 * All rounding oracles below are pure BigInt rational arithmetic — they never
 * call decimal.js — so a precision/float/double-rounding regression in money
 * math cannot hide behind a matching decimal.js computation.
 */
import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import {
  Decimal,
  MoneyError,
  RoundingMode,
  div,
  formatINR,
  fromDecimal,
  mulRate,
  paise,
  paiseToRupeeString,
  round,
  roundDecimalToRupee,
  roundDecimalToTenRupees,
  roundToRupee,
  roundToTenRupees,
  rupeesToPaise,
  sum,
  toDecimal,
  type Paise,
} from '@hrms/money';
import {
  VERIFIED_RULE_PACKS,
  arrearsToOneTimeEntries,
  classOfCharacter,
  computeAttendanceLopDays,
  computeEmployeePayroll,
  computePeriodMath,
  computeSegmentPayableDays,
  computeStatutoryWages,
  daysBetween,
  diffPayrollResults,
  lopWeight,
  type ArrearsResult,
  type AttendanceDay,
  type AttendanceSummary,
  type ComponentDef,
  type ComponentKind,
  type DayStatus,
  type EmployeeSnapshot,
  type PayrollLine,
  type PayrollPolicy,
  type PayrollResult,
  type RulePack,
  type WageCharacter,
  type WagesPayload,
} from '@hrms/payroll-engine';
import {
  generatePeriods,
  type EffectiveCycle,
} from '../../../../apps/api/src/payroll/period-generator.js';

// ───────────────────────── Independent pure-bigint oracles ─────────────────────────

function absBig(n: bigint): bigint {
  return n < 0n ? -n : n;
}

function absDecimalStringLessThan(a: Decimal, b: string): boolean {
  return a.abs().lt(b);
}

/** Exact rational rounding for num/den (den > 0) in all six Decimal rounding modes, using bigint only. */
function roundRationalOracle(num: bigint, den: bigint, mode: RoundingMode): bigint {
  if (den <= 0n) throw new Error('oracle denominator must be positive');
  const neg = num < 0n;
  const a = neg ? -num : num;
  const qAbs = a / den;
  const rem = a % den;
  switch (mode) {
    case RoundingMode.HALF_UP: {
      // Nearest integer, exact ties away from zero.
      const q = 2n * rem >= den ? qAbs + 1n : qAbs;
      return neg ? -q : q;
    }
    case RoundingMode.HALF_EVEN: {
      const twiceRem = 2n * rem;
      const bump = twiceRem > den || (twiceRem === den && qAbs % 2n !== 0n);
      const q = bump ? qAbs + 1n : qAbs;
      return neg ? -q : q;
    }
    case RoundingMode.FLOOR:
      if (!neg) return qAbs;
      return rem === 0n ? -qAbs : -qAbs - 1n;
    case RoundingMode.CEIL:
      if (!neg) return rem === 0n ? qAbs : qAbs + 1n;
      return -qAbs;
    case RoundingMode.DOWN:
      return neg ? -qAbs : qAbs;
    case RoundingMode.UP: {
      const q = rem === 0n ? qAbs : qAbs + 1n;
      return neg ? -q : q;
    }
  }
  throw new Error(`unknown rounding mode ${String(mode)}`);
}

/** Exact Decimal from integer `num` and decimal `scale` (pure string assembly, no float, no division). */
function scaledDecimal(num: bigint, scale: number): Decimal {
  if (scale === 0) return new Decimal(num.toString());
  const neg = num < 0n;
  const digits = (neg ? -num : num).toString().padStart(scale + 1, '0');
  const whole = digits.slice(0, digits.length - scale);
  const frac = digits.slice(digits.length - scale);
  return new Decimal(`${neg ? '-' : ''}${whole}.${frac}`);
}

/** Oracle for rounding a Decimal `num / 10^scale` (paise) to an integer multiple of `unitPaise` paise. */
function oracleRoundedPaise(
  num: bigint,
  scale: number,
  unitPaise: bigint,
  mode: RoundingMode,
): bigint {
  const units = roundRationalOracle(num, unitPaise * 10n ** BigInt(scale), mode);
  return units * unitPaise;
}

/** Parse a non-negative plain decimal string (e.g. '0.5') to an exact integer fraction. */
function decimalStringToFraction(text: string): { num: bigint; den: bigint } {
  const [intPart = '0', fracPart = ''] = text.split('.');
  return {
    num: BigInt(`${intPart}${fracPart}`),
    den: 10n ** BigInt(fracPart.length),
  };
}

function daysInGregorianMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function isoDate(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function utcDayCountInclusive(start: string, end: string): number {
  const y1 = Number(start.slice(0, 4));
  const m1 = Number(start.slice(5, 7));
  const d1 = Number(start.slice(8, 10));
  const y2 = Number(end.slice(0, 4));
  const m2 = Number(end.slice(5, 7));
  const d2 = Number(end.slice(8, 10));
  const diff = Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86_400_000);
  return diff < 0 ? 0 : diff + 1;
}

// ───────────────────────── Shared arbitraries & builders ─────────────────────────

const ALL_MODES: readonly RoundingMode[] = [
  RoundingMode.HALF_UP,
  RoundingMode.HALF_EVEN,
  RoundingMode.FLOOR,
  RoundingMode.CEIL,
  RoundingMode.DOWN,
  RoundingMode.UP,
];

const modeArb: fc.Arbitrary<RoundingMode> = fc.constantFrom(...ALL_MODES);

const num5Arb = fc.bigInt({ min: -1_000_000_000_000n, max: 1_000_000_000_000n });

/** Scale-4 integer numerators biased toward half-rupee (50 paise) multiples, where double rounding bites. */
const num4NearBoundaryArb: fc.Arbitrary<bigint> = fc.oneof(
  num5Arb.map((n) => n / 10n),
  fc
    .tuple(fc.integer({ min: -200_000, max: 200_000 }), fc.integer({ min: -40, max: 40 }))
    .map(([k, offset]) => BigInt(k) * 500_000n + BigInt(offset)),
  fc
    .tuple(fc.integer({ min: -100_000, max: 100_000 }), fc.integer({ min: -40, max: 40 }))
    .map(([k, offset]) => BigInt(k) * 5_000_000n + BigInt(offset)),
);

const paiseBigArb: fc.Arbitrary<Paise> = fc
  .bigInt({ min: -10_000_000_000n, max: 10_000_000_000n })
  .map((n) => paise(n));

const paiseNearRupeeArb: fc.Arbitrary<bigint> = fc
  .tuple(
    fc.integer({ min: -2_000_000, max: 2_000_000 }),
    fc.oneof(fc.integer({ min: 0, max: 99 }), fc.constantFrom(49, 50, 51, 0, 1, 99)),
  )
  .map(([q, frac]) => BigInt(q) * 100n + BigInt(frac));

function basePolicy(overrides: Partial<PayrollPolicy> = {}): PayrollPolicy {
  return {
    lopModel: 'FIXED_DIVISOR',
    lopDivisor: 30,
    otDivisorDays: 26,
    otHoursPerDay: 8,
    otMultiplier: '2',
    wageFloorEnabled: true,
    gratuityProvisionRate: '0.0481',
    bonusProvisionRate: '0.0833',
    minimumNetPaise: null,
    ...overrides,
  };
}

function makeAttendance(daysInPeriod: number, absent: number, half: number, lopLeave: number, otMinutes = 0): AttendanceSummary {
  return {
    presentDays: Math.max(0, daysInPeriod - absent - half - lopLeave),
    halfDays: half,
    absentDays: absent,
    lopLeaveDays: lopLeave,
    paidLeaveDays: 0,
    weeklyOffDays: 0,
    holidayDays: 0,
    onDutyDays: 0,
    otMinutes,
  };
}

function makeSnapshot(args: {
  joinDate: string;
  exitDate: string | null;
  attendance: AttendanceSummary;
  days: AttendanceDay[] | null;
  structure?: EmployeeSnapshot['structure'];
  monthly?: EmployeeSnapshot['monthly'];
}): EmployeeSnapshot {
  return {
    employeeId: 'prop-emp',
    employeeCode: 'E001',
    joinDate: args.joinDate,
    exitDate: args.exitDate,
    state: 'KA',
    localBody: null,
    structure: args.structure ?? {
      code: 'PROP',
      name: 'Property',
      components: [
        {
          code: 'BASIC',
          name: 'Basic',
          kind: 'EARNING',
          source: 'FIXED',
          rounding: 'PAISE_HALF_UP',
          prorate: true,
          balancing: false,
          character: 'BASIC',
          exemptUnder: 'NONE',
        },
      ],
    },
    monthly: args.monthly ?? { BASIC: paise(1_000_000) },
    attendance: args.attendance,
    days: args.days,
    oneTime: [],
    loans: [],
    pf: { applicable: false, wageBasis: 'CEILING', epsEligible: false, vpfRate: null },
    esi: { applicable: false },
    pt: { exempt: true, gender: 'MALE', ageYears: 30 },
    lwf: { exempt: true, supervisory: false },
    gratuity: { eligible: false, yearsOfService: '0' },
    bonus: { daysWorkedInYear: 0 },
    tds: null,
  };
}

const DAY_STATUSES: readonly DayStatus[] = [
  'PRESENT',
  'HALF_DAY',
  'ABSENT',
  'WEEKLY_OFF',
  'HOLIDAY',
  'PAID_LEAVE',
  'LOP_LEAVE',
  'ON_DUTY',
  'WFH',
  'MATERNITY',
];

const dayStatusArb: fc.Arbitrary<DayStatus> = fc.constantFrom(...DAY_STATUSES);

function oracleLopWeight(status: DayStatus): Decimal {
  if (status === 'HALF_DAY') return new Decimal('0.5');
  if (status === 'ABSENT' || status === 'LOP_LEAVE') return new Decimal(1);
  return new Decimal(0);
}

// ───────────────────────── @hrms/money properties ─────────────────────────

describe('money rounding laws across all six RoundingMode values (independent bigint oracle)', () => {
  it('fromDecimal and round match an exact bigint rational oracle on sub-paisa decimals', async () => {
    await fc.assert(
      fc.property(num5Arb, modeArb, (num, mode) => {
        const value = scaledDecimal(num, 5);
        const expected = roundRationalOracle(num, 100_000n, mode);
        expect(fromDecimal(value, mode)).toBe(expected);
        expect(round(value, mode)).toBe(expected);
        expect(typeof fromDecimal(value, mode)).toBe('bigint');
      }),
      { numRuns: 500 },
    );
  });

  it('rounding is idempotent on integer paise, monotone in value, and obeys mode-specific directional bounds', async () => {
    await fc.assert(
      fc.property(
        num5Arb,
        fc.bigInt({ min: 0n, max: 2_000_000n }),
        modeArb,
        (num, nonNegDelta, mode) => {
          const x = scaledDecimal(num, 5);
          const y = scaledDecimal(num + nonNegDelta, 5); // x <= y
          const rx = fromDecimal(x, mode);
          const ry = fromDecimal(y, mode);

          // Idempotence: re-rounding an integer-paise Decimal never changes it.
          expect(fromDecimal(toDecimal(rx), mode)).toBe(rx);
          expect(fromDecimal(toDecimal(fromDecimal(toDecimal(rx), mode)), mode)).toBe(rx);

          // Monotonicity: x <= y implies round(x) <= round(y) for ALL six modes.
          expect(rx <= ry).toBe(true);
          expect(roundDecimalToRupee(x, mode) <= roundDecimalToRupee(y, mode)).toBe(true);
          expect(roundDecimalToTenRupees(x, mode) <= roundDecimalToTenRupees(y, mode)).toBe(true);

          // Error bounds: nearest modes within half a paisa, directed modes strictly within 1 paisa.
          const err = toDecimal(rx).minus(x).abs();
          if (mode === RoundingMode.HALF_UP || mode === RoundingMode.HALF_EVEN) {
            expect(err.lte('0.5')).toBe(true);
          } else {
            expect(absDecimalStringLessThan(err, '1')).toBe(true);
          }

          // Directional semantics (packages/money/src/index.ts:33-40).
          if (mode === RoundingMode.FLOOR) expect(toDecimal(rx).lte(x)).toBe(true);
          if (mode === RoundingMode.CEIL) expect(toDecimal(rx).gte(x)).toBe(true);
          if (mode === RoundingMode.DOWN) {
            expect(toDecimal(rx).abs().lte(x.abs())).toBe(true);
            expect(x.isNegative() ? rx <= 0n : rx >= 0n).toBe(true);
          }
          if (mode === RoundingMode.UP) {
            expect(toDecimal(rx).abs().gte(x.abs())).toBe(true);
          }
        },
      ),
      { numRuns: 500 },
    );
  });

  it('sign symmetry holds for HALF_UP/HALF_EVEN/UP/DOWN and FLOOR/CEIL are exact mirror duals (paise and rupees)', async () => {
    await fc.assert(
      fc.property(num5Arb, paiseBigArb, fc.constantFrom<RoundingMode>(...ALL_MODES), (num, p, mode) => {
        const x = scaledDecimal(num, 5);
        const negX = x.negated();
        const negP = paise(-(p as bigint));

        if (
          mode === RoundingMode.HALF_UP ||
          mode === RoundingMode.HALF_EVEN ||
          mode === RoundingMode.DOWN ||
          mode === RoundingMode.UP
        ) {
          expect(fromDecimal(negX, mode)).toBe(-fromDecimal(x, mode));
          expect(roundToRupee(negP, mode)).toBe(-roundToRupee(p, mode));
          expect(roundToTenRupees(negP, mode)).toBe(-roundToTenRupees(p, mode));
        }
        if (mode === RoundingMode.FLOOR) {
          expect(fromDecimal(negX, RoundingMode.FLOOR)).toBe(-fromDecimal(x, RoundingMode.CEIL));
          expect(fromDecimal(x, RoundingMode.FLOOR)).toBe(-fromDecimal(negX, RoundingMode.CEIL));
        }
        if (mode === RoundingMode.CEIL) {
          expect(fromDecimal(negX, RoundingMode.CEIL)).toBe(-fromDecimal(x, RoundingMode.FLOOR));
        }
      }),
      { numRuns: 500 },
    );
  });

  it('HALF_UP and HALF_EVEN agree away from exact half-paisa ties, differ by <= 1 paisa, and HALF_EVEN ties land on even integers', async () => {
    await fc.assert(
      fc.property(
        num5Arb,
        fc.integer({ min: -100_000_000, max: 100_000_000 }),
        fc.constantFrom(1n, -1n),
        (generalNum, tieK, sign) => {
          const x = scaledDecimal(generalNum, 5);
          const halfUp = fromDecimal(x, RoundingMode.HALF_UP);
          const halfEven = fromDecimal(x, RoundingMode.HALF_EVEN);
          expect(absBig(halfUp - halfEven) <= 1n).toBe(true);
          // Fractional part is .5 iff num mod 100000 has magnitude 50000.
          if (absBig(generalNum % 100_000n) !== 50_000n) {
            expect(halfUp).toBe(halfEven);
          }

          // Exact half-paisa tie: num = k*100000 + sign*50000 -> value = k + sign*0.5.
          const tieNum = BigInt(tieK) * 100_000n + sign * 50_000n;
          const tieVal = scaledDecimal(tieNum, 5);
          const evenRounded = fromDecimal(tieVal, RoundingMode.HALF_EVEN);
          expect(evenRounded % 2n).toBe(0n);
          expect(toDecimal(evenRounded).minus(tieVal).abs().eq(new Decimal('0.5'))).toBe(true);
          // HALF_UP on a tie rounds away from zero, also at distance exactly 0.5.
          const upRounded = fromDecimal(tieVal, RoundingMode.HALF_UP);
          expect(toDecimal(upRounded).minus(tieVal).abs().eq(new Decimal('0.5'))).toBe(true);
          expect(upRounded === evenRounded || absBig(upRounded - evenRounded) === 1n).toBe(true);
        },
      ),
      { numRuns: 500 },
    );
  });

  it('rupee and ten-rupee rounding across all six modes match exact bigint oracles, are multiples, and are idempotent', async () => {
    await fc.assert(
      fc.property(num4NearBoundaryArb, paiseNearRupeeArb, modeArb, (num4, wholePaise, mode) => {
        const x = scaledDecimal(num4, 4);

        // Direct statutory rounding of unrounded Decimal (money/src/index.ts:138-145).
        const directRupee = roundDecimalToRupee(x, mode);
        const directTen = roundDecimalToTenRupees(x, mode);
        expect(directRupee).toBe(oracleRoundedPaise(num4, 4, 100n, mode));
        expect(directTen).toBe(oracleRoundedPaise(num4, 4, 1000n, mode));
        expect(directRupee % 100n).toBe(0n);
        expect(directTen % 1000n).toBe(0n);

        // Whole-paise statutory rounding (money/src/index.ts:121-131).
        const rRupee = roundToRupee(paise(wholePaise), mode);
        const rTen = roundToTenRupees(paise(wholePaise), mode);
        expect(rRupee).toBe(oracleRoundedPaise(wholePaise, 0, 100n, mode));
        expect(rTen).toBe(oracleRoundedPaise(wholePaise, 0, 1000n, mode));
        expect(rRupee % 100n).toBe(0n);
        expect(rTen % 1000n).toBe(0n);
        expect(roundToRupee(rRupee, mode)).toBe(rRupee);
        expect(roundToTenRupees(rTen, mode)).toBe(rTen);

        // HALF_UP double-rounding vs direct stays within one rupee (documented bound),
        // while direct never deviates from exact value by more than half a rupee.
        if (mode === RoundingMode.HALF_UP) {
          const naive = roundToRupee(fromDecimal(x, RoundingMode.HALF_UP), RoundingMode.HALF_UP);
          expect(absBig(naive - directRupee) <= 100n).toBe(true);
          expect(toDecimal(directRupee).minus(x).abs().lte('50')).toBe(true);
        }
      }),
      { numRuns: 500 },
    );
  });

  it('paiseToRupeeString and formatINR round-trip negative and positive paise exactly with valid Indian digit grouping', async () => {
    await fc.assert(
      fc.property(fc.bigInt({ min: -1_000_000_000_000n, max: 1_000_000_000_000n }), fc.boolean(), (n, withSymbol) => {
        const p = paise(n);
        expect(typeof p).toBe('bigint');
        expect(paise(p)).toBe(p);
        expect(paise(p.toString())).toBe(p);

        // Machine-readable and human-formatted rupee strings both parse back to the exact paise.
        expect(rupeesToPaise(paiseToRupeeString(p))).toBe(p);
        const formatted = formatINR(p, withSymbol);
        expect(rupeesToPaise(formatted)).toBe(p);

        const negative = n < 0n;
        expect(formatted.startsWith('-')).toBe(negative);
        expect(paiseToRupeeString(p).startsWith('-')).toBe(negative);
        expect(formatted.includes('₹')).toBe(withSymbol);

        // Indian grouping: ungrouped 1..3 digits, or leading 1..2 digits followed by pairs and a final group of 3.
        const unsignedNoSymbol = formatted.replace(/^-/, '').replace('₹', '');
        const integerPart = unsignedNoSymbol.split('.')[0]!;
        expect(integerPart).toMatch(/^(\d{1,3}|\d{1,2}(,\d{2})*,\d{3})$/);
        expect(unsignedNoSymbol).toMatch(/\.\d{2}$/);
      }),
      { numRuns: 300 },
    );
  });

  it('sum reconciles exact bigint parts and mulRate/div obey exact distributivity, inverse up to precision and zero-divisor refusal', async () => {
    await fc.assert(
      fc.property(
        fc.array(fc.bigInt({ min: -1_000_000_000n, max: 1_000_000_000n }), { minLength: 0, maxLength: 30 }),
        fc.integer({ min: 0, max: 50 }),
        fc.integer({ min: 0, max: 99 }),
        (ints, rateWhole, rateFracRaw) => {
          const amounts = ints.map((n) => paise(n));
          const mid = Math.floor(amounts.length / 2);
          const left = amounts.slice(0, mid);
          const right = amounts.slice(mid);
          let manual = 0n;
          for (const n of ints) manual += n;

          expect(sum(amounts)).toBe(manual);
          expect(sum([...left, ...right])).toBe(sum(left) + sum(right));
          expect(sum([...right, ...left])).toBe(sum(left) + sum(right));

          // Non-zero 2-decimal-place rate string (exact Decimal rate, never a JS float).
          const fracStr = rateFracRaw.toString().padStart(2, '0');
          const rate = `${rateWhole}.${fracStr}`;
          if (Number(rateWhole) === 0 && rateFracRaw === 0) {
            for (const bad of ['0', '0.00', '0.0000', new Decimal(0)]) {
              expect(() => div(paise(123_45), bad)).toThrow(MoneyError);
            }
            return;
          }

          const [a, b] = [paise(1_234_567), paise(8_765_431)] as const;
          const ab = paise((a as bigint) + (b as bigint));
          // Distributivity is EXACT for small money × short decimal rates (< 50 significant digits).
          expect(mulRate(ab, rate).eq(mulRate(a, rate).plus(mulRate(b, rate)))).toBe(true);
          // Exact quotient inverse: div takes integer Paise (money/src/index.ts:109) and rate is
          // hundredths / 100, so (hundredths paise) ÷ (hundredths/100) = exactly 100 — no rounding error.
          const hundredths = rateWhole * 100 + rateFracRaw;
          const quotient = div(paise(hundredths), rate);
          expect(quotient.eq(new Decimal(100))).toBe(true);
          expect(round(quotient, RoundingMode.HALF_UP)).toBe(100n);
          // mulRate is exact for these magnitudes: mulRate(a, rate) equals explicit Decimal multiplication.
          expect(mulRate(a, rate).eq(toDecimal(a).mul(rate))).toBe(true);
          expect(() => div(a, new Decimal(0))).toThrow(MoneyError);
        },
      ),
      { numRuns: 300 },
    );
  });

  it('pins the documented double-rounding boundary: 49.5 paise rounds directly to ₹0 but double-rounds to ₹1', () => {
    const exact = new Decimal('49.5');
    const direct = roundDecimalToRupee(exact, RoundingMode.HALF_UP);
    const naive = roundToRupee(fromDecimal(exact, RoundingMode.HALF_UP), RoundingMode.HALF_UP);
    expect(direct).toBe(0n);
    expect(naive).toBe(100n);
  });
});

// ───────────────────────── period.ts pure math properties ─────────────────────────

describe('period.ts pure period, service and LOP arithmetic', () => {
  it('computePeriodMath reconciles daysInPeriod, service/non-service days, summary LOP, payable days and attendance flags', async () => {
    const caseArb = fc
      .tuple(
        fc.tuple(fc.integer({ min: 2024, max: 2028 }), fc.integer({ min: 1, max: 12 })).chain(([y, m]) =>
          fc.integer({ min: 1, max: daysInGregorianMonth(y, m) }).map((d) => isoDate(y, m, d)),
        ),
        fc.integer({ min: 1, max: 62 }),
        fc.integer({ min: -60, max: 60 }),
        fc.option(fc.integer({ min: -60, max: 90 }), { nil: null }),
        fc.integer({ min: 0, max: 45 }),
        fc.integer({ min: 0, max: 20 }),
        fc.integer({ min: 0, max: 20 }),
        fc.constantFrom('CALENDAR_DAYS' as const, 'FIXED_DIVISOR' as const),
        fc.integer({ min: 1, max: 45 }),
      )
      .map(([periodStart, span, joinOffset, exitOffsetRaw, absent, half, lopLeave, lopModel, lopDivisor]) => ({
        periodStart,
        periodEnd: addDaysLocal(periodStart, span - 1),
        span,
        joinDate: addDaysLocal(periodStart, joinOffset),
        // Allow exitDate relative to joinDate when exitOffsetRaw is small, else relative to periodStart.
        exitDate: exitOffsetRaw === null ? null : addDaysLocal(periodStart, exitOffsetRaw),
        attendance: makeAttendance(span, absent, half, lopLeave, 30),
        lopModel,
        lopDivisor,
      }));

    await fc.assert(
      fc.property(caseArb, (c) => {
        const period = {
          periodStart: c.periodStart,
          periodEnd: c.periodEnd,
          financialYear: '2026-27',
        };
        const snapshot = makeSnapshot({
          joinDate: c.joinDate,
          exitDate: c.exitDate,
          attendance: c.attendance,
          days: null,
        });
        const policy = basePolicy({ lopModel: c.lopModel, lopDivisor: c.lopDivisor });
        const m = computePeriodMath(period, snapshot, policy);

        // Independent day-count oracles.
        expect(m.daysInPeriod).toBe(c.span);
        expect(m.daysInPeriod).toBe(utcDayCountInclusive(c.periodStart, c.periodEnd));

        const serviceStart = c.joinDate > c.periodStart ? c.joinDate : c.periodStart;
        const serviceEnd =
          c.exitDate !== null && c.exitDate < c.periodEnd ? c.exitDate : c.periodEnd;
        const expectedServiceDays =
          serviceStart <= serviceEnd ? utcDayCountInclusive(serviceStart, serviceEnd) : 0;
        expect(m.serviceDays).toBe(expectedServiceDays);
        expect(m.serviceDays).toBeGreaterThanOrEqual(0);
        expect(m.serviceDays).toBeLessThanOrEqual(m.daysInPeriod);
        expect(m.nonServiceDays).toBe(m.daysInPeriod - m.serviceDays);
        expect(m.nonServiceDays).toBeGreaterThanOrEqual(0);

        // Summary LOP = absent + lopLeave + 0.5 * half (period.ts:72-76, 95).
        const expectedLop = new Decimal(c.attendance.absentDays + c.attendance.lopLeaveDays).plus(
          new Decimal(c.attendance.halfDays).div(2),
        );
        expect(m.lopDays.eq(expectedLop)).toBe(true);
        expect(m.lopDays.eq(computeAttendanceLopDays(snapshot.attendance))).toBe(true);
        expect(m.effectiveLopDays.eq(m.lopDays.plus(m.nonServiceDays))).toBe(true);
        expect(m.payableDays.eq(new Decimal(m.daysInPeriod).minus(m.effectiveLopDays))).toBe(true);

        // Summary attendance bucket count and flag (period.ts:97-104, 147).
        const a = c.attendance;
        const bucketSum =
          a.presentDays +
          a.halfDays +
          a.absentDays +
          a.lopLeaveDays +
          a.paidLeaveDays +
          a.weeklyOffDays +
          a.holidayDays +
          a.onDutyDays;
        expect(m.attendanceDayCount.eq(bucketSum)).toBe(true);
        expect(m.attendanceMatches).toBe(m.attendanceDayCount.eq(m.serviceDays));

        // Factor formula within 50-digit Decimal precision, always clamped to [0, 1].
        // CALENDAR_DAYS: payable/daysInPeriod = 1 − effectiveLop/daysInPeriod.
        // FIXED_DIVISOR (F-26): non-service days earn only their calendar share
        // serviceDays/daysInPeriod; LOP days cost lopDays/divisor on top, and the
        // result is capped at the service share (never a credit, never < 0).
        const serviceShare = new Decimal(expectedServiceDays).div(m.daysInPeriod);
        const rawFactor =
          c.lopModel === 'CALENDAR_DAYS'
            ? new Decimal(m.daysInPeriod).minus(m.effectiveLopDays).div(m.daysInPeriod)
            : (() => {
                const raw = serviceShare.minus(m.lopDays.div(c.lopDivisor));
                return raw.gt(serviceShare) ? serviceShare : raw;
              })();
        const expectedClamped = rawFactor.lt(0) ? new Decimal(0) : rawFactor.gt(1) ? new Decimal(1) : rawFactor;
        expect(m.factor.gte(0)).toBe(true);
        expect(m.factor.lte(1)).toBe(true);
        expect(m.factor.minus(expectedClamped).abs().lt('1e-40')).toBe(true);
        expect(m.otHours.eq(new Decimal(a.otMinutes).div(60))).toBe(true);
      }),
      { numRuns: 400 },
    );
  });

  it('computePeriodMath factor never leaves [0, 1], clamps to 0 under heavy LOP, and never rises when LOP rises', async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 5, max: 40 }).chain((span) => {
          const periodStart = '2028-02-01'; // leap February 2028 (29 days)
          const periodEnd = addDaysLocal(periodStart, span - 1);
          return fc
            .tuple(fc.integer({ min: 0, max: 80 }), fc.integer({ min: 0, max: 40 }), fc.integer({ min: 0, max: 40 }))
            .map(([absent1, half1, lopLeave1]) => ({
              periodStart,
              periodEnd,
              span,
              absent1,
              half1,
              lopLeave1,
            }));
        }),
        fc.integer({ min: 0, max: 100 }),
        fc.constantFrom('CALENDAR_DAYS' as const, 'FIXED_DIVISOR' as const),
        fc.integer({ min: 1, max: 30 }),
        (base, extraAbsent, lopModel, lopDivisor) => {
          const mk = (absent: number) =>
            makeSnapshot({
              joinDate: '2028-02-01',
              exitDate: null,
              attendance: makeAttendance(base.span, absent, base.half1, base.lopLeave1),
              days: null,
            });
          // Clamp joinDate inside/before periodStart so serviceDays = daysInPeriod.
          const policy = basePolicy({ lopModel, lopDivisor });
          const period = { periodStart: base.periodStart, periodEnd: base.periodEnd, financialYear: '2028-29' };
          const m1 = computePeriodMath(period, mk(base.absent1), policy);
          const m2 = computePeriodMath(period, mk(base.absent1 + extraAbsent), policy);

          for (const m of [m1, m2]) {
            expect(m.factor.gte(0)).toBe(true);
            expect(m.factor.lte(1)).toBe(true);
          }
          // More absence never increases the payable factor (both models are non-increasing in LOP).
          expect(m2.factor.lte(m1.factor)).toBe(true);

          // Extreme LOP (> divisor and > period days) clamps factor to exactly 0, never negative.
          const heavy = computePeriodMath(
            period,
            makeSnapshot({
              joinDate: '2028-02-01',
              exitDate: null,
              attendance: makeAttendance(base.span, 500, 0, 500),
              days: null,
            }),
            policy,
          );
          expect(heavy.factor.eq(new Decimal(0))).toBe(true);

          // Zero LOP and full service => factor is exactly 1 in both models.
          const zeroLop = computePeriodMath(
            period,
            makeSnapshot({
              joinDate: '2028-01-01',
              exitDate: null,
              attendance: makeAttendance(base.span, 0, 0, 0),
              days: null,
            }),
            policy,
          );
          expect(zeroLop.factor.eq(new Decimal(1))).toBe(true);
        },
      ),
      { numRuns: 300 },
    );
  });

  it('lopWeight maps every DayStatus to its documented LOP weight (HALF_DAY 0.5, ABSENT/LOP_LEAVE 1, else 0)', async () => {
    await fc.assert(
      fc.property(dayStatusArb, (status) => {
        const w = lopWeight(status);
        expect(w.eq(oracleLopWeight(status))).toBe(true);
        expect(w.gte(0)).toBe(true);
        expect(w.lte(1)).toBe(true);
      }),
      { numRuns: 200 },
    );
  });

  it('day-level LOP, OT and day count ignore pre-join, post-exit and out-of-period rows regardless of input order', async () => {
    const sheetArb = fc
      .tuple(
        fc.integer({ min: 10, max: 50 }),
        fc.integer({ min: -15, max: 15 }),
        fc.option(fc.integer({ min: -10, max: 60 }), { nil: null }),
      )
      .chain(([span, joinOffset, exitOffset]) => {
        const periodStart = '2024-02-01'; // leap month: includes 2024-02-29
        const periodEnd = addDaysLocal(periodStart, span - 1);
        const joinDate = addDaysLocal(periodStart, joinOffset);
        const exitDate = exitOffset === null ? null : addDaysLocal(periodStart, exitOffset);
        const serviceStart = joinDate > periodStart ? joinDate : periodStart;
        const serviceEnd =
          exitDate !== null && exitDate < periodEnd ? exitDate : periodEnd;

        // Generate candidate rows across an extended date band, then partition by the exact in-service test.
        const candidates: string[] = [];
        for (let off = -20; off <= span + 20; off++) candidates.push(addDaysLocal(periodStart, off));

        const maxLen = Math.min(45, candidates.length);
        return fc
          .uniqueArray(fc.integer({ min: -20, max: span + 20 }), { minLength: 0, maxLength: maxLen })
          .chain((offsets) =>
            fc.tuple(
              fc.constant(offsets),
              fc.array(fc.tuple(dayStatusArb, fc.integer({ min: 0, max: 600 })), {
                minLength: offsets.length,
                maxLength: offsets.length,
              }),
            ),
          )
          .map(([offsets, meta]) => {
            const dayRows: AttendanceDay[] = offsets.map((offset, i) => {
              const [status, otMinutes] = meta[i]!;
              return {
                date: addDaysLocal(periodStart, offset),
                status,
                workedMinutes: 480,
                otMinutes,
              };
            });
            const inServiceRows = dayRows.filter(
              (d) =>
                d.date >= joinDate &&
                (exitDate === null || d.date <= exitDate) &&
                d.date >= periodStart &&
                d.date <= periodEnd,
            );
            const noiseRows = dayRows.filter(
              (d) =>
                !(
                  d.date >= joinDate &&
                  (exitDate === null || d.date <= exitDate) &&
                  d.date >= periodStart &&
                  d.date <= periodEnd
                ),
            );
            return { periodStart, periodEnd, joinDate, exitDate, serviceStart, serviceEnd, inServiceRows, noiseRows };
          });
      });

    await fc.assert(
      fc.property(sheetArb, fc.integer({ min: 10, max: 31 }), (s, lopDivisor) => {
        const policy = basePolicy({ lopModel: 'FIXED_DIVISOR', lopDivisor });
        const period = { periodStart: s.periodStart, periodEnd: s.periodEnd, financialYear: '2023-24' };

        const clean = computePeriodMath(
          period,
          makeSnapshot({
            joinDate: s.joinDate,
            exitDate: s.exitDate,
            attendance: makeAttendance(1, 99, 0, 99, 999), // summary deliberately bogus — ignored when days present
            days: s.inServiceRows,
          }),
          policy,
        );
        // Reverse noise rows + clean rows so both partitions are shuffled relative to each other.
        const mixed = [...s.noiseRows].reverse().concat([...s.inServiceRows].reverse());
        const withNoise = computePeriodMath(
          period,
          makeSnapshot({
            joinDate: s.joinDate,
            exitDate: s.exitDate,
            attendance: makeAttendance(1, 0, 0, 0, 0),
            days: mixed,
          }),
          policy,
        );

        for (const key of [
          'daysInPeriod',
          'serviceDays',
          'nonServiceDays',
          'attendanceMatches',
        ] as const) {
          expect(withNoise[key]).toBe(clean[key]);
        }
        for (const key of [
          'lopDays',
          'effectiveLopDays',
          'payableDays',
          'factor',
          'attendanceDayCount',
          'otHours',
        ] as const) {
          expect(withNoise[key].eq(clean[key])).toBe(true);
        }

        // Independent oracle for LOP and OT over clean in-service rows only (period.ts:106-124).
        let expectedLop = new Decimal(0);
        let expectedOt = 0;
        for (const row of s.inServiceRows) {
          expectedLop = expectedLop.plus(oracleLopWeight(row.status));
          expectedOt += row.otMinutes;
        }
        expect(clean.lopDays.eq(expectedLop)).toBe(true);
        expect(clean.attendanceDayCount.eq(s.inServiceRows.length)).toBe(true);
        expect(clean.otHours.eq(new Decimal(expectedOt).div(60))).toBe(true);
        expect(clean.attendanceMatches).toBe(s.inServiceRows.length === clean.serviceDays);
      }),
      { numRuns: 300 },
    );
  });

  it('computeSegmentPayableDays is exactly additive over adjacent day-row partitions and reconciles with computePeriodMath on complete sheets', async () => {
    const segmentCaseArb = fc
      .tuple(
        fc.integer({ min: 4, max: 62 }),
        fc.integer({ min: -10, max: 5 }),
        fc.option(fc.integer({ min: -5, max: 10 }), { nil: null }),
      )
      .chain(([span, joinOffset, exitTailOffset]) => {
        const periodStart = '2026-01-10';
        const periodEnd = addDaysLocal(periodStart, span - 1);
        const joinDate = addDaysLocal(periodStart, joinOffset);
        const exitDate =
          exitTailOffset === null ? null : addDaysLocal(periodEnd, exitTailOffset);
        return fc
          .tuple(
            fc.array(dayStatusArb, { minLength: span, maxLength: span }),
            fc.integer({ min: 0, max: span - 2 }),
          )
          .map(([statuses, cutIndex]) => ({
            span,
            periodStart,
            periodEnd,
            joinDate,
            exitDate,
            statuses,
            cutIndex,
          }));
      });

    await fc.assert(
      fc.property(segmentCaseArb, (s) => {
        const days: AttendanceDay[] = s.statuses.map((status, i) => ({
          date: addDaysLocal(s.periodStart, i),
          status,
          workedMinutes: 480,
          otMinutes: 0,
        }));
        const period = { periodStart: s.periodStart, periodEnd: s.periodEnd, financialYear: '2025-26' };
        const summary = makeAttendance(s.span, 0, 0, 0);
        const snapshot = makeSnapshot({
          joinDate: s.joinDate,
          exitDate: s.exitDate,
          attendance: summary,
          days,
        });
        const math = computePeriodMath(period, snapshot, basePolicy({ lopDivisor: 30 }));
        const totalPayableDays = math.payableDays;

        const common = {
          joinDate: s.joinDate,
          exitDate: s.exitDate,
          totalPayableDays,
          daysInPeriod: s.span,
        };
        const whole = computeSegmentPayableDays({
          ...common,
          days,
          from: s.periodStart,
          to: s.periodEnd,
        });
        const mid = addDaysLocal(s.periodStart, s.cutIndex);
        const midNext = addDaysLocal(mid, 1);
        const seg1 = computeSegmentPayableDays({ ...common, days, from: s.periodStart, to: mid });
        const seg2 = computeSegmentPayableDays({ ...common, days, from: midNext, to: s.periodEnd });

        // Exact mode: complete coverage flag and EXACT Decimal additivity across the cut.
        expect(whole.exact).toBe(true);
        expect(seg1.exact).toBe(true);
        expect(seg2.exact).toBe(true);
        expect(seg1.payableDays.plus(seg2.payableDays).eq(whole.payableDays)).toBe(true);

        // Segment payable days are always within [0, spanDays].
        const span1 = s.cutIndex + 1;
        expect(seg1.payableDays.gte(0)).toBe(true);
        expect(seg1.payableDays.lte(span1)).toBe(true);
        expect(whole.payableDays.gte(0)).toBe(true);
        expect(whole.payableDays.lte(s.span)).toBe(true);

        // Complete sheet over [from, to] in service reconciles EXACTLY with computePeriodMath payableDays.
        const coversService =
          s.joinDate <= s.periodStart && (s.exitDate === null || s.exitDate >= s.periodEnd);
        if (coversService) {
          expect(math.nonServiceDays).toBe(0);
          expect(math.attendanceMatches).toBe(true);
          expect(whole.payableDays.eq(math.payableDays)).toBe(true);
        }

        // Apportioned path (days === null): exact = false and span-proportional apportionment.
        const approxWhole = computeSegmentPayableDays({
          ...common,
          days: null,
          from: s.periodStart,
          to: s.periodEnd,
        });
        const approx1 = computeSegmentPayableDays({ ...common, days: null, from: s.periodStart, to: mid });
        const approx2 = computeSegmentPayableDays({ ...common, days: null, from: midNext, to: s.periodEnd });
        expect(approxWhole.exact).toBe(false);
        expect(approx1.exact).toBe(false);
        expect(approx2.exact).toBe(false);
        expect(approxWhole.payableDays.eq(totalPayableDays)).toBe(true); // spanDays === daysInPeriod
        expect(approx1.payableDays.plus(approx2.payableDays).minus(approxWhole.payableDays).abs().lt('1e-40')).toBe(true);
      }),
      { numRuns: 300 },
    );
  });
});

/** Local pure YYYY-MM-DD shift via Date.UTC (test-side helper independent of period-generator). */
function addDaysLocal(date: string, days: number): string {
  const y = Number(date.slice(0, 4));
  const m = Number(date.slice(5, 7));
  const d = Number(date.slice(8, 10));
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

// ───────────────────────── wages.ts 50% rule reconciliation ─────────────────────────

const WAGE_CHARACTERS: readonly WageCharacter[] = [
  'BASIC',
  'DEARNESS_ALLOWANCE',
  'RETAINING_ALLOWANCE',
  'SPECIAL_ALLOWANCE',
  'STATUTORY_BONUS',
  'HOUSE_ACCOMMODATION',
  'AMENITY_VALUE',
  'CONVEYANCE',
  'SPECIAL_EXPENSE',
  'HRA',
  'AWARD_SETTLEMENT',
  'OVERTIME',
  'COMMISSION',
  'GRATUITY',
  'RETRENCHMENT',
  'VARIABLE_PAY',
  'ESOP',
  'REIMBURSEMENT',
  'LEAVE_ENCASHMENT',
];

const BASE_WAGES_PACKS: readonly RulePack<WagesPayload>[] = VERIFIED_RULE_PACKS.filter(
  (p): p is RulePack<WagesPayload> => p.code === 'WAGES',
);

const wagesPackVariantArb: fc.Arbitrary<RulePack<WagesPayload>> = fc
  .tuple(fc.constantFrom(...BASE_WAGES_PACKS), fc.boolean(), fc.boolean())
  .map(([pack, addBackEnabled, denominatorIncludesDenominatorOnly]) => ({
    ...pack,
    payload: {
      ...pack.payload,
      addBackEnabled,
      denominatorIncludesDenominatorOnly,
    },
  }));

const wageItemsArb = fc
  .array(
    fc.tuple(
      fc.constantFrom(...WAGE_CHARACTERS),
      fc.bigInt({ min: 0n, max: 50_000_000n }),
    ),
    { minLength: 0, maxLength: 25 },
  )
  .map((rows) =>
    rows.map(([character, amount], i) => ({
      code: `W${i}`,
      character,
      amountPaise: paise(amount),
    })),
  );

describe('wages.ts s.2(y) / s.2(88) 50% wage-base paise reconciliation', () => {
  it('reconciles class buckets, denominator, ratio limit, add-back, statutory wages and payment wages to exact bigint paise', async () => {
    await fc.assert(
      fc.property(wagesPackVariantArb, wageItemsArb, (pack, items) => {
        const w = computeStatutoryWages(items, pack);

        let allSum = 0n;
        let basicDa = 0n;
        let retaining = 0n;
        let secondExcluded = 0n;
        let secondMoved = 0n;
        const secondSet = new Set<string>(['CONVEYANCE', 'HRA', 'AWARD_SETTLEMENT', 'OVERTIME']);
        for (const item of items) {
          allSum += item.amountPaise as bigint;
          if (pack.payload.basicDaCharacters.includes(item.character)) {
            basicDa += item.amountPaise as bigint;
          }
          if (item.character === 'RETAINING_ALLOWANCE') retaining += item.amountPaise as bigint;
          if (secondSet.has(item.character)) {
            // Second proviso to s.2(y): these items move OUT of the exclusion
            // pool into payment core; re-apply the 50% proviso to the remainder.
            const cls = classOfCharacter(pack, item.character);
            if (cls === 'EXCLUDED') secondExcluded += item.amountPaise as bigint;
            else if (cls !== 'CORE') secondMoved += item.amountPaise as bigint;
          }
        }

        // Class partition is exhaustive and mutually exclusive: no paise created or lost.
        expect(w.corePaise + w.excludedPoolPaise + w.denominatorOnlyPaise + w.outsidePaise).toBe(allSum);
        expect(sum(items.map((i) => i.amountPaise))).toBe(allSum);

        const expectedDenominator =
          w.corePaise +
          w.excludedPoolPaise +
          (pack.payload.denominatorIncludesDenominatorOnly ? w.denominatorOnlyPaise : 0n);
        expect(w.denominatorPaise).toBe(expectedDenominator);

        // Wage floor limit = HALF_UP(denominator × wageFloorRatio) computed by integer rational oracle.
        const ratio = decimalStringToFraction(pack.payload.wageFloorRatio);
        const expectedLimit = roundRationalOracle(
          (w.denominatorPaise as bigint) * ratio.num,
          ratio.den,
          RoundingMode.HALF_UP,
        );
        expect(w.limitPaise).toBe(expectedLimit);

        // Add-back = max(0, excluded − limit) iff enabled, and statutoryWages = core + addBack (exact).
        const expectedAddBack =
          pack.payload.addBackEnabled && w.excludedPoolPaise > w.limitPaise
            ? w.excludedPoolPaise - w.limitPaise
            : 0n;
        expect(w.addBackPaise).toBe(expectedAddBack);
        expect(w.addBackPaise >= 0n).toBe(true);
        expect(w.statutoryWagesPaise).toBe(w.corePaise + w.addBackPaise);
        // 50% add-back never reduces wages below core wages.
        expect(w.statutoryWagesPaise >= w.corePaise).toBe(true);

        // Payment wages (second proviso to s.2(y)): move the four items out of
        // the exclusion pool into core, then re-apply the 50% proviso on the
        // REMAINING pool against the unchanged denominator. It is NOT
        // statutoryWages + secondProviso (that double-counted the add-back) (F-40).
        const excludedPrime = w.excludedPoolPaise - secondExcluded;
        const addBackPrime =
          pack.payload.addBackEnabled && excludedPrime > w.limitPaise
            ? excludedPrime - w.limitPaise
            : 0n;
        expect(w.paymentWagesPaise).toBe(w.corePaise + secondExcluded + secondMoved + addBackPrime);
        // "Basic + DA" in s.2(y) includes retaining allowance; the HRA/NPS
        // salary base (Rule 279 / s.124) EXCLUDES retaining allowance (F-31).
        expect(w.basicDaPaise).toBe(basicDa);
        expect(w.hraSalaryPaise).toBe(basicDa - retaining);
        expect(w.hraSalaryPaise <= w.basicDaPaise).toBe(true);

        for (const field of [
          w.corePaise,
          w.excludedPoolPaise,
          w.denominatorOnlyPaise,
          w.outsidePaise,
          w.denominatorPaise,
          w.limitPaise,
          w.addBackPaise,
          w.statutoryWagesPaise,
          w.paymentWagesPaise,
          w.basicDaPaise,
        ]) {
          expect(typeof field).toBe('bigint');
        }
      }),
      { numRuns: 500 },
    );
  });

  it('treats unmapped characters as CORE (legal default, never escaping into exclusions) and matches classOfCharacter', async () => {
    await fc.assert(
      fc.property(wagesPackVariantArb, wageItemsArb, fc.bigInt({ min: 0n, max: 50_000_000n }), (pack, items, extra) => {
        const unknownChar = 'UNMAPPED_PROP_CHARACTER' as WageCharacter;
        expect(classOfCharacter(pack, unknownChar)).toBe('CORE');

        const base = computeStatutoryWages(items, pack);
        const unknownItem = { code: 'UNK', character: unknownChar, amountPaise: paise(extra) };
        const withUnknown = computeStatutoryWages([...items, unknownItem], pack);

        // Only core changes by `extra`; every other class bucket is untouched.
        expect(withUnknown.corePaise).toBe(base.corePaise + extra);
        expect(withUnknown.excludedPoolPaise).toBe(base.excludedPoolPaise);
        expect(withUnknown.denominatorOnlyPaise).toBe(base.denominatorOnlyPaise);
        expect(withUnknown.outsidePaise).toBe(base.outsidePaise);
      }),
      { numRuns: 200 },
    );
  });
});

// ───────────────────────── arrears.ts reconciliation ─────────────────────────

function makeStatement(employeeId: string, lines: PayrollLine[]): PayrollResult {
  const gross = lines
    .filter((l) => l.kind === 'EARNING')
    .reduce((t: bigint, l) => t + (l.amountPaise as bigint), 0n);
  const ded = lines
    .filter((l) => l.kind === 'DEDUCTION')
    .reduce((t: bigint, l) => t + (l.amountPaise as bigint), 0n);
  const emp = lines
    .filter((l) => l.kind === 'EMPLOYER')
    .reduce((t: bigint, l) => t + (l.amountPaise as bigint), 0n);
  return {
    employeeId,
    employeeCode: 'PROP',
    lines,
    grossPaise: paise(gross),
    employeeDeductionsPaise: paise(ded),
    netPaise: paise(gross - ded),
    employerContributionsPaise: paise(emp),
    lopImpactPaise: paise(0),
    payableDays: '30',
    lopDays: '0',
    factor: '1',
    statutoryWagesPaise: paise(gross),
    paymentWagesPaise: paise(gross),
    wageAddBackPaise: paise(0),
    rulePackVersions: {},
    engineVersion: 'PROP',
    inputHash: 'in-hash',
    outputHash: 'out-hash',
    exceptions: [],
  };
}

const statementLinesArb: fc.Arbitrary<PayrollLine[]> = fc
  .array(
    fc.tuple(
      fc.constantFrom('BASIC', 'HRA', 'SPECIAL', 'PF_EMPLOYEE', 'ESI_EMPLOYEE', 'LOAN', 'PT', 'LWF', 'WAGE_ADD_BACK'),
      fc.constantFrom<ComponentKind>('EARNING', 'DEDUCTION', 'EMPLOYER', 'INFORMATIONAL'),
      fc.bigInt({ min: 0n, max: 5_000_000n }),
    ),
    { minLength: 0, maxLength: 30 },
  )
  .map((rows) =>
    rows.map(([code, kind, amount]) => ({
      code,
      name: `Name of ${code}`,
      kind,
      amountPaise: paise(amount),
      trace: { rule: 'PROP' },
    })),
  );

describe('arrears.ts diff and one-time entry net-pay reconciliation', () => {
  it('diffPayrollResults gives reflexive zero diff, before + delta = after, sorted unique non-zero deltas and exact antisymmetry', async () => {
    await fc.assert(
      fc.property(statementLinesArb, statementLinesArb, (beforeLines, afterLines) => {
        const before = makeStatement('emp-1', beforeLines);
        const after = makeStatement('emp-1', afterLines);

        const selfDiff = diffPayrollResults(before, before);
        expect(selfDiff.deltas).toEqual([]);
        expect(selfDiff.netDeltaPaise).toBe(0n);

        const fwd = diffPayrollResults(before, after);
        const rev = diffPayrollResults(after, before);

        expect(fwd.employeeId).toBe('emp-1');
        expect(fwd.netDeltaPaise).toBe(after.netPaise - before.netPaise);
        expect(rev.netDeltaPaise).toBe(-fwd.netDeltaPaise);
        expect(rev.deltas).toHaveLength(fwd.deltas.length);

        let lastKey = '';
        for (let i = 0; i < fwd.deltas.length; i++) {
          const d = fwd.deltas[i]!;
          const r = rev.deltas[i]!;
          expect(d.deltaPaise).not.toBe(0n);
          expect(typeof d.deltaPaise).toBe('bigint');
          expect(d.beforePaise).toBeDefined();
          expect(d.afterPaise).toBeDefined();
          expect(d.afterPaise! - d.beforePaise!).toBe(d.deltaPaise);
          expect(`${d.kind}::${d.code}` > lastKey).toBe(true);
          lastKey = `${d.kind}::${d.code}`;

          // Antisymmetry: reverse diff negates every delta and swaps before/after at the same sorted slot.
          expect(r.deltaPaise).toBe(-d.deltaPaise);
          expect(r.beforePaise).toBe(d.afterPaise);
          expect(r.afterPaise).toBe(d.beforePaise);
          expect(r.kind).toBe(d.kind);
        }
      }),
      { numRuns: 400 },
    );
  });

  it('arrearsToOneTimeEntries keeps sign and kind consistent on arbitrary deltas and never emits employer/informational lines', async () => {
    const arrearsArb: fc.Arbitrary<ArrearsResult> = fc
      .array(
        fc.tuple(
          fc.constantFrom('BASIC', 'PF_EMPLOYEE', 'LOAN', 'BONUS_LINE'),
          fc.constantFrom<ComponentKind>('EARNING', 'DEDUCTION', 'EMPLOYER', 'INFORMATIONAL'),
          fc.bigInt({ min: -50_000_000n, max: 50_000_000n }),
          fc.constantFrom<WageCharacter>('BASIC', 'HRA', 'SPECIAL_ALLOWANCE', 'RETAINING_ALLOWANCE'),
        ),
        { minLength: 0, maxLength: 25 },
      )
      .map((rows) => ({
        employeeId: 'emp-arrears',
        deltas: rows.map(([code, kind, delta, character]) => ({
          code,
          name: `Name ${code}`,
          kind,
          deltaPaise: paise(delta),
          character,
        })),
        netDeltaPaise: paise(0),
      }));

    await fc.assert(
      fc.property(arrearsArb, (arrears) => {
        const entries = arrearsToOneTimeEntries(arrears, 'Nov 2026', {
          version: 'test-v1',
          periodStart: '2026-11-01',
          periodEnd: '2026-11-30',
        });
        const relevant = arrears.deltas.filter((d) => d.kind === 'EARNING' || d.kind === 'DEDUCTION');
        expect(entries).toHaveLength(relevant.length);

        let entryNetSum = 0n;
        let expectedNetMovementSum = 0n;
        for (let i = 0; i < entries.length; i++) {
          const e = entries[i]!;
          const d = relevant[i]!;
          const expectedMovement = d.kind === 'EARNING' ? d.deltaPaise : -d.deltaPaise;
          const actualMovement = e.kind === 'EARNING' ? e.amountPaise : -e.amountPaise;

          expect(typeof e.amountPaise).toBe('bigint');
          expect(e.amountPaise >= 0n).toBe(true);
          expect(e.kind).toBe(expectedMovement < 0n ? 'DEDUCTION' : 'EARNING');
          expect(actualMovement).toBe(expectedMovement);
          expect(e.amountPaise).toBe(absBig(expectedMovement as bigint));
          // Only a non-negative movement of an original EARNING is taxable
          // salary. A negative EARNING delta is a recovery, and a refund of an
          // over-deduction is an EARNING of money coming back, not wages — both
          // are non-taxable and carry REIMBURSEMENT (F-28).
          const expectedKind = expectedMovement < 0n ? 'DEDUCTION' : 'EARNING';
          expect(e.tdsWage).toBe(d.kind === 'EARNING' && expectedKind === 'EARNING');
          if (d.kind === 'EARNING' && expectedKind === 'EARNING') {
            // Salary arrears keep the original wage character (BASIC stays
            // BASIC, HRA stays HRA, RETAINING_ALLOWANCE stays so).
            expect(e.character).toBe(d.character ?? 'SPECIAL_ALLOWANCE');
            expect(e.statutoryDeduction).toBeUndefined();
          } else {
            expect(e.character).toBe('REIMBURSEMENT');
            expect(e.statutoryDeduction === true).toBe(
              expectedKind === 'DEDUCTION' &&
                ['PF_EMPLOYEE', 'VPF', 'ESI_EMPLOYEE', 'PT', 'LWF_EMPLOYEE', 'TDS'].includes(d.code),
            );
          }
          expect(e.code).toBe(`ARREARS_${d.code}`);
          expect(e.trace?.arrears?.deltaPaise).toBe(d.deltaPaise.toString());

          entryNetSum += actualMovement as bigint;
          expectedNetMovementSum += expectedMovement as bigint;
        }
        expect(entryNetSum).toBe(expectedNetMovementSum);
      }),
      { numRuns: 300 },
    );
  });

  it('arrearsToOneTimeEntries(diffPayrollResults(paid, due)) reproduces (due.netPaise − paid.netPaise) EXACTLY to the paisa', async () => {
    await fc.assert(
      fc.property(statementLinesArb, statementLinesArb, (paidLines, dueLines) => {
        const paid = makeStatement('emp-42', paidLines);
        const due = makeStatement('emp-42', dueLines);

        const diff = diffPayrollResults(paid, due);
        const entries = arrearsToOneTimeEntries(diff, '2026-11');

        // Net effect of posting these one-time entries on an open run: EARNING adds, DEDUCTION subtracts.
        let netEffect = 0n;
        for (const e of entries) {
          expect(e.amountPaise >= 0n).toBe(true);
          netEffect += e.kind === 'EARNING' ? (e.amountPaise as bigint) : -(e.amountPaise as bigint);
        }

        // Documented contract (arrears.ts:102-103): the entries reproduce netDeltaPaise EXACTLY.
        expect(entries.length).toBeGreaterThanOrEqual(0);
        expect(netEffect).toBe(diff.netDeltaPaise as bigint);
        expect(netEffect).toBe((due.netPaise as bigint) - (paid.netPaise as bigint));

        // Applying the net effect to the paid net lands on the due net, with zero residual.
        expect((paid.netPaise as bigint) + netEffect).toBe(due.netPaise as bigint);
      }),
      { numRuns: 400 },
    );
  });
});

// ───────────────────────── Engine statement reconciliation on generated windows ─────────────────────────

const engineWindowSpecArb = fc
  .tuple(
    fc.boolean(),
    fc.oneof(
      fc.constant({ cycleKind: 'CALENDAR_MONTH' as const, anchorDay: null }),
      fc.record({
        cycleKind: fc.constant('ANCHOR_DAY' as const),
        anchorDay: fc.integer({ min: 2, max: 28 }),
      }),
    ),
    fc.option(
      fc.tuple(
        // Mid-month effective date between March and September 2026 -> transition windows in 2026.
        fc.tuple(fc.integer({ min: 3, max: 9 }), fc.integer({ min: 2, max: 27 })),
        fc.oneof(
          fc.constant({ cycleKind: 'CALENDAR_MONTH' as const, anchorDay: null as number | null }),
          fc.record({
            cycleKind: fc.constant('ANCHOR_DAY' as const),
            anchorDay: fc.integer({ min: 2, max: 28 }) as fc.Arbitrary<number | null>,
          }),
        ),
      ).map(([[m, d], shape]) => ({ effectiveFrom: isoDate(2026, m, d), ...shape })),
      { nil: null },
    ),
    fc.option(
      fc
        .tuple(fc.integer({ min: 1, max: 6 }), fc.integer({ min: 1, max: 28 }))
        .map(([m, d]) => isoDate(2026, m, d)),
      { nil: null },
    ),
  )
  .map(([firstIsAnchor, firstShapeRaw, second, payrollStartDate]) => {
    const firstShape = firstIsAnchor ? firstShapeRaw : { cycleKind: 'CALENDAR_MONTH' as const, anchorDay: null };
    const cycles: EffectiveCycle[] = [
      {
        id: 'first-cycle',
        cycleKind: firstShape.cycleKind,
        anchorDay: firstShape.cycleKind === 'ANCHOR_DAY' ? firstShape.anchorDay : null,
        effectiveFrom: '2026-01-01',
        effectiveTo: null,
      },
    ];
    if (second !== null && second.effectiveFrom > '2026-01-01') {
      cycles.push({
        id: 'second-cycle',
        cycleKind: second.cycleKind,
        anchorDay: second.cycleKind === 'ANCHOR_DAY' ? second.anchorDay : null,
        effectiveFrom: second.effectiveFrom,
        effectiveTo: null,
      });
    }
    return { cycles, range: { from: '2026-01-01', to: '2026-10-31' }, payrollStartDate };
  });

const ENGINE_STRUCTURE_COMPONENTS: readonly ComponentDef[] = [
  {
    code: 'BASIC',
    name: 'Basic',
    kind: 'EARNING',
    source: 'FIXED',
    rounding: 'PAISE_HALF_UP',
    prorate: true,
    balancing: false,
    character: 'BASIC',
    exemptUnder: 'NONE',
  },
  {
    code: 'SPECIAL',
    name: 'Special allowance',
    kind: 'EARNING',
    source: 'FIXED',
    rounding: 'PAISE_HALF_UP',
    prorate: true,
    balancing: true,
    character: 'SPECIAL_ALLOWANCE',
    exemptUnder: 'NONE',
  },
  {
    code: 'ALLOW_FIXED',
    name: 'Non-prorated allowance',
    kind: 'EARNING',
    source: 'FIXED',
    rounding: 'PAISE_HALF_UP',
    prorate: false,
    balancing: false,
    character: 'HOUSE_ACCOMMODATION',
    exemptUnder: 'NONE',
  },
];

function engineInputForWindow(args: {
  window: { periodStart: string; periodEnd: string };
  basicMonthly: bigint;
  specialMonthly: bigint;
  allowMonthly: bigint;
  absent: number;
  half: number;
  lopLeave: number;
  lopModel: 'CALENDAR_DAYS' | 'FIXED_DIVISOR';
  lopDivisor: number;
  periodCredit?: boolean;
  roundingReconciliation?: 'BALANCE' | 'COMPONENT_SUM';
}) {
  const daysInPeriod = daysBetween(args.window.periodStart, args.window.periodEnd);
  const attendance = makeAttendance(daysInPeriod, args.absent, args.half, args.lopLeave);
  const snapshot = makeSnapshot({
    joinDate: '2020-01-01',
    exitDate: null,
    attendance,
    days: null,
    structure: { code: 'PROP3', name: 'Prop3', components: [...ENGINE_STRUCTURE_COMPONENTS] },
    monthly: {
      BASIC: paise(args.basicMonthly),
      SPECIAL: paise(args.specialMonthly),
      ALLOW_FIXED: paise(args.allowMonthly),
    },
  });
  // Keep PT and LWF deterministic and independent of state-pack effective dates.
  snapshot.pt = { ...snapshot.pt, manualOverridePaise: '0', manualOverrideReason: 'property test' };
  snapshot.lwf = { ...snapshot.lwf, manualOverridePaise: '0', manualOverrideReason: 'property test' };

  const policy = basePolicy({
    lopModel: args.lopModel,
    lopDivisor: args.lopDivisor,
    roundingReconciliation: args.roundingReconciliation ?? 'BALANCE',
    ...(args.periodCredit !== undefined ? { periodCredit: args.periodCredit } : {}),
  });
  const periodEnd = args.window.periodEnd;
  const ey = Number(periodEnd.slice(0, 4));
  const em = Number(periodEnd.slice(5, 7));
  const financialYear =
    em >= 4 ? `${ey}-${String(ey + 1).slice(2)}` : `${ey - 1}-${String(ey).slice(2)}`;

  return {
    snapshot,
    period: { periodStart: args.window.periodStart, periodEnd, financialYear },
    policy,
    rulePacks: VERIFIED_RULE_PACKS,
  };
}

function assertStatementIdentities(r: PayrollResult): void {
  let earn = 0n;
  let ded = 0n;
  let emp = 0n;
  for (const l of r.lines) {
    expect(typeof l.amountPaise).toBe('bigint');
    if (l.kind === 'EARNING') earn += l.amountPaise as bigint;
    else if (l.kind === 'DEDUCTION') ded += l.amountPaise as bigint;
    else if (l.kind === 'EMPLOYER') emp += l.amountPaise as bigint;
  }
  expect(typeof r.grossPaise).toBe('bigint');
  expect(typeof r.netPaise).toBe('bigint');
  expect(r.grossPaise).toBe(earn);
  expect(r.employeeDeductionsPaise).toBe(ded);
  expect(r.employerContributionsPaise).toBe(emp);
  expect(r.netPaise).toBe(earn - ded);
}

describe('computeEmployeePayroll on generated period windows (small budget, numRuns 150)', () => {
  it('reconciles gross/deduction/employer/net sums and rounding reconciliation on calendar, anchor and transition windows', async () => {
    await fc.assert(
      fc.property(
        engineWindowSpecArb,
        fc.integer({ min: 0, max: 19 }),
        fc.bigInt({ min: 500_000n, max: 3_000_000n }),
        fc.bigInt({ min: 100_000n, max: 1_500_000n }),
        fc.bigInt({ min: 50_000n, max: 500_000n }),
        fc.integer({ min: 0, max: 12 }),
        fc.integer({ min: 0, max: 4 }),
        fc.integer({ min: 0, max: 4 }),
        fc.constantFrom('CALENDAR_DAYS' as const, 'FIXED_DIVISOR' as const),
        fc.integer({ min: 20, max: 31 }),
        fc.boolean(),
        (spec, pick, basicM, specialM, allowM, absentRaw, halfRaw, lopLeaveRaw, lopModel, lopDivisor, periodCredit) => {
          const windows = generatePeriods(spec.cycles, spec.range, spec.payrollStartDate);
          expect(windows.length).toBeGreaterThan(0);
          const w = windows[pick % windows.length]!;
          expect(w.periodEnd <= '2026-12-31').toBe(true);

          const daysInPeriod = daysBetween(w.periodStart, w.periodEnd);
          // Keep attendance LOP bounded so total LOP buckets stay within the period length.
          const scale = Math.max(1, Math.ceil((absentRaw + halfRaw + lopLeaveRaw) / Math.max(1, Math.floor(daysInPeriod / 2))));
          const absent = Math.floor(absentRaw / scale);
          const half = Math.floor(halfRaw / scale);
          const lopLeave = Math.floor(lopLeaveRaw / scale);

          const shared = {
            window: w,
            basicMonthly: basicM,
            specialMonthly: specialM,
            allowMonthly: allowM,
            absent,
            half,
            lopLeave,
            lopModel,
            lopDivisor,
            periodCredit,
          };
          const balance = computeEmployeePayroll(
            engineInputForWindow({ ...shared, roundingReconciliation: 'BALANCE' }),
          );
          const componentSum = computeEmployeePayroll(
            engineInputForWindow({ ...shared, roundingReconciliation: 'COMPONENT_SUM' }),
          );

          // Σ lines = statement in BOTH modes (types.ts:338-344, compute.ts:1585-1594).
          assertStatementIdentities(balance);
          assertStatementIdentities(componentSum);

          // COMPONENT_SUM never fabricates a ROUNDING_ADJUSTMENT line (compute.ts:571).
          expect(componentSum.lines.some((l) => l.code === 'ROUNDING_ADJUSTMENT')).toBe(false);

          // Non-prorated component is identical in both modes and never moved by rounding residual.
          const allowB = balance.lines.find((l) => l.code === 'ALLOW_FIXED')!;
          const allowC = componentSum.lines.find((l) => l.code === 'ALLOW_FIXED')!;
          expect(allowB).toBeDefined();
          expect(allowB.amountPaise).toBe(allowM);
          expect(allowC.amountPaise).toBe(allowM);

          // BALANCE moves residual so prorated earnings (plus any ROUNDING_ADJUSTMENT) tie to the rounded target;
          // COMPONENT_SUM keeps each component's own rounded amount. Gross delta is bounded by residual.
          const math = computePeriodMath(
            { periodStart: w.periodStart, periodEnd: w.periodEnd, financialYear: '2026-27' },
            makeSnapshot({
              joinDate: '2020-01-01',
              exitDate: null,
              attendance: makeAttendance(daysInPeriod, absent, half, lopLeave),
              days: null,
            }),
            basePolicy({ lopModel, lopDivisor }),
          );
          const credit = periodCredit
            ? (() => {
                const c = new Decimal(daysInPeriod).div(lopDivisor);
                return c.gt(1) ? new Decimal(1) : c;
              })()
            : new Decimal(1);
          const expectedFactor = credit.eq(1) ? math.factor : math.factor.mul(credit);
          const monthlyProratable = toDecimal(paise(basicM)).plus(toDecimal(paise(specialM)));
          const expectedProratedTarget = fromDecimal(monthlyProratable.mul(expectedFactor), RoundingMode.HALF_UP);

          let balanceProratedPlusAdj = 0n;
          for (const l of balance.lines) {
            if (l.kind === 'EARNING' && l.code !== 'ALLOW_FIXED') {
              balanceProratedPlusAdj += l.amountPaise as bigint;
            }
          }
          expect(balanceProratedPlusAdj).toBe(expectedProratedTarget as bigint);
          expect(balance.grossPaise - componentSum.grossPaise <= 2n).toBe(true);
          expect(componentSum.grossPaise - balance.grossPaise <= 2n).toBe(true);

          // r.factor publishes the LOP factor from computePeriodMath (compute.ts:1630).
          expect(new Decimal(balance.factor).eq(math.factor)).toBe(true);
        },
      ),
      { numRuns: 150 },
    );
  });

  it('short-period credit prorates proratable paise by min(1, daysInPeriod/divisor) on LOP-free transition windows and is off by default', async () => {
    await fc.assert(
      fc.property(
        // Guaranteed short transition window: calendar month cut by an ANCHOR_DAY change on day 5..15
        // -> transition length changeDay - 1 in 4..14 days, strictly below lopDivisor in 20..31.
        fc.tuple(
          fc.integer({ min: 3, max: 9 }),
          fc.integer({ min: 5, max: 15 }),
          fc.integer({ min: 10, max: 28 }),
        ),
        fc.bigInt({ min: 300_000n, max: 4_000_000n }),
        fc.bigInt({ min: 100_000n, max: 1_000_000n }),
        fc.bigInt({ min: 50_000n, max: 500_000n }),
        fc.integer({ min: 20, max: 31 }),
        fc.constantFrom('CALENDAR_DAYS' as const, 'FIXED_DIVISOR' as const),
        ([m, changeDay, anchorDay], basicM, specialM, allowM, lopDivisor, lopModel) => {
          const changeDate = isoDate(2026, m, changeDay);
          const cycles: EffectiveCycle[] = [
            {
              id: 'cal',
              cycleKind: 'CALENDAR_MONTH',
              anchorDay: null,
              effectiveFrom: '2026-01-01',
              effectiveTo: addDaysLocal(changeDate, -1),
            },
            {
              id: 'anchor',
              cycleKind: 'ANCHOR_DAY',
              anchorDay,
              effectiveFrom: changeDate,
              effectiveTo: null,
            },
          ];
          const windows = generatePeriods(cycles, { from: '2026-01-01', to: '2026-12-15' }, null);
          const transition = windows.find((w) => w.transition);
          expect(transition).toBeDefined();
          const w = transition!;
          const daysInPeriod = daysBetween(w.periodStart, w.periodEnd);
          expect(daysInPeriod).toBe(changeDay - 1);
          expect(daysInPeriod).toBeLessThan(lopDivisor);

          const offInput = engineInputForWindow({
            window: w,
            basicMonthly: basicM,
            specialMonthly: specialM,
            allowMonthly: allowM,
            absent: 0,
            half: 0,
            lopLeave: 0,
            lopModel,
            lopDivisor,
            periodCredit: false,
          });
          const onInput = engineInputForWindow({
            window: w,
            basicMonthly: basicM,
            specialMonthly: specialM,
            allowMonthly: allowM,
            absent: 0,
            half: 0,
            lopLeave: 0,
            lopModel,
            lopDivisor,
            periodCredit: true,
          });
          const onCompSum = computeEmployeePayroll({
            ...engineInputForWindow({
              window: w,
              basicMonthly: basicM,
              specialMonthly: specialM,
              allowMonthly: allowM,
              absent: 0,
              half: 0,
              lopLeave: 0,
              lopModel,
              lopDivisor,
              periodCredit: true,
              roundingReconciliation: 'COMPONENT_SUM',
            }),
          });
          const off = computeEmployeePayroll(offInput);
          const on = computeEmployeePayroll(onInput);

          assertStatementIdentities(off);
          assertStatementIdentities(on);
          assertStatementIdentities(onCompSum);

          const offBasic = off.lines.find((l) => l.code === 'BASIC')!;
          const onBasic = on.lines.find((l) => l.code === 'BASIC')!;
          const onSpecial = on.lines.find((l) => l.code === 'SPECIAL')!;
          const onAllow = on.lines.find((l) => l.code === 'ALLOW_FIXED')!;

          // Zero LOP: LOP factor published on result stays 1 (compute.ts:1630).
          expect(off.factor).toBe('1');
          expect(on.factor).toBe('1');

          // Default (off) policy: short 4..14 day transition window still pays FULL monthly components.
          expect(offBasic.amountPaise).toBe(basicM);
          expect(offBasic.trace.inputs?.periodCredit).toBeUndefined();

          // Default (off) also pays the full special allowance with zero residual.
          const offSpecial = off.lines.find((l) => l.code === 'SPECIAL')!;
          expect(offSpecial.amountPaise).toBe(specialM);

          // Opt-in periodCredit: min(1, daysInPeriod / divisor) = daysInPeriod/divisor here.
          const expectedCredit = new Decimal(daysInPeriod).div(lopDivisor);
          expect(expectedCredit.lt(1)).toBe(true);
          // BASIC is non-balancing, so it always keeps its exact rounded prorated value.
          expect(onBasic.amountPaise).toBe(
            fromDecimal(toDecimal(paise(basicM)).mul(expectedCredit), RoundingMode.HALF_UP),
          );
          expect(onBasic.trace.inputs?.factor).toBe(expectedCredit.toString());

          // Under default BALANCE mode, residual lands on the balancing component SPECIAL (or on
          // a visible ROUNDING_ADJUSTMENT line), so prorated lines + adjustment tie EXACTLY to
          // round((basic + special) * credit) — never silently absorbed (compute.ts:566-599).
          const adj = on.lines.find((l) => l.code === 'ROUNDING_ADJUSTMENT');
          const proratedSum = (onBasic.amountPaise as bigint) + (onSpecial.amountPaise as bigint) + (adj ? (adj.amountPaise as bigint) : 0n);
          const expectedProratedTarget = fromDecimal(
            toDecimal(paise(basicM + specialM)).mul(expectedCredit),
            RoundingMode.HALF_UP,
          );
          expect(proratedSum).toBe(expectedProratedTarget as bigint);

          // Under COMPONENT_SUM each prorated component keeps its own rounded amount (types.ts:340-342).
          const csSpecial = onCompSum.lines.find((l) => l.code === 'SPECIAL')!;
          expect(csSpecial.amountPaise).toBe(
            fromDecimal(toDecimal(paise(specialM)).mul(expectedCredit), RoundingMode.HALF_UP),
          );
          expect(onCompSum.lines.some((l) => l.code === 'ROUNDING_ADJUSTMENT')).toBe(false);
          expect(onBasic.trace.inputs?.periodCredit).toBe(true);
          expect(onBasic.trace.inputs?.periodCreditFactor).toBe(expectedCredit.toString());

          // Non-prorated component is never reduced by short-period credit (compute.ts:556-558, 622).
          expect(onAllow.amountPaise).toBe(allowM);
          expect(onAllow.trace.inputs?.periodCredit).toBeUndefined();
        },
      ),
      { numRuns: 150 },
    );
  });
});
