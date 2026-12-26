/**
 * Clean-room statutory gratuity (CoSS ss.53–54, Rule 33 SS(Central) Rules 2026) and
 * ITA 2025 s.19(1) retirement / leave-encashment salary deductions (both regimes — NOT ExemptionKind).
 *
 * Conventions (explicit, documented, never float years):
 *  - joinDate and exitDateInclusive are YYYY-MM-DD; service interval is [joinDate, addDays(exitDateInclusive, 1)).
 *  - Completed year boundaries are exact anniversaries (clamped day for 29 Feb joins — leapAnniversaryPolicy explicit).
 *  - s.53(2) "part thereof in excess of six months" => strictly AFTER six-month calendar anniversary:
 *    service reaching exactly 6 months on 15 Jul earns NO extra year; service through 15 Jul (ending exclusive 16 Jul) DOES.
 *  - s.54 continuous service: 240/190 worked days in 12 calendar months or 120/95 in 6 calendar months
 *    (with Explanation inclusions) when uninterrupted clause (A) is broken by a formal break-in-service order;
 *    otherwise calendar service is continuous under clause (A).
 */
import { roundHalfUpDiv } from './rational.js';
import { addDaysIso, addMonthsClampedIso, toDayNum } from './civil.js';

export type TerminationReasonV2 =
  | 'SUPERANNUATION'
  | 'RETIREMENT_OR_RESIGNATION'
  | 'DEATH'
  | 'DISABLEMENT'
  | 'FTE_CONTRACT_EXPIRY'
  | 'OTHER_NOTIFIED';

export type ForfeitureInputV2 =
  | { kind: 'NONE' }
  | { kind: 'DAMAGE_LOSS_S53_6A'; damageOrLossPaise: bigint; terminationOrderReference: string }
  | { kind: 'RIOTOUS_OR_VIOLENT_S53_6B_I'; forfeitedPaise: bigint; terminationOrderReference: string }
  | { kind: 'MORAL_TURPITUDE_OFFENCE_S53_6B_II'; forfeitedPaise: bigint; terminationOrderReference: string };

export interface GratuityServiceBreakOrder {
  fromDateInclusive: string; // dates of break in service under standing orders (s.54(A) — NOT mere absence without break order)
  toDateInclusive: string;
}

export interface GratuityEntitlementInputV2 {
  joinDate: string;
  exitDateInclusive: string;
  terminationReason: TerminationReasonV2;
  isWorkingJournalist?: boolean; // s.53(1) proviso 1: 3 years instead of 5
  wageMode: 'MONTHLY_RATED' | 'SEASONAL' | 'PIECE_RATE_DAILY_SUPPLIED';
  wagesLastDrawnMonthlyPaise?: bigint; // s.2(88) wages last drawn (s.53(2) Explanation 3 divisor 26)
  pieceRateDailyWagesAvg3MonthsPaise?: bigint; // caller computes 3-month avg daily excluding OT per s.53(2) proviso 1
  seasonsCompleted?: number;                 // s.53(2) proviso 2: 7 days per season
  wagePeriodsForDisablementReducedWages?: ReadonlyArray<{ from: string; toExclusive: string; monthlyWagesPaise: bigint }>; // s.53(4)
  statutoryMaxPaise: bigint;                 // s.53(3) notified maximum (currently ₹20,00,000 per S.O. 1420(E) savings)
  numeratorDaysPerYear: number;              // 15 (s.53(2)), seasonal 7 handled via wageMode
  daysDivisorMonthly: number;                // 26 (s.53(2) Explanation 3)
  regularEligibilityYears: number;           // 5 (3 for working journalist via isWorkingJournalist)
  /** FTE parameters — explicit SME-signed pack data because MoLE FAQ 127 question (2025) & answer (2026) differ by year */
  fteRulesEffectiveForExitFromIso: string;   // pack field: '2025-11-21' per Code commencement vs '2026-11-21' literal FAQ 127 text — SME chooses & signs
  fteRoundingMode: 'RULE_33_ADDITIONAL_YEAR' | 'PRO_RATA_EXACT_FRACTION'; // Rule 33(1)(a) second proviso vs s.53(2) third proviso — SME chooses
  /** s.54(B) continuous-service deemed-day test when break-in-service orders exist */
  breakOrders?: readonly GratuityServiceBreakOrder[];
  hasAnyFormalBreakInService?: boolean;      // true when breakOrders non-empty
  workedDaysLast12Months?: number;           // s.54(B)(a) actual worked days including Explanation (i)-(iv) — caller sums from attendance
  workedDaysLast6Months?: number;            // s.54(B)(b)
  workedDaysInSeasonOperatingDaysRatioPpm?: number; // s.54(C) 75% seasonal test if needed
  establishmentWorksSixOrMoreDaysPerWeek?: boolean; // default true; false -> 190/95 thresholds
  belowGroundMineEmployee?: boolean;         // true -> 190/95 thresholds
  forfeiture?: ForfeitureInputV2;
  /** Pack data leap-day anniversary rule for 29 Feb join */
  leapDayAnniversary?: 'FEB_28' | 'MAR_01';
}

