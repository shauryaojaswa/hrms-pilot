/**
 * Clean-room segmented PF/EPS/EDLI engine — exact EPFO Q7–Q13 transition semantics.
 *
 * Segments are constant-coverage intervals (split period at both rule-pack effective dates and
 * member coverage start dates). Inside a segment epfCovered / epsCovered / edliCovered are constant.
 * Caps apply to monthly wage BEFORE segment proration (Q7 Scenario C P1: 15,000×16/30 = 8,000).
 * Money is bigint paise. Explicit rounding mode: 'PAISE_HALF_UP' reproduces EPFO Q7's 18 decimal
 * figures to the paisa; 'RUPEE_HALF_UP' applies para 18(5) whole-rupee rounding per segment.
 */
import { roundHalfUpDiv } from './rational.js';
import { addDaysIso, daysBetweenInclusive, toDayNum } from './civil.js';

export interface PfSegmentInputV2 {
  from: string;
  to: string;
  epfCovered: boolean;
  epsCovered: boolean; // must imply epfCovered for that segment
  edliCovered: boolean; // must imply epfCovered for that segment
  wageCeilingPaise: bigint;
  epsWageCeilingPaise: bigint;
  edliWageCeilingPaise: bigint;
  employeeRatePpm: bigint; // 120000
  employerRatePpm: bigint; // 120000
  epsRatePpm: bigint;      // 83300
  edliRatePpm: bigint;     // 5000
  adminRatePpm: bigint;    // 5000
  serviceDaysInSegment: number;
  payableHalfDayUnitsInSegment: number; // in-service non-LOP half-day units in segment
}

export interface PfV2Input {
  wageBasis: 'CEILING' | 'ACTUAL';
  /** Full-month statutory PF wage base for current compensation rate (paise) — LOP applied via payableHalfDayUnits, not pre-deducted here. */
  monthlyWagePaise: bigint;
  periodStart: string;
  periodEnd: string;
  segments: readonly PfSegmentInputV2[];
  rounding: 'PAISE_HALF_UP' | 'RUPEE_HALF_UP';
}

export interface PfSegmentOutV2 {
  from: string;
  to: string;
  epfCovered: boolean;
  epsCovered: boolean;
  edliCovered: boolean;
  epfWagePaise: bigint;
  epsWagePaise: bigint;
  edliWagePaise: bigint;
  eePaise: bigint;
  erTotalPaise: bigint;
  epsPaise: bigint;
  epfEmployerPaise: bigint;
  edliPaise: bigint;
  adminPaise: bigint;
}

export interface PfAggregateV2 {
  segments: PfSegmentOutV2[];
  eePaise: bigint;
  erTotalPaise: bigint;
  epsPaise: bigint;
  epfEmployerPaise: bigint;
  edliPaise: bigint;
  adminPaise: bigint;
  totalEpfWagePaise: bigint;
  totalEpsWagePaise: bigint;
  totalEdliWagePaise: bigint;
}

function roundContribution(wagePaise: bigint, ppm: bigint, mode: 'PAISE_HALF_UP' | 'RUPEE_HALF_UP'): bigint {
  if (mode === 'PAISE_HALF_UP') return roundHalfUpDiv(wagePaise * ppm, 1_000_000n);
  return roundHalfUpDiv(wagePaise * ppm, 100_000_000n) * 100n; // nearest rupee (100 paise) half-up
}

export function prorateHalfDayUnits(monthlyPaise: bigint, halfDayUnits: number, daysInPeriod: number): bigint {
  if (halfDayUnits <= 0 || daysInPeriod <= 0) return 0n;
  return roundHalfUpDiv(monthlyPaise * BigInt(halfDayUnits), BigInt(2 * daysInPeriod));
}

