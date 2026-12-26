/**
 * Regression vectors for the F-26..F-45 algorithm-hardening wave (branch
 * fix/payroll-algorithm-hardening, ENGINE_VERSION 0.3.0).
 *
 * Every expected figure is either a primary-law worked example (EPFO FAQ Q7
 * A/B/C, ITD s.156 / Form 138 vectors, MoLE s.2(y) example) or an exact
 * integer derivation shown next to the assertion.
 */
import { describe, expect, it } from 'vitest';
import { paise, rupeesToPaise as R } from '@hrms/money';
import {
  VERIFIED_RULE_PACKS,
  computeAnnualTax,
  computeEmployeePayroll,
  computeEsi,
  computeFnfWageDueDateV2,
  computeGratuityEntitlementV2,
  computeMonthlyStatutoryDueDates,
  computeMonthlyTds,
  computeQuarterlyTdsDueDatesForFinancialYear,
  computeStatutoryWages,
  resolveRulePack,
  type ComponentDef,
  type EmployeeSnapshot,
  type EsiPayload,
  type PayrollPolicy,
  type PfPayload,
  type RulePack,
  type SalaryStructure,
  type TdsInput,
  type TdsPayload,
  type WageItem,
  type WagesPayload,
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

const basicOnly: SalaryStructure = {
  code: 'BASIC_ONLY',
  name: 'Basic only',
  components: [component({ code: 'BASIC', name: 'Basic', character: 'BASIC' })],
};

const structure: SalaryStructure = {
  code: 'STD',
  name: 'Standard',
  components: [
    component({ code: 'BASIC', name: 'Basic', character: 'BASIC' }),
    component({ code: 'SPECIAL_ALLOWANCE', name: 'Special Allowance', character: 'SPECIAL_ALLOWANCE' }),
  ],
};

function attendanceFor(days: number, extra: Partial<EmployeeSnapshot['attendance']> = {}) {
  return {
    presentDays: days,
    halfDays: 0,
    absentDays: 0,
    lopLeaveDays: 0,
    paidLeaveDays: 0,
    weeklyOffDays: 0,
    holidayDays: 0,
    onDutyDays: 0,
    otMinutes: 0,
    ...extra,
  };
}

function snapshot(overrides: Partial<EmployeeSnapshot> = {}): EmployeeSnapshot {
  return {
    employeeId: 'e1',
    employeeCode: 'E001',
    joinDate: '2020-01-01',
    exitDate: null,
    state: 'KA',
    localBody: null,
    structure,
    monthly: { BASIC: R('15000'), SPECIAL_ALLOWANCE: R('9000') },
    attendance: attendanceFor(22, { weeklyOffDays: 8 }),
    days: null,
    oneTime: [],
    loans: [],
    pf: { applicable: true, wageBasis: 'CEILING', epsEligible: true, vpfRate: null },
    esi: { applicable: false },
    pt: { exempt: true, gender: 'MALE', ageYears: 30 },
    lwf: { exempt: true, supervisory: false },
    gratuity: { eligible: true, yearsOfService: '5' },
    bonus: { daysWorkedInYear: 240 },
    tds: null,
    ...overrides,
  };
}

const NOV = { periodStart: '2026-11-01', periodEnd: '2026-11-30', financialYear: '2026-27' };

function compute(
  overrides: Partial<EmployeeSnapshot> = {},
  p = NOV,
  packs: readonly RulePack[] = VERIFIED_RULE_PACKS,
) {
  return computeEmployeePayroll({ snapshot: snapshot(overrides), period: p, policy, rulePacks: packs });
}

const amountOf = (result: ReturnType<typeof compute>, code: string) =>
  result.lines.find((l) => l.code === code)?.amountPaise ?? 0n;

const tdsInput = (overrides: Partial<TdsInput> = {}): TdsInput => ({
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
  ...overrides,
});

// ───────────────────────── F-26 proration & slices ─────────────────────────

describe('F-26: FIXED_DIVISOR never mixes non-service days into the LOP divisor', () => {
  it('mid-month joiner 11 Mar on ₹31,000 earns 21/31 of the month, not 1 − 20/30', () => {
    const march = { periodStart: '2026-03-01', periodEnd: '2026-03-31', financialYear: '2025-26' };
    const result = compute(
      {
        joinDate: '2026-03-11',
        structure: basicOnly,
        monthly: { BASIC: R('31000') },
        attendance: attendanceFor(21),
        pf: { applicable: false, wageBasis: 'CEILING', epsEligible: false, vpfRate: null },
      },
      march,
    );
    // 31,000 × 21 / 31 = 21,000 (old engine: 31,000 × (1 − 10/30) = 20,666.67).
    expect(amountOf(result, 'BASIC')).toBe(R('21000'));
    expect(result.statutoryWagesPaise).toBe(R('21000'));
  });

  it('mid-month joiner 10 Feb on ₹28,000 earns 19/28 of the month, not 1 − 9/30', () => {
    const feb = { periodStart: '2026-02-01', periodEnd: '2026-02-28', financialYear: '2025-26' };
    const result = compute(
      {
        joinDate: '2026-02-10',
        structure: basicOnly,
        monthly: { BASIC: R('28000') },
        attendance: attendanceFor(19),
        pf: { applicable: false, wageBasis: 'CEILING', epsEligible: false, vpfRate: null },
      },
      feb,
    );
    // 28,000 × 19 / 28 = 19,000 (old engine: 28,000 × (1 − 9/30) = 19,600).
    expect(amountOf(result, 'BASIC')).toBe(R('19000'));
  });
});

describe('F-26: salary slices must be an overlap-free, gap-free partition', () => {
  const slice = (from: string, to: string): NonNullable<EmployeeSnapshot['salarySlices']>[number] => ({
    from,
    to,
    structure,
    monthly: { BASIC: R('10000'), SPECIAL_ALLOWANCE: R('5000') },
  });

  it('throws on overlapping slices instead of summing the same day twice', () => {
    expect(() =>
      compute({ salarySlices: [slice('2026-11-01', '2026-11-15'), slice('2026-11-10', '2026-11-30')] }),
    ).toThrow(/overlap/i);
  });

  it('throws on a gap between slices instead of silently underpaying the gap days', () => {
    expect(() =>
      compute({ salarySlices: [slice('2026-11-01', '2026-11-14'), slice('2026-11-16', '2026-11-30')] }),
    ).toThrow(/gap/i);
  });

  it('a clean two-slice split pays each slice its own calendar share exactly once', () => {
    const result = compute({
      salarySlices: [slice('2026-11-01', '2026-11-15'), slice('2026-11-16', '2026-11-30')],
      pf: { applicable: false, wageBasis: 'CEILING', epsEligible: false, vpfRate: null },
    });
    // Each slice: 15/30 × 10,000 = 5,000; blended = 10,000 BASIC + 5,000 SPECIAL.
    expect(amountOf(result, 'BASIC')).toBe(R('10000'));
    expect(amountOf(result, 'SPECIAL_ALLOWANCE')).toBe(R('5000'));
  });

  it('keeps settlement/runKind across the sliced recursion (terminal dues are not dropped)', () => {
    const result = compute({
      salarySlices: [slice('2026-11-01', '2026-11-15'), slice('2026-11-16', '2026-11-30')],
      exitDate: '2026-11-30',
      settlement: true,
      runKind: 'FNF_SETTLEMENT',
      gratuity: { eligible: false, yearsOfService: '0' },
      leaveEncashmentDays: 15,
      noticePayDays: 0,
      pf: { applicable: false, wageBasis: 'CEILING', epsEligible: false, vpfRate: null },
    });
    // Last drawn statutory wages = 15,000 (10,000 BASIC + 5,000 SPECIAL, both CORE).
    // Leave encashment = 15,000 / 30 × 15 = 7,500.
    expect(amountOf(result, 'LEAVE_ENCASHMENT')).toBe(R('7500'));
    expect(result.exceptions.some((e) => e.code === 'NOTICE_PAY_DATA_MISSING')).toBe(false);
  });
});

describe('F-26b: full-month LOP with a one-time earning still funds the PF wage base', () => {
  it('PF is 12% of the ₹5,000 one-time incentive even when payable days are zero', () => {
    const result = compute({
      structure: basicOnly,
      monthly: { BASIC: R('15000') },
      attendance: attendanceFor(0, { absentDays: 30 }),
      oneTime: [
        { code: 'INCENTIVE', name: 'Incentive', kind: 'EARNING', amountPaise: R('5000'), character: 'SPECIAL_ALLOWANCE', tdsWage: true },
      ],
    });
    expect(amountOf(result, 'BASIC')).toBe(0n);
    expect(result.statutoryWagesPaise).toBe(R('5000'));
    expect(amountOf(result, 'PF_EMPLOYEE')).toBe(R('600')); // 12% × 5,000
    expect(amountOf(result, 'EDLI')).toBe(R('25')); // 0.5% × 5,000
  });
});

// ───────────────────────── F-40 wages (s.2(y) second proviso) ─────────────────────────

describe('F-40: s.2(y) payment wages, basic+DA and HRA salary base', () => {
  const wagesPack = () => resolveRulePack<WagesPayload>(VERIFIED_RULE_PACKS, 'WAGES', '2026-11-30');

  it('MoLE worked example: denominator choice changes statutory wages (₹30,000 vs ₹22,000); payment wages stay ₹60,000', () => {
    const items: WageItem[] = [
      { code: 'BASIC', character: 'BASIC', amountPaise: R('20000') },
      { code: 'HRA', character: 'HRA', amountPaise: R('40000') },
      { code: 'GRATUITY', character: 'GRATUITY', amountPaise: R('16000') },
    ];
    // Active pack: denominatorIncludesDenominatorOnly = false → 60,000; limit 30,000.
    const legacyDenom = computeStatutoryWages(items, wagesPack());
    expect(legacyDenom.denominatorPaise).toBe(R('60000'));
    expect(legacyDenom.addBackPaise).toBe(R('10000'));
    expect(legacyDenom.statutoryWagesPaise).toBe(R('30000'));
    // Second proviso: HRA moves out of the exclusion pool → no double count.
    expect(legacyDenom.paymentWagesPaise).toBe(R('60000'));

    // SME alternative: gratuity in denominator → 76,000; limit 38,000.
    const widenedPack = { ...wagesPack(), payload: { ...wagesPack().payload, denominatorIncludesDenominatorOnly: true } };
    const widened = computeStatutoryWages(items, widenedPack);
    expect(widened.denominatorPaise).toBe(R('76000'));
    expect(widened.addBackPaise).toBe(R('2000'));
    expect(widened.statutoryWagesPaise).toBe(R('22000'));
    expect(widened.paymentWagesPaise).toBe(R('60000'));
  });

  it('basic+DA includes retaining allowance; the HRA / s.124 salary base excludes it', () => {
    const items: WageItem[] = [
      { code: 'BASIC', character: 'BASIC', amountPaise: R('20000') },
      { code: 'RETAINING', character: 'RETAINING_ALLOWANCE', amountPaise: R('5000') },
      { code: 'HRA', character: 'HRA', amountPaise: R('30000') },
      { code: 'GRATUITY', character: 'GRATUITY', amountPaise: R('16000') },
    ];
    const w = computeStatutoryWages(items, wagesPack());
    expect(w.denominatorPaise).toBe(R('55000'));
    expect(w.limitPaise).toBe(R('27500'));
    expect(w.addBackPaise).toBe(R('2500'));
    expect(w.statutoryWagesPaise).toBe(R('27500'));
    expect(w.paymentWagesPaise).toBe(R('55000'));
    expect(w.basicDaPaise).toBe(R('25000'));
    expect(w.hraSalaryPaise).toBe(R('20000'));
  });

  it('HRA exemption uses basic + DA only (retaining allowance excluded)', () => {
    const pack = resolveRulePack<TdsPayload>(VERIFIED_RULE_PACKS, 'TDS', '2026-11-30');
    const result = computeEmployeePayroll({
      snapshot: snapshot({
        structure: {
          code: 'RETAINING',
          name: 'Retaining',
          components: [
            component({ code: 'BASIC', name: 'Basic', character: 'BASIC' }),
            component({ code: 'RETAINING_ALLOWANCE', name: 'Retaining allowance', character: 'RETAINING_ALLOWANCE' }),
            component({ code: 'HRA', name: 'HRA', character: 'HRA', source: 'FORMULA', formula: '0.40 * BASIC', exemptUnder: 'HRA' }),
          ],
        },
        monthly: { BASIC: R('20000'), RETAINING_ALLOWANCE: R('5000') },
        pf: { applicable: false, wageBasis: 'CEILING', epsEligible: false, vpfRate: null },
        tds: tdsInput({
          regime: 'OLD',
          hra: { monthlyRentPaise: R('20000'), city: 'Bengaluru' },
        }),
      }),
      period: NOV,
      policy,
      rulePacks: VERIFIED_RULE_PACKS,
    });
    // HRA received = 40% × 20,000 = 8,000; 50% of salary (20,000, excl. retaining) = 10,000;
    // rent 20,000 − 10% × 20,000 = 18,000 → exemption = 8,000. With retaining included
    // the 50% limb would be 12,500 and 10% limb 17,500 — still 8,000, so also check the
    // s.124 projection base (basic + DA excluding retaining, × 12) in the TDS trace.
    const tdsLine = result.lines.find((l) => l.code === 'TDS');
    expect(tdsLine).toBeDefined();
    expect(tdsLine?.trace.inputs?.projectedAnnualSalaryPaise).toBe(R('240000').toString());
    expect(pack.payload.hraMetroCities).toContain('Bengaluru');
  });
});

// ───────────────────────── F-30b FBP is taxable salary and wages ─────────────────────────

describe('F-30b: cash FBP per-day allowance is taxed and classified OTHER_ALLOWANCE', () => {
  it('adds the per-day FBP to gross, statutory wages and the monthly TDS projection', () => {
    const result = compute({
      structure: basicOnly,
      monthly: { BASIC: R('20000') },
      attendance: attendanceFor(22, { weeklyOffDays: 8 }),
      fbp: [{ dailyPaise: R('100'), effectiveFrom: '2026-11-01', effectiveTo: '2026-11-30' }],
      tds: tdsInput(),
    });
    const fbp = result.lines.find((l) => l.code === 'FBP');
    expect(fbp).toBeDefined();
    expect(fbp!.amountPaise).toBe(R('3000')); // 30 payable days (no LOP) × ₹100
    expect(fbp!.wageCharacter).toBe('OTHER_ALLOWANCE');
    expect(result.grossPaise).toBe(R('23000'));
    expect(result.statutoryWagesPaise).toBe(R('23000'));
    const tdsLine = result.lines.find((l) => l.code === 'TDS');
    expect(tdsLine?.trace.inputs?.currentMonthTaxablePaise).toBe(R('23000').toString());
  });
});

// ───────────────────────── F-33/F-34 income tax & deductions ─────────────────────────

describe('F-34: annual tax vectors (ITA 2025 s.156, s.516, surcharge marginal relief)', () => {
  const pack = () => resolveRulePack<TdsPayload>(VERIFIED_RULE_PACKS, 'TDS', '2026-11-30');

  it('OLD ₹5,00,100 → ₹13,020 (no marginal relief for the s.156(1) old-regime rebate)', () => {
    const r = computeAnnualTax({ regime: 'OLD', taxableIncomePaise: R('500100'), pack: pack() });
    expect(r.rebatePaise).toBe(0n);
    expect(r.marginalReliefPaise).toBe(0n);
    expect(r.totalTaxPaise).toBe(R('13020'));
  });

  it('NEW ₹12,10,000 → ₹10,400 (s.156(2)(b) marginal relief pre-cess, then 4% cess)', () => {
    const r = computeAnnualTax({ regime: 'NEW', taxableIncomePaise: R('1210000'), pack: pack() });
    expect(r.rebatePaise).toBe(0n);
    expect(r.marginalReliefPaise).toBe(R('51500'));
    expect(r.taxAfterReliefPaise).toBe(R('10000'));
    expect(r.cessPaise).toBe(R('400'));
    expect(r.totalTaxPaise).toBe(R('10400'));
  });

  it('OLD ₹50,10,000 → ₹13,75,400 (10% surcharge limited by marginal relief Tn = Rn + Sn, then cess)', () => {
    const r = computeAnnualTax({ regime: 'OLD', taxableIncomePaise: R('5010000'), pack: pack() });
    expect(r.taxAfterReliefPaise).toBe(R('1315500'));
    expect(r.surchargePaise).toBe(R('7000'));
    expect(r.surchargeReliefPaise).toBe(R('124550'));
    expect(r.totalTaxPaise).toBe(R('1375400'));
  });
});

describe('F-34: Chapter VIII statutory ceilings and the 80GG/HRA bar', () => {
  const pack = () => resolveRulePack<TdsPayload>(VERIFIED_RULE_PACKS, 'TDS', '2026-11-30');

  it('caps 80C at ₹1.5L, 80D at ₹25k and 80TTA at ₹10k for scalar declarations', () => {
    const r = computeMonthlyTds({
      input: tdsInput({
        regime: 'OLD',
        deductions: { section80C: R('300000'), section80D: R('50000'), section80TTA: R('20000') },
      }),
      currentMonthTaxablePaise: R('100000'),
      monthlyExemptions: {},
      currentMonthPtPaise: paise(0),
      projectedAnnualSalaryPaise: R('1200000'),
      pack: pack(),
    });
    // Standard deduction 50,000 + chapter VI-A (150,000 + 25,000 + 10,000 = 185,000).
    expect(r.deductionsPaise).toBe(R('235000'));
    expect(r.trace.inputs?.chapterVIAPaise).toBe(R('185000').toString());
  });

  it('disallows 80GG when an HRA exemption is claimed', () => {
    const r = computeMonthlyTds({
      input: tdsInput({
        regime: 'OLD',
        annualClaims: { HRA: R('1000') },
        deductions: { section80GG: R('60000') },
      }),
      currentMonthTaxablePaise: R('100000'),
      monthlyExemptions: {},
      currentMonthPtPaise: paise(0),
      projectedAnnualSalaryPaise: R('1200000'),
      pack: pack(),
    });
    expect(r.trace.inputs?.chapterVIAPaise).toBe('0');
    expect(r.deductionsPaise).toBe(R('50000')); // standard deduction only
  });
});

describe('F-35: FY 2025-26 (1961 Act) pack vs FY 2026-27 (ITA 2025) pack', () => {
  it('FY 2025-26: 4 HRA metros, CEA ₹100, HOSTEL ₹300, GIFT ₹5,000', () => {
    const old = resolveRulePack<TdsPayload>(VERIFIED_RULE_PACKS, 'TDS', '2026-02-28');
    const now = resolveRulePack<TdsPayload>(VERIFIED_RULE_PACKS, 'TDS', '2026-11-30');
    expect(old.payload.financialYear).toBe('2025-26');
    expect(old.payload.hraMetroCities).toEqual(['Mumbai', 'Kolkata', 'Delhi', 'Chennai']);
    expect(old.payload.exemptions.CHILDREN_EDUCATION.monthlyCapPaise).toBe(R('100'));
    expect(old.payload.exemptions.HOSTEL.monthlyCapPaise).toBe(R('300'));
    expect(old.payload.exemptions.GIFT.annualCapPaise).toBe(R('5000'));

    expect(now.payload.financialYear).toBe('2026-27');
    expect(now.payload.hraMetroCities).toHaveLength(8);
    expect(now.payload.exemptions.CHILDREN_EDUCATION.monthlyCapPaise).toBe(R('3000'));
    expect(now.payload.exemptions.HOSTEL.monthlyCapPaise).toBe(R('9000'));
    expect(now.payload.exemptions.GIFT.annualCapPaise).toBe(R('15000'));
  });

  it('new regime does not grant automatic UNIFORM or FOOD monthly exemptions (Rule 280(3) / evidence gate)', () => {
    const pack = resolveRulePack<TdsPayload>(VERIFIED_RULE_PACKS, 'TDS', '2026-11-30');
    const r = computeMonthlyTds({
      input: tdsInput({ regime: 'NEW' }),
      currentMonthTaxablePaise: R('100000'),
      monthlyExemptions: { UNIFORM: R('1000'), FOOD: R('1000') },
      currentMonthPtPaise: paise(0),
      projectedAnnualSalaryPaise: R('1200000'),
      pack,
    });
    expect(r.exemptionsPaise).toBe(0n);
  });
});

// ───────────────────────── F-32 PF coverage, proration & EPFO Q7 ─────────────────────────

describe('F-32: PF ceiling is prorated by segment service days — EPFO FAQ Q7 Scenarios A, B, C to the paisa', () => {
  // Use PAISE_HALF_UP packs so the official Q7 sub-rupee figures can be compared
  // directly (the production pack rounds each head to the nearest rupee under
  // EPF Scheme 2026 para 18(5)).
  const paisePacks: readonly RulePack[] = VERIFIED_RULE_PACKS.map((pack) =>
    pack.code === 'PF'
      ? { ...pack, payload: { ...(pack.payload as PfPayload), rounding: 'PAISE_HALF_UP' as const } }
      : pack,
  );
  const SEP = { periodStart: '2026-09-01', periodEnd: '2026-09-30', financialYear: '2026-27' };
  const pfOn = (over: Partial<EmployeeSnapshot['pf']> = {}) => ({
    applicable: true,
    wageBasis: 'CEILING' as const,
    epsEligible: true,
    vpfRate: null,
    ...over,
  });
  const totalPf = (r: ReturnType<typeof compute>) =>
    amountOf(r, 'PF_EMPLOYEE') +
    amountOf(r, 'PF_EMPLOYER_EPS') +
    amountOf(r, 'PF_EMPLOYER_EPF') +
    amountOf(r, 'EDLI') +
    amountOf(r, 'PF_ADMIN');

  it('Scenario A — new member from 17 Sep on ₹20,000: EE 1,120.00, EPS 777.47, EPF 342.53, EDLI 46.67, admin 46.67 (total ₹2,333.34)', () => {
    const r = compute(
      {
        joinDate: '2026-09-17',
        structure: basicOnly,
        monthly: { BASIC: R('20000') },
        attendance: attendanceFor(14),
        pf: pfOn(),
      },
      SEP,
      paisePacks,
    );
    expect(amountOf(r, 'PF_EMPLOYEE')).toBe(R('1120'));
    expect(amountOf(r, 'PF_EMPLOYER_EPS')).toBe(R('777.47'));
    expect(amountOf(r, 'PF_EMPLOYER_EPF')).toBe(R('342.53'));
    expect(amountOf(r, 'EDLI')).toBe(R('46.67'));
    expect(amountOf(r, 'PF_ADMIN')).toBe(R('46.67'));
    expect(totalPf(r)).toBe(R('2333.34'));
  });

  it('Scenario B — existing EPF/EDLI member on actual ₹20,000, EPS from 17 Sep: EE 2,400.00, EPS 777.47, EPF 1,622.53, EDLI 100.00, admin 100.00 (total ₹5,000.00)', () => {
    const r = compute(
      {
        structure: basicOnly,
        monthly: { BASIC: R('20000') },
        attendance: attendanceFor(30),
        days: Array.from({ length: 30 }, (_, i) => ({
          date: `2026-09-${String(i + 1).padStart(2, '0')}`,
          status: 'PRESENT' as const,
          workedMinutes: 480,
          otMinutes: 0,
        })),
        pf: pfOn({ wageBasis: 'ACTUAL', epsFrom: '2026-09-17' }),
      },
      SEP,
      paisePacks,
    );
    expect(amountOf(r, 'PF_EMPLOYEE')).toBe(R('2400'));
    expect(amountOf(r, 'PF_EMPLOYER_EPS')).toBe(R('777.47'));
    expect(amountOf(r, 'PF_EMPLOYER_EPF')).toBe(R('1622.53'));
    expect(amountOf(r, 'EDLI')).toBe(R('100'));
    expect(amountOf(r, 'PF_ADMIN')).toBe(R('100'));
    expect(totalPf(r)).toBe(R('5000'));
  });

  it('Scenario C — existing EPS member on ₹20,000, ₹15,000 cap till 16 Sep: EE 2,080.00, EPS 1,443.87, EPF 636.13, EDLI 86.67, admin 86.67 (total ₹4,333.34)', () => {
    const r = compute(
      {
        structure: basicOnly,
        monthly: { BASIC: R('20000') },
        attendance: attendanceFor(30),
        days: Array.from({ length: 30 }, (_, i) => ({
          date: `2026-09-${String(i + 1).padStart(2, '0')}`,
          status: 'PRESENT' as const,
          workedMinutes: 480,
          otMinutes: 0,
        })),
        pf: pfOn(),
      },
      SEP,
      paisePacks,
    );
    expect(amountOf(r, 'PF_EMPLOYEE')).toBe(R('2080'));
    expect(amountOf(r, 'PF_EMPLOYER_EPS')).toBe(R('1443.87'));
    expect(amountOf(r, 'PF_EMPLOYER_EPF')).toBe(R('636.13'));
    expect(amountOf(r, 'EDLI')).toBe(R('86.67'));
    expect(amountOf(r, 'PF_ADMIN')).toBe(R('86.67'));
    expect(totalPf(r)).toBe(R('4333.34'));
  });
});

// ───────────────────────── F-31 ESI Rule 52 & disability ceiling ─────────────────────────

describe('F-31: ESI employee-share exemption at ₹176/day and the ₹25,000 disability ceiling', () => {
  const esiPack = resolveRulePack<EsiPayload>(VERIFIED_RULE_PACKS, 'ESI', '2026-11-30');

  it('exempts the employee share at ₹176 × 26 = ₹4,576/month; the employer share continues', () => {
    const at = computeEsi({
      applicable: true,
      segments: [{ from: '2026-11-01', to: '2026-11-30', wagesPaise: paise(457_600), pack: esiPack }],
    });
    expect(at.employeeShareExempt).toBe(true);
    expect(at.employeePaise).toBe(0n);
    expect(at.employerPaise).toBe(14_900n); // 3.25% × 4,576 = 148.72 → 149
    const above = computeEsi({
      applicable: true,
      segments: [{ from: '2026-11-01', to: '2026-11-30', wagesPaise: paise(457_700), pack: esiPack }],
    });
    expect(above.employeeShareExempt).toBe(false);
    expect(above.employeePaise).toBe(3_500n); // 0.75% × 4,577 = 34.33 → 35
  });

  it('through the full engine: ₹4,500 wages → ESI_EMPLOYEE nil, ESI_EMPLOYER ₹147', () => {
    const r = compute({
      structure: {
        code: 'LOW',
        name: 'Low wage',
        components: [
          component({ code: 'BASIC', name: 'Basic', character: 'BASIC' }),
          component({ code: 'SPECIAL_ALLOWANCE', name: 'Special', character: 'SPECIAL_ALLOWANCE' }),
        ],
      },
      monthly: { BASIC: R('4000'), SPECIAL_ALLOWANCE: R('500') },
      attendance: attendanceFor(30),
      pf: { applicable: false, wageBasis: 'CEILING', epsEligible: false, vpfRate: null },
      esi: { applicable: true },
    });
    expect(amountOf(r, 'ESI_EMPLOYEE')).toBe(0n);
    expect(amountOf(r, 'ESI_EMPLOYER')).toBe(R('147'));
  });

  it('a person with disability is tested against the ₹25,000 limit, not ₹21,000', () => {
    const pwd = computeEsi({
      applicable: true,
      disabled: true,
      segments: [{ from: '2026-11-01', to: '2026-11-30', wagesPaise: R('22000'), pack: esiPack }],
    });
    expect(pwd.crossedLimit).toBe(false);
    expect(pwd.employeePaise).toBe(R('165')); // 0.75% × 22,000
    const regular = computeEsi({
      applicable: true,
      segments: [{ from: '2026-11-01', to: '2026-11-30', wagesPaise: R('22000'), pack: esiPack }],
    });
    expect(regular.crossedLimit).toBe(true);
  });
});

// ───────────────────────── F-39 gratuity ─────────────────────────

describe('F-39: gratuity engine — strict > 6 months, statutory maximum, settlement integration', () => {
  const base = {
    joinDate: '2020-01-01',
    terminationReason: 'RETIREMENT_OR_RESIGNATION' as const,
    wageMode: 'MONTHLY_RATED' as const,
    wagesLastDrawnMonthlyPaise: R('30000'),
    statutoryMaxPaise: R('2000000'),
    numeratorDaysPerYear: 15,
    daysDivisorMonthly: 26,
    regularEligibilityYears: 5,
    fteRulesEffectiveForExitFromIso: '2025-11-21',
    fteRoundingMode: 'RULE_33_ADDITIONAL_YEAR' as const,
  };

  it('a remainder of exactly six calendar months does NOT add a year; one day more DOES', () => {
    const exact = computeGratuityEntitlementV2({ ...base, exitDateInclusive: '2025-06-30' });
    expect(exact.completedCalendarYears).toBe(5);
    expect(exact.strictOverSixMonthsRemainder).toBe(false);
    expect(exact.creditedYearsForFormula).toBe(5);
    const extraDay = computeGratuityEntitlementV2({ ...base, exitDateInclusive: '2025-07-01' });
    expect(extraDay.strictOverSixMonthsRemainder).toBe(true);
    expect(extraDay.creditedYearsForFormula).toBe(6);
  });

  it('caps gratuity at the ₹20,00,000 statutory maximum', () => {
    const capped = computeGratuityEntitlementV2({
      ...base,
      joinDate: '1990-01-01',
      exitDateInclusive: '2026-11-30',
      wagesLastDrawnMonthlyPaise: R('100000'),
    });
    expect(capped.unroundedFormulaAmountPaise > R('2000000')).toBe(true);
    expect(capped.amountAfterStatutoryCapPaise).toBe(R('2000000'));
    expect(capped.netGratuityPayablePaise).toBe(R('2000000'));
    expect(capped.statutoryMaxAppliedPaise > 0n).toBe(true);
  });

  it('settlement gratuity uses join → exit service: 2020-01-01 to 2026-11-30 = 7 credited years on ₹30,000', () => {
    const r = compute({
      structure: basicOnly,
      monthly: { BASIC: R('30000') },
      attendance: attendanceFor(22, { weeklyOffDays: 8 }),
      exitDate: '2026-11-30',
      settlement: true,
      runKind: 'FNF_SETTLEMENT',
      gratuity: { eligible: true, yearsOfService: '5.5' },
      leaveEncashmentDays: 0,
      noticePayDays: 0,
      pf: { applicable: false, wageBasis: 'CEILING', epsEligible: false, vpfRate: null },
    });
    // round(30,000 × 15 / 26 × 7) = 1,21,153.85
    expect(amountOf(r, 'GRATUITY')).toBe(R('121153.85'));
  });
});

// ───────────────────────── F-41 compliance due dates ─────────────────────────

describe('F-41: statutory due dates (ITA 2025 Rules 2026 Rule 218/219, CoW s.17(2), Form 138)', () => {
  it('March non-government TDS is due 30 April; other months on the 7th; PF/ESI on the 15th; wages by the 7th', () => {
    const march = computeMonthlyStatutoryDueDates({
      periodStartIso: '2026-03-01',
      periodEndIso: '2026-03-31',
      hasTdsDeduction: true,
      hasPfContribution: true,
      hasEsiContribution: true,
      grossSalaryWagesPayable: true,
    });
    const due = (type: string) => march.find((i) => i.obligationType === type)?.dueDateIso;
    expect(due('TDS_DEPOSIT_MONTHLY')).toBe('2026-04-30');
    expect(due('PF_ECR_REMITTANCE')).toBe('2026-04-15');
    expect(due('ESI_MONTHLY_REMITTANCE')).toBe('2026-04-15');
    expect(due('WAGES_MONTHLY_PAYMENT')).toBe('2026-04-07');

    const nov = computeMonthlyStatutoryDueDates({
      periodStartIso: '2026-11-01',
      periodEndIso: '2026-11-30',
      hasTdsDeduction: true,
      hasPfContribution: false,
      hasEsiContribution: false,
      grossSalaryWagesPayable: false,
    });
    expect(nov.find((i) => i.obligationType === 'TDS_DEPOSIT_MONTHLY')?.dueDateIso).toBe('2026-12-07');
  });

  it('quarterly salary-TDS returns: Form 138 from FY 2026-27, Form 24Q for FY 2025-26, Q4 on 31 May', () => {
    const fy2627 = computeQuarterlyTdsDueDatesForFinancialYear(2026);
    expect(fy2627.map((q) => q.formLabel)).toEqual(['Form 138', 'Form 138', 'Form 138', 'Form 138']);
    expect(fy2627.map((q) => q.dueDateIso)).toEqual(['2026-07-31', '2026-10-31', '2027-01-31', '2027-05-31']);
    const fy2526 = computeQuarterlyTdsDueDatesForFinancialYear(2025);
    expect(fy2526.map((q) => q.formLabel)).toEqual(['Form 24Q', 'Form 24Q', 'Form 24Q', 'Form 24Q']);
    expect(fy2526[3]!.dueDateIso).toBe('2026-05-31');
  });

  it('F&F wages due within two working days (CoW s.17(2)) excluding weekly offs and holidays', () => {
    const fnf = computeFnfWageDueDateV2({
      separationDateIso: '2026-11-27',
      weeklyOffIsoWeekdays: [6, 7],
      holidayCalendarComplete: true,
    });
    // Fri 27 Nov → Sat/Sun off → Mon 30 Nov (day 1) → Tue 1 Dec (day 2).
    expect(fnf.dueDateIso).toBe('2026-12-01');
    expect(fnf.status).toBe('VERIFIED_STATUTE_RULE');
  });
});

// ───────────────────────── F-45 output hash ─────────────────────────

describe('F-45: outputHash pins the decision surface, not only money', () => {
  it('two runs with identical amounts but different engine versions have different outputHash', () => {
    const a = computeEmployeePayroll({
      snapshot: snapshot(),
      period: NOV,
      policy,
      rulePacks: VERIFIED_RULE_PACKS,
      engineVersion: '0.3.0',
    });
    const b = computeEmployeePayroll({
      snapshot: snapshot(),
      period: NOV,
      policy,
      rulePacks: VERIFIED_RULE_PACKS,
      engineVersion: '0.3.1',
    });
    expect(a.netPaise).toBe(b.netPaise);
    expect(a.grossPaise).toBe(b.grossPaise);
    expect(a.outputHash).toBe(a.outputHash);
    expect(a.outputHash).not.toBe(b.outputHash);
  });
});
