/**
 * Verified rule-packs — law as data.
 *
 * Every value here was cross-checked against primary sources on 17 Dec 2026
 * (see docs/ALGORITHMS.md for citations, confidence levels and open items).
 * Packs are versioned and effective-dated; a change in the law is a new pack,
 * never an edit to an existing one.
 *
 * amounts are written as rupee strings and converted to paise at load time, so
 * a human reviewing this file sees the number the gazette prints.
 */
import { rupeesToPaise as R } from '@hrms/money';
import { STATE_LWF_PACKS, STATE_PT_PACKS } from './state-rules.js';
import type {
  BonusPayload,
  EsiPayload,
  GratuityPayload,
  PfPayload,
  RulePack,
  TdsPayload,
  WagesPayload,
} from './rulepacks.js';
import type { ExemptionKind, WageCharacter, WageClass } from './types.js';

// ───────────────────────────── PF ─────────────────────────────

const PF_RATES = {
  employeeRate: '0.12',
  employerRate: '0.12',
  epsRate: '0.0833',
  edliRate: '0.005',
  adminRate: '0.005',
  /** EDLI admin charges were waived w.e.f. 1 Apr 2017 (Gazette 828(E)). */
  edliAdminRate: '0',
  rounding: 'RUPEE_HALF_UP' as const,
  adminMinWithMembersPaise: R('500'),
  adminMinWithoutMembersPaise: R('75'),
};

const pfPre2026: RulePack<PfPayload> = {
  code: 'PF',
  version: '2014.09.01',
  effectiveFrom: '2014-09-01',
  effectiveTo: '2026-09-16',
  state: null,
  localBody: null,
  notes: [
    'Wage ceiling ₹15,000 (S.O. 2702(E) dated 29 May 2026 retained ₹15,000 until the Sep 2026 revision).',
    'EPS on wages capped at ₹15,000 → max ₹1,250/month.',
    'Admin minimums: ₹500 with contributing members, ₹75 without (EPFO FAQ Q13) — verify for pre-2018 periods.',
    'Rounding: nearest rupee, 50 paise or more rounds up (EPF Scheme 2026 para 18(5)).',
  ],
  payload: {
    ...PF_RATES,
    wageCeilingPaise: R('15000'),
    epsWageCeilingPaise: R('15000'),
    edliWageCeilingPaise: R('15000'),
  },
};

const pfFromSep2026: RulePack<PfPayload> = {
  code: 'PF',
  version: '2026.09.17',
  effectiveFrom: '2026-09-17',
  effectiveTo: null,
  state: null,
  localBody: null,
  notes: [
    'Wage ceiling ₹25,000 w.e.f. 17 Sep 2026 (S.O. 5109(E)), applies to EPF, EPS and EDLI.',
    'EPS is no longer capped at ₹1,250 — it is 8.33% on wages capped at ₹25,000 (max ₹2,083).',
    'Above-ceiling employees get NO EPS: the full employer 12% goes to EPF (EPFO FAQ Q13, ₹35,000 row).',
    'September 2026 is a SPLIT month: 1–16 Sep at ₹15,000, 17–30 Sep at ₹25,000, one ECR, due 15 Oct 2026.',
    'Ceiling is tested on s.2(88) CoSS wages, not gross salary (FAQ Q24–Q27).',
  ],
  payload: {
    ...PF_RATES,
    wageCeilingPaise: R('25000'),
    epsWageCeilingPaise: R('25000'),
    edliWageCeilingPaise: R('25000'),
  },
};

// ───────────────────────────── ESI ─────────────────────────────

// Pack immutability rule: every pack below with its ORIGINAL version string keeps
// its exact bd07fec payload and notes (historical runs pin to them; never edit in
// place). Law/statutory corrections ship as NEW `.2` pack versions appended to
// VERIFIED_RULE_PACKS, selected by resolveRulePack via specificity + effectiveFrom
// + numeric version comparison (F-02). Effective intervals are unchanged, so
// historical dates still resolve their own period's .2 pack and never mix laws.