export interface GratuityEntitlementResultV2 {
  eligible: boolean;
  ineligibilityReason: string | null;
  warnings: string[];
  serviceEndExclusiveIso: string;
  completedCalendarYears: number;
  remainderDaysAfterCompletedYears: number;
  strictOverSixMonthsRemainder: boolean;
  sixMonthContinuousServiceSatisfied: boolean;
  creditedYearsForFormula: number; // integer years used in 15/26 × creditedYears when applicable
  unroundedFormulaAmountPaise: bigint; // before cap & forfeiture, half-up paise rounded
  amountAfterStatutoryCapPaise: bigint;
  statutoryMaxAppliedPaise: bigint; // reduction due to s.53(3) cap
  forfeitedPaise: bigint;
  netGratuityPayablePaise: bigint;  // final payout line amount
  payableToNomineeOrHeirs: boolean; // s.53(1) third proviso on death
  traceInputs: Record<string, string>;
  notes: string[];
}

function anniversaryOnOrBefore(joinDate: string, kYears: number, leapRule: 'FEB_28' | 'MAR_01'): string {
  let a = addMonthsClampedIso(joinDate, kYears * 12);
  if (leapRule === 'MAR_01' && joinDate.slice(5, 10) === '02-29' && a.slice(5, 10) === '02-28') {
    a = `${a.slice(0, 5)}03-01`;
  }
  return a;
}

