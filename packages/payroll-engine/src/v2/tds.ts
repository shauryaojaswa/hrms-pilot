/**
 * Clean-room ITA 2025 annual tax & Chapter VIII deductions — exact bigint paise & ppm math.
 *
 * Primary citations:
 *  - s.202(1) new-regime slab table; FA 2026 First Schedule Part I-B Para A (I)/(II)/(III) old-regime slab sets.
 *  - s.2(100) senior citizen = resident individual aged >=60 at any time during tax year (age on 31 Mar).
 *  - s.156(1) old rebate (resident individual, TI <= ₹5L, min(slabTax, ₹12,500), NO marginal relief).
 *  - s.156(2)(a),(b),(3) new rebate & marginal relief (resident individual only; deduction from income-tax BEFORE cess).
 *  - Surcharge & marginal relief (ITD tax-rates page): compare (income-tax + surcharge) BEFORE cess
 *    against (income-tax at threshold + excess income) — no 1.04 multiplier slack.
 *  - s.516: ignore paise first, then last digit >=5 rounds to next higher ₹10; applied to total income AND final tax.
 */
import { roundHalfUpDiv, roundS516Paise, sumBig } from './rational.js';

export interface TaxSlabPpm {
  fromPaise: bigint; // inclusive paise (first slab 0, later slabs previous.toPaise + 1)
  toPaise: bigint | null; // inclusive paise
  ratePpm: bigint;
}

export interface RegimeSpecV2 {
  regime: 'NEW' | 'OLD';
  slabs: readonly TaxSlabPpm[];
  standardDeductionPaise: bigint;
  rebate: { thresholdPaise: bigint; maxRebatePaise: bigint; marginalRelief: boolean };
  surcharge: ReadonlyArray<{ thresholdPaise: bigint; ratePpm: bigint }>;
  cessRatePpm: bigint; // 40000
}

/** Express all statutory rupee figures directly in rupee strings -> exact bigint paise (eliminates paise-zero typos). */
const INR = (rupees: string): bigint => BigInt(rupees) * 100n;

export const OLD_SLABS_BELOW60: TaxSlabPpm[] = [
  { fromPaise: INR('0'), toPaise: INR('250000'), ratePpm: 0n },             // ₹0–₹2,50,000 Nil (FA 2026 Part I-B Para A(I))
  { fromPaise: INR('250000') + 1n, toPaise: INR('500000'), ratePpm: 50_000n },  // ₹2.5L–₹5L 5%
  { fromPaise: INR('500000') + 1n, toPaise: INR('1000000'), ratePpm: 200_000n }, // ₹5L–₹10L 20%
  { fromPaise: INR('1000000') + 1n, toPaise: null, ratePpm: 300_000n },     // >₹10L 30%
];
export const OLD_SLABS_60_TO_79: TaxSlabPpm[] = [
  { fromPaise: INR('0'), toPaise: INR('300000'), ratePpm: 0n },             // Resident 60–<80: ₹3L Nil (Para A(II))
  { fromPaise: INR('300000') + 1n, toPaise: INR('500000'), ratePpm: 50_000n },
  { fromPaise: INR('500000') + 1n, toPaise: INR('1000000'), ratePpm: 200_000n },
  { fromPaise: INR('1000000') + 1n, toPaise: null, ratePpm: 300_000n },
];
export const OLD_SLABS_80_PLUS: TaxSlabPpm[] = [
  { fromPaise: INR('0'), toPaise: INR('500000'), ratePpm: 0n },             // Resident >=80: ₹5L Nil (Para A(III))
  { fromPaise: INR('500000') + 1n, toPaise: INR('1000000'), ratePpm: 200_000n },
  { fromPaise: INR('1000000') + 1n, toPaise: null, ratePpm: 300_000n },
];
export const NEW_SLABS_S202: TaxSlabPpm[] = [
  { fromPaise: INR('0'), toPaise: INR('400000'), ratePpm: 0n },             // s.202(1): ₹4L Nil
  { fromPaise: INR('400000') + 1n, toPaise: INR('800000'), ratePpm: 50_000n },
  { fromPaise: INR('800000') + 1n, toPaise: INR('1200000'), ratePpm: 100_000n },
  { fromPaise: INR('1200000') + 1n, toPaise: INR('1600000'), ratePpm: 150_000n },
  { fromPaise: INR('1600000') + 1n, toPaise: INR('2000000'), ratePpm: 200_000n },
  { fromPaise: INR('2000000') + 1n, toPaise: INR('2400000'), ratePpm: 250_000n },
  { fromPaise: INR('2400000') + 1n, toPaise: null, ratePpm: 300_000n },
];