const esi: RulePack<EsiPayload> = {
  code: 'ESI',
  version: '2019.07.01',
  effectiveFrom: '2019-07-01',
  effectiveTo: null,
  state: null,
  localBody: null,
  notes: [
    'Rates 0.75% / 3.25% since 1 Jul 2019; restated in Rule 19, Social Security (Central) Rules 2026.',
    'Wage limit ₹21,000 (₹25,000 for persons with disability); not revised as of Dec 2026.',
    'Each share rounded UP to the next higher rupee — reconcile against the portal challan before locking.',
    'Coverage is tested at the start of the contribution period (Apr–Sep / Oct–Mar); once covered, contribution continues to period end.',
    'CONFLICT: the ESIC portal still describes the legacy (repealed ESI Act) base including HRA/OT/conveyance. MoLE says s.2(88) governs from 21 Nov 2025. Base is configurable for exactly this reason.',
  ],
  payload: {
    wageLimitPaise: R('21000'),
    disabilityWageLimitPaise: R('25000'),
    employeeRate: '0.0075',
    employerRate: '0.0325',
    rounding: 'RUPEE_CEIL',
    base: 'STATUTORY_WAGES',
  },
};

/** ESI `.2` pack: adds Rule 52 / S.O. 6338(E) employee-share exemption fields (F-31). */
const esiV2: RulePack<EsiPayload> = {
  ...esi,
  version: '2019.07.01.2',
  notes: [
    ...(esi.notes ?? []),
    'S.O. 6338(E) (20 Nov 2026, w.e.f. 21 Nov 2026) read with Rule 52, ESI (Central) Rules 1950: average daily wages up to and including ₹176 exempt the EMPLOYEE share only; the 3.25% EMPLOYER share and ESI coverage continue.',
    'Monthly-rated average daily wage divisor = 26 (₹176 × 26 = ₹4,576), pack data never code literal. Persons with disability use the ₹25,000 limit (S.O. 6339(E)).',
  ],
  payload: {
    ...esi.payload,
    employeeExemptionDailyWagePaise: R('176'),
    averageDailyWageDivisor: 26,
  },
};

// ───────────────────────────── WAGES ─────────────────────────────

const LEGACY_CLASSES: Partial<Record<WageCharacter, WageClass>> = {
  BASIC: 'CORE',
  DEARNESS_ALLOWANCE: 'CORE',
  RETAINING_ALLOWANCE: 'CORE',
  SPECIAL_ALLOWANCE: 'EXCLUDED',
  STATUTORY_BONUS: 'EXCLUDED',
  HOUSE_ACCOMMODATION: 'EXCLUDED',
  AMENITY_VALUE: 'EXCLUDED',
  CONVEYANCE: 'EXCLUDED',
  SPECIAL_EXPENSE: 'EXCLUDED',
  HRA: 'EXCLUDED',
  AWARD_SETTLEMENT: 'EXCLUDED',
  OVERTIME: 'EXCLUDED',
  COMMISSION: 'EXCLUDED',
  GRATUITY: 'DENOMINATOR_ONLY',
  RETRENCHMENT: 'DENOMINATOR_ONLY',
  VARIABLE_PAY: 'OUTSIDE',
  ESOP: 'OUTSIDE',
  REIMBURSEMENT: 'OUTSIDE',
  // Encashment of leave is not "wages" (Payment of Wages Act, s.2(y)): it is
  // outside the 50 % add-back, and no provident fund is due on it.
  LEAVE_ENCASHMENT: 'OUTSIDE',
};

const CODE_CLASSES: Partial<Record<WageCharacter, WageClass>> = {
  ...LEGACY_CLASSES,
  // Not an enumerated exclusion under s.2(y) → it IS wages.
  SPECIAL_ALLOWANCE: 'CORE',
};

const wagesLegacy: RulePack<WagesPayload> = {
  code: 'WAGES',
  version: 'pre-code',
  effectiveFrom: '2000-01-01',
  effectiveTo: '2025-11-20',
  state: null,
  localBody: null,
  notes: [
    'Pre-Code position: PF/ESI wages were "basic wages" (basic + DA) under the EPF Act, with the',
    'Vivekananda Vidyamandir (2019) universality test for allowances. Kept so historical periods',
    'recompute correctly for arrears.',
  ],
  payload: {
    wageFloorRatio: '0.5',
    addBackEnabled: false,
    denominatorIncludesDenominatorOnly: false,
    deductionCapRatio: '0.5',
    classes: LEGACY_CLASSES,
    basicDaCharacters: ['BASIC', 'DEARNESS_ALLOWANCE', 'RETAINING_ALLOWANCE'],
  },
};