export function computeGratuityEntitlementV2(input: GratuityEntitlementInputV2): GratuityEntitlementResultV2 {
  const leapRule = input.leapDayAnniversary ?? 'FEB_28';
  const endExclusive = addDaysIso(input.exitDateInclusive, 1); // exclusive end of service
  const join = input.joinDate;
  if (toDayNum(endExclusive) < toDayNum(join)) throw new Error(`exitDate ${input.exitDateInclusive} before joinDate ${join}`);

  // Count completed full years via binary search on anniversaries (pure integer comparison)
  const totalDays = toDayNum(endExclusive) - toDayNum(join);
  const approxYears = Math.floor(totalDays / 365);
  let completedYears = Math.max(0, approxYears - 2);
  while (toDayNum(anniversaryOnOrBefore(join, completedYears + 1, leapRule)) <= toDayNum(endExclusive)) {
    completedYears += 1;
  }

  const lastAnniv = anniversaryOnOrBefore(join, completedYears, leapRule);
  const remainderDays = toDayNum(endExclusive) - toDayNum(lastAnniv);
  const sixMonthDate = addMonthsClampedIso(lastAnniv, 6);
  const strictOverSixMonths = toDayNum(endExclusive) > toDayNum(sixMonthDate); // strictly > 6 calendar months (s.53(2) "in excess of six months")

  // s.54 continuous service check for the final 6-month / 1-year window when formal break orders exist
  const lowDayThreshold = input.belowGroundMineEmployee || input.establishmentWorksSixOrMoreDaysPerWeek === false;
  const sixMonthDayThreshold = lowDayThreshold ? 95 : 120;
  const sixMonthContinuous = input.hasAnyFormalBreakInService
    ? (input.workedDaysLast6Months !== undefined && input.workedDaysLast6Months >= sixMonthDayThreshold)
    : true; // s.54(A) uninterrupted calendar service (includes ordinary leave, sickness, lay-off unless formal break order passed)

  const fteAfterTransitionDate = input.exitDateInclusive >= input.fteRulesEffectiveForExitFromIso;
  const regularMinYears = input.isWorkingJournalist ? 3 : input.regularEligibilityYears;
  const fiveYearWaiver = input.terminationReason === 'DEATH' || input.terminationReason === 'DISABLEMENT' || input.terminationReason === 'OTHER_NOTIFIED';

  let eligible = false;
  let ineligibilityReason: string | null = null;
  const warnings: string[] = [];
  if (input.terminationReason === 'FTE_CONTRACT_EXPIRY') {
    if (!fteAfterTransitionDate) {
      ineligibilityReason = `FTE exit ${input.exitDateInclusive} precedes pack fteRulesEffectiveForExitFromIso ${input.fteRulesEffectiveForExitFromIso} — old PG Act 5-year rule applies (route via non-FTE termination reason if eligible)`;
    } else if (completedYears < 1) {
      ineligibilityReason = `FTE Rule 33(1)(a) requires at least 1 year service under contract; completed ${completedYears} year(s) and ${remainderDays} days (11-month contracts not eligible — MoLE FAQ 76)`;
    } else {
      eligible = true;
    }
  } else if (fiveYearWaiver) {
    eligible = true; // s.53(1) second proviso — death/disablement waive 5 years entirely
  } else if (completedYears >= regularMinYears) {
    eligible = true;
  } else {
    ineligibilityReason = `Completed continuous service ${completedYears} year(s) below minimum ${regularMinYears} years`;
    if (completedYears === regularMinYears - 1 && strictOverSixMonths) {
      warnings.push('GRATUITY_4Y6M_THRESHOLD_LEGAL_CHECK: service between 4y6m and 5y — s.54(B) continuous-service worked-day deeming / judicial interpretation on 5-year condition must be reviewed by SME before confirming ineligibility');
    }
  }

  // FTE pro-rata / Rule 33 credited years
  let creditedYears = 0;
  let proRataFractionNum = 0n, proRataFractionDen = 1n;
  const notes: string[] = [];
  if (eligible) {
    if (input.terminationReason === 'FTE_CONTRACT_EXPIRY') {
      if (input.fteRoundingMode === 'RULE_33_ADDITIONAL_YEAR') {
        creditedYears = completedYears + (strictOverSixMonths ? 1 : 0); // Rule 33(1)(a) proviso 2: subsequent period >6m rounded to 1 additional year
        notes.push('FTE credited years via Rule 33(1)(a): completed years + 1 if subsequent period strictly >6 months');
      } else {
        // Pro-rata exact fraction on annual basis: completed years + remainderDays / 365 (365-day year basis documented; SME alternative 365.25)
        proRataFractionNum = BigInt(remainderDays);
        proRataFractionDen = 365n;
        creditedYears = completedYears;
        notes.push('FTE pro-rata exact days mode (SME option under s.53(2) third proviso): remainder days / 365');
      }
    } else {
      creditedYears = completedYears + (strictOverSixMonths && sixMonthContinuous ? 1 : 0);
      notes.push('Regular credited years = completed years + 1 when remainder strictly > 6 calendar months (s.53(2))');
      // SME note for s.54(B) worked-days 120-day deeming in 6-month window when break-in-service orders exist:
      if (input.hasAnyFormalBreakInService && !sixMonthContinuous && strictOverSixMonths) {
        notes.push('CAUTION: formal break-in-service exists and s.54(B)(b) worked-day 6-month test failed — check legal position before paying');
      }
    }
  }

  // Amount before cap: s.53(2) Explanation 3 monthly = (monthlyWage / 26) * 15 — exact then round half-up paise once
  let formulaUnrounded = 0n;
  if (eligible) {
    if (input.wageMode === 'MONTHLY_RATED') {
      const w = input.wagesLastDrawnMonthlyPaise ?? 0n;
      if (w <= 0n) throw new Error('MONTHLY_RATED gratuity requires positive wagesLastDrawnMonthlyPaise');
      if (proRataFractionDen > 1n) {
        // exact fraction = w * numDays * (completedYears*365 + remainderDays) / (26 * 365)
        const totalYearDays = BigInt(completedYears) * proRataFractionDen + proRataFractionNum;
        formulaUnrounded = roundHalfUpDiv(w * BigInt(input.numeratorDaysPerYear) * totalYearDays, BigInt(input.daysDivisorMonthly) * proRataFractionDen);
      } else {
        formulaUnrounded = roundHalfUpDiv(w * BigInt(input.numeratorDaysPerYear) * BigInt(creditedYears), BigInt(input.daysDivisorMonthly));
      }
    } else if (input.wageMode === 'SEASONAL') {
      const w = input.wagesLastDrawnMonthlyPaise ?? 0n;
      const seasons = BigInt(input.seasonsCompleted ?? 0);
      formulaUnrounded = roundHalfUpDiv(w * 7n * seasons, BigInt(input.daysDivisorMonthly));
      notes.push('Seasonal establishment formula: 7 days wages per season (s.53(2) second proviso) — verify monthly/26 base for seasonal worker with SME');
    } else {
      const daily = input.pieceRateDailyWagesAvg3MonthsPaise ?? 0n;
      if (daily <= 0n) throw new Error('PIECE_RATE_DAILY_SUPPLIED requires positive pieceRateDailyWagesAvg3MonthsPaise');
      formulaUnrounded = roundHalfUpDiv(daily * BigInt(input.numeratorDaysPerYear) * BigInt(creditedYears), 1n);
      notes.push('Piece-rate daily wage = 3-month average wages excluding OT supplied by caller (s.53(2) first proviso)');
    }
  }

  const capped = formulaUnrounded > input.statutoryMaxPaise ? input.statutoryMaxPaise : formulaUnrounded;
  const capReduction = formulaUnrounded - capped;

  // s.53(6) forfeiture — only with recorded termination order reference; damage/loss capped at net gratuity after loss extent
  let forfeited = 0n;
  const f = input.forfeiture;
  if (f && f.kind !== 'NONE' && eligible && capped > 0n) {
    if (f.terminationOrderReference.trim().length === 0) {
      throw new Error('GRATUITY_FORFEITURE_ORDER_REFERENCE_REQUIRED: s.53(6) forfeiture requires recorded termination order reference');
    }
    if (f.kind === 'DAMAGE_LOSS_S53_6A') {
      // s.53(6)(a): forfeited to the extent of damage or loss caused (damage amount reduces gratuity rupee-for-rupee up to amount)
      forfeited = f.damageOrLossPaise < capped ? f.damageOrLossPaise : capped;
      if (f.damageOrLossPaise < 0n) throw new Error('damageOrLossPaise must be non-negative');
    } else {
      forfeited = f.forfeitedPaise < capped ? f.forfeitedPaise : capped;
      if (f.forfeitedPaise < 0n) throw new Error('forfeitedPaise must be non-negative');
    }
  }

  return {
    eligible,
    ineligibilityReason,
    warnings,
    serviceEndExclusiveIso: endExclusive,
    completedCalendarYears: completedYears,
    remainderDaysAfterCompletedYears: remainderDays,
    strictOverSixMonthsRemainder: strictOverSixMonths,
    sixMonthContinuousServiceSatisfied: sixMonthContinuous,
    creditedYearsForFormula: creditedYears,
    unroundedFormulaAmountPaise: formulaUnrounded,
    amountAfterStatutoryCapPaise: capped,
    statutoryMaxAppliedPaise: capReduction,
    forfeitedPaise: forfeited,
    netGratuityPayablePaise: capped - forfeited,
    payableToNomineeOrHeirs: input.terminationReason === 'DEATH',
    traceInputs: {
      joinDate: input.joinDate,
      exitDateInclusive: input.exitDateInclusive,
      serviceEndExclusive: endExclusive,
      terminationReason: input.terminationReason,
      lastAnniversary: lastAnniv,
      sixMonthAnniversary: sixMonthDate,
      completedCalendarYears: String(completedYears),
      remainderDays: String(remainderDays),
      strictOverSixMonthsRemainder: String(strictOverSixMonths),
      creditedYearsForFormula: String(creditedYears),
      statutoryMaxPaise: input.statutoryMaxPaise.toString(),
    },
    notes,
  };
}

