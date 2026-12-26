import { describe, expect, it } from 'vitest';
import { paise, rupeesToPaise as R } from '@hrms/money';
import {
  VERIFIED_RULE_PACKS,
  computeAnnualTax,
  computeEmployeePayroll,
  computeStatutoryWages,
  resolveRulePack,
  validateRulePack,
  type AttendanceDay,
  type ComponentDef,
  type EmployeeSnapshot,
  type PayrollPolicy,
  type PfPayload,
  type SalaryStructure,
  type TdsPayload,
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

const standardStructure: SalaryStructure = {
  code: 'STD',
  name: 'Standard',
  components: [
    component({ code: 'BASIC', name: 'Basic', character: 'BASIC' }),
    component({ code: 'HRA', name: 'House Rent Allowance', source: 'FORMULA', formula: '0.40 * BASIC', character: 'HRA', exemptUnder: 'HRA' }),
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
    structure: standardStructure,
    monthly: { BASIC: R('15000'), SPECIAL_ALLOWANCE: R('9000') },
    attendance: { ...fullAttendance },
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

const period = { periodStart: '2026-11-01', periodEnd: '2026-11-30', financialYear: '2026-27' };

function run(overrides: Partial<EmployeeSnapshot> = {}, p = period) {
  return computeEmployeePayroll({
    snapshot: snapshot(overrides),
    period: p,
    policy,
    rulePacks: VERIFIED_RULE_PACKS,
  });
}

const line = (result: ReturnType<typeof run>, code: string) =>
  result.lines.find((l) => l.code === code)?.amountPaise ?? paise(0);

// ───────────────────────── rule-packs ─────────────────────────

describe('verified rule-packs', () => {
  it('are structurally valid', () => {
    for (const pack of VERIFIED_RULE_PACKS) {
      expect(validateRulePack(pack), `${pack.code} ${pack.version}`).toEqual([]);
    }
  });

  it('resolve the ₹25,000 PF ceiling only from 17 Sep 2026', () => {
    const before = resolveRulePack<PfPayload>(VERIFIED_RULE_PACKS, 'PF', '2026-09-16');
    const after = resolveRulePack<PfPayload>(VERIFIED_RULE_PACKS, 'PF', '2026-09-17');
    expect(before.payload.wageCeilingPaise).toBe(R('15000'));
    expect(after.payload.wageCeilingPaise).toBe(R('25000'));
  });

  it('resolves West Bengal PT to the revised slabs from 1 Oct 2026', () => {
    const old = resolveRulePack(VERIFIED_RULE_PACKS, 'PT', '2026-09-30', 'WB');
    const now = resolveRulePack(VERIFIED_RULE_PACKS, 'PT', '2026-10-01', 'WB');
    expect(old.version).toBe('pre-2026.10');
    expect(now.version).toBe('2026.10.01');
  });

  it('resolves Tamil Nadu PT only for the Greater Chennai Corporation', () => {
    expect(resolveRulePack(VERIFIED_RULE_PACKS, 'PT', '2026-11-30', 'TN', 'GCC').version).toBe('gcc-2024.10.01');
    expect(() => resolveRulePack(VERIFIED_RULE_PACKS, 'PT', '2026-11-30', 'TN', 'MADURAI')).toThrow();
  });
});

// ───────────────────────── wages ─────────────────────────

describe('statutory wages (Code on Wages s.2(y) / CoSS s.2(88))', () => {
  const pack = resolveRulePack<WagesPayload>(VERIFIED_RULE_PACKS, 'WAGES', '2026-11-30');

  it("reproduces MoLE's Nov-2026 illustration (₹60,000 → add-back ₹10,000)", () => {
    const result = computeStatutoryWages(
      [
        { code: 'BASIC', character: 'BASIC', amountPaise: R('20000') },
        { code: 'ALLOWANCES', character: 'HRA', amountPaise: R('40000') },
      ],
      pack,
    );
    expect(result.corePaise).toBe(R('20000'));
    expect(result.excludedPoolPaise).toBe(R('40000'));
    expect(result.denominatorPaise).toBe(R('60000'));
    expect(result.limitPaise).toBe(R('30000'));
    expect(result.addBackPaise).toBe(R('10000'));
    expect(result.statutoryWagesPaise).toBe(R('30000'));
  });

  it('does not add back when excluded allowances stay within 50%', () => {
    const result = computeStatutoryWages(
      [
        { code: 'BASIC', character: 'BASIC', amountPaise: R('15000') },
        { code: 'SPECIAL', character: 'SPECIAL_ALLOWANCE', amountPaise: R('9000') },
        { code: 'HRA', character: 'HRA', amountPaise: R('6000') },
      ],
      pack,
    );
    expect(result.addBackPaise).toBe(0n);
    // Special allowance is NOT an enumerated exclusion — it IS wages.
    expect(result.statutoryWagesPaise).toBe(R('24000'));
  });

  it('keeps gratuity out of the pool and (by default) out of the denominator', () => {
    const result = computeStatutoryWages(
      [
        { code: 'BASIC', character: 'BASIC', amountPaise: R('20000') },
        { code: 'ALLOWANCES', character: 'HRA', amountPaise: R('40000') },
        { code: 'GRATUITY', character: 'GRATUITY', amountPaise: R('16000') },
      ],
      pack,
    );
    expect(result.denominatorOnlyPaise).toBe(R('16000'));
    expect(result.denominatorPaise).toBe(R('60000'));
    expect(result.addBackPaise).toBe(R('10000'));
  });

  it('excludes variable pay, ESOP and reimbursements from wages entirely', () => {
    const result = computeStatutoryWages(
      [
        { code: 'BASIC', character: 'BASIC', amountPaise: R('20000') },
        { code: 'BONUS', character: 'VARIABLE_PAY', amountPaise: R('50000') },
        { code: 'FUEL', character: 'REIMBURSEMENT', amountPaise: R('3000') },
      ],
      pack,
    );
    expect(result.outsidePaise).toBe(R('53000'));
    expect(result.statutoryWagesPaise).toBe(R('20000'));
  });

  it('excludes leave encashment from wages (it is not wages under s.2(y))', () => {
    // The Supreme Court held that encashment of leave is outside the Payment
    // of Wages Act: it must not dilute the 50 % add-back and no provident fund
    // is due on it.
    const result = computeStatutoryWages(
      [
        { code: 'BASIC', character: 'BASIC', amountPaise: R('20000') },
        { code: 'ENCASH', character: 'LEAVE_ENCASHMENT', amountPaise: R('12000') },
      ],
      pack,
    );
    expect(result.outsidePaise).toBe(R('12000'));
    expect(result.statutoryWagesPaise).toBe(R('20000'));
    expect(result.addBackPaise).toBe(R('0'));
  });

  it('uses the legacy basic+DA base before the Code came into force', () => {
    const legacy = resolveRulePack<WagesPayload>(VERIFIED_RULE_PACKS, 'WAGES', '2025-10-31');
    const result = computeStatutoryWages(
      [
        { code: 'BASIC', character: 'BASIC', amountPaise: R('15000') },
        { code: 'SPECIAL', character: 'SPECIAL_ALLOWANCE', amountPaise: R('9000') },
      ],
      legacy,
    );
    expect(result.addBackPaise).toBe(0n);
    expect(result.statutoryWagesPaise).toBe(R('15000'));
  });
});

// ───────────────────────── TDS ─────────────────────────

describe('TDS (Income-tax Act 2025)', () => {
  const pack = resolveRulePack<TdsPayload>(VERIFIED_RULE_PACKS, 'TDS', '2026-11-30');

  it('applies the ₹12L rebate with marginal relief just above the threshold', () => {
    const result = computeAnnualTax({ regime: 'NEW', taxableIncomePaise: R('1210000'), pack });
    // Slab tax 61,500 → capped at (income − ₹12L) = ₹10,000 → +4% cess = ₹10,400.
    expect(result.slabTaxPaise).toBe(R('61500'));
    expect(result.marginalReliefPaise).toBe(R('51500'));
    expect(result.totalTaxPaise).toBe(R('10400'));
  });

  it('gives zero tax at exactly ₹12,00,000 under the new regime', () => {
    const result = computeAnnualTax({ regime: 'NEW', taxableIncomePaise: R('1200000'), pack });
    expect(result.totalTaxPaise).toBe(0n);
  });

  it('stops giving marginal relief once slab tax is below the excess', () => {
    const result = computeAnnualTax({ regime: 'NEW', taxableIncomePaise: R('1300000'), pack });
    expect(result.marginalReliefPaise).toBe(0n);
    // 20,000 + 40,000 + 15% × 1,00,000 = 75,000 → +4% = 78,000
    expect(result.totalTaxPaise).toBe(R('78000'));
  });

  it('does NOT deduct professional tax under the new regime', () => {
    const result = computeEmployeePayroll({
      snapshot: snapshot({
        monthly: { BASIC: R('100000'), SPECIAL_ALLOWANCE: R('50000') },
        tds: {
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
      }),
      period,
      policy,
      rulePacks: VERIFIED_RULE_PACKS,
    });
    const trace = result.lines.find((l) => l.code === 'TDS')!.trace;
    expect(trace.inputs?.professionalTaxDeductible).toBe(false);
    expect(trace.inputs?.ptDeductionPaise).toBe('0');
  });

  it('caps medical reimbursement at zero (withdrawn from FY 2018-19)', () => {
    const rule = pack.payload.exemptions.MEDICAL_REIMBURSEMENT;
    expect(rule.annualCapPaise).toBe(0n);
  });

  it('treats 8 cities as HRA metros (Rule 279, 2026)', () => {
    expect(pack.payload.hraMetroCities).toContain('Bengaluru');
    expect(pack.payload.hraMetroCities).toHaveLength(8);
  });
});

// ───────────────────────── full payroll ─────────────────────────

describe('payroll golden scenarios', () => {
  it('A: full month, Karnataka, ₹30,000 gross', () => {
    const result = run();
    expect(result.grossPaise).toBe(R('30000'));
    expect(result.statutoryWagesPaise).toBe(R('24000'));
    // PF on ₹24,000 (below the ₹25,000 ceiling from 17 Sep 2026).
    expect(line(result, 'PF_EMPLOYEE')).toBe(R('2880'));
    expect(line(result, 'PF_EMPLOYER_EPS')).toBe(R('1999'));
    expect(line(result, 'PF_EMPLOYER_EPF')).toBe(R('881'));
    expect(line(result, 'EDLI')).toBe(R('120'));
    expect(line(result, 'PT')).toBe(R('200'));
    expect(line(result, 'TDS')).toBe(0n);
    expect(result.netPaise).toBe(R('26920'));
    expect(result.exceptions.filter((e) => e.severity === 'BLOCKER')).toEqual([]);
  });

  it('B: two LOP days prorate every component and the wage base', () => {
    const result = run({
      attendance: { ...fullAttendance, presentDays: 20, absentDays: 2 },
    });
    expect(result.factor.startsWith('0.9333333')).toBe(true);
    expect(line(result, 'BASIC')).toBe(R('14000'));
    expect(line(result, 'HRA')).toBe(R('5600'));
    expect(line(result, 'SPECIAL_ALLOWANCE')).toBe(R('8400'));
    expect(result.grossPaise).toBe(R('28000'));
    expect(line(result, 'PF_EMPLOYEE')).toBe(R('2688'));
    expect(result.netPaise).toBe(R('25112'));
  });

  it('C: September 2026 split month — two PF ceilings, one run', () => {
    const days: AttendanceDay[] = [];
    for (let d = 1; d <= 30; d++) {
      days.push({
        date: `2026-09-${String(d).padStart(2, '0')}`,
        status: 'PRESENT',
        workedMinutes: 480,
        otMinutes: 0,
      });
    }
    const result = run(
      {
        monthly: { BASIC: R('20000'), SPECIAL_ALLOWANCE: R('12000') },
        attendance: { ...fullAttendance, presentDays: 30, weeklyOffDays: 0 },
        days,
      },
      { periodStart: '2026-09-01', periodEnd: '2026-09-30', financialYear: '2026-27' },
    );

    // Segment 1 (1–16 Sep, ₹15,000 ceiling) + segment 2 (17–30 Sep, ₹25,000).
    // EPFO FAQ Q7 Scenario C semantics (F-32): the MONTHLY ceiling is prorated
    // by the in-service days of the segment before capping that segment's wages
    // — segment 1: 15,000 × 16/30 = 8,000 (not min(17,066.67, 15,000));
    // segment 2: 25,000 × 14/30 = 11,666.67.
    expect(result.rulePackVersions.PF).toBe('2014.09.01+2026.09.17');
    expect(line(result, 'PF_EMPLOYEE')).toBe(R('2360')); // 960 + 1,400
    expect(line(result, 'PF_EMPLOYER_EPS')).toBe(R('1638')); // 666 + 972
    expect(line(result, 'PF_EMPLOYER_EPF')).toBe(R('722')); // 294 + 428
    expect(line(result, 'EDLI')).toBe(R('98')); // 40 + 58
    expect(result.netPaise).toBe(R('37440')); // 40,000 − 2,360 PF − 200 PT
  });

  it('D: above-ceiling employee gets NO EPS — full 12% to EPF', () => {
    const result = run({
      monthly: { BASIC: R('35000'), SPECIAL_ALLOWANCE: R('21000') },
      pf: { applicable: true, wageBasis: 'CEILING', epsEligible: false, vpfRate: null },
    });
    // Matches the EPFO FAQ table row for ₹35,000.
    expect(line(result, 'PF_EMPLOYEE')).toBe(R('3000'));
    expect(line(result, 'PF_EMPLOYER_EPS')).toBe(0n);
    expect(line(result, 'PF_EMPLOYER_EPF')).toBe(R('3000'));
    expect(line(result, 'EDLI')).toBe(R('125'));
  });

  it('E: Maharashtra women below ₹25,000 pay no PT; men in the ₹175 band pay ₹175 in February too', () => {
    const woman = run({
      state: 'MH',
      monthly: { BASIC: R('12000'), SPECIAL_ALLOWANCE: R('8000') },
      pt: { exempt: false, gender: 'FEMALE', ageYears: 28 },
      pf: { applicable: true, wageBasis: 'CEILING', epsEligible: true, vpfRate: null },
    });
    expect(line(woman, 'PT')).toBe(0n);

    const man = run(
      {
        state: 'MH',
        monthly: { BASIC: R('5000'), SPECIAL_ALLOWANCE: R('3000') },
        attendance: { ...fullAttendance, presentDays: 20, weeklyOffDays: 8 },
        pt: { exempt: false, gender: 'MALE', ageYears: 28 },
        pf: { applicable: false, wageBasis: 'CEILING', epsEligible: false, vpfRate: null },
      },
      { periodStart: '2026-02-01', periodEnd: '2026-02-28', financialYear: '2025-26' },
    );
    // ₹10,000 gross → ₹175 band; the February ₹300 override applies to the TOP slab only.
    expect(line(man, 'PT')).toBe(R('175'));
  });

  it('F: Delhi has no PT and charges LWF per six months, not per month', () => {
    const result = run({ state: 'DL' });
    expect(line(result, 'PT')).toBe(0n);
    expect(line(result, 'LWF_EMPLOYEE')).toBe(0n); // November is not a charge month

    const june = run({ state: 'DL' }, { periodStart: '2026-06-01', periodEnd: '2026-06-30', financialYear: '2026-27' });
    expect(line(june, 'LWF_EMPLOYEE')).toBe(R('0.75'));
    expect(line(june, 'LWF_EMPLOYER')).toBe(R('2.25'));
  });

  it('G: Tamil Nadu PT is charged half-yearly on half-yearly income', () => {
    const august = run(
      { state: 'TN', localBody: 'GCC' },
      { periodStart: '2026-08-01', periodEnd: '2026-08-31', financialYear: '2026-27' },
    );
    // ₹30,000/month → ₹1,80,000 half-yearly → top band ₹1,250.
    expect(line(august, 'PT')).toBe(R('1250'));

    const october = run(
      { state: 'TN', localBody: 'GCC' },
      { periodStart: '2026-10-01', periodEnd: '2026-10-31', financialYear: '2026-27' },
    );
    expect(line(october, 'PT')).toBe(0n);
  });

  it('H: overtime is excluded from wages but still counts in the 50% test', () => {
    const result = run({
      attendance: { ...fullAttendance, otMinutes: 600 },
    });
    const ot = line(result, 'OVERTIME');
    expect(ot).toBeGreaterThan(0n);
    // OT is an EXCLUDED component, so it enters the pool and the denominator.
    expect(result.statutoryWagesPaise).toBe(R('24000'));
  });

  it('I: flags a negative net pay as a blocker instead of paying it', () => {
    // Other-law statutory levies are outside the s.18(3) pool and are deducted
    // in full. A prior-period statutory recovery (arrears) larger than the
    // month's net therefore drives net negative, which must block the run.
    // (A private loan can no longer do this: the F-29 waterfall caps it instead.)
    const result = run({
      oneTime: [
        {
          code: 'ARREARS_PF_EMPLOYEE',
          name: 'PF arrears recovery',
          kind: 'DEDUCTION',
          character: 'REIMBURSEMENT',
          tdsWage: false,
          amountPaise: R('40000'),
        },
      ],
    });
    expect(result.netPaise).toBeLessThan(0n);
    expect(result.exceptions.some((e) => e.code === 'NEGATIVE_NET' && e.severity === 'BLOCKER')).toBe(true);
  });

  it('J: caps non-statutory deductions at 50% of wages and carries the excess forward', () => {
    const result = run({
      loans: [{ code: 'LOAN_EMI', name: 'Loan EMI', amountPaise: R('20000') }],
    });
    expect(result.exceptions.some((e) => e.code === 'DEDUCTION_CAP_EXCEEDED')).toBe(true);
    // The DEDUCTION line itself is reduced to the amount actually applied
    // (50% of the ₹24,000 statutory wages = ₹12,000); ₹8,000 is carried forward.
    expect(line(result, 'LOAN_EMI')).toBe(R('12000'));
    expect(line(result, 'DEDUCTION_CARRY_FORWARD')).toBe(R('8000')); // 20,000 − 50% × 24,000
  });

  it('K: reconciles rounding residual onto the balancing component', () => {
    const structure: SalaryStructure = {
      code: 'ODD',
      name: 'Odd amounts',
      components: [
        component({ code: 'BASIC', name: 'Basic', character: 'BASIC' }),
        component({ code: 'HRA', name: 'HRA', source: 'FORMULA', formula: '0.3333 * BASIC', character: 'HRA' }),
        component({ code: 'SPECIAL_ALLOWANCE', name: 'Special', character: 'SPECIAL_ALLOWANCE', balancing: true }),
      ],
    };
    const result = run({
      structure,
      monthly: { BASIC: R('10000'), SPECIAL_ALLOWANCE: R('6667') },
      attendance: { ...fullAttendance, presentDays: 21, absentDays: 1 },
      pf: { applicable: false, wageBasis: 'CEILING', epsEligible: false, vpfRate: null },
    });
    const earnings = result.lines
      .filter((l) => l.kind === 'EARNING')
      .reduce((total, l) => total + l.amountPaise, 0n);
    // Components must tie out exactly to the proration target (₹20,000 × 29/30).
    expect(result.grossPaise).toBe(1933333n);
    expect(earnings).toBe(result.grossPaise);
  });

  it('L: blocks when the attendance sheet and the period disagree', () => {
    const result = run({ attendance: { ...fullAttendance, presentDays: 10 } });
    expect(result.exceptions.some((e) => e.code === 'ATTENDANCE_DAY_MISMATCH')).toBe(true);
  });

  it('M: is deterministic — same input, same hashes', () => {
    const first = run();
    const second = run();
    expect(first.inputHash).toBe(second.inputHash);
    expect(first.outputHash).toBe(second.outputHash);
  });

  it('N: mid-month join prorates by service days, not LOP', () => {
    const result = run({
      joinDate: '2026-11-16',
      attendance: { ...fullAttendance, presentDays: 15, weeklyOffDays: 0 },
      pf: { applicable: false, wageBasis: 'CEILING', epsEligible: false, vpfRate: null },
    });
    // 15 service days of a 30-day divisor → exactly half the month.
    expect(result.factor).toBe('0.5');
    expect(result.grossPaise).toBe(R('15000'));
  });
});