// Surcharge thresholds (ITD official tax-rates page & FA 2026 First Schedule): ₹50L, ₹1Cr, ₹2Cr, ₹5Cr
export const SURCHARGE_OLD: Array<{ thresholdPaise: bigint; ratePpm: bigint }> = [
  { thresholdPaise: INR('5000000'), ratePpm: 100_000n },   // >₹50,00,000: 10%
  { thresholdPaise: INR('10000000'), ratePpm: 150_000n },  // >₹1,00,00,000: 15%
  { thresholdPaise: INR('20000000'), ratePpm: 250_000n },  // >₹2,00,00,000: 25%
  { thresholdPaise: INR('50000000'), ratePpm: 370_000n },  // >₹5,00,00,000: 37% (OLD regime)
];
export const SURCHARGE_NEW: Array<{ thresholdPaise: bigint; ratePpm: bigint }> = [
  { thresholdPaise: INR('5000000'), ratePpm: 100_000n },
  { thresholdPaise: INR('10000000'), ratePpm: 150_000n },
  { thresholdPaise: INR('20000000'), ratePpm: 250_000n },
  { thresholdPaise: INR('50000000'), ratePpm: 250_000n },  // NEW regime surcharge capped at 25%
];

export function selectOldRegimeSlabs(ageAtAnyTimeDuringTaxYear: number, isResidentIndividual: boolean): TaxSlabPpm[] {
  if (!isResidentIndividual) return OLD_SLABS_BELOW60;
  if (ageAtAnyTimeDuringTaxYear >= 80) return OLD_SLABS_80_PLUS;
  if (ageAtAnyTimeDuringTaxYear >= 60) return OLD_SLABS_60_TO_79;
  return OLD_SLABS_BELOW60;
}

export function defaultRegimeSpec(regime: 'NEW' | 'OLD', ageAtAnyTimeDuringTaxYear: number, isResidentIndividual: boolean): RegimeSpecV2 {
  if (regime === 'NEW') {
    return {
      regime: 'NEW', slabs: NEW_SLABS_S202, standardDeductionPaise: INR('75000'),
      rebate: { thresholdPaise: INR('1200000'), maxRebatePaise: INR('60000'), marginalRelief: true },
      surcharge: SURCHARGE_NEW, cessRatePpm: 40_000n,
    };
  }
  return {
    regime: 'OLD', slabs: selectOldRegimeSlabs(ageAtAnyTimeDuringTaxYear, isResidentIndividual), standardDeductionPaise: INR('50000'),
    rebate: { thresholdPaise: INR('500000'), maxRebatePaise: INR('12500'), marginalRelief: false },
    surcharge: SURCHARGE_OLD, cessRatePpm: 40_000n,
  };
}

export function computeSlabTaxPaise(slabs: readonly TaxSlabPpm[], incomePaise: bigint): bigint {
  if (incomePaise <= 0n) return 0n;
  let weighted = 0n;
  for (const s of slabs) {
    if (incomePaise < s.fromPaise) continue;
    const upper = s.toPaise === null ? incomePaise : (incomePaise < s.toPaise ? incomePaise : s.toPaise);
    const lowerExclusive = s.fromPaise === 0n ? 0n : s.fromPaise - 1n;
    const band = upper - lowerExclusive; // continuous currency: income − threshold rupees exact
    if (band > 0n && s.ratePpm > 0n) weighted += band * s.ratePpm;
  }
  return roundHalfUpDiv(weighted, 1_000_000n);
}

/** Pre-surcharge income-tax (after s.156 rebate/marginal relief where applicable) at income. */
export function taxBeforeSurchargeAt(spec: RegimeSpecV2, incomePaise: bigint, isResidentIndividual: boolean): { taxAfterRebate: bigint; slabTax: bigint; rebate: bigint; marginalRelief: bigint } {
  const income = incomePaise > 0n ? incomePaise : 0n;
  const slabTax = computeSlabTaxPaise(spec.slabs, income);
  let rebate = 0n;
  let marginalRelief = 0n;
  if (isResidentIndividual) {
    const { thresholdPaise, maxRebatePaise, marginalRelief: allowMR } = spec.rebate;
    if (income <= thresholdPaise) {
      rebate = slabTax < maxRebatePaise ? slabTax : maxRebatePaise;
    } else if (allowMR) {
      const excess = income - thresholdPaise;
      if (slabTax > excess) marginalRelief = slabTax - excess; // s.156(2)(b) + s.156(3) cap at slabTax
    }
  }
  return { taxAfterRebate: slabTax - rebate - marginalRelief, slabTax, rebate, marginalRelief };
}