// ───────────────── ITA 2025 s.19(1) retirement & leave-encashment salary deductions (BOTH regimes) ─────────────────

/** s.19(2)(b) salary: basic pay + DA if provided under terms, EXCLUDES all other allowances (incl. retaining) and perquisites. */
export function computeSalaryForS19_2bPaise(items: ReadonlyArray<{ character: string; amountPaise: bigint; daProvidedUnderTerms?: boolean }>): bigint {
  let s = 0n;
  for (const it of items) {
    if (it.character === 'BASIC') s += it.amountPaise;
    else if (it.character === 'DEARNESS_ALLOWANCE' && it.daProvidedUnderTerms !== false) s += it.amountPaise;
  }
  return s;
}

/**
 * s.19(1) Table Sl. 5 — Gratuity under Payment of Gratuity Act 1972 / statutory gratuity formula:
 *   min(actual received, notified limit, statutory formula amount)
 * Plus lifetime cap protection option (`applyLifetimeCap`: notifiedLimit − prior allowed exemptions).
 * SME confirms CoSS s.53 replacement mapping for Sl. 5 vs Sl. 6 (see report open-items matrix).
 */
export function computeGratuityTaxDeductionSl5Paise(args: {
  actualGratuityReceivedPaise: bigint;
  statutoryGratuityFormulaAmountPaise: bigint; // amount computed under statutory 15/26 × credited years (unrounded formula liability)
  notifiedLimitPaise: bigint;                  // ₹20,00,000 (pack parameter)
  priorExemptionAllowedInEarlierYearsPaise?: bigint; // lifetime B for s.19(2)(a)-style cap if applyLifetimeCap=true
  applyLifetimeCap?: boolean;                  // default false (s.19(2)(a) literal applies to Sl. 6; PG Act s.4(3) proviso caps total)
}): { deductionPaise: bigint; taxableGratuityPaise: bigint; capApplied: 'ACTUAL' | 'NOTIFIED_LIMIT' | 'STATUTORY_FORMULA' | 'LIFETIME_REMAINING' } {
  const actual = args.actualGratuityReceivedPaise > 0n ? args.actualGratuityReceivedPaise : 0n;
  const lim = args.notifiedLimitPaise;
  let allowed = actual < lim ? actual : lim;
  let which: 'ACTUAL' | 'NOTIFIED_LIMIT' | 'STATUTORY_FORMULA' | 'LIFETIME_REMAINING' = actual <= lim ? 'ACTUAL' : 'NOTIFIED_LIMIT';
  if (args.statutoryGratuityFormulaAmountPaise < allowed) {
    allowed = args.statutoryGratuityFormulaAmountPaise;
    which = 'STATUTORY_FORMULA';
  }
  if (args.applyLifetimeCap) {
    const prior = args.priorExemptionAllowedInEarlierYearsPaise !== undefined && args.priorExemptionAllowedInEarlierYearsPaise > 0n ? args.priorExemptionAllowedInEarlierYearsPaise : 0n;
    const remainingLifetime = lim > prior ? lim - prior : 0n;
    if (remainingLifetime < allowed) { allowed = remainingLifetime; which = 'LIFETIME_REMAINING'; }
  }
  return { deductionPaise: allowed, taxableGratuityPaise: actual - allowed, capApplied: which };
}

