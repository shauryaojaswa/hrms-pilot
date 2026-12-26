/**
 * The golden scenarios — the representative payroll runs whose FULL computed
 * output is pinned under `__golden__/`.
 *
 * Every scenario is PURE: it builds a frozen snapshot, runs the engine and
 * hands back a document. There is no clock, no database and no randomness, so
 * the same scenario always produces the same document. That is what makes the
 * golden a fingerprint rather than a snapshot of a lucky run.
 *
 * The scenarios are chosen to cover the paths that CARRY MONEY:
 *   - a plain monthly run, and one with loss of pay;
 *   - overtime (wages ÷ 26 ÷ 8 × multiplier × hours);
 *   - the statutory set: PF (below / inside / above the ceiling), ESI (each
 *     share rounded UP to the rupee), professional tax and LWF;
 *   - the September-2026 EPF split month (₹15,000 for 1–16 Sep, ₹25,000 for
 *     17–30 Sep) — both sides of the threshold;
 *   - the establishment minimums (EPF admin ₹500 floor, LWF employer floor);
 *   - arrears, in BOTH directions (a pay increase and a pay decrease);
 *   - full-and-final settlement (gratuity, leave encashment, notice pay);
 *   - a negative net pay, which must be a BLOCKER and not a negative cheque;
 *   - a multi-employee run, so ordering and determinism are pinned.
 *
 * NOTHING HERE IS INVENTED LAW. Each figure is what the engine computes from
 * the rule-packs in `src/rules.ts` and `src/state-rules.ts`; where the
 * engine's position looks doubtful, the golden records the engine's ACTUAL
 * output and the doubt is written down in the golden README.
 */
import { rupeesToPaise as R, type Paise } from '@hrms/money';
import {
  VERIFIED_RULE_PACKS,
  arrearsToOneTimeEntries,
  computeEmployeePayroll,
  computePayrollRun,
  diffPayrollResults,
  type AttendanceDay,
  type AttendanceSummary,
  type ComponentDef,
  type EmployeeSnapshot,
  type PayrollPolicy,
  type PeriodContext,
  type SalaryStructure,
} from '@hrms/payroll-engine';
import {
  goldenEmployee,
  goldenRun,
  money,
  type GoldenArrears,
  type GoldenDocument,
  type GoldenEmployee,
} from './golden-document.js';

// ───────────────────────── house policy ─────────────────────────
// The same policy the engine's own tests use: a fixed 30-day divisor for loss
// of pay, the Central overtime divisor of 26 days and 8 hours a day, double
// time, and the standard provision rates.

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

// ───────────────────────── salary structures ─────────────────────────

