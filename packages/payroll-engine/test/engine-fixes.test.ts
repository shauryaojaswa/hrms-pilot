import { describe, expect, it } from 'vitest';
import { rupeesToPaise as R, paise } from '@hrms/money';
import {
  VERIFIED_RULE_PACKS,
  computeAnnualTax,
  computeEmployeePayroll,
  computeMonthlyTds,
  computePayrollRun,
  resolveRulePack,
  type ComponentDef,
  type EmployeeSnapshot,
  type PayrollPolicy,
  type SalaryStructure,
  type TdsPayload,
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

  it('refuses an unknown-age Karnataka employee instead of guessing a slab', () => {
    // The earlier version of this test asserted the conservative default: an
    // employee with no date of birth was charged the under-60 slab. That was
    // deliberately changed. Karnataka exempts a senior citizen at 60+, so the
    // engine cannot know which slab applies without the date of birth, and
    // charging the wrong one is a guess about a real person's tax. The run is
    // refused with a BLOCKER instead.
    const karnataka = compute({
      state: 'KA',
      pt: { exempt: false, gender: 'MALE', ageYears: null },
    });
    expect(amountOf(karnataka, 'PT')).toBe(0n);
    expect(
      karnataka.exceptions.some((e) => e.code === 'PT_INPUT_MISSING' && e.severity === 'BLOCKER'),
      'a missing date of birth must block the run',
    ).toBe(true);
    expect(karnataka.exceptions.some((e) => e.code === 'PT_VARIANT_FALLBACK')).toBe(false);

    const above = compute({
      state: 'KA',
      monthly: { BASIC: R('26000'), SPECIAL_ALLOWANCE: R('9000') },
      pt: { exempt: false, gender: 'MALE', ageYears: null },
    });
    expect(amountOf(above, 'PT')).toBe(0n);
    expect(
      above.exceptions.some((e) => e.code === 'PT_INPUT_MISSING' && e.severity === 'BLOCKER'),
    ).toBe(true);
  });

  it('refuses a Maharashtra employee with no gender on record', () => {
    const mh = compute({
      state: 'MH',
      pt: { exempt: false, gender: null, ageYears: 30 },
    });
    expect(amountOf(mh, 'PT')).toBe(0n);
    expect(
      mh.exceptions.some((e) => e.code === 'PT_INPUT_MISSING' && e.severity === 'BLOCKER'),
      'a missing gender must block the run where the pack is gender-split',
    ).toBe(true);
    expect(mh.exceptions.some((e) => e.code === 'PT_VARIANT_FALLBACK')).toBe(false);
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

// ───────────────────────── TDS slab boundaries ─────────────────────────

describe('TDS slab boundaries are exact rupee thresholds', () => {
  // slabTaxPaise is the raw slab tax before rebate, surcharge, cess and the
  // Rs.10 rounding, so it is the only place a one-paise encoding error shows.
  const pack = () => resolveRulePack<TdsPayload>(VERIFIED_RULE_PACKS, 'TDS', '2026-11-15');
  const slabTax = (regime: 'NEW' | 'OLD', income: string) =>
    computeAnnualTax({ regime, taxableIncomePaise: R(income), pack: pack() }).slabTaxPaise;

  it('charges nothing at a threshold and the marginal rate on every rupee above it', () => {
    expect(slabTax('NEW', '400000')).toBe(0n);
    // 5% of Rs.100 = Rs.5 (a ".01" lower bound would tax only Rs.99.99).
    expect(slabTax('NEW', '400100')).toBe(R('5'));
    expect(slabTax('OLD', '250000')).toBe(0n);
    expect(slabTax('OLD', '250100')).toBe(R('5'));
  });

  it('keeps every earlier bracket whole at higher boundaries', () => {
    // Rs.8,00,100: 5% of Rs.4,00,000 + 10% of Rs.100 = Rs.20,000 + Rs.10.
    expect(slabTax('NEW', '800100')).toBe(R('20010'));
    // Rs.5,00,100: 5% of Rs.2,50,000 + 20% of Rs.100 = Rs.12,500 + Rs.20.
    expect(slabTax('OLD', '500100')).toBe(R('12520'));
    // Rs.16,00,100: 5% of 4L + 10% of 4L + 15% of 4L + 20% of Rs.100.
    expect(slabTax('NEW', '1600100')).toBe(R('120020'));
  });

  it('is linear inside a slab', () => {
    const base = slabTax('NEW', '900000');
    expect(slabTax('NEW', '901000') - base).toBe(R('100')); // 10% of Rs.1,000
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

describe('TDS annual-exemption cap never subtracts un-exempted money', () => {
  const pack = () => resolveRulePack<TdsPayload>(VERIFIED_RULE_PACKS, 'TDS', '2026-11-30');

  it('treats a GIFT projection above the annual threshold as fully taxable, never as a negative exemption', () => {
    const result = computeMonthlyTds({
      input: {
        regime: 'NEW',
        monthsElapsedBefore: 0,
        ytdTaxablePaise: paise(0),
        ytdTdsPaise: paise(0),
        ytdPtPaise: paise(0),
        previousEmployerIncomePaise: paise(0),
        previousEmployerTdsPaise: paise(0),
        deductions: {},
        hra: null,
        childrenCount: 0,
        annualClaims: {},
        annualEmployerNpsPaise: paise(0),
      },
      currentMonthTaxablePaise: R('100000'),
      // GIFT annual threshold is ₹15,000/yr; monthly ₹2,000 × 12 = ₹24,000
      // reaches the cliff, so NOTHING is exempt (Rule 15 Table IV Sl.4) — and
      // the projection must not turn the overshoot into extra taxable salary.
      monthlyExemptions: { GIFT: R('2000') },
      currentMonthPtPaise: paise(0),
      projectedAnnualSalaryPaise: R('1200000'),
      pack: pack(),
    });
    expect(result.projectedTaxableSalaryPaise).toBe(R('1200000'));
    expect(result.exemptionsPaise).toBe(R('0'));
  });

  it('treats GIFT as a strict-below-₹15,000 cliff (exact ₹15,000 is fully taxable)', () => {
    // Rule 15 Table IV Sl.4: aggregate gifts are exempt only while the value
    // is strictly below ₹15,000. At exactly ₹15,000 nothing is exempt (F-35).
    const baseInput = {
      regime: 'NEW' as const,
      monthsElapsedBefore: 0,
      ytdTaxablePaise: paise(0),
      ytdTdsPaise: paise(0),
      ytdPtPaise: paise(0),
      previousEmployerIncomePaise: paise(0),
      previousEmployerTdsPaise: paise(0),
      deductions: {},
      hra: null,
      childrenCount: 0,
      annualClaims: {},
      annualEmployerNpsPaise: paise(0),
    };
    const exact = computeMonthlyTds({
      input: baseInput,
      currentMonthTaxablePaise: R('100000'),
      monthlyExemptions: { GIFT: R('1250') }, // 1,250 × 12 = 15,000 exactly
      currentMonthPtPaise: paise(0),
      projectedAnnualSalaryPaise: R('1200000'),
      pack: pack(),
    });
    expect(exact.projectedTaxableSalaryPaise).toBe(R('1200000'));
    const below = computeMonthlyTds({
      input: baseInput,
      currentMonthTaxablePaise: R('100000'),
      monthlyExemptions: { GIFT: R('1249') }, // 14,988 < 15,000
      currentMonthPtPaise: paise(0),
      projectedAnnualSalaryPaise: R('1200000'),
      pack: pack(),
    });
    expect(below.projectedTaxableSalaryPaise).toBe(R('1185012'));
  });
});
