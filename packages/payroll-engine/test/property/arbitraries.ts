/**
 * fast-check arbitraries for the payroll engine.
 *
 * These replace the hand-rolled `mulberry32` generator that used to live in
 * `invariants.test.ts`. The difference that matters: a `mulberry32` case is a
 * SEED and an INDEX. When an invariant broke, the failure said "seed 1002,
 * index 47" and a human had to re-derive the case by hand. A fast-check
 * counterexample is the SMALLEST input that still breaks the invariant, and
 * fast-check prints the shrunk path for you.
 *
 * The generator is deliberately the same shape as the one it replaces (same
 * salary structure, same value ranges, same November period), so the
 * invariants it proves are the invariants that were already being asserted.
 * What changes is that every assertion now runs UNCONDITIONALLY - the old
 * suite only checked PF for employees with `pf.applicable === true`, and only
 * checked LOP monotonicity for employees who actually had LOP - and that each
 * assertion now runs over hundreds of shrinking-generated cases instead of
 * 300 fixed ones.
 */
// fast-check v5 ships named exports only — there is no default export, so
// `import fc from 'fast-check'` is undefined at run time. Namespace import it.
import * as fc from 'fast-check';
import { paise } from '@hrms/money';
import {
  VERIFIED_RULE_PACKS,
  computeEmployeePayroll,
  type AttendanceSummary,
  type ComponentDef,
  type EmployeeSnapshot,
  type PayrollPolicy,
  type PayrollResult,
  type SalaryStructure,
  type TdsInput,
} from '@hrms/payroll-engine';

/** November 2026: a whole month, one PF pack, one ESI pack, one PT pack. */
export const PERIOD = {
  periodStart: '2026-11-01',
  periodEnd: '2026-11-30',
  financialYear: '2026-27',
} as const;

/**
 * September 2026: the month the PF wage ceiling moved from ₹15,000 to ₹25,000
 * on the 17th (S.O. 5109(E)), so two PF packs apply to one period and the
 * contribution is split across two segments.
 */
export const SPLIT_MONTH_PERIOD = {
  periodStart: '2026-09-01',
  periodEnd: '2026-09-30',
  financialYear: '2026-27',
} as const;

export const POLICY: PayrollPolicy = {
  lopModel: 'FIXED_DIVISOR',
  lopDivisor: 30,
  otDivisorDays: 26,
  otHoursPerDay: 8,
  otMultiplier: '2',
  wageFloorEnabled: true,
  gratuityProvisionRate: '0.0481',
  bonusProvisionRate: '0.0833',
  minimumNetPaise: null,
};

export const STATES = ['KA', 'MH', 'GJ', 'TG', 'BR', 'MP', 'DL', 'HR', 'UP', 'TN'] as const;

export function component(
  overrides: Partial<ComponentDef> & Pick<ComponentDef, 'code' | 'name'>,
): ComponentDef {
  return {
    kind: 'EARNING',
    source: 'FIXED',
    rounding: 'PAISE_HALF_UP',
    prorate: true,
    balancing: false,
    character: 'BASIC',
    exemptUnder: 'NONE',
    ...overrides,
  };
}

/** The salary structure the original generator used, unchanged. */
export const STRUCTURE: SalaryStructure = {
  code: 'PROP',
  name: 'Property',
  components: [
    component({ code: 'BASIC', name: 'Basic', character: 'BASIC' }),
    component({
      code: 'HRA',
      name: 'HRA',
      source: 'FORMULA',
      formula: '0.40 * BASIC',
      character: 'HRA',
      exemptUnder: 'HRA',
    }),
    component({
      code: 'SPECIAL_ALLOWANCE',
      name: 'Special Allowance',
      character: 'SPECIAL_ALLOWANCE',
      balancing: true,
    }),
    component({ code: 'CONVEYANCE', name: 'Conveyance', character: 'CONVEYANCE' }),
  ],
};

export type WageBasis = 'CEILING' | 'ACTUAL';
export type Gender = 'MALE' | 'FEMALE' | 'OTHER';

/** Every knob the generator can turn. */
export interface SnapshotSpec {
  state: (typeof STATES)[number];
  basicPaise: number;
  specialPaise: number;
  conveyancePaise: number;
  lopAbsent: number;
  lopHalf: number;
  otMinutes: number;
  gender: Gender;
  age: number;
  pfApplicable: boolean;
  wageBasis: WageBasis;
  epsEligible: boolean;
  vpfRate: string | null;
  esiApplicable: boolean;
  ptExempt: boolean;
  lwfExempt: boolean;
  supervisory: boolean;
  bonusDays: number | null;
  tds: TdsInput | null;
}

