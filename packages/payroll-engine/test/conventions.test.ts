/**
 * O9 conventions as CONFIGURATION (never a branch on tenant id).
 *
 * Two opt-in policy knobs are covered here:
 *
 *   esiWageComponents      the ESI wage base is the exact bigint sum of the
 *                          named earning components (after proration) plus
 *                          matching one-time EARNING entries;
 *   roundingReconciliation COMPONENT_SUM takes each component's rounded amount
 *                          as final instead of forcing the proration residual
 *                          onto a balancing component / ROUNDING_ADJUSTMENT.
 *
 * Both are OPTIONAL: with neither set the engine must behave exactly as before
 * (rule-pack ESI basis, BALANCE reconciliation).
 */
import { describe, expect, it } from 'vitest';
import { rupeesToPaise as R } from '@hrms/money';
import {
  VERIFIED_RULE_PACKS,
  computeEmployeePayroll,
  type ComponentDef,
  type EmployeeSnapshot,
  type OneTimeEntry,
  type PayrollPolicy,
  type SalaryStructure,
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

const ESI_STRUCTURE: SalaryStructure = {
  code: 'ESI_CONV',
  name: 'ESI convention',
  components: [
    component({ code: 'BASIC', name: 'Basic', character: 'BASIC' }),
    component({
      code: 'HRA',
      name: 'House Rent Allowance',
      source: 'FORMULA',
      formula: '0.40 * BASIC',
      character: 'HRA',
    }),
    component({ code: 'SPECIAL_ALLOWANCE', name: 'Special Allowance', character: 'SPECIAL_ALLOWANCE' }),
  ],
};

const fullAttendance = {
  presentDays: 22,
  halfDays: 0,
  absentDays: 0,
  lopLeaveDays: 0,
  paidLeaveDays: 0,
  weeklyOffDays: 8,
  holidayDays: 0,
  onDutyDays: 0,
  otMinutes: 0,
};

function snapshot(overrides: Partial<EmployeeSnapshot> = {}): EmployeeSnapshot {
  return {
    employeeId: 'e1',
    employeeCode: 'E001',
    joinDate: '2020-01-01',
    exitDate: null,
    state: 'KA',
    localBody: null,
    structure: ESI_STRUCTURE,
    monthly: { BASIC: R('10000'), SPECIAL_ALLOWANCE: R('5000') },
    attendance: { ...fullAttendance },
    days: null,
    oneTime: [],
    loans: [],
    pf: { applicable: false, wageBasis: 'CEILING', epsEligible: false, vpfRate: null },
    esi: { applicable: true },
    pt: { exempt: true, gender: 'MALE', ageYears: 30 },
    lwf: { exempt: true, supervisory: false },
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

const ONE_TIME: OneTimeEntry[] = [
  {
    code: 'INCENTIVE',
    name: 'Incentive',
    kind: 'EARNING',
    amountPaise: R('2500'),
    character: 'VARIABLE_PAY',
    tdsWage: true,
  },
  {
    code: 'ADVANCE',
    name: 'Salary advance',
    kind: 'DEDUCTION',
    amountPaise: R('500'),
    character: 'REIMBURSEMENT',
    tdsWage: false,
  },
];

const sumOfKind = (result: ReturnType<typeof run>, kind: 'EARNING' | 'DEDUCTION') =>
  result.lines.filter((l) => l.kind === kind).reduce((total, l) => total + l.amountPaise, 0n);

describe('defaults are unchanged', () => {
  it('keeps the rule-pack ESI basis and BALANCE reconciliation when both options are absent', () => {
    const omitted = run({ oneTime: ONE_TIME });
    const explicitDefaults = run(
      { oneTime: ONE_TIME },
      { ...POLICY, esiWageComponents: null, roundingReconciliation: 'BALANCE' },
    );
    const emptyList = run({ oneTime: ONE_TIME }, { ...POLICY, esiWageComponents: [] });

    expect(explicitDefaults.lines).toEqual(omitted.lines);
    expect(explicitDefaults.grossPaise).toBe(omitted.grossPaise);
    expect(explicitDefaults.employeeDeductionsPaise).toBe(omitted.employeeDeductionsPaise);
    expect(explicitDefaults.netPaise).toBe(omitted.netPaise);
    expect(explicitDefaults.exceptions).toEqual(omitted.exceptions);
    expect(explicitDefaults.outputHash).toBe(omitted.outputHash);
    expect(emptyList.outputHash).toBe(omitted.outputHash);

    // The default ESI trace carries no convention fields at all.
    const esiTrace = omitted.lines.find((l) => l.code === 'ESI_EMPLOYEE')!.trace;
    expect(esiTrace.inputs).toBeUndefined();
    expect(JSON.stringify(esiTrace)).not.toContain('COMPONENTS');
  });
});

describe('ESI wage base from configured components', () => {
  const CONVENTION: PayrollPolicy = {
    ...POLICY,
    esiWageComponents: ['BASIC', 'INCENTIVE', 'ADVANCE'],
  };

  it('sums exactly the named earning components and matching one-time earnings', () => {
    const result = run({ oneTime: ONE_TIME }, CONVENTION);
    // BASIC ₹10,000 (prorated, full month) + one-time INCENTIVE ₹2,500.
    // HRA/SPECIAL are not named; the ADVANCE deduction is named but is not an earning.
    const expectedBase = R('12500');
    const esiLine = result.lines.find((l) => l.code === 'ESI_EMPLOYEE')!;

    // Each share is rounded UP to the next rupee: ceil(₹93.75) = ₹94.
    expect(esiLine.amountPaise).toBe(R('94'));
    expect(esiLine.trace.children![0]!.inputs!.wagesPaise).toBe(expectedBase.toString());

    // The trace records the mode, the codes and the exact base.
    expect(esiLine.trace.inputs).toMatchObject({
      baseMode: 'COMPONENTS',
      componentCodes: 'BASIC,INCENTIVE,ADVANCE',
      basePaise: expectedBase.toString(),
      statutoryBasePaise: R('15000').toString(),
    });
    expect(
      esiLine.trace.notes!.some((note) => /configured components/.test(note)),
    ).toBe(true);

    // A convention that differs from statutory wages is never silent.
    const warning = result.exceptions.find((e) => e.code === 'ESI_CONVENTION_BASE');
    expect(warning?.severity).toBe('WARNING');
  });

  it('uses the prorated (earned) component amount, not the monthly amount', () => {
    const result = run(
      {
        oneTime: ONE_TIME,
        attendance: { ...fullAttendance, presentDays: 21, absentDays: 1 },
      },
      CONVENTION,
    );
    // BASIC 10,000 × 29/30 = 9,666.666… → 9,666.67 (paisa HALF_UP) = 966,667,
    // plus the one-time INCENTIVE 250,000.
    const expectedBase = 966667n + 250000n;
    const esiLine = result.lines.find((l) => l.code === 'ESI_EMPLOYEE')!;
    expect(esiLine.trace.inputs!.basePaise).toBe(expectedBase.toString());
    expect(esiLine.trace.children![0]!.inputs!.wagesPaise).toBe(expectedBase.toString());
  });

  it('is deterministic: the same policy and data give the same hashes', () => {
    const first = run({ oneTime: ONE_TIME }, CONVENTION);
    const second = run({ oneTime: ONE_TIME }, CONVENTION);
    expect(second.inputHash).toBe(first.inputHash);
    expect(second.outputHash).toBe(first.outputHash);
  });

  it('does not warn when the configured base equals statutory wages', () => {
    const result = run({}, { ...POLICY, esiWageComponents: ['BASIC', 'SPECIAL_ALLOWANCE'] });
    expect(result.exceptions.some((e) => e.code === 'ESI_CONVENTION_BASE')).toBe(false);
  });
});

describe('rounding reconciliation modes', () => {
  const ODD_STRUCTURE: SalaryStructure = {
    code: 'ODD',
    name: 'Odd amounts',
    components: [
      component({ code: 'BASIC', name: 'Basic', character: 'BASIC' }),
      component({
        code: 'HRA',
        name: 'HRA',
        source: 'FORMULA',
        formula: '0.3333 * BASIC',
        character: 'HRA',
      }),
      component({ code: 'SPECIAL_ALLOWANCE', name: 'Special', character: 'SPECIAL_ALLOWANCE' }),
    ],
  };

  function runOdd(policyOverrides: Partial<PayrollPolicy> = {}) {
    return run(
      {
        structure: ODD_STRUCTURE,
        monthly: { BASIC: R('10000'), SPECIAL_ALLOWANCE: R('6667') },
        attendance: { ...fullAttendance, presentDays: 21, absentDays: 1 },
        loans: [{ code: 'LOAN_EMI', name: 'Loan EMI', amountPaise: R('500') }],
        esi: { applicable: false },
      },
      { ...POLICY, ...policyOverrides },
    );
  }

  it('BALANCE (default) still forces the residual into a visible adjustment line', () => {
    const balance = runOdd();
    const explicit = runOdd({ roundingReconciliation: 'BALANCE' });
    const adjustment = balance.lines.find((l) => l.code === 'ROUNDING_ADJUSTMENT')!;

    // Σ monthly × 29/30 = 1,933,333.33 → 1,933,333; the components round to 1,933,334.
    expect(adjustment.amountPaise).toBe(-1n);
    expect(balance.grossPaise).toBe(1933333n);
    expect(explicit.outputHash).toBe(balance.outputHash);
    expect(sumOfKind(balance, 'EARNING')).toBe(balance.grossPaise);
    expect(sumOfKind(balance, 'DEDUCTION')).toBe(balance.employeeDeductionsPaise);
    expect(balance.netPaise).toBe(balance.grossPaise - balance.employeeDeductionsPaise);
  });

  it('COMPONENT_SUM keeps the rounded components and the statement is their sum', () => {
    const componentSum = runOdd({ roundingReconciliation: 'COMPONENT_SUM' });

    expect(componentSum.lines.some((l) => l.code === 'ROUNDING_ADJUSTMENT')).toBe(false);
    // The per-component rounded amounts: 966,667 + 322,190 + 644,477.
    expect(componentSum.grossPaise).toBe(1933334n);

    // CRITICAL INVARIANT: the statement is the sum of the lines, not expectedProrated.
    expect(sumOfKind(componentSum, 'EARNING')).toBe(componentSum.grossPaise);
    expect(sumOfKind(componentSum, 'DEDUCTION')).toBe(componentSum.employeeDeductionsPaise);
    expect(componentSum.netPaise).toBe(componentSum.grossPaise - componentSum.employeeDeductionsPaise);

    // The mode is traced on the factor/rounding inputs of every earning line.
    for (const line of componentSum.lines.filter((l) => l.kind === 'EARNING')) {
      expect(line.trace.inputs!.roundingReconciliation).toBe('COMPONENT_SUM');
    }
  });
});
