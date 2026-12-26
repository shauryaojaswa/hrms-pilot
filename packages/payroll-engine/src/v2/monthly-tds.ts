/**
 * Clean-room monthly salary TDS projection — s.392(1),(4),(5) & s.397(2)(b)(i) ITA 2025.
 *
 * Verified fixes vs current hrlance tds.ts:
 *  1. Annual-only exemptions are SUBTRACTED from projected taxable salary (hrlance used `.plus(annualOnlyExemptionTotal)`).
 *  2. FOOD/GIFT rejected here — they are Rule 15 perquisites (compute in perquisites.ts, pass net value in `currentMonthNetPerquisitesPaise`).
 *     Allowance exemptions require explicit `FIXED_CAP` (non-null cap) or `SPEND_BACKED` (min(paid, spendEvidence), 0 if no evidence).
 *  3. Chapter VIII caps enforced via computeChapterViiiDeductionsV2 (s.123, s.124(3)/(5), s.126, s.134, s.153).
 *  4. s.392(4)(a) Form 122 inputs: previous-employer salary & TDS, HP loss (OLD only, s.109(1)(b) ₹2L cap; NEW blocked s.202(2)(b)(ii)),
 *     other-head income, other TDS/TCS credits (s.392(4)(b)).
 *  5. s.516 rounds total income AND final annual tax to ₹10 ignoring paise first; monthly instalment rounded to ₹1 half-up.
 *  6. s.156 rebate (old & new) applies to RESIDENT individuals only; old-regime marginal relief OFF.
 *  7. Senior slab tables selected by age on 31 March of tax year (age at any time during Apr–Mar tax year, s.2(100) / FA 2026 Para A) & residency.
 *  8. s.157(1) / Form 39 arrears relief applied after cess ONLY when Form 39 filing & PAN gates pass (Rule 73(4), Form 39 FAQ).
 *  9. s.397(2)(b)(i) PAN-less floor: higher of normal computed tax and 20% of estimated salary income (unless verified non-resident exemption input).
 */
import { roundHalfUpDiv } from './rational.js';
import { ageOnDate, taxYearEndDate } from './civil.js';
import {
  computeAnnualTaxV2,
  computeChapterViiiDeductionsV2,
  defaultRegimeSpec,
  type AnnualTaxResultV2,
  type ChapterViiiInputV2,
  type RegimeSpecV2,
} from './tds.js';
import { computeSalaryArrearsReliefV2, type ArrearsYearSlice } from './arrears-relief.js';

export interface AllowanceExemptionRuleV2 {
  mode: 'FIXED_CAP' | 'SPEND_BACKED';
  monthlyCapPaise: bigint | null; // required non-null when mode === 'FIXED_CAP'
  perChild: boolean;
  maxChildren: number | null;
}

export interface MonthlyAllowanceInputV2 {
  kind: string;
  componentAmountPaise: bigint;       // prorated component amount paid this month (>= 0)
  actualSpendEvidencePaise?: bigint;  // required for SPEND_BACKED exemption
}

export interface ArrearsReliefTdsOptionsV2 {
  priorYears: readonly ArrearsYearSlice[];            // per-year portions relating to PRIOR tax years only
  totalAdditionalArrearsReceivedPaise: bigint;        // ALL additional salary received this tax year (= Σ prior-year portions + current-year-related portion)
  claimFormFiledAndVerified: boolean;
  employeePanMatchesForm: boolean;
  taxForPriorFinancialYear: (fy: string, totalIncomePaise: bigint) => bigint; // total tax (after rebate, surcharge, cess, s.516) under that FY's own law
}

export interface MonthlyTdsV2Input {
  regime: 'NEW' | 'OLD';
  monthsElapsedBefore: number;          // 0..11 completed FY months before current period
  periodEndIso: string;
  dobIso: string;
  isResidentIndividual: boolean;
  panPresentAndValid: boolean;
  nonResidentPanExemptionVerified?: boolean;
  childrenCount: number;