const wagesCode: RulePack<WagesPayload> = {
  code: 'WAGES',
  version: '2025.11.21',
  effectiveFrom: '2025-11-21',
  effectiveTo: null,
  state: null,
  localBody: null,
  notes: [
    'Code on Wages s.2(y) / CoSS s.2(88): wages = all remuneration minus clauses (a)–(k),',
    'plus the 50% add-back when excluded items (a)–(i) exceed half of all remuneration.',
    'HRA is an enumerated exclusion (clause (f)); special allowance is NOT — it is wages.',
    'Overtime is excluded (clause (h)) but counts in the 50% numerator (MoLE FAQ 1a/8).',
    'The 50% test is MONTHLY (MoLE FAQ 24).',
    'OPEN: whether gratuity/retrenchment (clauses (j),(k)) sit in the denominator — MoLE illustrations disagree.',
  ],
  payload: {
    wageFloorRatio: '0.5',
    addBackEnabled: true,
    denominatorIncludesDenominatorOnly: false,
    deductionCapRatio: '0.5',
    classes: CODE_CLASSES,
    basicDaCharacters: ['BASIC', 'DEARNESS_ALLOWANCE', 'RETAINING_ALLOWANCE'],
  },
};

const wagesLegacyV2: RulePack<WagesPayload> = {
  ...wagesLegacy,
  version: 'pre-code.2',
  payload: {
    ...wagesLegacy.payload,
    classes: { ...LEGACY_CLASSES, OTHER_ALLOWANCE: 'CORE' },
  },
};

const wagesCodeV2: RulePack<WagesPayload> = {
  ...wagesCode,
  version: '2025.11.21.2',
  notes: [
    ...(wagesCode.notes ?? []),
    'OTHER_ALLOWANCE (cash FBP etc.) explicitly classed CORE: it is not an enumerated s.2(y) exclusion (F-30/F-40). HRA salary base excludes retaining allowance (hraSalaryPaise in wages.ts).',
  ],
  payload: {
    ...wagesCode.payload,
    classes: { ...CODE_CLASSES, OTHER_ALLOWANCE: 'CORE' },
  },
};

// ───────────────────────────── TDS ─────────────────────────────

const EXEMPTIONS: TdsPayload['exemptions'] = {
  NONE: { monthlyCapPaise: null, perChild: false, maxChildren: null, annualCapPaise: null },
  HRA: { monthlyCapPaise: null, perChild: false, maxChildren: null, annualCapPaise: null },
  LTA: { monthlyCapPaise: null, perChild: false, maxChildren: null, annualCapPaise: null },
  CHILDREN_EDUCATION: { monthlyCapPaise: R('3000'), perChild: true, maxChildren: 2, annualCapPaise: null },
  HOSTEL: { monthlyCapPaise: R('9000'), perChild: true, maxChildren: 2, annualCapPaise: null },
  // Rule 280(2) Table — metro ₹15,000 + DA; non-metro ₹8,000 + DA.
  TRANSPORT_DISABLED: { monthlyCapPaise: R('15000'), perChild: false, maxChildren: null, annualCapPaise: null },
  UNIFORM: { monthlyCapPaise: null, perChild: false, maxChildren: null, annualCapPaise: null },
  FOOD: { monthlyCapPaise: null, perChild: false, maxChildren: null, annualCapPaise: null },
  GIFT: { monthlyCapPaise: null, perChild: false, maxChildren: null, annualCapPaise: R('15000') },
  // Withdrawn by the Finance Act 2018 w.e.f. FY 2018-19 — cap is zero, not ₹15,000.
  MEDICAL_REIMBURSEMENT: { monthlyCapPaise: null, perChild: false, maxChildren: null, annualCapPaise: R('0') },
};

const EXEMPTIONS_V2: TdsPayload['exemptions'] = {
  ...EXEMPTIONS,
  // LTA is exempt only against actual travel under Rule 278 — valued via the
  // LTA evidence bridge (snapshot.ltaClaims), never an automatic monthly cap.
  LTA: { monthlyCapPaise: R('0'), perChild: false, maxChildren: null, annualCapPaise: null },
  // Rule 280(1)(g) uniform allowance is exempt only to the extent of actual
  // spend — no spend evidence on the snapshot → automatic monthly cap 0 (F-35).
  UNIFORM: { monthlyCapPaise: R('0'), perChild: false, maxChildren: null, annualCapPaise: null },
  // Rule 15 Table IV Sl.3 meal relief is per qualifying meal (₹200 TY 2026-27;
  // ₹50 FY 2025-26) with in-kind/voucher conditions — compute via the Rule 15
  // meal perquisite valuation, never an unlimited allowance cap (F-35).
  FOOD: { monthlyCapPaise: R('0'), perChild: false, maxChildren: null, annualCapPaise: null },
};

