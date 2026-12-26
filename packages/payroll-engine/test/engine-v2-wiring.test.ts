/**
 * Tests for the wired V2 capabilities and pack-version immutability (F-09,
 * F-12, F-13, F-33, F-34, F-36, F-37, F-39, F-40 + F-02 comparator).
 */
import { describe, expect, it } from 'vitest';
import { Decimal, paise, rupeesToPaise as R } from '@hrms/money';
import {
  VERIFIED_RULE_PACKS,
  computeAnnualTax,
  computeEmployeePayroll,
  computeMonthlyTds,
  hashObject,
  hashObjectV2,
  resolveRulePack,
  validateRulePack,
  type ComponentDef,
  type EmployeeSnapshot,
  type EsiPayload,
  type WagesPayload,
  type PayrollPolicy,
  type RulePack,
  type SalaryStructure,
  type TdsInput,
  type TdsPayload,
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

function component(over: Partial<ComponentDef> & Pick<ComponentDef, 'code' | 'name'>): ComponentDef {
  return {
    kind: 'EARNING',
    source: 'FIXED',
    rounding: 'PAISE_HALF_UP',
    prorate: true,
    balancing: false,
    character: 'BASIC',
    exemptUnder: 'NONE',
    ...over,
  };
}

const structure: SalaryStructure = {
  code: 'S',
  name: 'S',
  components: [
    component({ code: 'BASIC', name: 'Basic', character: 'BASIC' }),
    component({ code: 'SPECIAL_ALLOWANCE', name: 'Special', character: 'SPECIAL_ALLOWANCE' }),
  ],
};

const NOV = { periodStart: '2026-11-01', periodEnd: '2026-11-30', financialYear: '2026-27' };

const tdsBase = (over: Partial<TdsInput> = {}): TdsInput => ({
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
  ...over,
});

function snap(over: Partial<EmployeeSnapshot> = {}): EmployeeSnapshot {
  return {
    employeeId: 'e1',
    employeeCode: 'E1',
    joinDate: '2020-01-01',
    exitDate: null,
    state: 'KA',
    localBody: null,
    structure,
    monthly: { BASIC: R('150000'), SPECIAL_ALLOWANCE: R('50000') },
    attendance: { presentDays: 22, halfDays: 0, absentDays: 0, lopLeaveDays: 0, paidLeaveDays: 0, weeklyOffDays: 8, holidayDays: 0, onDutyDays: 0, otMinutes: 0 },
    days: null,
    oneTime: [],
    loans: [],
    pf: { applicable: false, wageBasis: 'CEILING', epsEligible: false, vpfRate: null },
    esi: { applicable: false },
    pt: { exempt: true, gender: 'MALE', ageYears: 30 },
    lwf: { exempt: true, supervisory: false },
    gratuity: { eligible: false, yearsOfService: '0' },
    bonus: { daysWorkedInYear: 240 },
    tds: tdsBase(),
    ...over,
  };
}

function run(over: Partial<EmployeeSnapshot> = {}, p = NOV, extra: Partial<Parameters<typeof computeEmployeePayroll>[0]> = {}) {
  return computeEmployeePayroll({ snapshot: snap(over), period: p, policy, rulePacks: VERIFIED_RULE_PACKS, ...extra });
}

const amt = (r: ReturnType<typeof run>, code: string) => r.lines.find((l) => l.code === code)?.amountPaise ?? 0n;
const tdsInp = (r: ReturnType<typeof run>) => r.lines.find((l) => l.code === 'TDS')?.trace.inputs ?? {};

// ───────────────────────── Pack immutability & `.2` versions ─────────────────────────

describe('pack version immutability + .2 corrections + F-02 comparator', () => {
  it('keeps every legacy pack version byte-identical to bd07fec values and resolves .2 versions by date', () => {
    const legacyTds26 = VERIFIED_RULE_PACKS.find((p) => p.code === 'TDS' && p.version === 'FY2026-27') as RulePack<TdsPayload>;
    const legacyTds25 = VERIFIED_RULE_PACKS.find((p) => p.code === 'TDS' && p.version === 'FY2025-26') as RulePack<TdsPayload>;
    const legacyEsi = VERIFIED_RULE_PACKS.find((p) => p.code === 'ESI' && p.version === '2019.07.01') as RulePack<EsiPayload>;
    const legacyWages = VERIFIED_RULE_PACKS.find((p) => p.code === 'WAGES' && p.version === '2025.11.21') as RulePack<WagesPayload>;

    // Legacy payloads keep their exact pre-branch values (immutability).
    expect(legacyTds26.payload.regimes.OLD.rebate?.marginalRelief).toBe(true);
    expect(legacyTds26.payload.exemptions.FOOD.monthlyCapPaise).toBeNull();
    expect(legacyTds25.payload.hraMetroCities).toHaveLength(8);
    expect(legacyTds25.payload.exemptions.CHILDREN_EDUCATION.monthlyCapPaise).toBe(R('3000'));
    expect(legacyEsi.payload.employeeExemptionDailyWagePaise).toBeUndefined();
    expect('OTHER_ALLOWANCE' in legacyWages.payload.classes).toBe(false);
    for (const p of [legacyTds26, legacyTds25, legacyEsi, legacyWages]) {
      expect(validateRulePack(p), `${p.code} ${p.version}`).toEqual([]);
    }

    // New `.2` versions are selected by date and pass pack validation.
    const t26 = resolveRulePack<TdsPayload>(VERIFIED_RULE_PACKS, 'TDS', '2026-11-30');
    const t25 = resolveRulePack<TdsPayload>(VERIFIED_RULE_PACKS, 'TDS', '2026-02-28');
    const e = resolveRulePack(VERIFIED_RULE_PACKS, 'ESI', '2026-11-30');
    const w = resolveRulePack(VERIFIED_RULE_PACKS, 'WAGES', '2026-11-30');
    expect(t26.version).toBe('FY2026-27.2');
    expect(t25.version).toBe('FY2025-26.2');
    expect(e.version).toBe('2019.07.01.2');
    expect(w.version).toBe('2025.11.21.2');
    expect(t26.payload.regimes.OLD.rebate?.marginalRelief).toBe(false);
    expect(t25.payload.hraMetroCities).toHaveLength(4);
    for (const p of [t26, t25, e, w]) {
      expect(validateRulePack(p), `${p.code} ${p.version}`).toEqual([]);
    }
    expect((t26.notes ?? []).join(' ')).toContain('Form 124 is the employee claims-evidence form');
  });

  it('F-02: numeric version comparator and jurisdiction specificity order candidates deterministically', () => {
    const base = tdsPackOf(VERIFIED_RULE_PACKS, '2026-11-30');
    const mk = (version: string, state: string | null = null, localBody: string | null = null): RulePack =>
      ({ ...base, version, state, localBody }) as RulePack;
    const cands = [mk('2026.9.2'), mk('2026.10.1')];
    expect(resolveRulePack(cands, 'TDS', '2026-11-30').version).toBe('2026.10.1');
    const spec = [mk('2029.1', 'TN', 'Chennai'), mk('2028.1', 'TN', null), mk('2030.1', null, null)];
    expect(resolveRulePack(spec, 'TDS', '2026-11-30', 'TN', 'Chennai').version).toBe('2029.1');
    const r2 = [mk('FY2026-27'), mk('FY2026-27.2')];
    expect(resolveRulePack(r2, 'TDS', '2026-11-30').version).toBe('FY2026-27.2');
  });
});

function tdsPackOf(packs: readonly RulePack[], asOf: string): RulePack<TdsPayload> {
  return resolveRulePack<TdsPayload>(packs, 'TDS', asOf);
}

// ───────────────────────── PAN-less floor / Form 122 / Form 39 relief ─────────────────────────

describe('F-13/F-36: PAN-less 20% floor, Form 122 HP loss/credits, Form 39 arrears relief', () => {
  const pack = () => tdsPackOf(VERIFIED_RULE_PACKS, '2026-11-30');

  it('s.397(2)(b)(i): ₹6,00,000 salary without PAN withholds ₹10,000/month (20% of ₹6L ÷ 12), ₹0 with PAN', () => {
    const noPan = computeMonthlyTds({
      input: tdsBase({ panPresentAndValid: false }),
      currentMonthTaxablePaise: R('50000'),
      monthlyExemptions: {},
      currentMonthPtPaise: paise(0),
      projectedAnnualSalaryPaise: R('600000'),
      pack: pack(),
    });
    expect(noPan.trace.inputs?.nonPanTwentyPercentFloorPaise).toBe(R('120000').toString());
    expect(noPan.tdsPaise).toBe(R('10000'));
    expect(noPan.warnings).toContain('PAN_MISSING_TDS_RAISED_TO_20PCT_FLOOR_S397_2_B_I');

    const withPan = computeMonthlyTds({
      input: tdsBase({ panPresentAndValid: true }),
      currentMonthTaxablePaise: R('50000'),
      monthlyExemptions: {},
      currentMonthPtPaise: paise(0),
      projectedAnnualSalaryPaise: R('600000'),
      pack: pack(),
    });
    expect(withPan.tdsPaise).toBe(R('0'));
  });

  it('s.109(1)(b) HP loss capped at ₹2L in OLD regime and blocked in NEW regime; other credits subtracted ONCE', () => {
    const mk = (regime: 'OLD' | 'NEW', extra: Partial<TdsInput> = {}) =>
      computeMonthlyTds({
        input: tdsBase({ regime, ...extra }),
        currentMonthTaxablePaise: R('300000'),
        monthlyExemptions: {},
        currentMonthPtPaise: paise(0),
        projectedAnnualSalaryPaise: R('3600000'),
        pack: pack(),
      });
    const base = mk('OLD');
    const hp = mk('OLD', { housePropertyLossPaise: R('300000') });
    expect(hp.trace.inputs?.hpLossAllowedPaise).toBe(R('200000').toString());
    // ₹2L less taxable income in OLD ₹10L+ band (30% marginal rate) → ₹60,000 slab reduction.
    expect(base.annual.slabTaxPaise - hp.annual.slabTaxPaise).toBe(R('60000'));

    const hpNew = mk('NEW', { housePropertyLossPaise: R('150000') });
    expect(hpNew.trace.inputs?.hpLossAllowedPaise).toBe('0');
    expect(hpNew.warnings).toContain('HP_LOSS_SET_OFF_BLOCKED_NEW_REGIME_S202_2_B_II');

    // Other TDS/TCS credit ₹12,000 must reduce annual tax payable by exactly ₹12,000 (once, not twice).
    const noCr = mk('NEW');
    const cr = mk('NEW', { otherTdsTcsCreditPaise: R('12000') });
    expect(Number(noCr.trace.inputs?.annualTaxPaise) - Number(cr.trace.inputs?.annualTaxPayableAfterCreditsAndReliefPaise)).toBe(Number(R('12000')));
    // Months remaining = 12 → monthly reduction = ₹12,000 / 12 = ₹1,000 exactly.
    expect(noCr.tdsPaise - cr.tdsPaise).toBe(R('1000'));
  });

  it('s.157 / Rule 73 Form 39 relief computed under prior FY own law, gated on form filing & PAN', () => {
    // Receipt FY 2026-27 NEW: current salary taxable 6,00,000; arrears 2,00,000 for FY 2025-26 (prior year OLD regime).
    const fy2526Pack = resolveRulePack<TdsPayload>(VERIFIED_RULE_PACKS, 'TDS', '2025-06-30');
    // Prior FY 2025-26 OLD: total income ₹3,00,000 → ₹5,00,000 lies entirely in the
    // ≤₹5L s.87A rebate band → prior-year tax G = F = 0, so B = 0 and A > 0 gives
    // full relief equal to A (arrears would not have been taxed in prior year).
    const priorBase = R('300000');
    const priorAdd = R('200000'); // ₹2,00,000 relating to prior FY
    const q = (inc: bigint) =>
      computeAnnualTax({ regime: 'OLD', taxableIncomePaise: paise(inc), pack: fy2526Pack }).totalTaxPaise;
    const quote = {
      financialYear: '2025-26',
      withoutArrearsTotalTaxPaise: paise(q(priorBase)),
      withArrearsTotalTaxPaise: paise(q(priorBase + priorAdd)),
    };
    const ar = {
      priorYears: [{ financialYear: '2025-26', totalIncomeBeforeArrearsPaise: priorBase, additionalSalaryPaise: priorAdd }],
      totalAdditionalArrearsReceivedPaise: priorAdd,
      claimFormFiledAndVerified: true,
      employeePanMatchesForm: true,
      priorYearTaxQuotes: [quote],
    };
    // Current month salary ₹2,00,000 × 12 = ₹24,00,000 projected taxable — above ₹12L new-regime rebate so A > B > 0.
    const runWith = (input: TdsInput) =>
      computeMonthlyTds({
        input,
        currentMonthTaxablePaise: R('200000'),
        monthlyExemptions: {},
        currentMonthPtPaise: paise(0),
        projectedAnnualSalaryPaise: R('2400000'),
        pack: pack(),
        nonRecurringTaxablePaise: priorAdd,
      });
    const withRelief = runWith(tdsBase({ arrearsRelief: ar }));
    const withoutRelief = runWith(tdsBase({}));
    expect(Number(withRelief.trace.inputs?.arrearsReliefAppliedPaise) > 0).toBe(true);
    expect(withRelief.tdsPaise < withoutRelief.tdsPaise).toBe(true);

    const notFiled = runWith(tdsBase({ arrearsRelief: { ...ar, claimFormFiledAndVerified: false } }));
    expect(notFiled.trace.inputs?.arrearsReliefAppliedPaise).toBe('0');
    expect(notFiled.warnings).toContain('FORM_39_NOT_FILED_OR_VERIFIED');

    const noPanAr = runWith(tdsBase({ panPresentAndValid: false, arrearsRelief: ar }));
    expect(noPanAr.trace.inputs?.arrearsReliefAppliedPaise).toBe('0');
    expect(noPanAr.warnings).toContain('PAN_REQUIRED_FOR_ARREARS_RELIEF');
  });
});

// ───────────────────────── Rule 15 perquisites & Rule 278 LTA ─────────────────────────

describe('F-37 Rule 15 perquisites and F-33/F-37 Rule 278 LTA wired into payroll TDS', () => {
  it('non-cash CAR perquisite enters TDS salary (recurring) without increasing gross/net cash paid', () => {
    const without = run({});
    const withCar = run({
      perquisites: [
        { kind: 'CAR', ownership: 'EMPLOYER', isEv: false, engineCc: 1400, usage: 'MIXED', employerBearsRunningExpense: true, chauffeurProvided: false },
      ],
    });
    expect(withCar.grossPaise).toBe(without.grossPaise);
    const carLine = withCar.lines.find((l) => l.code === 'PERQUISITE_CAR_0');
    expect(carLine).toBeDefined();
    expect(carLine!.kind).toBe('INFORMATIONAL');
    // TY 2026-27 Table II: ≤1.6L employer expense mixed slab = ₹5,000/month.
    expect(carLine!.amountPaise).toBe(R('5000'));
    expect(withCar.netPaise < without.netPaise).toBe(true); // higher TDS from perquisite value
    expect(tdsInp(withCar)['monthlyRecurringPerquisitePaise']).toBe(R('5000').toString());
  });

  it('FOOD meal perquisite applies ₹200/meal relief on net cost; GIFT strict cliff once-only with YTD catch-up', () => {
    const r = run({
      perquisites: [
        { kind: 'FOOD', mode: 'OFFICE_WORKING_HOURS_MEAL', costToEmployerPaise: R('6000'), recoveredFromEmployeePaise: R('1000'), qualifyingMealsCount: 20 },
        { kind: 'GIFT', ytdGiftValueBeforePaise: R('0'), thisMonthGiftValuePaise: R('16000') },
      ],
    });
    // Net cost 5,000 − min(5,000, 20×200=4,000) = 1,000/month taxable perquisite.
    expect(amt(r, 'PERQUISITE_FOOD_0')).toBe(R('1000'));
    // Gift ₹16,000 ≥ ₹15,000 → entire ₹16,000 taxable once (not × remaining).
    expect(amt(r, 'PERQUISITE_GIFT_1')).toBe(R('16000'));
    expect(tdsInp(r)['nonRecurringTaxablePaise']).toBe(R('16000').toString());
    expect(r.exceptions.some((e) => e.code === 'GIFT_THRESHOLD_CROSSED')).toBe(true);
  });

  it('Rule 278 LTA: OLD regime exempts min(LTC, fare cap, incurred) once; NEW regime allows 0', () => {
    const claim = {
      ltaComponentIncludedPaise: R('15000'),
      actualTravelCostIncurredPaise: R('18000'),
      shortestRouteFareCapPaise: R('12000'),
      journeyMode: 'AIR' as const,
      journeysUsedInCurrentFourYearBlock: 0,
      calendarYearOfJourney: 2026,
    };
    const oldR = run({ tds: tdsBase({ regime: 'OLD' }), ltaClaims: [claim] });
    expect(amt(oldR, 'LTA_CLAIM_0')).toBe(R('12000'));
    expect(tdsInp(oldR)['nonRecurringExemptionPaise']).toBe(R('12000').toString());

    const newR = run({ tds: tdsBase({ regime: 'NEW' }), ltaClaims: [claim] });
    expect(amt(newR, 'LTA_CLAIM_0')).toBe(0n);
    expect(newR.exceptions.some((e) => e.code === 'LTA_CLAIM_NOT_EXEMPT')).toBe(true);
  });
});

// ───────────────────────── F-12 / F-39 terminal dues TDS ─────────────────────────

describe('F-12/F-39: terminal dues are included in salary TDS (one-time, not multiplied)', () => {
  it('settlement taxable terminal dues enter the TDS line and non-recurring trace input', () => {
    const common: Partial<EmployeeSnapshot> = {
      exitDate: '2026-11-30',
      settlement: true,
      runKind: 'FNF_SETTLEMENT',
      gratuity: { eligible: true, yearsOfService: '7', terminationReason: 'RETIREMENT_OR_RESIGNATION' },
      leaveEncashmentDays: 10,
      noticePayDays: 10,
    };
    const noTds = run({ ...common, tds: null });
    // Previously terminal dues bypassed TDS silently; now TDS_INPUT_MISSING is raised when no TDS declaration exists.
    expect(noTds.exceptions.some((e) => e.code === 'TDS_INPUT_MISSING')).toBe(true);
    expect(noTds.lines.find((l) => l.code === 'TDS')).toBeUndefined();

    // Consistent YTD ledger for 7 elapsed months at ₹2L/month (so projected salary exceeds ₹12L rebate).
    const withTds = run({ ...common, tds: tdsBase({ monthsElapsedBefore: 7, ytdTaxablePaise: R('1400000') }) });
    const baseMonthly = run({ tds: tdsBase({ monthsElapsedBefore: 7, ytdTaxablePaise: R('1400000') }) });
    const nonRecurring = Number(tdsInp(withTds)['nonRecurringTaxablePaise']);
    expect(nonRecurring > 0).toBe(true);
    expect(amt(withTds, 'TDS') > amt(baseMonthly, 'TDS')).toBe(true);

    // Terminal dues are counted ONCE, not × remaining (5) months: compare taxable income
    // against adding the exact same nonRecurringTaxablePaise once in projected salary.
    const projected = Number(tdsInp(withTds)['projectedTaxableSalaryPaise']);
    const baseProjected = Number(tdsInp(baseMonthly)['projectedTaxableSalaryPaise']);
    expect(projected - baseProjected).toBe(nonRecurring);
  });
});

// ───────────────────────── F-09 hash V1/V2 parity & collision-freedom ─────────────────────────

describe('F-09: hashObjectV2 injective tags; money identical between hashVersion 1 and 2', () => {
  it('V1 legacy tags collide where V2 separates typed values', () => {
    // Known legacy V1 collisions (kept unchanged only for historical hashes):
    expect(hashObject({ __decimal: '100' })).toBe(hashObject(new Decimal(100)));
    expect(hashObject([undefined])).toBe(hashObject([null]));
    // V2 separates them all:
    expect(hashObjectV2({ __decimal: '100' })).not.toBe(hashObjectV2(new Decimal(100)));
    expect(hashObjectV2([undefined])).not.toBe(hashObjectV2([null]));
    expect(hashObjectV2([])).not.toBe(hashObjectV2([undefined]));
    expect(hashObjectV2({ x: 0.5 })).not.toBe(hashObjectV2({ x: 0.25 }));
    expect(() => hashObjectV2({ x: NaN })).toThrow(TypeError);
    expect(() => hashObjectV2({ x: Infinity })).toThrow(TypeError);
  });

  it('hashVersion 1 vs 2 produces byte-identical money lines and different hashes', () => {
    const r1 = run({}, NOV, { hashVersion: 1 });
    const r2 = run({}, NOV, { hashVersion: 2 });
    expect(r1.hashVersion).toBe(1);
    expect(r2.hashVersion).toBe(2);
    expect(r1.lines.map((l) => ({ code: l.code, kind: l.kind, amountPaise: l.amountPaise.toString() }))).toEqual(
      r2.lines.map((l) => ({ code: l.code, kind: l.kind, amountPaise: l.amountPaise.toString() })),
    );
    expect(r1.netPaise).toBe(r2.netPaise);
    expect(r1.inputHash).not.toBe(r2.inputHash);
    expect(r1.outputHash).not.toBe(r2.outputHash);
  });
});
