import { describe, expect, it } from 'vitest';
import { paise, rupeesToPaise as R } from '@hrms/money';
import {
  VERIFIED_RULE_PACKS,
  computeEmployeePayroll,
  type AttendanceSummary,
  type ComponentDef,
  type EmployeeSnapshot,
  type PayrollPolicy,
  type PayrollResult,
  type SalaryStructure,
} from '@hrms/payroll-engine';

const policy: PayrollPolicy = {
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

function component(overrides: Partial<ComponentDef> & Pick<ComponentDef, 'code' | 'name'>): ComponentDef {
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

const structure: SalaryStructure = {
  code: 'PROP',
  name: 'Property',
  components: [
    component({ code: 'BASIC', name: 'Basic', character: 'BASIC' }),
    component({ code: 'HRA', name: 'HRA', source: 'FORMULA', formula: '0.40 * BASIC', character: 'HRA', exemptUnder: 'HRA' }),
    component({ code: 'SPECIAL_ALLOWANCE', name: 'Special Allowance', character: 'SPECIAL_ALLOWANCE', balancing: true }),
    component({ code: 'CONVEYANCE', name: 'Conveyance', character: 'CONVEYANCE' }),
  ],
};

const period = { periodStart: '2026-11-01', periodEnd: '2026-11-30', financialYear: '2026-27' };

const STATES = ['KA', 'MH', 'GJ', 'TG', 'BR', 'MP', 'DL', 'HR', 'UP', 'TN'] as const;

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    let t = (a = (a + 0x6d2b79f5) >>> 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, arr: readonly T[]): T {
  return arr[Math.floor(rng() * arr.length)]!;
}

function rngInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

interface GenCase {
  seed: number;
  idx: number;
  snapshot: EmployeeSnapshot;
  otMinutes: number;
  lopAbsent: number;
  lopHalf: number;
}

function genCase(seed: number, idx: number): GenCase {
  const rng = mulberry32(seed * 1000 + idx);
  const state = pick(rng, STATES);
  const localBody = state === 'TN' ? 'GCC' : null;

  const basicRupees = rngInt(rng, 10, 40) * 1000;
  const specialRupees = rngInt(rng, 2, 15) * 1000;
  const convRupees = rngInt(rng, 1, 5) * 1000;

  const lopAbsent = rngInt(rng, 0, 5);
  const lopHalf = rngInt(rng, 0, 2);
  const otMinutes = pick(rng, [0, 0, 120, 300, 600]);
  const gender = pick(rng, ['MALE', 'FEMALE', 'OTHER'] as const);
  const age = pick(rng, [25, 30, 45, 61]);
  const pfApplicable = rng() < 0.7;
  const wageBasis = rng() < 0.5 ? 'CEILING' : 'ACTUAL';
  const epsEligible = rng() < 0.6;
  const vpfRate = pick(rng, [null, '0.05', '0.10'] as const);
  const esiApplicable = rng() < 0.5;
  const ptExempt = rng() < 0.2;
  const lwfExempt = rng() < 0.2;
  const supervisory = rng() < 0.3;
  const bonusDays = pick(rng, [null, 20, 240] as const);

  const presentDays = Math.max(0, 22 - lopAbsent - lopHalf);
  const attendance: AttendanceSummary = {
    presentDays,
    halfDays: lopHalf,
    absentDays: lopAbsent,
    lopLeaveDays: 0,
    paidLeaveDays: 0,
    weeklyOffDays: 8,
    holidayDays: 0,
    onDutyDays: 0,
    otMinutes,
  };

  const snap: EmployeeSnapshot = {
    employeeId: `e-${seed}-${idx}`,
    employeeCode: `E${seed}${idx}`,
    joinDate: '2020-01-01',
    exitDate: null,
    state,
    localBody,
    structure,
    monthly: {
      BASIC: R(String(basicRupees)),
      SPECIAL_ALLOWANCE: R(String(specialRupees)),
      CONVEYANCE: R(String(convRupees)),
    },
    attendance,
    days: null,
    oneTime: [],
    loans: [],
    pf: { applicable: pfApplicable, wageBasis, epsEligible, vpfRate },
    esi: { applicable: esiApplicable },
    pt: { exempt: ptExempt, gender, ageYears: age },
    lwf: { exempt: lwfExempt, supervisory },
    gratuity: { eligible: true, yearsOfService: '5' },
    bonus: { daysWorkedInYear: bonusDays },
    tds: null,
  };

  return { seed, idx, snapshot: snap, otMinutes, lopAbsent, lopHalf };
}

function runCase(c: GenCase): PayrollResult {
  return computeEmployeePayroll({
    snapshot: c.snapshot,
    period,
    policy,
    rulePacks: VERIFIED_RULE_PACKS,
  });
}

function zeroLopSnapshot(snap: EmployeeSnapshot): EmployeeSnapshot {
  return {
    ...snap,
    attendance: { ...snap.attendance, presentDays: 22, halfDays: 0, absentDays: 0, otMinutes: snap.attendance.otMinutes },
  };
}

const seeds = [1001, 1002, 1003];
const CASES_PER_SEED = 100;

describe('engine property invariants', () => {
  for (const seed of seeds) {
    for (let idx = 0; idx < CASES_PER_SEED; idx++) {
      const c = genCase(seed, idx);
      const label = `seed=${seed} idx=${idx}`;

      it(`totals reconcile [${label}]`, () => {
        const r = runCase(c);
        const earnSum = r.lines.filter((l) => l.kind === 'EARNING').reduce((t, l) => t + l.amountPaise, 0n);
        const dedSum = r.lines.filter((l) => l.kind === 'DEDUCTION').reduce((t, l) => t + l.amountPaise, 0n);
        const empSum = r.lines.filter((l) => l.kind === 'EMPLOYER').reduce((t, l) => t + l.amountPaise, 0n);
        expect(earnSum, label).toBe(r.grossPaise);
        expect(dedSum, label).toBe(r.employeeDeductionsPaise);
        expect(r.netPaise, label).toBe((r.grossPaise - r.employeeDeductionsPaise) as bigint);
        expect(empSum, label).toBe(r.employerContributionsPaise);
      });

      it(`determinism [${label}]`, () => {
        const r1 = runCase(c);
        const r2 = runCase(c);
        expect(r1.inputHash, label).toBe(r2.inputHash);
        expect(r1.outputHash, label).toBe(r2.outputHash);
        expect(r1.lines.length, label).toBe(r2.lines.length);
        for (let i = 0; i < r1.lines.length; i++) {
          expect(r1.lines[i]!.amountPaise, `${label} line ${i}`).toBe(r2.lines[i]!.amountPaise);
        }
      });

      it(`no float money [${label}]`, () => {
        const r = runCase(c);
        for (const l of r.lines) {
          expect(typeof l.amountPaise, `${label} ${l.code}`).toBe('bigint');
        }
      });

      it(`sign discipline [${label}]`, () => {
        const r = runCase(c);
        for (const l of r.lines) {
          if (l.kind === 'EARNING' || l.kind === 'DEDUCTION' || l.kind === 'EMPLOYER') {
            expect(l.amountPaise >= 0n, `${label} ${l.code} negative`).toBe(true);
          }
        }
      });

      it(`trace.rule present [${label}]`, () => {
        const r = runCase(c);
        for (const l of r.lines) {
          expect(typeof l.trace?.rule, `${label} ${l.code}`).toBe('string');
          expect(l.trace.rule.length > 0, `${label} ${l.code}`).toBe(true);
        }
      });

      it(`rulePackVersions complete [${label}]`, () => {
        const r = runCase(c);
        for (const k of ['WAGES', 'TDS', 'PT', 'LWF', 'PF', 'ESI', 'GRATUITY', 'BONUS']) {
          expect(r.rulePackVersions[k], `${label} ${k}`).toBeTruthy();
        }
      });

      it(`overtime line rule [${label}]`, () => {
        const r = runCase(c);
        const otLine = r.lines.find((l) => l.code === 'OVERTIME');
        if (c.otMinutes === 0) {
          expect(otLine, `${label} unexpected OVERTIME`).toBeUndefined();
        } else {
          expect(otLine, `${label} missing OVERTIME`).toBeDefined();
          expect(otLine!.amountPaise > 0n, `${label} OVERTIME not >0`).toBe(true);
        }
      });

      if (c.snapshot.pf.applicable) {
        it(`PF sanity [${label}]`, () => {
          const r = runCase(c);
          const pfEmp = r.lines.find((l) => l.code === 'PF_EMPLOYEE')?.amountPaise ?? paise(0);
          expect(pfEmp >= 0n, `${label}`).toBe(true);
          // 12% of statutory wages (+1 paise tolerance).
          const max = (r.statutoryWagesPaise * 12n) / 100n + 1n;
          expect(pfEmp <= max, `${label} pf=${pfEmp} max=${max}`).toBe(true);
        });
      }

      if (c.lopAbsent > 0 || c.lopHalf > 0) {
        it(`LOP monotonicity [${label}]`, () => {
          const rLop = runCase(c);
          const c0: GenCase = { ...c, snapshot: zeroLopSnapshot(c.snapshot), lopAbsent: 0, lopHalf: 0 };
          const r0 = runCase(c0);
          expect(r0.grossPaise >= rLop.grossPaise, `${label} gross`).toBe(true);
          expect(r0.statutoryWagesPaise >= rLop.statutoryWagesPaise, `${label} wages`).toBe(true);
        });
      }

      it(`negative net blocker [${label}]`, () => {
        const r = runCase(c);
        if (r.netPaise < 0n) {
          expect(
            r.exceptions.some((e) => e.code === 'NEGATIVE_NET' && e.severity === 'BLOCKER'),
            `${label} net=${r.netPaise}`,
          ).toBe(true);
        }
      });
    }
  }
});