/**
 * s.19(1) Table Sl. 6 — Other gratuity: min(actual, notified limit A_remaining, 1/2 × avg10MonthSalary × completedYears),
 * with exact s.19(2)(a) lifetime cap A − B.
 */
export function computeGratuityTaxDeductionSl6Paise(args: {
  actualGratuityReceivedPaise: bigint;
  avgTenMonthSalaryS19_2bPaise: bigint; // average monthly salary for 10 months immediately preceding month of event (s.19(2)(b) salary)
  completedYearsOfService: number;     // integer completed years (Rule formula says "number of such completed years")
  notifiedLimitPaise: bigint;          // A = ₹20,00,000 pack parameter
  priorGratuityExemptionAllowedEarlierPaise: bigint; // B (s.19(2)(a)) — explicit caller input (0 only after confirmed no prior exemption)
}): { deductionPaise: bigint; taxableGratuityPaise: bigint; formulaHalfMonth: bigint } {
  const actual = args.actualGratuityReceivedPaise > 0n ? args.actualGratuityReceivedPaise : 0n;
  const priorB = args.priorGratuityExemptionAllowedEarlierPaise > 0n ? args.priorGratuityExemptionAllowedEarlierPaise : 0n;
  const lifetimeRemaining = args.notifiedLimitPaise > priorB ? args.notifiedLimitPaise - priorB : 0n; // A − B exact
  const halfMonth = roundHalfUpDiv(args.avgTenMonthSalaryS19_2bPaise * BigInt(Math.max(0, args.completedYearsOfService)), 2n);
  let d = actual < lifetimeRemaining ? actual : lifetimeRemaining;
  if (halfMonth < d) d = halfMonth;
  return { deductionPaise: d, taxableGratuityPaise: actual - d, formulaHalfMonth: halfMonth };
}