export interface AnnualTaxResultV2 {
  inputIncomePaise: bigint;
  roundedTotalIncomePaise: bigint;
  slabTaxPaise: bigint;
  rebatePaise: bigint;
  marginalReliefPaise: bigint;
  taxAfterRebatePaise: bigint;
  surchargeBeforeReliefPaise: bigint;
  surchargeReliefPaise: bigint;
  surchargePaise: bigint;
  cessPaise: bigint;
  unroundedTotalBeforeTenRoundingPaise: bigint;
  totalTaxPaise: bigint;
}

export function computeAnnualTaxV2(args: {
  spec: RegimeSpecV2;
  taxableIncomePaise: bigint;
  isResidentIndividual: boolean;
  roundTotalIncome?: boolean; // default true per s.516
}): AnnualTaxResultV2 {
  const { spec } = args;
  const rawIncome = args.taxableIncomePaise > 0n ? args.taxableIncomePaise : 0n;
  const income = args.roundTotalIncome === false ? rawIncome : roundS516Paise(rawIncome);

  const { taxAfterRebate, slabTax, rebate, marginalRelief } = taxBeforeSurchargeAt(spec, income, args.isResidentIndividual);

  // Surcharge: applicable top rate among crossed thresholds (income > threshold strict per statutory table),
  // and marginal relief computed against EVERY crossed threshold in pre-cess domain; choose maximum lawful relief
  // subject to never increasing rate above tier formula.
  const applicable = spec.surcharge.filter((s) => income > s.thresholdPaise);
  let surchargeBeforeRelief = 0n;
  let surchargeRelief = 0n;
  let surcharge = 0n;
  if (applicable.length > 0) {
    // Determine base surcharge at highest applicable tier, then apply marginal-relief cap of each crossed threshold:
    // Law: for the band (prevThreshold, nextThreshold], rate is the highest crossed threshold's rate.
    const top = applicable[applicable.length - 1]!;
    surchargeBeforeRelief = roundHalfUpDiv(taxAfterRebate * top.ratePpm, 1_000_000n);
    // Compute marginal-relief limits for each crossed threshold, taking minimum limit (tightest cap):
    let minAllowedAfterS = taxAfterRebate + surchargeBeforeRelief;
    for (const s of applicable) {
      const taxAtThresh = taxBeforeSurchargeAt(spec, s.thresholdPaise, args.isResidentIndividual).taxAfterRebate;
      // Surcharge at exact threshold s.thresholdPaise: rate of highest threshold strictly below s.thresholdPaise
      const lowerTiers = spec.surcharge.filter((t) => s.thresholdPaise > t.thresholdPaise);
      const sRateAtThresh = lowerTiers.length > 0 ? lowerTiers[lowerTiers.length - 1]!.ratePpm : 0n;
      const sAtThresh = roundHalfUpDiv(taxAtThresh * sRateAtThresh, 1_000_000n);
      const limit = taxAtThresh + sAtThresh + (income - s.thresholdPaise);
      if (limit < minAllowedAfterS) minAllowedAfterS = limit;
    }
    const allowedS = minAllowedAfterS > taxAfterRebate ? minAllowedAfterS - taxAfterRebate : 0n;
    surcharge = allowedS < surchargeBeforeRelief ? allowedS : surchargeBeforeRelief;
    surchargeRelief = surchargeBeforeRelief - surcharge;
  }

  const cessBase = taxAfterRebate + surcharge;
  const cess = roundHalfUpDiv(cessBase * spec.cessRatePpm, 1_000_000n);
  const totalBeforeTen = cessBase + cess;
  const totalTax = roundS516Paise(totalBeforeTen);
  return {
    inputIncomePaise: args.taxableIncomePaise,
    roundedTotalIncomePaise: income,
    slabTaxPaise: slabTax,
    rebatePaise: rebate,
    marginalReliefPaise: marginalRelief,
    taxAfterRebatePaise: taxAfterRebate,
    surchargeBeforeReliefPaise: surchargeBeforeRelief,
    surchargeReliefPaise: surchargeRelief,
    surchargePaise: surcharge,
    cessPaise: cess,
    unroundedTotalBeforeTenRoundingPaise: totalBeforeTen,
    totalTaxPaise: totalTax,
  };
}