  /** Prior months' salary taxable after prior allowance & LTA exemptions and including prior perquisites, BEFORE std deduction / Chapter VIII. */
  ytdTaxableAfterExemptionsPaise: bigint;
  ytdTdsDeductedPaise: bigint;
  ytdPtPaise: bigint;
  currentMonthSalaryBeforeAllowanceExemptionsPaise: bigint; // current month salary after s.11/Rule 279 HRA exemptions etc., before Rule 280 allowances, excluding perquisites
  /** Full-month recurring gross salary used to project future (months AFTER current) months — defaults to currentMonthSalaryBeforeAllowanceExemptionsPaise. */
  recurringFullMonthSalaryBeforeAllowancesPaise?: bigint;
  currentMonthPtPaise: bigint;
  allowances: readonly MonthlyAllowanceInputV2[];
  exemptionRules: Readonly<Record<string, AllowanceExemptionRuleV2>>;
  allowedExemptionKindsByRegime: readonly string[];

  currentMonthNetPerquisitesPaise: bigint; // Rule 15 net perquisite value for current month (from perquisites.ts)
  monthlyRecurringPerquisiteForFutureMonthsPaise?: bigint; // perquisite expected in each month AFTER current (default 0)

  // Form 122 / s.392(4)(a):
  previousEmployerSalaryIncomePaise: bigint;
  previousEmployerTdsPaise: bigint;
  housePropertyLossDeclaredPaise?: bigint;
  otherHeadIncomePaise?: bigint;
  otherTdsTcsCreditPaise?: bigint;

  chapterViii: ChapterViiiInputV2;
  annualEmployerNpsPaise: bigint;
  projectedBasicDaForNpsCapPaise: bigint; // s.124 salary base (basic + DA if terms provide, no retaining allowance)

  currentMonthLtaExemptionVerifiedPaise?: bigint;   // Rule 278 LTA exemption allocated to current month
  futureMonthsLtaExemptionProjectedPaise?: bigint;  // additional Rule 278 LTA exemption projected for months AFTER current

  arrearsRelief?: ArrearsReliefTdsOptionsV2;
  pack?: RegimeSpecV2;
}

export interface MonthlyTdsResultV2 {
  tdsPaise: bigint;
  monthsRemainingIncludingCurrent: number;
  projectedSalaryAfterExemptionsPaise: bigint;
  standardDeductionAppliedPaise: bigint;
  hpLossAllowedForSetOffPaise: bigint;
  ptDeductionPaise: bigint;
  employerNpsAllowedPaise: bigint;
  chapterViiiAllowedExcluding134Paise: bigint;
  s134AllowedPaise: bigint;
  finalTaxableIncomePaise: bigint;
  annualTax: AnnualTaxResultV2;
  nonPanTwentyPercentFloorPaise: bigint;
  arrearsReliefAppliedPaise: bigint;
  annualTaxPayableAfterCreditsAndReliefPaise: bigint;
  chapterViiiBreakdown: ReturnType<typeof computeChapterViiiDeductionsV2>;
  warnings: string[];
  traceInputs: Record<string, string>;
}

