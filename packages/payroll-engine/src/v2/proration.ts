/**
 * Clean-room proration v2 — separates CALENDAR non-service days (pre-join/post-exit)
 * from DIVISOR-denominated LOP days, eliminating the verified FIXED_DIVISOR mixing bug.
 *
 * Money is bigint paise; day weights in HALF-DAY integer units (2 = full day, 1 = half day).
 */
import { apportionPaise, roundHalfUpDiv } from './rational.js';
import { addDaysIso, daysBetweenInclusive, toDayNum } from './civil.js';

export type LopModelV2 = 'CALENDAR_DAYS' | 'FIXED_DIVISOR' | 'ANNUAL_365_LOP';

export interface ProrationPolicyV2 {
  lopModel: LopModelV2;
  lopDivisor: number;
}

export interface RationalFactor {
  num: bigint; // non-negative integer numerator
  den: bigint; // positive integer denominator
}

export interface PeriodProrationV2 {
  daysInPeriod: number;
  serviceDays: number;
  nonServiceDays: number;
  lopHalfDayUnits: number;
  payableHalfDayUnits: number;
  factor: RationalFactor;
}

function factorToDecimalString(f: RationalFactor, places = 12): string {
  const whole = f.num / f.den;
  let rem = f.num % f.den;
  if (places <= 0 || rem === 0n) return whole.toString();
  let digits = '';
  for (let i = 0; i < places && rem !== 0n; i++) {
    rem *= 10n;
    digits += (rem / f.den).toString();
    rem %= f.den;
  }
  const trimmed = digits.replace(/0+$/, '');
  return trimmed.length > 0 ? `${whole}.${trimmed}` : whole.toString();
}

function factorOf(serviceDays: number, lopHalfDayUnits: number, daysInPeriod: number, policy: ProrationPolicyV2): RationalFactor {
  const sd = Math.max(0, Math.min(serviceDays, daysInPeriod));
  const lopUnits = BigInt(Math.max(0, Math.min(lopHalfDayUnits, 2 * sd)));
  if (policy.lopModel === 'CALENDAR_DAYS') {
    return { num: BigInt(2 * sd) - lopUnits, den: BigInt(2 * daysInPeriod) };
  }
  if (policy.lopModel === 'FIXED_DIVISOR') {
    const den = BigInt(2 * daysInPeriod * policy.lopDivisor);
    const capNum = BigInt(2 * sd * policy.lopDivisor); // sd/daysInPeriod * den
    let num = BigInt(2 * sd * policy.lopDivisor) - lopUnits * BigInt(daysInPeriod);
    if (num < 0n) num = 0n;
    if (num > capNum) num = capNum;
    return { num, den };
  }
  // ANNUAL_365_LOP: non-service calendar share minus (12/365)*lopDays
  const den = BigInt(daysInPeriod) * 365n * 2n;
  const capNum = BigInt(sd) * 365n * 2n;
  let num = BigInt(sd) * 365n * 2n - lopUnits * BigInt(daysInPeriod * 12);
  if (num < 0n) num = 0n;
  if (num > capNum) num = capNum;
  return { num, den };
}

export function computePeriodProrationV2(
  periodStart: string,
  periodEnd: string,
  joinDate: string,
  exitDate: string | null,
  lopHalfDayUnits: number,
  policy: ProrationPolicyV2,
): PeriodProrationV2 & { factorDecimal: string } {
  if (policy.lopDivisor <= 0) throw new Error('lopDivisor must be positive');
  const daysInPeriod = daysBetweenInclusive(periodStart, periodEnd);
  if (daysInPeriod === 0) throw new Error('periodEnd must be >= periodStart');
  const serviceStart = joinDate > periodStart ? joinDate : periodStart;
  const serviceEnd = exitDate && exitDate < periodEnd ? exitDate : periodEnd;
  const serviceDays = serviceStart <= serviceEnd ? daysBetweenInclusive(serviceStart, serviceEnd) : 0;
  const nonServiceDays = daysInPeriod - serviceDays;
  const effectiveLop = Math.max(0, Math.min(lopHalfDayUnits, 2 * serviceDays));
  const factor = factorOf(serviceDays, effectiveLop, daysInPeriod, policy);
  return {
    daysInPeriod,
    serviceDays,
    nonServiceDays,
    lopHalfDayUnits: effectiveLop,
    payableHalfDayUnits: 2 * serviceDays - effectiveLop,
    factor,
    factorDecimal: factorToDecimalString(factor),
  };
}

export function applyFactorPaise(monthlyPaise: bigint, factor: RationalFactor): bigint {
  if (monthlyPaise < 0n) throw new Error('monthly earnings amount must be non-negative');
  return roundHalfUpDiv(monthlyPaise * factor.num, factor.den);
}

export interface SalarySliceInput {
  from: string;
  to: string;
}

export interface SliceFactorV2 extends SalarySliceInput {
  serviceDays: number;
  calendarDays: number;
  lopHalfDayUnits: number;
  factor: RationalFactor;
}