// ───────────────── Chapter VIII deductions (s.123, s.124, s.126, s.134, s.153) ─────────────────

export interface ChapterViiiInputV2 {
  section123ExcludingOwnNpsPaise?: bigint; // must EXCLUDE amounts claimed in ownNpsContribution1243Paise (s.124(5) non-overlap)
  ownNpsContribution1243Paise?: bigint;    // s.124(3) own NPS — not included in section123 input
  healthSelfFamilyPaise?: bigint;
  healthParentsPaise?: bigint;
  selfPreventiveCheckupPaise?: bigint;
  parentPreventiveCheckupPaise?: bigint;
  scalarSection80DLegacyPaise?: bigint;
  selfIsSeniorCitizenS2_100?: boolean;
  parentsAreSeniorCitizen?: boolean;
  depositInterestPaise?: bigint;
  isSeniorCitizenS2_100?: boolean;
  rentPaidAnnualPaise?: bigint;
  form31Filed?: boolean;
  ownsResidentialAtDutyPlace?: boolean;
  receivesHraIncomeInYear?: boolean;
  educationLoanInterestPaise?: bigint;
}

export interface ChapterViiiResultV2 {
  totalAllowedPaise: bigint;
  items: Record<string, { claimedPaise: bigint; allowedPaise: bigint; disallowedPaise: bigint; note: string }>;
  warnings: string[];
}

