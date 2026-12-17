import { describe, expect, it } from 'vitest';
import { rupeesToPaise as R } from '@hrms/money';
import {
  VERIFIED_RULE_PACKS,
  computeEmployeePayroll,
  computePayrollRun,
  type ComponentDef,
  type EmployeeSnapshot,
  type PayrollPolicy,
  type SalaryStructure,
} from '@hrms/payroll-engine';

// ───────────────────────── fixtures ─────────────────────────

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

const structure: SalaryStructure = {
  code: 'STD',
  name: 'Standard',
  components: [
    component({ code: 'BASIC', name: 'Basic', character: 'BASIC' }),
    component({
      code: 'SPECIAL_ALLOWANCE',
      name: 'Special Allowance',
      character: 'SPECIAL_ALLOWANCE',
    }),
  ],
};

const attendance = {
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
    state: 'MH',
    localBody: null,
    structure,
    monthly: { BASIC: R('15000'), SPECIAL_ALLOWANCE: R('9000') },
    attendance: { ...attendance },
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

const period = {
  periodStart: '2026-11-01',
  periodEnd: '2026-11-30',
  financialYear: '2026-27',
};

function compute(overrides: Partial<EmployeeSnapshot> = {}, p = period) {
  return computeEmployeePayroll({
    snapshot: snapshot(overrides),
    period: p,
    policy,
    rulePacks: VERIFIED_RULE_PACKS,
  });
}

const amountOf = (result: ReturnType<typeof compute>, code: string) =>
  result.lines.find((l) => l.code === code)?.amountPaise ?? 0n;

// ───────────────────────── PT variant fallback ─────────────────────────

describe('PT — variant fallback never under-charges', () => {
  it('applies the default (highest) variant when gender does not match, and flags it', () => {
    const other = compute({
      pt: { exempt: false, gender: 'OTHER', ageYears: 30 },
    });
    const male = compute({ pt: { exempt: false, gender: 'MALE', ageYears: 30 } });

    expect(amountOf(other, 'PT')).toBe(R('200')); // men's slab, ₹24,000 gross
    expect(amountOf(other, 'PT')).toBe(amountOf(male, 'PT'));
    expect(
      other.exceptions.some((e) => e.code === 'PT_VARIANT_FALLBACK'),
      'a fallback must raise a warning',
    ).toBe(true);
  });

  it('still exempts women below the Maharashtra threshold', () => {
    const female = compute({ pt: { exempt: false, gender: 'FEMALE', ageYears: 30 } });
    expect(amountOf(female, 'PT')).toBe(0n);
    expect(female.exceptions.some((e) => e.code === 'PT_VARIANT_FALLBACK')).toBe(false);
  });

  it('charges an unknown-age Karnataka employee (conservative default)', () => {
    const karnataka = compute({
      state: 'KA',
      pt: { exempt: false, gender: 'MALE', ageYears: null },
    });
    // Gross ₹24,000 < ₹25,000 → nil slab, but the fallback must not zero a
    // chargeable slab: this asserts the variant resolves rather than escaping.
    expect(amountOf(karnataka, 'PT')).toBe(0n);
    const above = compute({
      state: 'KA',
      monthly: { BASIC: R('26000'), SPECIAL_ALLOWANCE: R('9000') },
      pt: { exempt: false, gender: 'MALE', ageYears: null },
    });
    expect(amountOf(above, 'PT')).toBe(R('200'));
  });
});

// ───────────────────────── PT basis projection ─────────────────────────

describe('PT — half-yearly and annual bases', () => {
  it('warns when the annual basis is projected from a month with partial service', () => {
    const result = compute(
      {
        state: 'BR',
        joinDate: '2026-06-01',
        monthly: { BASIC: R('30000'), SPECIAL_ALLOWANCE: R('0') },
      },
      { periodStart: '2026-09-01', periodEnd: '2026-09-30', financialYear: '2026-27' },
    );
    expect(amountOf(result, 'PT')).toBe(R('1000')); // ₹3.6L annual slab
    expect(result.exceptions.some((e) => e.code === 'PT_BASIS_PROJECTED')).toBe(true);
  });

  it('does not warn when the employee served the whole basis period', () => {
    const result = compute(
      {
        state: 'BR',
        joinDate: '2020-01-01',
        monthly: { BASIC: R('30000'), SPECIAL_ALLOWANCE: R('0') },
      },
      { periodStart: '2026-09-01', periodEnd: '2026-09-30', financialYear: '2026-27' },
    );
    expect(amountOf(result, 'PT')).toBe(R('1000'));
    expect(result.exceptions.some((e) => e.code === 'PT_BASIS_PROJECTED')).toBe(false);
  });
});

// ───────────────────────── run-level establishment minimums ─────────────────────────

describe('run level — establishment minimums', () => {
  const junePeriod = {
    periodStart: '2026-06-01',
    periodEnd: '2026-06-30',
    financialYear: '2026-27',
  };

  const mpEmployee = (code: string): EmployeeSnapshot =>
    snapshot({
      employeeId: code,
      employeeCode: code,
      state: 'MP',
      joinDate: '2020-01-01',
      monthly: { BASIC: R('20000'), SPECIAL_ALLOWANCE: R('0') },
    });

  it('tops up the employer LWF to the establishment minimum', () => {
    const inputs = [mpEmployee('M1'), mpEmployee('M2')].map((snap) => ({
      snapshot: snap,
      period: junePeriod,
      policy,
      rulePacks: VERIFIED_RULE_PACKS,
    }));

    const runResult = computePayrollRun(inputs, VERIFIED_RULE_PACKS);

    // ₹50 employer share each = ₹100 collected, minimum ₹2,500.
    expect(runResult.lwfEstablishmentMinimums).toHaveLength(1);
    const entry = runResult.lwfEstablishmentMinimums[0]!;
    expect(entry.state).toBe('MP');
    expect(entry.collectedPaise).toBe(R('100'));
    expect(entry.minimumPaise).toBe(R('2500'));
    expect(entry.shortfallPaise).toBe(R('2400'));
    expect(runResult.lwfEmployerMinTopUpPaise).toBe(R('2400'));
    expect(
      runResult.warnings.some((w) => w.code === 'LWF_ESTABLISHMENT_MINIMUM'),
    ).toBe(true);
  });

  it('reports no shortfall once the collection exceeds the minimum', () => {
    const inputs = Array.from({ length: 60 }, (_, index) => ({
      snapshot: mpEmployee(`M${index}`),
      period: junePeriod,
      policy,
      rulePacks: VERIFIED_RULE_PACKS,
    }));
    const runResult = computePayrollRun(inputs, VERIFIED_RULE_PACKS);
    expect(runResult.lwfEstablishmentMinimums[0]!.shortfallPaise).toBe(0n);
    expect(runResult.lwfEmployerMinTopUpPaise).toBe(0n);
  });

  it('ignores states with no establishment minimum', () => {
    const inputs = [
      {
        snapshot: snapshot({
          state: 'MH',
          monthly: { BASIC: R('20000'), SPECIAL_ALLOWANCE: R('0') },
        }),
        period: junePeriod,
        policy,
        rulePacks: VERIFIED_RULE_PACKS,
      },
    ];
    const runResult = computePayrollRun(inputs, VERIFIED_RULE_PACKS);
    expect(runResult.lwfEstablishmentMinimums).toHaveLength(0);
    expect(runResult.lwfEmployerMinTopUpPaise).toBe(0n);
  });
});

// ───────────────────────── empty run ─────────────────────────

describe('run level — empty run', () => {
  it('returns an empty result instead of throwing', () => {
    const result = computePayrollRun([], VERIFIED_RULE_PACKS);
    expect(result.results).toEqual([]);
    expect(result.totalGrossPaise).toBe(0n);
    expect(result.totalNetPaise).toBe(0n);
    expect(result.blockers).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.runHash).toBeTruthy();
  });
});

// ───────────────────────── input hash ─────────────────────────

describe('input hash pins the applied law', () => {
  it('is unchanged by rule-packs that do not apply to this employee', () => {
    const withAll = compute();
    const withoutKerala = computeEmployeePayroll({
      snapshot: snapshot(),
      period,
      policy,
      rulePacks: VERIFIED_RULE_PACKS.filter(
        (pack) => !(pack.code === 'PT' && pack.state === 'KL'),
      ),
    });
    expect(withoutKerala.inputHash).toBe(withAll.inputHash);
    expect(withoutKerala.outputHash).toBe(withAll.outputHash);
  });

  it('changes when the applied rule-pack changes', () => {
    const base = compute();
    const altered = computeEmployeePayroll({
      snapshot: snapshot(),
      period,
      policy,
      rulePacks: VERIFIED_RULE_PACKS.map((pack) =>
        pack.code === 'LWF' && pack.state === 'MH'
          ? { ...pack, version: `${pack.version}-tampered` }
          : pack,
      ),
    });
    expect(altered.inputHash).not.toBe(base.inputHash);
  });

  it('is deterministic for identical inputs', () => {
    expect(compute().inputHash).toBe(compute().inputHash);
    expect(compute().outputHash).toBe(compute().outputHash);
  });
});