/**
 * Validates non-overlapping, gap-free period partition (throws on overlap/gap instead of summing overlaps)
 * and computes exact date-wise LOP per slice (when dayLopHalfDayUnits map is given) or service-day-proportional
 * consolidated LOP fallback (algebraically equal to greytHR's documented Consolidated LOP).
 */
export function computeSliceProrationV2(args: {
  periodStart: string;
  periodEnd: string;
  joinDate: string;
  exitDate: string | null;
  totalLopHalfDayUnits: number;
  slices: readonly SalarySliceInput[];
  policy: ProrationPolicyV2;
  dayLopHalfDayUnits?: ReadonlyMap<string, number> | null;
}): { slices: SliceFactorV2[]; period: ReturnType<typeof computePeriodProrationV2> } {
  const period = computePeriodProrationV2(
    args.periodStart, args.periodEnd, args.joinDate, args.exitDate, args.totalLopHalfDayUnits, args.policy,
  );
  if (args.slices.length === 0) throw new Error('SLICE_EMPTY: at least one salary slice required');

  const sorted = [...args.slices].sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));
  for (let i = 0; i < sorted.length; i++) {
    if (sorted[i]!.from > sorted[i]!.to) throw new Error(`SLICE_INVALID: from ${sorted[i]!.from} > to ${sorted[i]!.to}`);
    if (i > 0 && sorted[i - 1]!.to >= sorted[i]!.from) {
      throw new Error(`SLICE_OVERLAP: ${sorted[i - 1]!.from}..${sorted[i - 1]!.to} overlaps ${sorted[i]!.from}..${sorted[i]!.to}`);
    }
  }
  const clipped = sorted
    .map((s) => ({ from: s.from > args.periodStart ? s.from : args.periodStart, to: s.to < args.periodEnd ? s.to : args.periodEnd }))
    .filter((s) => s.from <= s.to)
    .sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));
  if (clipped.length === 0 || clipped[0]!.from !== args.periodStart || clipped[clipped.length - 1]!.to !== args.periodEnd) {
    throw new Error('SLICE_GAP: slices do not cover the full payroll period');
  }
  for (let i = 1; i < clipped.length; i++) {
    if (toDayNum(clipped[i]!.from) - toDayNum(clipped[i - 1]!.to) !== 1) {
      throw new Error(`SLICE_GAP: gap between ${clipped[i - 1]!.to} and ${clipped[i]!.from}`);
    }
  }

  const serviceDaysPerSlice = clipped.map((s) => {
    const a = s.from > args.joinDate ? s.from : args.joinDate;
    const b = args.exitDate && args.exitDate < s.to ? args.exitDate : s.to;
    return a <= b ? daysBetweenInclusive(a, b) : 0;
  });

  let segLopUnits: bigint[];
  if (args.dayLopHalfDayUnits) {
    const map = args.dayLopHalfDayUnits;
    segLopUnits = clipped.map((s) => {
      const a = s.from > args.joinDate ? s.from : args.joinDate;
      const b = args.exitDate && args.exitDate < s.to ? args.exitDate : s.to;
      if (a > b) return 0n;
      let sum = 0n;
      for (let d = a; ; d = addDaysIso(d, 1)) {
        sum += BigInt(map.get(d) ?? 0);
        if (d === b) break;
      }
      return sum;
    });
  } else {
    segLopUnits = apportionPaise(BigInt(period.lopHalfDayUnits), serviceDaysPerSlice.map((n) => BigInt(n)));
  }

  const sliceFactors: SliceFactorV2[] = clipped.map((s, i) => {
    const calendarDays = daysBetweenInclusive(s.from, s.to);
    const sd = serviceDaysPerSlice[i]!;
    const lopUnits = Number(segLopUnits[i]!);
    return {
      from: s.from, to: s.to, serviceDays: sd, calendarDays,
      lopHalfDayUnits: lopUnits,
      factor: factorOf(sd, lopUnits, period.daysInPeriod, args.policy),
    };
  });
  return { slices: sliceFactors, period };
}

/**
 * Reconciles per-slice amounts of one component to an exact period target in paise:
 * weights each slice by its exact rational factor and apportions via largest remainder so
 * sum(result) === periodTargetPaise ALWAYS (zero per-slice rounding leakage).
 */
export function reconcileSliceAmounts(periodTargetPaise: bigint, sliceFactors: readonly RationalFactor[]): bigint[] {
  // common denominator = product or max den (all factors share den from period except custom); use pairwise lcm-safe common multiple
  const lcm = (a: bigint, b: bigint): bigint => {
    const gcd = (x: bigint, y: bigint): bigint => (y === 0n ? x : gcd(y, x % y));
    return (a / gcd(a, b)) * b;
  };
  const commonDen = sliceFactors.reduce((acc, f) => lcm(acc, f.den), 1n);
  const weights = sliceFactors.map((f) => (f.num * (commonDen / f.den)));
  return apportionPaise(periodTargetPaise, weights);
}