/**
 * s.19(1) Table Sl. 14 — Non-govt leave encashment min-of-4 with s.19(2)(f) lifetime A − B and Rule/ITD 30-day cap:
 *   (a) cash equivalent of earned leave at credit (unutilized earned leave days capped at 30 days per year of actual service,
 *       valued at avgMonthlySalary/30 per day per ITD formula b) unutilized months × avg monthly salary),
 *   (b) 10 × avgMonthlySalary (= 10 months' average salary total),
 *   (c) notified limit remaining = A − B (notified limit ₹25,00,000 pack parameter per ITD Retirement Benefits page),
 *   (d) actual payment received.
 * Salary for B = s.19(2)(b) basic + DA (if provided) excluding all other allowances & perquisites (NO retaining allowance).
 */
export function computeLeaveEncashmentTaxDeductionSl14Paise(args: {
  actualLeaveEncashmentReceivedPaise: bigint;
  avgMonthlySalaryLast10MonthsS19_2bPaise: bigint; // B in s.19(1) Sl.14(b): B = avg monthly salary for 10 months immediately preceding retirement
  unutilizedEarnedLeaveDays: number;               // unutilized earned leave balance (integer or half-day? accept number of days, non-negative)
  completedYearsOfActualService: number;           // for 30-days-per-year entitlement ceiling
  notifiedLimitPaise: bigint;                      // A = ₹25,00,000 pack parameter (ITD notified limit)
  priorLeaveEncashmentExemptionAllowedEarlierPaise: bigint; // B in s.19(2)(f) (earlier tax years allowed exemption)
}): { deductionPaise: bigint; taxableLeaveEncashmentPaise: bigint; cappedEarnedLeaveDays: number; parts: { cashEquivalentPaise: bigint; tenMonthsSalaryPaise: bigint; notifiedLimitRemainingPaise: bigint; actualReceivedPaise: bigint } } {
  const actual = args.actualLeaveEncashmentReceivedPaise > 0n ? args.actualLeaveEncashmentReceivedPaise : 0n;
  const priorB = args.priorLeaveEncashmentExemptionAllowedEarlierPaise > 0n ? args.priorLeaveEncashmentExemptionAllowedEarlierPaise : 0n;
  const lifetimeRemaining = args.notifiedLimitPaise > priorB ? args.notifiedLimitPaise - priorB : 0n; // A − B

  // Entitlement of earned leave cannot exceed 30 days for every year of actual service (s.19(1) Sl.14(a) parenthetical)
  const maxEntitlementDays = 30 * Math.max(0, args.completedYearsOfActualService);
  const cappedDaysFloat = Math.min(Math.max(0, args.unutilizedEarnedLeaveDays), maxEntitlementDays);
  // Cash equivalent = (cappedDays / 30) months of leave salary = cappedDays × avgMonthlySalary / 30 (days represented as integer or half-day)
  // Use exact rational for half-day leave balances: daysPaise exact via 2*days integer units:
  const daysHalfUnits = BigInt(Math.round(cappedDaysFloat * 2));
  const cashEquiv = roundHalfUpDiv(daysHalfUnits * args.avgMonthlySalaryLast10MonthsS19_2bPaise, 60n); // (days/30) × salary = halfUnits × salary / 60

  const tenMonths = args.avgMonthlySalaryLast10MonthsS19_2bPaise * 10n; // amount "A" = 10 × B per s.19(1) Sl.14(b) verbatim
  let d = cashEquiv;
  if (tenMonths < d) d = tenMonths;
  if (lifetimeRemaining < d) d = lifetimeRemaining;
  if (actual < d) d = actual;

  return {
    deductionPaise: d,
    taxableLeaveEncashmentPaise: actual - d,
    cappedEarnedLeaveDays: Number(daysHalfUnits) / 2,
    parts: { cashEquivalentPaise: cashEquiv, tenMonthsSalaryPaise: tenMonths, notifiedLimitRemainingPaise: lifetimeRemaining, actualReceivedPaise: actual },
  };
}