/** FY 2025-26 pack (1961 Act + Finance Act 2025): narrower pre-2026 limits. */
function exemptionsForYearV2(financialYear: string): TdsPayload['exemptions'] {
  if (financialYear !== '2025-26') return EXEMPTIONS_V2;
  return {
    ...EXEMPTIONS_V2,
    // Rule 2A, Income-tax Rules 1962: ₹100 p.m. per child (max 2) education
    // allowance; ₹300 p.m. per child (max 2) hostel allowance.
    CHILDREN_EDUCATION: { monthlyCapPaise: R('100'), perChild: true, maxChildren: 2, annualCapPaise: null },
    HOSTEL: { monthlyCapPaise: R('300'), perChild: true, maxChildren: 2, annualCapPaise: null },
    // Rule 3(7)(iv), 1962 Rules: gifts strictly below ₹5,000 in the year (cliff).
    GIFT: { monthlyCapPaise: null, perChild: false, maxChildren: null, annualCapPaise: R('5000') },
  };
}

const OLD_EXEMPTIONS: ExemptionKind[] = [
  'HRA',
  'LTA',
  'CHILDREN_EDUCATION',
  'HOSTEL',
  'TRANSPORT_DISABLED',
  'UNIFORM',
  'FOOD',
  'GIFT',
  'MEDICAL_REIMBURSEMENT',
];

// Legacy NEW_EXEMPTIONS kept verbatim for historical pack immutability.
const NEW_EXEMPTIONS: ExemptionKind[] = ['TRANSPORT_DISABLED', 'UNIFORM', 'FOOD', 'GIFT'];
// Rule 280(3) preserves only Rule 280(1)(a)–(d) duty allowances and Rule 280(2)
// disabled transport; UNIFORM (Rule 280(1)(g)) does NOT survive. FOOD and GIFT
// are Rule 15 perquisite kinds available in both regimes (Rule 15 valuation).
const NEW_EXEMPTIONS_V2: ExemptionKind[] = ['TRANSPORT_DISABLED', 'FOOD', 'GIFT'];

const NEW_REGIME = {
  slabs: [
    { fromPaise: R('0'), toPaise: R('400000'), rate: '0' },
    { fromPaise: R('400000.01'), toPaise: R('800000'), rate: '0.05' },
    { fromPaise: R('800000.01'), toPaise: R('1200000'), rate: '0.10' },
    { fromPaise: R('1200000.01'), toPaise: R('1600000'), rate: '0.15' },
    { fromPaise: R('1600000.01'), toPaise: R('2000000'), rate: '0.20' },
    { fromPaise: R('2000000.01'), toPaise: R('2400000'), rate: '0.25' },
    { fromPaise: R('2400000.01'), toPaise: null, rate: '0.30' },
  ],
  standardDeductionPaise: R('75000'),
  rebate: { thresholdPaise: R('1200000'), maxRebatePaise: R('60000'), marginalRelief: true },
  surcharge: [
    { thresholdPaise: R('5000000'), rate: '0.10' },
    { thresholdPaise: R('10000000'), rate: '0.15' },
    { thresholdPaise: R('20000000'), rate: '0.25' },
    { thresholdPaise: R('50000000'), rate: '0.25' },
  ],
  allowedDeductions: [] as string[],
  professionalTaxDeductible: false,
  availableExemptions: NEW_EXEMPTIONS,
  employerNpsMaxRate: '0.14',
};

const NEW_REGIME_V2 = {
  ...NEW_REGIME,
  availableExemptions: NEW_EXEMPTIONS_V2,
};

