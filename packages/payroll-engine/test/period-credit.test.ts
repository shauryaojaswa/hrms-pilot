/**
 * SHORT-PERIOD CREDIT (`PayrollPolicy.periodCredit`).
 *
 * A 19-day transition period used to pay a full month under FIXED_DIVISOR:
 * with no LOP the proration factor is 1 whatever the period's length. The
 * opt-in credit multiplies the prorated earnings by `min(1, daysInPeriod /
 * divisor)` so a short period pays a short month - and it is OFF by default,
 * so nothing else moves.
 */
import { describe, expect, it } from 'vitest';
import { rupeesToPaise as R } from '@hrms/money';
import {
  VERIFIED_RULE_PACKS,
  computeEmployeePayroll,
  type ComponentDef,
  type EmployeeSnapshot,
  type PayrollPolicy,
} from '@hrms/payroll-engine';

const basePolicy: PayrollPolicy = {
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

/** Basic ₹30,000 prorated, plus a fixed non-prorated allowance of ₹3,000. */
const structure = {
  code: 'STD',
  name: 'Standard',
  components: [
    component({ code: 'BASIC', name: 'Basic', character: 'BASIC' }),
    component({ code: 'FIXED_ALLOWANCE', name: 'Fixed allowance', prorate: false }),
  ],
};

function snapshot(daysInPeriod: number): EmployeeSnapshot {
  return {
    employeeId: 'e1',
    employeeCode: 'E001',
    joinDate: '2020-01-01',
    exitDate: null,
    state: 'KA',
    localBody: null,
    structure,
    monthly: { BASIC: R('30000'), FIXED_ALLOWANCE: R('3000') },
    attendance: {
      presentDays: daysInPeriod,
      halfDays: 0,
      absentDays: 0,
      lopLeaveDays: 0,
      paidLeaveDays: 0,
      weeklyOffDays: 0,
      holidayDays: 0,
      onDutyDays: 0,
      otMinutes: 0,
    },
    days: null,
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

function run(args: {
  periodStart: string;
  periodEnd: string;
  daysInPeriod: number;
  policy?: Partial<PayrollPolicy>;
}) {
  return computeEmployeePayroll({
    snapshot: snapshot(args.daysInPeriod),
    period: { periodStart: args.periodStart, periodEnd: args.periodEnd, financialYear: '2026-27' },
    policy: { ...basePolicy, ...args.policy },
    rulePacks: VERIFIED_RULE_PACKS,
  });
}

const line = (result: ReturnType<typeof run>, code: string) =>
  result.lines.find((l) => l.code === code);

describe('short-period credit', () => {
  it('is off by default: a 19-day period still pays the full prorated month', () => {
    const result = run({ periodStart: '2026-11-01', periodEnd: '2026-11-19', daysInPeriod: 19 });
    expect(line(result, 'BASIC')!.amountPaise).toBe(R('30000'));
    expect(line(result, 'BASIC')!.trace.inputs?.periodCredit).toBeUndefined();
    expect(result.factor).toBe('1');
  });

  it('pays 19/30 of a month on a 19-day period when enabled', () => {
    const result = run({
      periodStart: '2026-11-01',
      periodEnd: '2026-11-19',
      daysInPeriod: 19,
      policy: { periodCredit: true },
    });
    // 30,000 × 19/30 = 19,000 exactly (paise rounding does not move it).
    expect(line(result, 'BASIC')!.amountPaise).toBe(R('19000'));
    const inputs = line(result, 'BASIC')!.trace.inputs!;
    expect(inputs.periodCredit).toBe(true);
    expect(inputs.daysInPeriod).toBe(19);
    expect(inputs.periodCreditDivisor).toBe(30);
    expect(Number(inputs.periodCreditFactor)).toBeCloseTo(19 / 30, 10);
    expect(line(result, 'BASIC')!.trace.notes?.join(' ')).toMatch(/Short-period credit/);
  });

  it('leaves a full 30-day month at exactly 100%', () => {
    const off = run({ periodStart: '2026-11-01', periodEnd: '2026-11-30', daysInPeriod: 30 });
    const on = run({
      periodStart: '2026-11-01',
      periodEnd: '2026-11-30',
      daysInPeriod: 30,
      policy: { periodCredit: true },
    });
    expect(line(on, 'BASIC')!.amountPaise).toBe(line(off, 'BASIC')!.amountPaise);
    expect(on.grossPaise).toBe(off.grossPaise);
    expect(line(on, 'BASIC')!.trace.inputs?.periodCredit).toBeUndefined();
  });

  it('caps a 31-day month at 100% (min(1, 31/30))', () => {
    const off = run({ periodStart: '2026-12-01', periodEnd: '2026-12-31', daysInPeriod: 31 });
    const on = run({
      periodStart: '2026-12-01',
      periodEnd: '2026-12-31',
      daysInPeriod: 31,
      policy: { periodCredit: true },
    });
    expect(on.grossPaise).toBe(off.grossPaise);
  });

  it('never reduces a non-prorated component', () => {
    const result = run({
      periodStart: '2026-11-01',
      periodEnd: '2026-11-19',
      daysInPeriod: 19,
      policy: { periodCredit: true },
    });
    expect(line(result, 'FIXED_ALLOWANCE')!.amountPaise).toBe(R('3000'));
    expect(line(result, 'FIXED_ALLOWANCE')!.trace.inputs?.periodCredit).toBeUndefined();
  });

  it('still applies LOP on top of the credit: 9 absent days of 19 pay 19/30 × 10/30', () => {
    const result = computeEmployeePayroll({
      snapshot: {
        ...snapshot(19),
        attendance: {
          ...snapshot(19).attendance,
          presentDays: 10,
          absentDays: 9,
        },
      },
      period: { periodStart: '2026-11-01', periodEnd: '2026-11-19', financialYear: '2026-27' },
      policy: { ...basePolicy, periodCredit: true },
      rulePacks: VERIFIED_RULE_PACKS,
    });
    // LOP factor = 1 − 9/30 = 0.7; credit = 19/30; combined = 0.4433…
    const basic = result.lines.find((l) => l.code === 'BASIC')!;
    const expected = Math.round(3_000_000 * (19 / 30) * (21 / 30));
    expect(Math.abs(Number(basic.amountPaise) - expected)).toBeLessThanOrEqual(1);
  });
});