/** s.19(1) Table Sl. 12 VRS deduction: min(compensation received, ₹5,00,000) subject to s.19(2)(e) conditions & no s.157 double relief. */
export function computeVrsDeductionSl12Paise(args: {
  compensationReceivedPaise: bigint;
  schemeGuidelinesConditionsMet: boolean;   // s.19(2)(e)(i)
  alreadyAllowedInEarlierTaxYear: boolean;  // s.19(2)(e)(ii)
  relief157AlreadyAllowedOnThisAmountPaise: bigint; // s.19(2)(e)(iii): amount on which s.157 relief allowed cannot also get s.19 Sl. 12 deduction
}): { deductionPaise: bigint; taxableCompensationBefore157ReliefPaise: bigint } {
  if (!args.schemeGuidelinesConditionsMet || args.alreadyAllowedInEarlierTaxYear) {
    return { deductionPaise: 0n, taxableCompensationBefore157ReliefPaise: args.compensationReceivedPaise };
  }
  const c = args.compensationReceivedPaise > 0n ? args.compensationReceivedPaise : 0n;
  const alreadyRelieved = args.relief157AlreadyAllowedOnThisAmountPaise > 0n ? args.relief157AlreadyAllowedOnThisAmountPaise : 0n;
  const eligiblePool = c > alreadyRelieved ? c - alreadyRelieved : 0n;
  const cap = 5_000_000n; // ₹5,00,000
  const d = eligiblePool < cap ? eligiblePool : cap;
  return { deductionPaise: d, taxableCompensationBefore157ReliefPaise: c - d };
}

export { toDayNum };