export function computeMonthlyTdsV2(input: MonthlyTdsV2Input): MonthlyTdsResultV2 {
  if (!Number.isInteger(input.monthsElapsedBefore) || input.monthsElapsedBefore < 0 || input.monthsElapsedBefore > 11) {
    throw new Error(`monthsElapsedBefore must be integer 0..11, got ${input.monthsElapsedBefore}`);
  }
  const remaining = 12 - input.monthsElapsedBefore; // includes current month (April: 12, March: 1)
  const futureMonths = remaining - 1;               // months strictly AFTER current month
  const m = Number(input.periodEndIso.slice(5, 7));
  const fyStartYear = m >= 4 ? Number(input.periodEndIso.slice(0, 4)) : Number(input.periodEndIso.slice(0, 4)) - 1;
  const financialYear = `${fyStartYear}-${String((fyStartYear + 1) % 100).padStart(2, '0')}`;
  const ageOn31Mar = ageOnDate(input.dobIso, taxYearEndDate(financialYear));
  const isSeniorS2_100 = input.isResidentIndividual && ageOn31Mar >= 60;
  const spec = input.pack ?? defaultRegimeSpec(input.regime, ageOn31Mar, input.isResidentIndividual);
  const warnings: string[] = [];

  // ── 1. Current month allowance exemptions ──
  const allowedSet = new Set(input.allowedExemptionKindsByRegime);
  const grouped = new Map<string, { paid: bigint; spend: bigint }>();
  for (const a of input.allowances) {
    if (a.kind === 'FOOD' || a.kind === 'GIFT') {
      throw new Error(`EXEMPTION_KIND_IS_PERQUISITE: ${a.kind} must be valued via Rule 15 perquisites.ts, not ExemptionKind allowances`);
    }
    if (!allowedSet.has(a.kind)) continue;
    const rule = input.exemptionRules[a.kind];
    if (!rule) throw new Error(`EXEMPTION_RULE_MISSING: ${a.kind}`);
    if (rule.mode === 'FIXED_CAP' && rule.monthlyCapPaise === null) {
      throw new Error(`INVALID_PACK_UNLIMITED_FIXED_CAP: ${a.kind} has monthlyCapPaise=null`);
    }
    if (a.componentAmountPaise < 0n) throw new Error(`Negative allowance component ${a.kind}`);
    const cur = grouped.get(a.kind) ?? { paid: 0n, spend: 0n };
    cur.paid += a.componentAmountPaise;
    if (a.actualSpendEvidencePaise !== undefined && a.actualSpendEvidencePaise > 0n) cur.spend += a.actualSpendEvidencePaise;
    grouped.set(a.kind, cur);
  }
  let currentAllowanceExemption = 0n;
  for (const [kind, agg] of grouped) {
    const rule = input.exemptionRules[kind]!;
    if (rule.mode === 'FIXED_CAP') {
      let cap = rule.monthlyCapPaise!;
      if (rule.perChild) {
        const n = rule.maxChildren !== null ? Math.min(input.childrenCount, rule.maxChildren) : input.childrenCount;
        cap *= BigInt(Math.max(0, n));
      }
      currentAllowanceExemption += agg.paid < cap ? agg.paid : cap;
    } else {
      currentAllowanceExemption += agg.paid < agg.spend ? agg.paid : agg.spend; // SPEND_BACKED: 0 exemption when spend evidence = 0
    }
  }

  const currentLta = input.currentMonthLtaExemptionVerifiedPaise ?? 0n;
  const futureLta = input.futureMonthsLtaExemptionProjectedPaise ?? 0n;
  const currentNetSalaryBeforePerq = input.currentMonthSalaryBeforeAllowanceExemptionsPaise > currentAllowanceExemption
    ? input.currentMonthSalaryBeforeAllowanceExemptionsPaise - currentAllowanceExemption : 0n;

  // Projected full-year salary income under head "Salaries" (before s.19(1) standard deduction & Chapter VIII):
  //   YTD prior months (already net of their exemptions) + current month net of current exemptions + future (remaining−1) months projected
  const futureGrossMonthly = input.recurringFullMonthSalaryBeforeAllowancesPaise ?? input.currentMonthSalaryBeforeAllowanceExemptionsPaise;
  const futureAllowExTotal = currentAllowanceExemption * BigInt(futureMonths);
  const futureSalaryNetTotal = futureGrossMonthly * BigInt(futureMonths) - futureAllowExTotal - futureLta + (input.monthlyRecurringPerquisiteForFutureMonthsPaise ?? 0n) * BigInt(futureMonths);
  const currentNetSalaryComponent = currentNetSalaryBeforePerq - currentLta + input.currentMonthNetPerquisitesPaise;
  const projectedSalaryUnderHead = input.ytdTaxableAfterExemptionsPaise + currentNetSalaryComponent + futureSalaryNetTotal + input.previousEmployerSalaryIncomePaise;
  const salaryAfterExemptions = projectedSalaryUnderHead > 0n ? projectedSalaryUnderHead : 0n;

  // ── 2. Deductions ──
  const stdDed = spec.standardDeductionPaise < salaryAfterExemptions ? spec.standardDeductionPaise : salaryAfterExemptions; // s.19(1) Sl. 2 "or the salary, whichever is less"
  const ptDed = input.regime === 'OLD' ? input.ytdPtPaise + input.currentMonthPtPaise : 0n; // s.202(2)(a)(iv) blocks Sl. 1 PT in NEW regime

  const npsRatePpm = input.regime === 'NEW' ? 140_000n : 100_000n; // s.124(2) 14% new regime (10% general; govt employer 14% — SME override via pack if govt employer)
  const npsCap = roundHalfUpDiv(input.projectedBasicDaForNpsCapPaise * npsRatePpm, 1_000_000n);
  const npsAllowed = input.annualEmployerNpsPaise < npsCap ? input.annualEmployerNpsPaise : npsCap;
  if (input.annualEmployerNpsPaise > npsAllowed) warnings.push('EMPLOYER_NPS_CAPPED_AT_S124_LIMIT');

  const chapterNo134 = computeChapterViiiDeductionsV2({ ...input.chapterViii, rentPaidAnnualPaise: 0n }, input.regime, 0n, input.isResidentIndividual);
  const chapterExcluding134 = chapterNo134.totalAllowedPaise; // rentPaid=0 -> s134=0

  const hpDeclared = input.housePropertyLossDeclaredPaise !== undefined && input.housePropertyLossDeclaredPaise > 0n ? input.housePropertyLossDeclaredPaise : 0n;
  const hpAllowed = input.regime === 'NEW' ? 0n : (hpDeclared < 20_000_000n ? hpDeclared : 20_000_000n); // s.109(1)(b) ₹2,00,000 inter-head cap
  if (input.regime === 'NEW' && hpDeclared > 0n) warnings.push('HP_LOSS_SET_OFF_BLOCKED_NEW_REGIME_S202_2_B_II');

  const otherHead = input.otherHeadIncomePaise !== undefined && input.otherHeadIncomePaise > 0n ? input.otherHeadIncomePaise : 0n;
  const tiBefore134Raw = salaryAfterExemptions - stdDed - ptDed - chapterExcluding134 - npsAllowed + otherHead - hpAllowed;
  const tiBefore134 = tiBefore134Raw > 0n ? tiBefore134Raw : 0n;

  const chapterFinal = computeChapterViiiDeductionsV2(input.chapterViii, input.regime, tiBefore134, input.isResidentIndividual);
  const s134Allowed = chapterFinal.items['s134']!.allowedPaise;
  const finalTaxableIncome = tiBefore134 > s134Allowed ? tiBefore134 - s134Allowed : 0n;

  // ── 3. Annual tax, credits, PAN floor, arrears relief ──
  const annual = computeAnnualTaxV2({ spec, taxableIncomePaise: finalTaxableIncome, isResidentIndividual: input.isResidentIndividual });
  const otherCredits = input.otherTdsTcsCreditPaise !== undefined && input.otherTdsTcsCreditPaise > 0n ? input.otherTdsTcsCreditPaise : 0n;
  let taxAfterCredits = annual.totalTaxPaise > otherCredits ? annual.totalTaxPaise - otherCredits : 0n;

  let nonPanFloor = 0n;
  if (!input.panPresentAndValid) {
    if (!(input.isResidentIndividual === false && input.nonResidentPanExemptionVerified)) {
      nonPanFloor = roundHalfUpDiv(salaryAfterExemptions * 20n, 100n);
      if (nonPanFloor > taxAfterCredits) {
        taxAfterCredits = nonPanFloor;
        warnings.push('PAN_MISSING_TDS_RAISED_TO_20PCT_FLOOR_S397_2_B_I');
      }
      warnings.push('PAN_MISSING_FOR_TDS');
    }
  }

  let arrearsApplied = 0n;
  if (input.arrearsRelief) {
    const r = input.arrearsRelief;
    const tiWithoutAllAdditional = finalTaxableIncome > r.totalAdditionalArrearsReceivedPaise
      ? finalTaxableIncome - r.totalAdditionalArrearsReceivedPaise : 0n;
    const rel = computeSalaryArrearsReliefV2({
      receiptTaxYear: financialYear,
      currentTotalIncomeBeforeAdditionalPaise: tiWithoutAllAdditional,
      currentAdditionalSalaryPaise: r.totalAdditionalArrearsReceivedPaise,
      priorYears: r.priorYears,
      taxForFinancialYear: (fy, inc) => fy === financialYear
        ? computeAnnualTaxV2({ spec, taxableIncomePaise: inc, isResidentIndividual: input.isResidentIndividual }).totalTaxPaise
        : r.taxForPriorFinancialYear(fy, inc),
      claimFormFiledAndVerified: r.claimFormFiledAndVerified,
      panPresentAndValid: input.panPresentAndValid,
      employeePanMatchesForm: r.employeePanMatchesForm,
    });
    arrearsApplied = rel.reliefAppliedInTdsPaise;
    if (rel.gateBlockedReason) warnings.push(rel.gateBlockedReason);
    taxAfterCredits = taxAfterCredits > arrearsApplied ? taxAfterCredits - arrearsApplied : 0n;
  }

  // ── 4. Spread remaining balance over remaining months (s.392(1) average-rate withholding); never negative ──
  // `otherCredits` was ALREADY subtracted from annual tax payable in taxAfterCredits
  // above — adding it to alreadyDeducted here subtracted the credit a second time
  // (caught in cross-review after both sandbox V2 and its mirrored Python oracle
  // shared the same slip). Subtract credits ONCE (s.392(4)(b)).
  const alreadyDeducted = input.ytdTdsDeductedPaise + input.previousEmployerTdsPaise;
  const balanceToDeduct = taxAfterCredits > alreadyDeducted ? taxAfterCredits - alreadyDeducted : 0n;
  const tdsPaise = roundHalfUpDiv(balanceToDeduct, BigInt(remaining) * 100n) * 100n; // nearest ₹1 half-up on exact quotient

  return {
    tdsPaise,
    monthsRemainingIncludingCurrent: remaining,
    projectedSalaryAfterExemptionsPaise: salaryAfterExemptions,
    standardDeductionAppliedPaise: stdDed,
    hpLossAllowedForSetOffPaise: hpAllowed,
    ptDeductionPaise: ptDed,
    employerNpsAllowedPaise: npsAllowed,
    chapterViiiAllowedExcluding134Paise: chapterExcluding134,
    s134AllowedPaise: s134Allowed,
    finalTaxableIncomePaise: finalTaxableIncome,
    annualTax: annual,
    nonPanTwentyPercentFloorPaise: nonPanFloor,
    arrearsReliefAppliedPaise: arrearsApplied,
    annualTaxPayableAfterCreditsAndReliefPaise: taxAfterCredits,
    chapterViiiBreakdown: chapterFinal,
    warnings,
    traceInputs: {
      financialYear,
      monthsElapsedBefore: String(input.monthsElapsedBefore),
      remainingMonthsIncludingCurrent: String(remaining),
      ageOn31MarOfTaxYear: String(ageOn31Mar),
      isSeniorCitizenS2_100: String(isSeniorS2_100),
      ytdTaxableAfterExemptionsPaise: input.ytdTaxableAfterExemptionsPaise.toString(),
      currentAllowanceExemptionPaise: currentAllowanceExemption.toString(),
      currentLtaExemptionPaise: currentLta.toString(),
      currentPerquisitesPaise: input.currentMonthNetPerquisitesPaise.toString(),
      futureGrossMonthlySalaryPaise: futureGrossMonthly.toString(),
      salaryAfterExemptionsProjectedPaise: salaryAfterExemptions.toString(),
      standardDeductionPaise: stdDed.toString(),
      ptDeductionPaise: ptDed.toString(),
      employerNpsAllowedPaise: npsAllowed.toString(),
      chapterViiiExcluding134Paise: chapterExcluding134.toString(),
      hpLossAllowedPaise: hpAllowed.toString(),
      otherHeadIncomePaise: otherHead.toString(),
      s134AllowedPaise: s134Allowed.toString(),
      finalTaxableIncomePaise: finalTaxableIncome.toString(),
      annualTaxBeforeCreditsReliefPaise: annual.totalTaxPaise.toString(),
      nonPanFloorPaise: nonPanFloor.toString(),
      otherCreditsPaise: otherCredits.toString(),
      arrearsReliefAppliedPaise: arrearsApplied.toString(),
      ytdTdsPaise: input.ytdTdsDeductedPaise.toString(),
      previousEmployerTdsPaise: input.previousEmployerTdsPaise.toString(),
      tdsPaise: tdsPaise.toString(),
    },
  };
}