/**
 * The generator.
 *
 * The ranges match the `mulberry32` generator exactly (basic ₹10,000–₹40,000,
 * special allowance ₹2,000–₹15,000, conveyance ₹1,000–₹5,000, 0–5 absent
 * days, 0–2 half days, overtime 0/120/300/600 minutes) so the invariants are
 * comparable. What is new is that fast-check can SHRINK a failure to the
 * smallest input that still breaks it.
 */
export const snapshotSpecArb: fc.Arbitrary<SnapshotSpec> = fc.record({
  state: fc.constantFrom(...STATES),
  basicPaise: fc.integer({ min: 1_000_000, max: 4_000_000 }),
  specialPaise: fc.integer({ min: 200_000, max: 1_500_000 }),
  conveyancePaise: fc.integer({ min: 100_000, max: 500_000 }),
  lopAbsent: fc.integer({ min: 0, max: 5 }),
  lopHalf: fc.integer({ min: 0, max: 2 }),
  otMinutes: fc.constantFrom(0, 0, 120, 300, 600),
  gender: fc.constantFrom('MALE', 'FEMALE', 'OTHER'),
  age: fc.constantFrom(25, 30, 45, 61),
  pfApplicable: fc.boolean(),
  wageBasis: fc.constantFrom('CEILING', 'ACTUAL'),
  epsEligible: fc.boolean(),
  vpfRate: fc.constantFrom<string | null>(null, null, '0.05', '0.10'),
  esiApplicable: fc.boolean(),
  ptExempt: fc.boolean(),
  lwfExempt: fc.boolean(),
  supervisory: fc.boolean(),
  bonusDays: fc.constantFrom<number | null>(null, null, 20, 240),
  tds: fc.constant(null),
});

/** Build the snapshot the engine consumes from a generated spec. */
export function snapshotFrom(spec: SnapshotSpec): EmployeeSnapshot {
  const state = spec.state;
  const localBody = state === 'TN' ? 'GCC' : null;
  const presentDays = Math.max(0, 22 - spec.lopAbsent - spec.lopHalf);

  const attendance: AttendanceSummary = {
    presentDays,
    halfDays: spec.lopHalf,
    absentDays: spec.lopAbsent,
    lopLeaveDays: 0,
    paidLeaveDays: 0,
    weeklyOffDays: 8,
    holidayDays: 0,
    onDutyDays: 0,
    otMinutes: spec.otMinutes,
  };

  return {
    employeeId: `e-${state}-${spec.basicPaise}`,
    employeeCode: `E${spec.basicPaise}`,
    joinDate: '2020-01-01',
    exitDate: null,
    state,
    localBody,
    structure: STRUCTURE,
    monthly: {
      BASIC: paise(spec.basicPaise),
      SPECIAL_ALLOWANCE: paise(spec.specialPaise),
      CONVEYANCE: paise(spec.conveyancePaise),
    },
    attendance,
    days: null,
    oneTime: [],
    loans: [],
    pf: {
      applicable: spec.pfApplicable,
      wageBasis: spec.wageBasis,
      epsEligible: spec.epsEligible,
      vpfRate: spec.vpfRate,
    },
    esi: { applicable: spec.esiApplicable },
    pt: { exempt: spec.ptExempt, gender: spec.gender, ageYears: spec.age },
    lwf: { exempt: spec.lwfExempt, supervisory: spec.supervisory },
    gratuity: { eligible: true, yearsOfService: '5' },
    bonus: { daysWorkedInYear: spec.bonusDays },
    tds: spec.tds,
  };
}

export const snapshotArb: fc.Arbitrary<EmployeeSnapshot> = snapshotSpecArb.map(snapshotFrom);

/** Run the engine over a snapshot with the standard policy and packs. */
export function runPayroll(
  snapshot: EmployeeSnapshot,
  period: { periodStart: string; periodEnd: string; financialYear: string } = PERIOD,
): PayrollResult {
  return computeEmployeePayroll({
    snapshot,
    period,
    policy: POLICY,
    rulePacks: VERIFIED_RULE_PACKS,
  });
}

