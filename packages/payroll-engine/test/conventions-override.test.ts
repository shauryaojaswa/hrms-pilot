/**
 * O9 conventions that change the ENGINE, as opt-in configuration:
 *
 *   pt/lwf manual override   the operator enters PT/LWF by hand (with a
 *                            reason) because the state pack is missing or
 *                            wrong; the engine replaces the pack's decision,
 *                            warns loudly, and never depends on pack coverage;
 *   incentive gross-up       one vertical grosses incentive up by a rate and
 *                            charges ESIC on the add-on. Off by default.
 *
 * Everything here is OPTIONAL: with no override fields and no rate the engine
 * must behave exactly as before - the default assertions below compare hashes,
 * not just amounts.
 */
import { describe, expect, it } from 'vitest';
import { rupeesToPaise as R } from '@hrms/money';
import {
  VERIFIED_RULE_PACKS,
  computeEmployeePayroll,
  type EmployeeSnapshot,
  type OneTimeEntry,
  type PayrollPolicy,
} from '@hrms/payroll-engine';

const POLICY: PayrollPolicy = {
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

const NOV_2026 = { periodStart: '2026-11-01', periodEnd: '2026-11-30', financialYear: '2026-27' };
const DEC_2026 = { periodStart: '2026-12-01', periodEnd: '2026-12-31', financialYear: '2026-27' };

function snapshot(overrides: Partial<EmployeeSnapshot> = {}): EmployeeSnapshot {
  return {
    employeeId: 'e1',
    employeeCode: 'E001',
    joinDate: '2020-01-01',
    exitDate: null,
    state: 'KA',
    localBody: null,
    structure: {
      code: 'STD',
      name: 'Standard',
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
    monthly: { BASIC: R('30000') },
    attendance: {
      presentDays: 22,
      halfDays: 0,
      absentDays: 0,
      lopLeaveDays: 0,
      paidLeaveDays: 0,
      weeklyOffDays: 8,
      holidayDays: 0,
      onDutyDays: 0,
      otMinutes: 0,
    },
    days: null,
    oneTime: [],
    loans: [],
    pf: { applicable: false, wageBasis: 'CEILING', epsEligible: false, vpfRate: null },
    esi: { applicable: false },
    pt: { exempt: false, gender: 'MALE', ageYears: 30 },
    lwf: { exempt: false, supervisory: false },
    gratuity: { eligible: false, yearsOfService: '0' },
    bonus: { daysWorkedInYear: 240 },
    tds: null,
    ...overrides,
  };
}

function run(
  overrides: Partial<EmployeeSnapshot> = {},
  policy: PayrollPolicy = POLICY,
  period = NOV_2026,
) {
  return computeEmployeePayroll({
    snapshot: snapshot(overrides),
    period,
    policy,
    rulePacks: VERIFIED_RULE_PACKS,
  });
}

const sumLines = (
  result: ReturnType<typeof run>,
  code: string,
  kind: 'EARNING' | 'DEDUCTION' | 'EMPLOYER' | 'INFORMATIONAL',
) =>
  result.lines
    .filter((line) => line.code === code && line.kind === kind)
    .reduce((total, line) => total + line.amountPaise, 0n);

describe('PT manual override (client convention)', () => {
  it('replaces the state pack amount exactly once, reduces net by the override, and warns', () => {
    const baseline = run();
    const packPt = sumLines(baseline, 'PT', 'DEDUCTION');
    // Karnataka levies ₹200/month on this gross; the pack decided it.
    expect(packPt).toBe(R('200'));

    const overridden = run({
      pt: { ...snapshot().pt, manualOverridePaise: '12345', manualOverrideReason: 'Union flat PT rate' },
    });
    expect(sumLines(overridden, 'PT', 'DEDUCTION')).toBe(12_345n);
    // Exactly one PT deduction line: the pack line is replaced, not kept.
    expect(overridden.lines.filter((l) => l.code === 'PT' && l.kind === 'DEDUCTION')).toHaveLength(1);
    expect(overridden.netPaise).toBe(baseline.netPaise + packPt - 12_345n);

    const warning = overridden.exceptions.find((e) => e.code === 'PT_MANUAL_OVERRIDE');
    expect(warning?.severity).toBe('WARNING');
    const line = overridden.lines.find((l) => l.code === 'PT' && l.kind === 'DEDUCTION')!;
    expect(line.trace.inputs).toMatchObject({
      manualOverride: true,
      overridePaise: '12345',
      overrideReason: 'Union flat PT rate',
    });
    expect(line.trace.notes?.some((note) => /overridden/.test(note))).toBe(true);
  });

  it('leaves the output byte-identical when the override fields are absent', () => {
    const baseline = run();
    const explicitAbsent = run({
      pt: { ...snapshot().pt, manualOverridePaise: undefined, manualOverrideReason: undefined },
      lwf: { ...snapshot().lwf, manualOverridePaise: undefined, manualOverrideReason: undefined },
    });
    expect(explicitAbsent.outputHash).toBe(baseline.outputHash);
    expect(explicitAbsent.inputHash).toBe(baseline.inputHash);
    expect(explicitAbsent.lines).toEqual(baseline.lines);
    expect(explicitAbsent.exceptions).toEqual(baseline.exceptions);
  });

  it('still pays an unencoded state when the operator supplied both PT and LWF', () => {
    // Manipur has no PT and no LWF pack: without overrides the run refuses.
    expect(() => run({ state: 'MN' })).toThrow(/No PT rule-pack/);

    const result = run({
      state: 'MN',
      pt: { exempt: false, gender: 'MALE', ageYears: 30, manualOverridePaise: '999', manualOverrideReason: 'State rules unencoded' },
      lwf: { exempt: false, supervisory: false, manualOverridePaise: '888', manualOverrideReason: 'State rules unencoded' },
    });
    expect(sumLines(result, 'PT', 'DEDUCTION')).toBe(999n);
    expect(sumLines(result, 'LWF_EMPLOYEE', 'DEDUCTION')).toBe(888n);
    expect(result.rulePackVersions.PT).toBe('MANUAL_OVERRIDE@MN');
    expect(result.exceptions.some((e) => e.code === 'PT_MANUAL_OVERRIDE')).toBe(true);
    expect(result.exceptions.some((e) => e.code === 'LWF_MANUAL_OVERRIDE')).toBe(true);
  });
});

describe('LWF manual override (client convention)', () => {
  it('replaces the pack employee share, keeps the employer share, and warns', () => {
    // Karnataka LWF charges in December: ₹50 employee + ₹100 employer.
    const baseline = run({}, POLICY, DEC_2026);
    expect(sumLines(baseline, 'LWF_EMPLOYEE', 'DEDUCTION')).toBe(R('50'));
    expect(sumLines(baseline, 'LWF_EMPLOYER', 'EMPLOYER')).toBe(R('100'));

    const overridden = run(
      {
        lwf: {
          ...snapshot().lwf,
          manualOverridePaise: '4321',
          manualOverrideReason: 'Welfare fund entered by hand',
        },
      },
      POLICY,
      DEC_2026,
    );
    expect(sumLines(overridden, 'LWF_EMPLOYEE', 'DEDUCTION')).toBe(4_321n);
    expect(overridden.lines.filter((l) => l.code === 'LWF_EMPLOYEE' && l.kind === 'DEDUCTION')).toHaveLength(1);
    // The employer's establishment share is a separate obligation and stays.
    expect(sumLines(overridden, 'LWF_EMPLOYER', 'EMPLOYER')).toBe(R('100'));
    expect(overridden.exceptions.find((e) => e.code === 'LWF_MANUAL_OVERRIDE')?.severity).toBe('WARNING');
  });

  it('pays the override in a month the pack does not charge', () => {
    // November is not a Karnataka LWF month, so the pack emits nothing.
    const baseline = run();
    expect(sumLines(baseline, 'LWF_EMPLOYEE', 'DEDUCTION')).toBe(0n);

    const overridden = run({
      lwf: {
        ...snapshot().lwf,
        manualOverridePaise: '0',
        manualOverrideReason: 'Explicit zero entered by the operator',
      },
    });
    // Zero is a legal explicit override: the line exists, at zero.
    expect(overridden.lines.filter((l) => l.code === 'LWF_EMPLOYEE' && l.kind === 'DEDUCTION')).toHaveLength(1);
    expect(overridden.exceptions.some((e) => e.code === 'LWF_MANUAL_OVERRIDE')).toBe(true);
  });
});

describe('incentive gross-up (client convention, off by default)', () => {
  const INCENTIVE: OneTimeEntry = {
    code: 'INCENTIVE',
    name: 'Incentive',
    kind: 'EARNING',
    amountPaise: R('10000'),
    character: 'VARIABLE_PAY',
    tdsWage: true,
  };

  it('is off when the rate is absent: no line, no exception, unchanged hash', () => {
    const omitted = run({ oneTime: [INCENTIVE] });
    const explicitZero = run({ oneTime: [INCENTIVE] }, { ...POLICY, incentiveGrossUpRate: '0' });
    expect(omitted.lines.some((l) => l.code === 'INCENTIVE_GROSS_UP')).toBe(false);
    expect(omitted.exceptions.some((e) => e.code === 'INCENTIVE_GROSS_UP_CONVENTION')).toBe(false);
    expect(explicitZero.outputHash).toBe(omitted.outputHash);
    expect(explicitZero.lines).toEqual(omitted.lines);
  });

  it('adds exactly 0.75% of a ₹10,000 incentive as 7500 paise, with no float drift', () => {
    const off = run({ oneTime: [INCENTIVE] });
    const on = run({ oneTime: [INCENTIVE] }, { ...POLICY, incentiveGrossUpRate: '0.0075' });
    const grossUp = on.lines.find((l) => l.code === 'INCENTIVE_GROSS_UP')!;

    expect(grossUp.kind).toBe('EARNING');
    expect(grossUp.amountPaise).toBe(7_500n);
    expect(grossUp.trace.inputs).toMatchObject({
      rate: '0.0075',
      incentivePaise: '1000000',
      grossUpPaise: '7500',
      sourceCode: 'INCENTIVE',
    });
    expect(on.grossPaise).toBe(off.grossPaise + 7_500n);
    expect(on.netPaise).toBe(off.netPaise + 7_500n);
    expect(on.exceptions.find((e) => e.code === 'INCENTIVE_GROSS_UP_CONVENTION')?.severity).toBe('WARNING');
  });

  it('rounds half-up in exact decimal paise, never a float', () => {
    const odd: OneTimeEntry = { ...INCENTIVE, amountPaise: 333_333n as any };
    const result = run({ oneTime: [odd] }, { ...POLICY, incentiveGrossUpRate: '0.005' });
    // 333,333 × 0.005 = 1,666.665 → half-up → 1,667 paise.
    expect(result.lines.find((l) => l.code === 'INCENTIVE_GROSS_UP')!.amountPaise).toBe(1_667n);
  });

  it('enters the configured ESI component base together with its incentive', () => {
    const policy: PayrollPolicy = { ...POLICY, incentiveGrossUpRate: '0.0075', esiWageComponents: ['INCENTIVE'] };
    const off = run({ oneTime: [INCENTIVE], esi: { applicable: true } }, { ...policy, incentiveGrossUpRate: '0' });
    const on = run({ oneTime: [INCENTIVE], esi: { applicable: true } }, policy);

    // Incentive ₹10,000 → ESI 0.75% = ₹75 exactly.
    expect(sumLines(off, 'ESI_EMPLOYEE', 'DEDUCTION')).toBe(R('75'));
    // Grossed base ₹10,075 → ₹75.5625 → each share rounded UP to ₹76.
    expect(sumLines(on, 'ESI_EMPLOYEE', 'DEDUCTION')).toBe(R('76'));
    expect(on.lines.find((l) => l.code === 'ESI_EMPLOYEE')!.trace.inputs?.basePaise).toBe('1007500');
  });

  it('honours a custom list of incentive codes', () => {
    const other: OneTimeEntry = { ...INCENTIVE, code: 'SALES_BONUS' };
    const result = run(
      { oneTime: [INCENTIVE, other] },
      { ...POLICY, incentiveGrossUpRate: '0.0075', incentiveGrossUpCodes: ['SALES_BONUS'] },
    );
    expect(result.lines.some((l) => l.code === 'INCENTIVE_GROSS_UP')).toBe(false);
    expect(result.lines.find((l) => l.code === 'SALES_BONUS_GROSS_UP')!.amountPaise).toBe(7_500n);
  });
});