const OLD_REGIME = {
  slabs: [
    { fromPaise: R('0'), toPaise: R('250000'), rate: '0' },
    { fromPaise: R('250000.01'), toPaise: R('500000'), rate: '0.05' },
    { fromPaise: R('500000.01'), toPaise: R('1000000'), rate: '0.20' },
    { fromPaise: R('1000000.01'), toPaise: null, rate: '0.30' },
  ],
  standardDeductionPaise: R('50000'),
  rebate: { thresholdPaise: R('500000'), maxRebatePaise: R('12500'), marginalRelief: true },
  surcharge: [
    { thresholdPaise: R('5000000'), rate: '0.10' },
    { thresholdPaise: R('10000000'), rate: '0.15' },
    { thresholdPaise: R('20000000'), rate: '0.25' },
    { thresholdPaise: R('50000000'), rate: '0.37' },
  ],
  allowedDeductions: ['80C', '80D', '80CCD1B', '80G', '80TTA', '80E', '80GG'],
  professionalTaxDeductible: true,
  availableExemptions: OLD_EXEMPTIONS,
  employerNpsMaxRate: '0.10',
};

const OLD_REGIME_V2 = {
  ...OLD_REGIME,
  // s.156(1) ITA 2025 / s.87A 1961 Act: old-regime rebate has NO marginal
  // relief — tax above ₹5,00,000 is computed on the excess, never cancelled
  // to the ₹100 excess (F-34 / base F-10).
  rebate: { thresholdPaise: R('500000'), maxRebatePaise: R('12500'), marginalRelief: false },
};

const HRA_METROS = ['Mumbai', 'Kolkata', 'Delhi', 'Chennai', 'Hyderabad', 'Pune', 'Ahmedabad', 'Bengaluru'];
// Finance Act 2025 / 1961 Rules: only four metro cities for FY 2025-26.
const HRA_METROS_2025_26 = ['Mumbai', 'Kolkata', 'Delhi', 'Chennai'];

/** Legacy TDS pack factory — byte-identical payload & notes to bd07fec (immutable). */
function tdsPack(financialYear: string, effectiveFrom: string, effectiveTo: string | null): RulePack<TdsPayload> {
  return {
    code: 'TDS',
    version: `FY${financialYear}`,
    effectiveFrom,
    effectiveTo,
    state: null,
    localBody: null,
    notes: [
      'Income-tax Act, 2025 governs income from 1 Apr 2026; FY 2025-26 still used the 1961 Act. Slabs and amounts are identical for both years.',
      'New regime is the DEFAULT (s.202); salaried employees may opt out annually (Form 124).',
      'Professional tax is NOT deductible under the new regime (s.202(2)(a)(iv) blocks s.19(1) Table Sl.1).',
      'Medical reimbursement exemption was withdrawn from FY 2018-19 — cap is zero.',
      'HRA metro list expanded from 4 to 8 cities by Rule 279, Income-tax Rules 2026.',
      'Annual tax rounded to the nearest ₹10 (s.516); the monthly instalment is rounded to the rupee.',
      'GAP: senior-citizen old-regime slabs (60–79, 80+) are not modelled — add variants if needed.',
    ],
    payload: {
      financialYear,
      cessRate: '0.04',
      rounding: 'NEAREST_TEN_RUPEES',
      exemptions: EXEMPTIONS,
      hraMetroCities: HRA_METROS,
      hraMetroRate: '0.5',
      hraNonMetroRate: '0.4',
      regimes: { NEW: NEW_REGIME, OLD: OLD_REGIME },
    },
  };
}