export const payrollResultArb: fc.Arbitrary<PayrollResult> = snapshotArb.map((snapshot) =>
  runPayroll(snapshot),
);

/**
 * The same employee with every day of loss of pay removed.
 *
 * Used for the monotonicity property: loss of pay must never INCREASE gross
 * or statutory wages.
 */
export function withoutLop(snapshot: EmployeeSnapshot): EmployeeSnapshot {
  return {
    ...snapshot,
    attendance: {
      ...snapshot.attendance,
      presentDays: 22,
      halfDays: 0,
      absentDays: 0,
      lopLeaveDays: 0,
      otMinutes: snapshot.attendance.otMinutes,
    },
  };
}

// ───────────────────────── Reference arithmetic ─────────────────────────
//
// Independent integer implementations of the rounding the engine uses. These
// do NOT go through decimal.js: if the engine ever grew a float path, these
// would still be right and the property would fail.

/** round(value / 100) in whole rupees, HALF_UP, for a non-negative paise amount. */
export function roundPaiseToRupeeHalfUp(paiseAmount: bigint): bigint {
  return ((2n * paiseAmount + 100n) / 200n) * 100n;
}

/** round(value / 1000) in whole tens of rupees, HALF_UP, for a non-negative paise amount. */
export function roundPaiseToTenRupeesHalfUp(paiseAmount: bigint): bigint {
  return ((2n * paiseAmount + 1000n) / 2000n) * 1000n;
}

/** round(value / 100) in whole rupees, CEILING, for a non-negative paise amount. */
export function roundPaiseToRupeeCeil(paiseAmount: bigint): bigint {
  if (paiseAmount <= 0n) return 0n;
  return ((paiseAmount + 99n) / 100n) * 100n;
}

/**
 * round(wages × 12 / 100) to the nearest rupee, HALF_UP.
 *
 * `wages` is in paise, so `wages × 12 / 100` is in paise and the rupee
 * boundary is another factor of 100: floor((2·(wages·12) + 10000) / 20000)·100.
 */
export function roundTwelvePercentToRupee(wages: bigint): bigint {
  const scaled = wages * 12n;
  return ((2n * scaled + 10_000n) / 20_000n) * 100n;
}

/**
 * round(wages × 0.75 / 100) UP to the next whole rupee (the ESI share).
 *
 * ESI rounds each share UP to the next higher rupee, so the result is
 * ceil(wages × 0.0075 / 100) rupees.
 */
export function roundEsiEmployeeToRupeeCeil(wages: bigint): bigint {
  // wages (paise) × 0.0075 = wages × 75 / 10000 paise; ÷100 more to rupees.
  const scaled = wages * 75n;
  return ((scaled + 999_999n) / 1_000_000n) * 100n;
}

/**
 * round(wages × 3.25 / 100) UP to the next whole rupee (the ESI employer share).
 */
export function roundEsiEmployerToRupeeCeil(wages: bigint): bigint {
  const scaled = wages * 325n;
  return ((scaled + 999_999n) / 1_000_000n) * 100n;
}

/**
 * round(wages × 8.33 / 100) to the nearest rupee (the EPS share).
 *
 * 0.0833 = 833 / 10000, so the rupee boundary is wages × 833 / 1,000,000.
 */
export function roundEightPointThreeThreePercentToRupee(wages: bigint): bigint {
  const scaled = wages * 833n;
  return ((2n * scaled + 1_000_000n) / 2_000_000n) * 100n;
}

/**
 * round(wages × 0.5 / 100) to the nearest rupee (the EDLI share).
 *
 * The PF pack rounds every share to the nearest rupee (EPF Scheme 2026
 * para 18(5)), so this is a HALF_UP rounding, not a ceiling.
 */
export function roundEdliToRupeeHalfUp(wages: bigint): bigint {
  const scaled = wages * 5n;
  return ((2n * scaled + 100_000n) / 200_000n) * 100n;
}

/**
 * round(value) HALF_UP to a whole paise, computed in integers.
 *
 * `numerator / denominator` is the exact rational value; the result is the
 * nearest integer, with a half rounding away from zero.
 */
export function roundHalfUpToPaise(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) throw new Error('denominator must be positive');
  if (numerator < 0n) return -roundHalfUpToPaise(-numerator, denominator);
  return (2n * numerator + denominator) / (2n * denominator);
}