export function computePfV2(input: PfV2Input): PfAggregateV2 {
  if (input.monthlyWagePaise < 0n) throw new Error('monthlyWagePaise must be >= 0');
  const daysInPeriod = daysBetweenInclusive(input.periodStart, input.periodEnd);
  const sorted = [...input.segments].sort((a, b) => (toDayNum(a.from) - toDayNum(b.from)));
  for (let i = 0; i < sorted.length; i++) {
    if (sorted[i]!.from > sorted[i]!.to) throw new Error(`Invalid PF segment ${sorted[i]!.from}..${sorted[i]!.to}`);
    if (i > 0 && sorted[i - 1]!.to >= sorted[i]!.from) throw new Error(`PF segments overlap at ${sorted[i]!.from}`);
  }

  const out: PfSegmentOutV2[] = sorted.map((seg) => {
    if (seg.epsCovered && !seg.epfCovered) throw new Error('EPS coverage requires EPF coverage in same segment');
    const segFrom = seg.from > input.periodStart ? seg.from : input.periodStart;
    const segTo = seg.to < input.periodEnd ? seg.to : input.periodEnd;
    const payableUnits = Math.max(0, Math.min(seg.payableHalfDayUnitsInSegment, 2 * seg.serviceDaysInSegment));

    const epfWagePaise = seg.epfCovered
      ? prorateHalfDayUnits(
          input.wageBasis === 'CEILING' ? (input.monthlyWagePaise < seg.wageCeilingPaise ? input.monthlyWagePaise : seg.wageCeilingPaise) : input.monthlyWagePaise,
          payableUnits,
          daysInPeriod,
        )
      : 0n;

    // EPS wage: capped at segment EPS ceiling on full-month basis then prorated identically (Q7 C P1 = 8000, P2 = 9333.33)
    const epsWageUncappedByEpf = seg.epsCovered
      ? prorateHalfDayUnits(seg.epsWageCeilingPaise < input.monthlyWagePaise ? seg.epsWageCeilingPaise : input.monthlyWagePaise, payableUnits, daysInPeriod)
      : 0n;
    const epsWagePaise = epsWageUncappedByEpf < epfWagePaise ? epsWageUncappedByEpf : epfWagePaise; // ECR invariant EPS <= EPF

    // EDLI wage = min(segment EPF wage, monthly EDLI ceiling) per ECR 2.0 field 6 rule ("equal to EPF wages but maximum ceiling").
    // Matches Q7 EDLI totals exactly in all three scenarios (A: 0+46.67=46.67; B: 53.33+46.67=100.00; C: 40.00+46.67=86.67).
    const edliWagePaise = seg.edliCovered && seg.epfCovered
      ? (epfWagePaise < seg.edliWageCeilingPaise ? epfWagePaise : seg.edliWageCeilingPaise)
      : 0n;

    const ee = roundContribution(epfWagePaise, seg.employeeRatePpm, input.rounding);
    const erTotal = roundContribution(epfWagePaise, seg.employerRatePpm, input.rounding);
    const epsRaw = roundContribution(epsWagePaise, seg.epsRatePpm, input.rounding);
    const eps = epsRaw > erTotal ? erTotal : epsRaw; // never let EPS exceed employer 12% (or ER total at 10% rate pack)
    const epfEmployer = erTotal - eps;
    const edli = roundContribution(edliWagePaise, seg.edliRatePpm, input.rounding);
    const admin = roundContribution(epfWagePaise, seg.adminRatePpm, input.rounding);

    return {
      from: segFrom, to: segTo,
      epfCovered: seg.epfCovered, epsCovered: seg.epsCovered, edliCovered: seg.edliCovered,
      epfWagePaise, epsWagePaise, edliWagePaise,
      eePaise: ee, erTotalPaise: erTotal, epsPaise: eps, epfEmployerPaise: epfEmployer,
      edliPaise: edli, adminPaise: admin,
    };
  });

  const sum = (f: (s: PfSegmentOutV2) => bigint) => out.reduce((a, s) => a + f(s), 0n);
  return {
    segments: out,
    eePaise: sum((s) => s.eePaise),
    erTotalPaise: sum((s) => s.erTotalPaise),
    epsPaise: sum((s) => s.epsPaise),
    epfEmployerPaise: sum((s) => s.epfEmployerPaise),
    edliPaise: sum((s) => s.edliPaise),
    adminPaise: sum((s) => s.adminPaise),
    totalEpfWagePaise: sum((s) => s.epfWagePaise),
    totalEpsWagePaise: sum((s) => s.epsWagePaise),
    totalEdliWagePaise: sum((s) => s.edliWagePaise),
  };
}

export interface CoverageSegmentSlice {
  from: string;
  to: string;
  epfCovered: boolean;
  epsCovered: boolean;
  edliCovered: boolean;
  serviceDaysInSegment: number;
  payableHalfDayUnitsInSegment: number;
}

/**
 * Builds constant-coverage segments by cutting the period at rule-pack boundaries AND
 * membership start dates. Coverage flags are therefore constant inside every segment.
 */
export function buildCoverageSegments(args: {
  periodStart: string;
  periodEnd: string;
  packBoundaries: readonly string[]; // inclusive start dates of rule-pack versions e.g. ['2026-09-01','2026-09-17']
  epfCoveredFrom: string | null;     // first date EPF membership applies in this period, or null if not covered
  epsCoveredFrom: string | null;     // first date EPS membership applies (must be >= epfCoveredFrom when non-null)
  edliCoveredFrom: string | null;
  days: ReadonlyArray<{ date: string; inService: boolean; lopHalfDayUnits: number }>;
}): CoverageSegmentSlice[] {
  const cutSet = new Set<string>([args.periodStart, ...args.packBoundaries.filter((d) => d > args.periodStart && d <= args.periodEnd)]);
  for (const d of [args.epfCoveredFrom, args.epsCoveredFrom, args.edliCoveredFrom]) {
    if (d && d > args.periodStart && d <= args.periodEnd) cutSet.add(d);
  }
  const cuts = [...cutSet].sort();
  const ends = [...cuts.slice(1).map((c) => addDaysIso(c, -1)), args.periodEnd];
  const dayMap = new Map(args.days.map((d) => [d.date, d]));

  return cuts.map((from, i) => {
    const to = ends[i]!;
    let serviceDays = 0;
    let lopUnits = 0;
    for (let d = from; toDayNum(d) <= toDayNum(to); d = addDaysIso(d, 1)) {
      const row = dayMap.get(d);
      const inService = row ? row.inService : true;
      if (!inService) continue;
      serviceDays += 1;
      lopUnits += row ? row.lopHalfDayUnits : 0;
    }
    const covers = (covFrom: string | null) => covFrom !== null && covFrom <= from;
    return {
      from, to,
      epfCovered: covers(args.epfCoveredFrom),
      epsCovered: covers(args.epsCoveredFrom) && covers(args.epfCoveredFrom),
      edliCovered: covers(args.edliCoveredFrom) && covers(args.epfCoveredFrom),
      serviceDaysInSegment: serviceDays,
      payableHalfDayUnitsInSegment: Math.max(0, 2 * serviceDays - lopUnits),
    };
  });
}