function component(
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

/** Basic + a formula-driven HRA + special allowance. */
const STANDARD_STRUCTURE: SalaryStructure = {
  code: 'STD',
  name: 'Standard',
  components: [
    component({ code: 'BASIC', name: 'Basic', character: 'BASIC' }),
    component({
      code: 'HRA',
      name: 'House Rent Allowance',
      source: 'FORMULA',
      formula: '0.40 * BASIC',
      character: 'HRA',
      exemptUnder: 'HRA',
    }),
    component({ code: 'SPECIAL_ALLOWANCE', name: 'Special Allowance', character: 'SPECIAL_ALLOWANCE' }),
  ],
};

/** Basic + special allowance only — no excluded allowance to muddy the base. */
const FLAT_STRUCTURE: SalaryStructure = {
  code: 'FLAT',
  name: 'Basic + special allowance',
  components: [
    component({ code: 'BASIC', name: 'Basic', character: 'BASIC' }),
    component({ code: 'SPECIAL_ALLOWANCE', name: 'Special Allowance', character: 'SPECIAL_ALLOWANCE' }),
  ],
};

// ───────────────────────── periods ─────────────────────────

const JUN_2026: PeriodContext = {
  periodStart: '2026-06-01',
  periodEnd: '2026-06-30',
  financialYear: '2026-27',
};
const AUG_2026: PeriodContext = {
  periodStart: '2026-08-01',
  periodEnd: '2026-08-31',
  financialYear: '2026-27',
};
const SEP_2026: PeriodContext = {
  periodStart: '2026-09-01',
  periodEnd: '2026-09-30',
  financialYear: '2026-27',
};
const OCT_2026: PeriodContext = {
  periodStart: '2026-10-01',
  periodEnd: '2026-10-31',
  financialYear: '2026-27',
};
const NOV_2026: PeriodContext = {
  periodStart: '2026-11-01',
  periodEnd: '2026-11-30',
  financialYear: '2026-27',
};
const DEC_2026: PeriodContext = {
  periodStart: '2026-12-01',
  periodEnd: '2026-12-31',
  financialYear: '2026-27',
};

// ───────────────────────── snapshot helpers ─────────────────────────

/**
 * An attendance summary that adds up to the days in the period.
 * `presentDays` absorbs the days that are not otherwise accounted for.
 */
function attendance(daysInPeriod: number, overrides: Partial<AttendanceSummary> = {}): AttendanceSummary {
  const base: AttendanceSummary = {
    presentDays: daysInPeriod,
    halfDays: 0,
    absentDays: 0,
    lopLeaveDays: 0,
    paidLeaveDays: 0,
    weeklyOffDays: 0,
    holidayDays: 0,
    onDutyDays: 0,
    otMinutes: 0,
    ...overrides,
  };
  const total =
    base.presentDays +
    base.halfDays +
    base.absentDays +
    base.lopLeaveDays +
    base.paidLeaveDays +
    base.weeklyOffDays +
    base.holidayDays +
    base.onDutyDays;
  if (total !== daysInPeriod) {
    throw new Error(
      `Attendance sheet adds up to ${total} day(s) but the period has ${daysInPeriod} — ` +
        'the engine would raise ATTENDANCE_DAY_MISMATCH.',
    );
  }
  return base;
}

/** Day-level sheet rows, all PRESENT, for a whole period. */
function presentDays(from: string, to: string): AttendanceDay[] {
  const rows: AttendanceDay[] = [];
  const start = Date.parse(`${from}T00:00:00Z`);
  const end = Date.parse(`${to}T00:00:00Z`);
  for (let ms = start; ms <= end; ms += 86_400_000) {
    rows.push({
      date: new Date(ms).toISOString().slice(0, 10),
      status: 'PRESENT',
      workedMinutes: 480,
      otMinutes: 0,
    });
  }
  return rows;
}

function snapshot(overrides: Partial<EmployeeSnapshot> = {}): EmployeeSnapshot {
  return {
    employeeId: 'emp-001',
    employeeCode: 'E001',
    joinDate: '2020-01-01',
    exitDate: null,
    state: 'KA',
    localBody: null,
    structure: FLAT_STRUCTURE,
    monthly: { BASIC: R('12000'), SPECIAL_ALLOWANCE: R('9000') },
    attendance: attendance(30),
    days: null,
    oneTime: [],
    loans: [],
    pf: { applicable: true, wageBasis: 'CEILING', epsEligible: true, vpfRate: null },
    esi: { applicable: false },
    pt: { exempt: false, gender: 'MALE', ageYears: 30 },
    lwf: { exempt: false, supervisory: false },
    gratuity: { eligible: true, yearsOfService: '5' },
    bonus: { daysWorkedInYear: 240 },
    tds: null,
    ...overrides,
  };
}

// ───────────────────────── document helpers ─────────────────────────

interface ScenarioSpec {
  id: string;
  title: string;
  covers: string[];
  period: PeriodContext;
}

function employeeDocument(
  spec: ScenarioSpec,
  result: ReturnType<typeof computeEmployeePayroll>,
  arrears: GoldenArrears | null = null,
): GoldenDocument {
  return {
    scenario: spec.id,
    title: spec.title,
    covers: spec.covers,
    engineVersion: result.engineVersion,
    period: { ...spec.period },
    employees: [goldenEmployee(result)],
    run: null,
    arrears,
  };
}

function runDocument(
  spec: ScenarioSpec,
  result: ReturnType<typeof computePayrollRun>,
): GoldenDocument {
  return {
    scenario: spec.id,
    title: spec.title,
    covers: spec.covers,
    engineVersion: result.results[0]?.engineVersion ?? 'unknown',
    period: { ...spec.period },
    employees: result.results.map(goldenEmployee),
    run: goldenRun(result),
    arrears: null,
  };
}

// ───────────────────────── the scenarios ─────────────────────────

export interface GoldenScenario {
  /** The golden file's base name (without `.json`). */
  id: string;
  title: string;
  covers: string[];
  /** Build the document. Pure: the same scenario always yields the same document. */
  compute: () => GoldenDocument;
}

/** 01 — the plain monthly run: a salaried Karnataka employee, full attendance. */
const salariedFullMonth: GoldenScenario = (() => {
  const spec: ScenarioSpec = {
    id: 'salaried-full-month',
    title: 'Plain monthly run — Karnataka salaried employee, full attendance',
    covers: [
      'proration: no loss of pay, factor = 1',
      'PF: employee + EPS + EPF + EDLI + admin, wages below the ₹25,000 ceiling',
      'professional tax: Karnataka monthly slab',
      'LWF: not a Karnataka charge month, so no LWF line at all',
      'employer provisions: gratuity provision booked, bonus not eligible',
    ],
    period: NOV_2026,
  };
  return {
    id: spec.id,
    title: spec.title,
    covers: spec.covers,
    compute: () => {
      const result = computeEmployeePayroll({
        snapshot: snapshot({
          structure: STANDARD_STRUCTURE,
          monthly: { BASIC: R('15000'), SPECIAL_ALLOWANCE: R('9000') },
          attendance: attendance(30, { presentDays: 21, weeklyOffDays: 9 }),
        }),
        period: spec.period,
        policy: POLICY,
        rulePacks: VERIFIED_RULE_PACKS,
      });
      return employeeDocument(spec, result);
    },
  };
})();

/** 02 — loss of pay: two absent days and a half day. */
const lossOfPay: GoldenScenario = (() => {
  const spec: ScenarioSpec = {
    id: 'loss-of-pay-proration',
    title: 'Loss of pay — two absent days and one half day prorate every component',
    covers: [
      'proration: factor = 1 − (2 absent + 0.5 half) ÷ 30',
      'LOP_IMPACT: the cost of the loss, shown but never deducted twice',
      'PF: the wage base falls with the earnings',
      'rounding reconciliation: component sums tie out to the proration target',
    ],
    period: NOV_2026,
  };
  return {
    id: spec.id,
    title: spec.title,
    covers: spec.covers,
    compute: () => {
      const result = computeEmployeePayroll({
        snapshot: snapshot({
          structure: STANDARD_STRUCTURE,
          monthly: { BASIC: R('15000'), SPECIAL_ALLOWANCE: R('9000') },
          attendance: attendance(30, { presentDays: 20, halfDays: 1, absentDays: 2, weeklyOffDays: 7 }),
        }),
        period: spec.period,
        policy: POLICY,
        rulePacks: VERIFIED_RULE_PACKS,
      });
      return employeeDocument(spec, result);
    },
  };
})();

/** 03 — overtime: ten overtime hours priced off wages ÷ 26 ÷ 8 × 2. */
const overtime: GoldenScenario = (() => {
  const spec: ScenarioSpec = {
    id: 'overtime',
    title: 'Overtime — ten overtime hours, excluded from wages but inside the 50% test',
    covers: [
      'overtime: (wages ÷ 26 ÷ 8) × 2 × hours',
      'wages: overtime is excluded (clause (h)) so the wage base does not move',
      'wages: the 50% denominator DOES include overtime',
      'gross: overtime is an earning and is paid',
    ],
    period: NOV_2026,
  };
  return {
    id: spec.id,
    title: spec.title,
    covers: spec.covers,
    compute: () => {
      const result = computeEmployeePayroll({
        snapshot: snapshot({
          structure: STANDARD_STRUCTURE,
          monthly: { BASIC: R('15000'), SPECIAL_ALLOWANCE: R('9000') },
          attendance: attendance(30, { presentDays: 21, weeklyOffDays: 9, otMinutes: 600 }),
        }),
        period: spec.period,
        policy: POLICY,
        rulePacks: VERIFIED_RULE_PACKS,
      });
      return employeeDocument(spec, result);
    },
  };
})();

/** 04 — the statutory set: PF, ESI (rounded UP to the rupee), PT and LWF together. */
const statutorySet: GoldenScenario = (() => {
  const spec: ScenarioSpec = {
    id: 'statutory-set-pf-esi-pt-lwf',
    title: 'The statutory set — PF, ESI, professional tax and LWF in one month (Maharashtra, December)',
    covers: [
      'PF: employee + EPS + EPF + EDLI + admin',
      'ESI: each share rounded UP to the next rupee (₹157.50 → ₹158.00)',
      'ESI: wages exactly at the ₹21,000 limit — no ESI_LIMIT_CROSSED warning',
      'professional tax: Maharashtra monthly slab',
      'LWF: a half-yearly charge month (December) — employee ₹25, employer ₹75',
    ],
    period: DEC_2026,
  };
  return {
    id: spec.id,
    title: spec.title,
    covers: spec.covers,
    compute: () => {
      const result = computeEmployeePayroll({
        snapshot: snapshot({
          employeeId: 'emp-mh-001',
          employeeCode: 'MH001',
          state: 'MH',
          monthly: { BASIC: R('12000'), SPECIAL_ALLOWANCE: R('9000') },
          attendance: attendance(31, { presentDays: 23, weeklyOffDays: 8 }),
          esi: { applicable: true },
        }),
        period: spec.period,
        policy: POLICY,
        rulePacks: VERIFIED_RULE_PACKS,
      });
      return employeeDocument(spec, result);
    },
  };
})();

/** 05 — PF ceiling: wages above ₹25,000, so the contribution is capped. */
const pfAboveCeiling: GoldenScenario = (() => {
  const spec: ScenarioSpec = {
    id: 'pf-ceiling-above-25000',
    title: 'PF ceiling — wages of ₹32,000 contribute on ₹25,000 only',
    covers: [
      'PF: contribution wage capped at ₹25,000 (wages ₹32,000)',
      'EPS: 8.33% on the capped ₹25,000 → ₹2,083.00',
      'EDLI: 0.5% on the capped ₹25,000 → ₹125.00',
      'professional tax: Karnataka slab above ₹25,000',
    ],
    period: NOV_2026,
  };
  return {
    id: spec.id,
    title: spec.title,
    covers: spec.covers,
    compute: () => {
      const result = computeEmployeePayroll({
        snapshot: snapshot({
          monthly: { BASIC: R('20000'), SPECIAL_ALLOWANCE: R('12000') },
          attendance: attendance(30, { presentDays: 21, weeklyOffDays: 9 }),
        }),
        period: spec.period,
        policy: POLICY,
        rulePacks: VERIFIED_RULE_PACKS,
      });
      return employeeDocument(spec, result);
    },
  };
})();

/** 06 — the September 2026 split month: ₹15,000 for 1–16 Sep, ₹25,000 for 17–30 Sep. */
const epfSplitMonth: GoldenScenario = (() => {
  const spec: ScenarioSpec = {
    id: 'epf-split-september-2026',
    title: 'The September 2026 EPF split month — ₹15,000 ceiling for 1–16 Sep, ₹25,000 for 17–30 Sep',
    covers: [
      'PF: TWO rule-packs in ONE run (2014.09.01 + 2026.09.17)',
      'PF: each segment rounded separately, one ECR',
      'PF: segment wages allocated by payable days from the day-level sheet',
      'PF: the MONTHLY ceiling is prorated by segment service days — segment 1 capped at 15,000 × 16/30 = ₹8,000, segment 2 at 25,000 × 14/30 = ₹11,666.67 (EPFO FAQ Q7 Scenario C, F-32)',
      'EPS: 8.33% of the prorated-capped wage — ₹666.40 → ₹666 and ₹971.83 → ₹972',
      'EDLI: 0.5% of the prorated-capped wage — ₹40 + ₹58',
    ],
    period: SEP_2026,
  };
  return {
    id: spec.id,
    title: spec.title,
    covers: spec.covers,
    compute: () => {
      const result = computeEmployeePayroll({
        snapshot: snapshot({
          monthly: { BASIC: R('20000'), SPECIAL_ALLOWANCE: R('12000') },
          attendance: attendance(30, { presentDays: 30 }),
          days: presentDays('2026-09-01', '2026-09-30'),
        }),
        period: spec.period,
        policy: POLICY,
        rulePacks: VERIFIED_RULE_PACKS,
      });
      return employeeDocument(spec, result);
    },
  };
})();

/** 07 — the other side of the ₹15,000 line: wages below it. */
const epfBelowFifteen: GoldenScenario = (() => {
  const spec: ScenarioSpec = {
    id: 'epf-ceiling-below-15000',
    title: 'PF below ₹15,000 — wages of ₹12,000 contribute on the whole wage',
    covers: [
      'PF: wages below ₹15,000 — the contribution is on the full wage, no ceiling bites',
      'PF: the ₹25,000 pack (from 17 Sep 2026) applies to a single segment',
      'ESI: employee and employer shares on ₹12,000',
      'professional tax: Karnataka nil slab below ₹25,000',
    ],
    period: OCT_2026,
  };
  return {
    id: spec.id,
    title: spec.title,
    covers: spec.covers,
    compute: () => {
      const result = computeEmployeePayroll({
        snapshot: snapshot({
          monthly: { BASIC: R('8000'), SPECIAL_ALLOWANCE: R('4000') },
          attendance: attendance(31, { presentDays: 22, weeklyOffDays: 9 }),
          esi: { applicable: true },
        }),
        period: spec.period,
        policy: POLICY,
        rulePacks: VERIFIED_RULE_PACKS,
      });
      return employeeDocument(spec, result);
    },
  };
})();

/** 08 — the band between the two ceilings: ₹15,001 to ₹25,000. */
const epfInBand: GoldenScenario = (() => {
  const spec: ScenarioSpec = {
    id: 'epf-ceiling-band-15000-to-25000',
    title: 'PF inside the band — wages of ₹20,000, below the ₹25,000 ceiling but above ₹15,000',
    covers: [
      'PF: wages of ₹20,000 — no ceiling bites, EPS on the full wage',
      'ESI: inside the ₹21,000 wage limit',
      'professional tax: Karnataka nil slab below ₹25,000',
    ],
    period: OCT_2026,
  };
  return {
    id: spec.id,
    title: spec.title,
    covers: spec.covers,
    compute: () => {
      const result = computeEmployeePayroll({
        snapshot: snapshot({
          monthly: { BASIC: R('12000'), SPECIAL_ALLOWANCE: R('8000') },
          attendance: attendance(31, { presentDays: 22, weeklyOffDays: 9 }),
          esi: { applicable: true },
        }),
        period: spec.period,
        policy: POLICY,
        rulePacks: VERIFIED_RULE_PACKS,
      });
      return employeeDocument(spec, result);
    },
  };
})();

/** 09 — the establishment minimums: the EPF admin floor and the MP LWF floor. */
const establishmentMinimums: GoldenScenario = (() => {
  const spec: ScenarioSpec = {
    id: 'establishment-minimums-run',
    title: 'Establishment minimums — the EPF admin floor and the Madhya Pradesh LWF floor',
    covers: [
      'EPF admin: ₹500 per establishment per month with contributing members — topped up at RUN level',
      'LWF: the ₹2,500 per establishment employer minimum (Madhya Pradesh, June)',
      'run: the employer total INCLUDES the top-ups, not just the per-employee lines',
      'run: the establishment minimum is grouped by state',
    ],
    period: JUN_2026,
  };
  const mpEmployee = (code: string): EmployeeSnapshot =>
    snapshot({
      employeeId: `emp-${code.toLowerCase()}`,
      employeeCode: code,
      state: 'MP',
      monthly: { BASIC: R('10000'), SPECIAL_ALLOWANCE: R('2000') },
      attendance: attendance(30, { presentDays: 22, weeklyOffDays: 8 }),
      esi: { applicable: true },
    });
  const kaEmployee = (): EmployeeSnapshot =>
    snapshot({
      employeeId: 'emp-ka-003',
      employeeCode: 'KA003',
      state: 'KA',
      monthly: { BASIC: R('15000'), SPECIAL_ALLOWANCE: R('5000') },
      attendance: attendance(30, { presentDays: 22, weeklyOffDays: 8 }),
      esi: { applicable: true },
    });
  return {
    id: spec.id,
    title: spec.title,
    covers: spec.covers,
    compute: () => {
      const inputs = [mpEmployee('MP001'), mpEmployee('MP002'), kaEmployee()].map((snap) => ({
        snapshot: snap,
        period: spec.period,
        policy: POLICY,
        rulePacks: VERIFIED_RULE_PACKS,
      }));
      return runDocument(spec, computePayrollRun(inputs, VERIFIED_RULE_PACKS));
    },
  };
})();

/** 10 — arrears: a backdated revision that INCREASES the pay. */
const arrearsIncrease: GoldenScenario = (() => {
  const spec: ScenarioSpec = {
    id: 'arrears-pay-increase',
    title: 'Arrears — a backdated salary revision that INCREASES the pay',
    covers: [
      'arrears: a locked August run recomputed with a higher basic',
      'arrears: the deltas, and the one-time entries they become',
      'arrears: an earning that moved up becomes an EARNING entry',
      'arrears: a DEDUCTION that moved up (PF) becomes a DEDUCTION entry, not a payment',
      'arrears: the entries reproduce the net delta exactly',
    ],
    period: NOV_2026,
  };
  return {
    id: spec.id,
    title: spec.title,
    covers: spec.covers,
    compute: () => {
      const locked = computeEmployeePayroll({
        snapshot: snapshot({
          structure: STANDARD_STRUCTURE,
          monthly: { BASIC: R('15000'), SPECIAL_ALLOWANCE: R('9000') },
          attendance: attendance(31, { presentDays: 23, weeklyOffDays: 8 }),
        }),
        period: AUG_2026,
        policy: POLICY,
        rulePacks: VERIFIED_RULE_PACKS,
      });
      const recomputed = computeEmployeePayroll({
        snapshot: snapshot({
          structure: STANDARD_STRUCTURE,
          monthly: { BASIC: R('16500'), SPECIAL_ALLOWANCE: R('9000') },
          attendance: attendance(31, { presentDays: 23, weeklyOffDays: 8 }),
        }),
        period: AUG_2026,
        policy: POLICY,
        rulePacks: VERIFIED_RULE_PACKS,
      });

      const diff = diffPayrollResults(locked, recomputed);
      const entries = arrearsToOneTimeEntries(diff, 'August 2026', {
        periodStart: AUG_2026.periodStart,
        periodEnd: AUG_2026.periodEnd,
      });

      const current = computeEmployeePayroll({
        snapshot: snapshot({
          structure: STANDARD_STRUCTURE,
          monthly: { BASIC: R('16500'), SPECIAL_ALLOWANCE: R('9000') },
          attendance: attendance(30, { presentDays: 21, weeklyOffDays: 9 }),
          oneTime: entries,
        }),
        period: spec.period,
        policy: POLICY,
        rulePacks: VERIFIED_RULE_PACKS,
      });

      const arrears: GoldenArrears = {
        sourcePeriod: { ...AUG_2026 },
        deltas: diff.deltas.map((d) => ({
          code: d.code,
          name: d.name,
          kind: d.kind,
          before: money(d.beforePaise ?? (0n as Paise)),
          after: money(d.afterPaise ?? (0n as Paise)),
          delta: money(d.deltaPaise),
        })),
        netDelta: money(diff.netDeltaPaise),
        entries: entries.map((e) => ({
          code: e.code,
          name: e.name,
          kind: e.kind,
          amount: money(e.amountPaise),
        })),
      };

      return employeeDocument(spec, current, arrears);
    },
  };
})();

/** 11 — arrears: a backdated revision that DECREASES the pay (a recovery). */
const arrearsDecrease: GoldenScenario = (() => {
  const spec: ScenarioSpec = {
    id: 'arrears-pay-decrease',
    title: 'Arrears — a backdated salary revision that DECREASES the pay (a recovery)',
    covers: [
      'arrears: a locked August run recomputed with a LOWER basic',
      'arrears: a pay that moved DOWN is a DEDUCTION entry — a recovery, never a second payment',
      'arrears: a DEDUCTION that moved down (PF over-deducted) comes BACK as an earning',
      'arrears: the entries reproduce the net delta exactly',
    ],
    period: NOV_2026,
  };
  return {
    id: spec.id,
    title: spec.title,
    covers: spec.covers,
    compute: () => {
      const locked = computeEmployeePayroll({
        snapshot: snapshot({
          structure: STANDARD_STRUCTURE,
          monthly: { BASIC: R('16500'), SPECIAL_ALLOWANCE: R('9000') },
          attendance: attendance(31, { presentDays: 23, weeklyOffDays: 8 }),
        }),
        period: AUG_2026,
        policy: POLICY,
        rulePacks: VERIFIED_RULE_PACKS,
      });
      const recomputed = computeEmployeePayroll({
        snapshot: snapshot({
          structure: STANDARD_STRUCTURE,
          monthly: { BASIC: R('15000'), SPECIAL_ALLOWANCE: R('9000') },
          attendance: attendance(31, { presentDays: 23, weeklyOffDays: 8 }),
        }),
        period: AUG_2026,
        policy: POLICY,
        rulePacks: VERIFIED_RULE_PACKS,
      });

      const diff = diffPayrollResults(locked, recomputed);
      const entries = arrearsToOneTimeEntries(diff, 'August 2026', {
        periodStart: AUG_2026.periodStart,
        periodEnd: AUG_2026.periodEnd,
      });

      const current = computeEmployeePayroll({
        snapshot: snapshot({
          structure: STANDARD_STRUCTURE,
          monthly: { BASIC: R('15000'), SPECIAL_ALLOWANCE: R('9000') },
          attendance: attendance(30, { presentDays: 21, weeklyOffDays: 9 }),
          oneTime: entries,
        }),
        period: spec.period,
        policy: POLICY,
        rulePacks: VERIFIED_RULE_PACKS,
      });

      const arrears: GoldenArrears = {
        sourcePeriod: { ...AUG_2026 },
        deltas: diff.deltas.map((d) => ({
          code: d.code,
          name: d.name,
          kind: d.kind,
          before: money(d.beforePaise ?? (0n as Paise)),
          after: money(d.afterPaise ?? (0n as Paise)),
          delta: money(d.deltaPaise),
        })),
        netDelta: money(diff.netDeltaPaise),
        entries: entries.map((e) => ({
          code: e.code,
          name: e.name,
          kind: e.kind,
          amount: money(e.amountPaise),
        })),
      };

      return employeeDocument(spec, current, arrears);
    },
  };
})();

/** 12 — full and final settlement. */
const fullAndFinal: GoldenScenario = (() => {
  const spec: ScenarioSpec = {
    id: 'full-and-final-settlement',
    title: 'Full and final settlement — gratuity, leave encashment and notice pay',
    covers: [
      'settlement: gratuity = last drawn wages × 15 ÷ 26 × credited years (CoSS s.53(2), Rule 33)',
      'settlement: service counted from join 2020-01-01 to exit 2026-11-30 = 6 years + 11 months → 7 credited years (a remainder STRICTLY over six months only)',
      'settlement: gratuity capped at the ₹20,00,000 statutory maximum',
      'settlement: leave encashment = wages ÷ 30 × leave days',
      'settlement: notice pay = wages ÷ 30 × notice days',
      'settlement: the terminal dues are earnings and are paid',
      'settlement: taxable terminal dues enter TDS — with no TDS declaration on this snapshot the run raises TDS_INPUT_MISSING (never silent zero TDS) (F-12)',
    ],
    period: NOV_2026,
  };
  return {
    id: spec.id,
    title: spec.title,
    covers: spec.covers,
    compute: () => {
      const result = computeEmployeePayroll({
        snapshot: snapshot({
          employeeId: 'emp-fnf-001',
          employeeCode: 'FNF001',
          structure: STANDARD_STRUCTURE,
          monthly: { BASIC: R('20000'), SPECIAL_ALLOWANCE: R('10000') },
          attendance: attendance(30, { presentDays: 21, weeklyOffDays: 9 }),
          exitDate: '2026-11-30',
          settlement: true,
          runKind: 'FNF_SETTLEMENT',
          gratuity: { eligible: true, yearsOfService: '5.5' },
          leaveEncashmentDays: 15,
          noticePayDays: 60,
        }),
        period: spec.period,
        policy: POLICY,
        rulePacks: VERIFIED_RULE_PACKS,
      });
      return employeeDocument(spec, result);
    },
  };
})();

/** 13 — a negative net pay must be a BLOCKER. */
const negativeNet: GoldenScenario = (() => {
  const spec: ScenarioSpec = {
    id: 'negative-net-blocker',
    title: 'A negative net pay is a BLOCKER, not a negative cheque',
    covers: [
      'deduction cap: the loan DEDUCTION line is reduced to the lawful amount applied',
      'deduction cap: s.18(3) — the excess is carried forward, never silently absorbed',
      'deduction cap: the excess is an INFORMATIONAL line, not a deduction',
      'negative net: an other-law statutory recovery outside the s.18(3) pool drives net below zero and BLOCKS the run',
    ],
    period: NOV_2026,
  };
  return {
    id: spec.id,
    title: spec.title,
    covers: spec.covers,
    compute: () => {
      const result = computeEmployeePayroll({
        snapshot: snapshot({
          structure: STANDARD_STRUCTURE,
          monthly: { BASIC: R('15000'), SPECIAL_ALLOWANCE: R('9000') },
          attendance: attendance(30, { presentDays: 21, weeklyOffDays: 9 }),
          // A private loan is capped by the F-29 waterfall (₹12,000 applied,
          // ₹28,000 carried forward) — it can no longer produce a negative net.
          loans: [{ code: 'LOAN_EMI', name: 'Loan EMI', amountPaise: R('40000') }],
          // Other-law statutory levies sit OUTSIDE the s.18(3) pool and are
          // deducted in full; a large prior-period PF recovery exceeds the
          // month's net and therefore creates the NEGATIVE_NET blocker.
          oneTime: [
            {
              code: 'ARREARS_PF_EMPLOYEE',
              name: 'PF arrears recovery (prior period)',
              kind: 'DEDUCTION',
              character: 'REIMBURSEMENT',
              tdsWage: false,
              amountPaise: R('40000'),
            },
          ],
        }),
        period: spec.period,
        policy: POLICY,
        rulePacks: VERIFIED_RULE_PACKS,
      });
      return employeeDocument(spec, result);
    },
  };
})();

/** 14 — a run where one employee's negative net stops the whole run. */
const negativeNetRun: GoldenScenario = (() => {
  const spec: ScenarioSpec = {
    id: 'negative-net-run-blocker',
    title: 'A negative net pay stops the RUN — the blocker reaches the run, not just the employee',
    covers: [
      'run: a BLOCKER exception on one employee blocks the whole run',
      'run: the block carries the employee code it belongs to',
      'run: the other employees are still computed — a blocker is not an excuse to skip work',
    ],
    period: NOV_2026,
  };
  return {
    id: spec.id,
    title: spec.title,
    covers: spec.covers,
    compute: () => {
      const inputs = [
        snapshot({
          employeeId: 'emp-run-101',
          employeeCode: 'B101',
          monthly: { BASIC: R('15000'), SPECIAL_ALLOWANCE: R('9000') },
          attendance: attendance(30, { presentDays: 21, weeklyOffDays: 9 }),
        }),
        snapshot({
          employeeId: 'emp-run-102',
          employeeCode: 'B102',
          monthly: { BASIC: R('15000'), SPECIAL_ALLOWANCE: R('9000') },
          attendance: attendance(30, { presentDays: 21, weeklyOffDays: 9 }),
          loans: [{ code: 'LOAN_EMI', name: 'Loan EMI', amountPaise: R('40000') }],
          oneTime: [
            {
              code: 'ARREARS_PF_EMPLOYEE',
              name: 'PF arrears recovery (prior period)',
              kind: 'DEDUCTION',
              character: 'REIMBURSEMENT',
              tdsWage: false,
              amountPaise: R('40000'),
            },
          ],
        }),
      ].map((snap) => ({
        snapshot: snap,
        period: spec.period,
        policy: POLICY,
        rulePacks: VERIFIED_RULE_PACKS,
      }));
      return runDocument(spec, computePayrollRun(inputs, VERIFIED_RULE_PACKS));
    },
  };
})();

/** 15 — a run with several employees: ordering and determinism. */
const MULTI_EMPLOYEE_EMPLOYEES: EmployeeSnapshot[] = [
  snapshot({
    employeeId: 'emp-run-001',
    employeeCode: 'R001',
    monthly: { BASIC: R('15000'), SPECIAL_ALLOWANCE: R('9000') },
    attendance: attendance(30, { presentDays: 21, weeklyOffDays: 9 }),
  }),
  snapshot({
    employeeId: 'emp-run-002',
    employeeCode: 'R002',
    monthly: { BASIC: R('20000'), SPECIAL_ALLOWANCE: R('12000') },
    attendance: attendance(30, { presentDays: 21, weeklyOffDays: 9 }),
  }),
  snapshot({
    employeeId: 'emp-run-003',
    employeeCode: 'R003',
    monthly: { BASIC: R('10000'), SPECIAL_ALLOWANCE: R('5000') },
    attendance: attendance(30, { presentDays: 28, absentDays: 2 }),
  }),
  snapshot({
    employeeId: 'emp-run-004',
    employeeCode: 'R004',
    monthly: { BASIC: R('8000'), SPECIAL_ALLOWANCE: R('4000') },
    attendance: attendance(30, { presentDays: 21, weeklyOffDays: 9 }),
    esi: { applicable: true },
  }),
];

const multiEmployeeRun: GoldenScenario = (() => {
  const spec: ScenarioSpec = {
    id: 'multi-employee-run',
    title: 'A run with four employees — ordering, totals and the run hash',
    covers: [
      'run: the employees are processed in order and the order is pinned',
      'run: the totals are the SUM of the per-employee totals',
      'run: the run hash is the fingerprint of the SET of employees',
      'run: the EPF admin establishment minimum is topped up at run level',
    ],
    period: NOV_2026,
  };
  return {
    id: spec.id,
    title: spec.title,
    covers: spec.covers,
    compute: () => {
      const inputs = MULTI_EMPLOYEE_EMPLOYEES.map((snap) => ({
        snapshot: snap,
        period: spec.period,
        policy: POLICY,
        rulePacks: VERIFIED_RULE_PACKS,
      }));
      return runDocument(spec, computePayrollRun(inputs, VERIFIED_RULE_PACKS));
    },
  };
})();

/** 15 — income tax: the monthly instalment under the new regime. */
const incomeTax: GoldenScenario = (() => {
  const spec: ScenarioSpec = {
    id: 'income-tax-new-regime',
    title: 'Income tax — the monthly TDS instalment under the new regime',
    covers: [
      'TDS: annual projection, spread over the remaining months',
      'TDS: the annual amount rounds to ₹10 (s.516), the monthly instalment to the rupee',
      'TDS: the ₹75,000 standard deduction',
    ],
    period: NOV_2026,
  };
  return {
    id: spec.id,
    title: spec.title,
    covers: spec.covers,
    compute: () => {
      const result = computeEmployeePayroll({
        snapshot: snapshot({
          monthly: { BASIC: R('100000'), SPECIAL_ALLOWANCE: R('60000') },
          attendance: attendance(30, { presentDays: 21, weeklyOffDays: 9 }),
          tds: {
            regime: 'NEW',
            monthsElapsedBefore: 0,
            ytdTaxablePaise: R('0'),
            ytdTdsPaise: R('0'),
            ytdPtPaise: R('0'),
            previousEmployerIncomePaise: R('0'),
            previousEmployerTdsPaise: R('0'),
            deductions: {},
            hra: null,
            childrenCount: 0,
            annualClaims: {},
            annualEmployerNpsPaise: R('0'),
          },
        }),
        period: spec.period,
        policy: POLICY,
        rulePacks: VERIFIED_RULE_PACKS,
      });
      return employeeDocument(spec, result);
    },
  };
})();

/** Every scenario, in the order the golden files are numbered. */
export const SCENARIOS: GoldenScenario[] = [
  salariedFullMonth,
  lossOfPay,
  overtime,
  statutorySet,
  pfAboveCeiling,
  epfSplitMonth,
  epfBelowFifteen,
  epfInBand,
  establishmentMinimums,
  arrearsIncrease,
  arrearsDecrease,
  fullAndFinal,
  negativeNet,
  negativeNetRun,
  multiEmployeeRun,
  incomeTax,
];

/** The golden file name for a scenario. */
export function goldenFileName(scenario: GoldenScenario): string {
  const index = SCENARIOS.indexOf(scenario) + 1;
  return `${String(index).padStart(2, '0')}-${scenario.id}.json`;
}

/** The employees of the multi-employee run — the test re-uses them to check determinism. */
export function multiEmployeeRunInputs(): {
  snapshot: EmployeeSnapshot;
  period: PeriodContext;
  policy: PayrollPolicy;
}[] {
  return MULTI_EMPLOYEE_EMPLOYEES.map((snap) => ({
    snapshot: snap,
    period: NOV_2026,
    policy: POLICY,
  }));
}

export type { GoldenEmployee, GoldenDocument };