/** Versioned `.2` TDS pack carrying corrected pack values (never mutates base pack). */
function tdsPackV2(financialYear: string, effectiveFrom: string, effectiveTo: string | null): RulePack<TdsPayload> {
  const isOldActYear = financialYear === '2025-26';
  return {
    code: 'TDS',
    version: `FY${financialYear}.2`,
    effectiveFrom,
    effectiveTo,
    state: null,
    localBody: null,
    notes: [
      isOldActYear
        ? 'FY 2025-26 governed by Income-tax Act 1961 (s.192 TDS, s.87A rebate without marginal relief, Rule 2A ₹100/₹300 CEA/hostel, Rule 3(7) ₹50 meal & <₹5,000 gift, 4 HRA metros).'
        : 'Income from 1 Apr 2026 governed by Income-tax Act 2025 (s.392 salary TDS, s.156 rebate, Rule 15 / Rule 279 / Rule 280 Income-tax Rules 2026, 8 HRA metros).',
      'New regime is the DEFAULT (s.202); salaried employees opt out by exercising the s.202(4)(b) option in their return of income under s.263(1). Form 124 is the employee claims-evidence form (replaces Form 12BB), NOT the regime opt-out form.',
      'Professional tax is NOT deductible under the new regime (s.202(2)(a)(iv) blocks s.19(1) Table Sl.1).',
      'Medical reimbursement exemption was withdrawn from FY 2018-19 — cap is zero.',
      'Old-regime rebate has NO marginal relief (s.156(1) / s.87A); new-regime s.156(2)(b) has marginal relief before cess. Rebates apply to resident individuals only. Senior old-regime slabs: 60–79 nil to ₹3L, 80+ nil to ₹5L (FA 2026 First Schedule).',
      'LTA, FOOD and UNIFORM automatic monthly exemption caps are 0 — LTA uses Rule 278 evidence, meals/uniform require Rule 15 / spend evidence. GIFT is a strict-below threshold cliff.',
      'Annual tax and total income rounded per s.516 (₹10, paise ignored first); monthly instalment rounded to the nearest rupee.',
      'OPEN SME items: Rule 280(3) literal s.202(4) cross-reference anomaly; non-metro disabled transport cap (₹8,000 + DA); 80G/80E documentary limits.',
    ],
    payload: {
      financialYear,
      cessRate: '0.04',
      rounding: 'NEAREST_TEN_RUPEES',
      exemptions: exemptionsForYearV2(financialYear),
      hraMetroCities: isOldActYear ? HRA_METROS_2025_26 : HRA_METROS,
      hraMetroRate: '0.5',
      hraNonMetroRate: '0.4',
      regimes: { NEW: NEW_REGIME_V2, OLD: OLD_REGIME_V2 },
    },
  };
}

// ───────────────────── Gratuity & bonus ─────────────────────

const gratuity: RulePack<GratuityPayload> = {
  code: 'GRATUITY',
  version: '2025.11.21',
  effectiveFrom: '2025-11-21',
  effectiveTo: null,
  state: null,
  localBody: null,
  notes: [
    'Code on Social Security ss.53–56: wages last drawn × 15 ÷ 26 × completed years; part-year over 6 months counts as a year.',
    '5 years for regular employees; fixed-term employees qualify pro-rata after 1 year; waived on death/disablement.',
    'Statutory cap ₹20,00,000. Payable within 30 days.',
    'OPEN: the income-tax exemption still follows basic+DA, not the wider Code wage base — CBDT has not aligned them.',
  ],
  payload: {
    daysInMonth: 26,
    numeratorDays: 15,
    eligibilityYears: 5,
    fixedTermEligibilityYears: 1,
    taxFreeCapPaise: R('2000000'),
  },
};

const bonus: RulePack<BonusPayload> = {
  code: 'BONUS',
  version: '2026.08.25',
  effectiveFrom: '2025-11-21',
  effectiveTo: null,
  state: null,
  localBody: null,
  notes: [
    'Code on Wages s.26: minimum 8.33% (or ₹100, whichever is higher), maximum 20%.',
    'Eligibility: wages not exceeding ₹21,000/month AND at least 30 days worked in the accounting year.',
    'Calculation ceiling: ₹7,000 or the Central minimum wage, whichever is higher (S.O. 4710(E), 25 Aug 2026, deemed 21 Nov 2025).',
    'These notifications bind the CENTRAL sphere; states must issue matching notifications. Make ceilings state-configurable when state packs land.',
  ],
  payload: {
    minRate: '0.0833',
    maxRate: '0.20',
    eligibilityWageCeilingPaise: R('21000'),
    calculationWageCeilingPaise: R('7000'),
    eligibilityDays: 30,
  },
};

export const VERIFIED_RULE_PACKS: RulePack[] = [
  // Immutable base packs (exact bd07fec version strings + payloads; historical runs pin to them):
  pfPre2026,
  pfFromSep2026,
  esi,
  wagesLegacy,
  wagesCode,
  tdsPack('2025-26', '2025-04-01', '2026-03-31'),
  tdsPack('2026-27', '2026-04-01', null),
  ...STATE_PT_PACKS,
  ...STATE_LWF_PACKS,
  gratuity,
  bonus,
  // New versioned corrections (.2) — resolveRulePack picks these for periods they govern:
  esiV2,
  wagesLegacyV2,
  wagesCodeV2,
  tdsPackV2('2025-26', '2025-04-01', '2026-03-31'),
  tdsPackV2('2026-27', '2026-04-01', null),
];