export function computeChapterViiiDeductionsV2(
  input: ChapterViiiInputV2,
  regime: 'NEW' | 'OLD',
  totalIncomeBefore134Paise: bigint,
  isResidentIndividual = true,
): ChapterViiiResultV2 {
  const items: ChapterViiiResultV2['items'] = {};
  const warnings: string[] = [];
  const nonNeg = (v?: bigint) => (v !== undefined && v > 0n ? v : 0n);

  const put = (key: string, claimed: bigint, allowed: bigint, note: string) => {
    const c = claimed < 0n ? 0n : claimed;
    let a = allowed < 0n ? 0n : allowed;
    if (a > c) a = c;
    items[key] = { claimedPaise: c, allowedPaise: a, disallowedPaise: c - a, note };
  };

  const s123Claim = nonNeg(input.section123ExcludingOwnNpsPaise);
  const npsClaim = nonNeg(input.ownNpsContribution1243Paise);
  const healthClaimTotal = nonNeg(input.healthSelfFamilyPaise) + nonNeg(input.healthParentsPaise)
    || nonNeg(input.scalarSection80DLegacyPaise);

  if (regime === 'NEW') {
    put('s123', s123Claim, 0n, 's.202(2)(a)(xii) blocks s.123 in default new regime');
    put('s124_3', npsClaim, 0n, 's.202(2)(a)(xii) blocks s.124(3) own NPS in default new regime');
    put('s126', healthClaimTotal, 0n, 's.126 health insurance blocked in default new regime');
    put('s153', nonNeg(input.depositInterestPaise), 0n, 's.153 deposit interest blocked in default new regime');
    const s134FormulaClaim = computeS134FormulaOnly(input.rentPaidAnnualPaise, totalIncomeBefore134Paise).formulaPaise;
    put('s134', s134FormulaClaim, 0n, 's.134 rent deduction blocked in default new regime');
    put('educationLoan', nonNeg(input.educationLoanInterestPaise), 0n, 'Education loan interest deduction blocked in default new regime');
    return { totalAllowedPaise: 0n, items, warnings };
  }

  put('s123', s123Claim, s123Claim < 15_000_000n ? s123Claim : 15_000_000n, 's.123 cap ₹1,50,000 (Schedule XV aggregate)');
  put('s124_3', npsClaim, npsClaim < 5_000_000n ? npsClaim : 5_000_000n, 's.124(3) cap ₹50,000 (s.124(5) non-overlap)');

  if (input.healthSelfFamilyPaise === undefined && input.healthParentsPaise === undefined) {
    const claimed = nonNeg(input.scalarSection80DLegacyPaise);
    const absCap = 10_000_000n;
    put('s126', claimed, claimed < absCap ? claimed : absCap, 'Scalar 80D capped at absolute statutory maximum ₹1,00,000 — supply itemised s.126 inputs for exact sub-caps');
  } else {
    const selfCap = input.selfIsSeniorCitizenS2_100 ? 5_000_000n : 2_500_000n;
    const parCap = input.parentsAreSeniorCitizen ? 5_000_000n : 2_500_000n;
    const selfRaw = nonNeg(input.healthSelfFamilyPaise);
    const parRaw = nonNeg(input.healthParentsPaise);
    const prevSelf = nonNeg(input.selfPreventiveCheckupPaise);
    const prevPar = nonNeg(input.parentPreventiveCheckupPaise);
    // s.126(3) preventive check-up allowed up to ₹5,000 in aggregate; allocate ₹5k cap proportionally in declared order self then parent
    const prevBudget = 500_000n;
    const prevSelfAllowed = prevSelf < prevBudget ? prevSelf : prevBudget;
    const parBudgetLeft = prevBudget - prevSelfAllowed;
    const prevParAllowed = prevPar < parBudgetLeft ? prevPar : parBudgetLeft;
    const selfBase = (selfRaw - prevSelf < 0n ? 0n : selfRaw - prevSelf) + prevSelfAllowed;
    const parBase = (parRaw - prevPar < 0n ? 0n : parRaw - prevPar) + prevParAllowed;
    const selfAllowed = selfBase < selfCap ? selfBase : selfCap;
    const parAllowed = parBase < parCap ? parBase : parCap;
    put('s126', selfRaw + parRaw, selfAllowed + parAllowed, `s.126 itemised caps (self ${selfCap}, parents ${parCap}, ₹5,000 aggregate preventive check-up)`);
  }

  const intClaim = nonNeg(input.depositInterestPaise);
  const intCap = input.isSeniorCitizenS2_100 ? 5_000_000n : 1_000_000n;
  put('s153', intClaim, intClaim < intCap ? intClaim : intCap, input.isSeniorCitizenS2_100 ? 's.153(2)(b) ₹50,000 senior citizen deposit interest' : 's.153(2)(a) ₹10,000 savings interest');

  const formula = computeS134FormulaOnly(input.rentPaidAnnualPaise, totalIncomeBefore134Paise).formulaPaise;
  const rentClaimedInput = nonNeg(input.rentPaidAnnualPaise);
  let s134Allowed = 0n;
  let s134Note = 'No rent claimed';
  if (rentClaimedInput > 0n) {
    if (!isResidentIndividual) {
      s134Note = 'Disallowed for non-resident assessee per ITD Form 31 guidance note ("Who should file: A resident individual") — SME confirm if non-resident claim asserted in ITR';
      warnings.push('S134_RESIDENCY_SME_CHECK');
    } else if (input.receivesHraIncomeInYear) {
      s134Note = 'Disallowed by s.134(4)(b): assessee has Schedule III Sl. 11 HRA income in the year';
      warnings.push('S134_BLOCKED_BY_HRA');
    } else if (input.ownsResidentialAtDutyPlace) {
      s134Note = 'Disallowed by s.134(4)(a): residential accommodation owned at place of residence/duty';
      warnings.push('S134_BLOCKED_BY_OWNED_PROPERTY');
    } else if (input.form31Filed !== true) {
      s134Note = 'Disallowed until Form No. 31 declaration furnished (Rule 65)';
      warnings.push('S134_FORM_31_MISSING');
    } else {
      s134Allowed = formula;
      s134Note = 's.134(2)/(5) min(max(0, rent − 10%×TI), 25%×TI, ₹60,000) with Form 31 & s.134(4) checks';
    }
  }
  put('s134', formula, s134Allowed, s134Note);

  const edu = nonNeg(input.educationLoanInterestPaise);
  put('educationLoan', edu, edu, 'Education loan interest actually paid (no fixed rupee ceiling)');

  return {
    totalAllowedPaise: sumBig(Object.values(items).map((i) => i.allowedPaise)),
    items,
    warnings,
  };
}

function computeS134FormulaOnly(rentAnnual?: bigint, tiBefore?: bigint): { formulaPaise: bigint } {
  const rent = rentAnnual !== undefined && rentAnnual > 0n ? rentAnnual : 0n;
  const ti = tiBefore !== undefined && tiBefore > 0n ? tiBefore : 0n;
  const tenPct = roundHalfUpDiv(ti * 10n, 100n);
  const t25 = roundHalfUpDiv(ti * 25n, 100n);
  const excess = rent > tenPct ? rent - tenPct : 0n;
  const cap = t25 < 6_000_000n ? t25 : 6_000_000n;
  return { formulaPaise: excess < cap ? excess : cap };
}
