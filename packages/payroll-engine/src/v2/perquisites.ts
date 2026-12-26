/**
 * Clean-room Rule 15 (Income-tax Rules 2026) perquisite valuation + Rule 278 LTA valuation.
 * All money bigint paise, rates ppm (denominator 1e6), no floats.
 *
 * Primary: Income-tax Rules 2026 (G.S.R. 198(E), 20.03.2026) Rule 15 (2)–(8), Rule 278,
 * Rule 15(8)(k) salary definition, and 1962 Rule 3 rates for FY 2025-26 comparatives where
 * EY's 3 April 2026 alert documents exact pre-2026 figures.
 */
import { roundHalfUpDiv } from './rational.js';
import { toDayNum, daysBetweenInclusive } from './civil.js';

// ── Salary under Rule 15(8)(k) (for accommodation/car perquisite % of salary) ──
// (k) includes pay, allowances, bonus/commission or any monetary payment, EXCLUDES:
//   (i) DA unless it enters superannuation/retirement computation (caller supplies daIncludedInRetirement)
//  (ii) employer PF contribution, (iii) tax-exempt allowances, (iv) s.17(1) perquisite values,
//   (v) amounts excluded u/s 17(2), (vi) lump-sum termination/retirement payments.
export function computeRule15SalaryForPerquisitesPaise(items: ReadonlyArray<{
  kind: 'BASIC_OR_PAY' | 'DA' | 'ALLOWANCE_OR_COMMISSION' | 'BONUS' | 'EMPLOYER_PF' | 'EXEMPT_ALLOWANCE' | 'PERQUISITE' | 'LUMP_SUM_TERMINATION';
  amountPaise: bigint;
  daEntersRetirementBenefits?: boolean;
}>): bigint {
  let total = 0n;
  for (const it of items) {
    switch (it.kind) {
      case 'BASIC_OR_PAY':
      case 'ALLOWANCE_OR_COMMISSION':
      case 'BONUS':
        total += it.amountPaise;
        break;
      case 'DA':
        if (it.daEntersRetirementBenefits) total += it.amountPaise;
        break;
      default:
        break; // excluded per (k)(ii)-(vi)
    }
  }
  return total;
}

// ── Rule 15 Table IV Sl. 3: Food / meal benefit ──
export interface FoodPerquisiteInput {
  mode: 'OFFICE_WORKING_HOURS_MEAL' | 'PAID_VOUCHER_EATING_JOINT' | 'CASH_MEAL_ALLOWANCE' | 'TEA_OR_SNACKS_WORKING_HOURS' | 'REMOTE_OR_OFFSHORE_WORKING_HOURS_MEAL' | 'OTHER_FOOD';
  costToEmployerPaise: bigint;      // expenditure incurred by employer
  recoveredFromEmployeePaise: bigint;
  qualifyingMealsCount: number;     // integer number of qualifying meals (0 when not applicable)
  packPerMealLimitPaise: bigint;    // ₹200 (TY 2026-27 Rule 15) or ₹50 (FY 2025-26 Rule 3(7)(iii))
  regime: 'NEW' | 'OLD';
  packYear: 'FY2025_26_1961' | 'TY2026_27_2025'; // FY2025-26 Rule 3(7)(iii) blocks paid vouchers for 115BAC/new regime!
}

export function computeFoodPerquisitePaise(input: FoodPerquisiteInput): { netTaxablePerquisitePaise: bigint; excludedFromPerquisitePaise: bigint; basisNote: string } {
  const netCostBeforeExclusion = input.costToEmployerPaise > input.recoveredFromEmployeePaise
    ? input.costToEmployerPaise - input.recoveredFromEmployeePaise : 0n;
  const excludedByRecovery = input.costToEmployerPaise > netCostBeforeExclusion ? input.recoveredFromEmployeePaise : input.costToEmployerPaise;

  if (input.mode === 'CASH_MEAL_ALLOWANCE' || input.mode === 'OTHER_FOOD') {
    return { netTaxablePerquisitePaise: netCostBeforeExclusion, excludedFromPerquisitePaise: excludedByRecovery, basisNote: 'Cash/non-qualifying food benefit — full net cost taxable; Rule 15 meal relief does not apply to cash allowances' };
  }
  if (input.mode === 'TEA_OR_SNACKS_WORKING_HOURS' || input.mode === 'REMOTE_OR_OFFSHORE_WORKING_HOURS_MEAL') {
    return { netTaxablePerquisitePaise: 0n, excludedFromPerquisitePaise: input.costToEmployerPaise, basisNote: 'Rule 15(5)(a) Table IV Sl. 3(b)/(c) non-application condition met' };
  }
  // OFFICE_WORKING_HOURS_MEAL or PAID_VOUCHER_EATING_JOINT
  if (input.packYear === 'FY2025_26_1961' && input.mode === 'PAID_VOUCHER_EATING_JOINT' && input.regime === 'NEW') {
    return { netTaxablePerquisitePaise: netCostBeforeExclusion, excludedFromPerquisitePaise: excludedByRecovery, basisNote: 'FY 2025-26 Rule 3(7)(iii) second proviso bars voucher relief for s.115BAC new-regime assessees' };
  }
  const mealCapTotal = input.packPerMealLimitPaise * BigInt(Math.max(0, Math.trunc(input.qualifyingMealsCount)));
  // Statutory wording: "to the extent the value thereof ... does not exceed ₹200 per meal"
  // Per-meal exclusion bounded by cost allocated to qualifying meals = min(netCostBeforeExclusion, perMealLimit * qualifyingMeals)
  const exclusion = netCostBeforeExclusion < mealCapTotal ? netCostBeforeExclusion : mealCapTotal;
  return {
    netTaxablePerquisitePaise: netCostBeforeExclusion - exclusion,
    excludedFromPerquisitePaise: input.costToEmployerPaise - (netCostBeforeExclusion - exclusion),
    basisNote: `Rule 15(5)(a) Table IV Sl. 3(a): exempt up to ${input.packPerMealLimitPaise} paise/meal × ${input.qualifyingMealsCount} qualifying meals; both regimes allowed from TY 2026-27`,
  };
}

// ── Rule 15 Table IV Sl. 4: Gift threshold cliff & chronological YTD monthly true-up ──
export function computeGiftTaxableThisMonthPaise(args: {
  ytdGiftValueBeforePaise: bigint; // prior gifts in this tax year (eligible gift value basis — caller handles cash-in-kind rules)
  thisMonthGiftValuePaise: bigint;
  thresholdPaise: bigint;          // 15,00,000 paise for TY 2026-27 (<15k), 5,00,000 paise for FY 2025-26 (<5k)
  isCashOrCashConvertible?: boolean; // ITD guidance treats cash/cash-convertible gifts as fully taxable (SME verify under Rule 15 Sl. 4 wording)
}): { taxableGiftValuePaise: bigint; cumulativeGiftValuePaise: bigint; thresholdCrossedCumulativeTaxablePaise: boolean } {
  const before = args.ytdGiftValueBeforePaise < 0n ? 0n : args.ytdGiftValueBeforePaise;
  const g = args.thisMonthGiftValuePaise < 0n ? 0n : args.thisMonthGiftValuePaise;
  if (args.isCashOrCashConvertible) {
    return { taxableGiftValuePaise: g, cumulativeGiftValuePaise: before + g, thresholdCrossedCumulativeTaxablePaise: true };
  }
  const after = before + g;
  const exemptBefore = before < args.thresholdPaise ? before : 0n;
  const exemptAfter = after < args.thresholdPaise ? after : 0n; // STRICT '<' — at exactly threshold exemptAfter = 0
  const taxableNow = (after - exemptAfter) - (before - exemptBefore);
  return {
    taxableGiftValuePaise: taxableNow,
    cumulativeGiftValuePaise: after,
    thresholdCrossedCumulativeTaxablePaise: before < args.thresholdPaise && after >= args.thresholdPaise,
  };
}

// ── Rule 15 Table IV Sl. 1: Interest-free / concessional loan perquisite ──
export function computeLoanPerquisitePaise(args: {
  /** Month-end maximum outstanding balances for each month in tax year (Rule 15(8)(e): aggregate outstanding balance for each loan as on last day of month). */
  monthlyMaxOutstandingBalancesPaise: readonly bigint[];
  sbiAnnualRateForPurposePpm: bigint; // SBI rate as on 1st day of relevant tax year for same-purpose loans (Rule 15 Sl. 1 col C)
  interestActuallyPaidByEmployeePaise: bigint;
  aggregateLoanAmountPaise: bigint;   // aggregate amount of loans — D(a) threshold ₹2,00,000
  isSpecifiedDiseaseMedicalLoan: boolean; // Rule 18 diseases
  reimbursedByMedicalInsurancePaise: bigint; // D(b) carve-out
}): { netTaxablePerquisitePaise: bigint; grossInterestImputedPaise: bigint; exemptUnderThresholdOrMedical: boolean } {
  const isThresholdExempt = args.aggregateLoanAmountPaise <= 20_000_000n; // ₹2,00,000 = 20,000,000 paise ("not exceeding ₹2,00,000 in the aggregate" -> <=)
  const medicalExemptAmount = args.isSpecifiedDiseaseMedicalLoan
    ? (args.aggregateLoanAmountPaise > args.reimbursedByMedicalInsurancePaise ? args.aggregateLoanAmountPaise - args.reimbursedByMedicalInsurancePaise : 0n)
    : 0n;

  // Impute interest month-by-month on maximum outstanding monthly balance: balance × annualRate / 12, sum then subtract interest paid
  let imputedNumeratorOver12 = 0n;
  for (const bal of args.monthlyMaxOutstandingBalancesPaise) {
    if (bal > 0n) imputedNumeratorOver12 += bal * args.sbiAnnualRateForPurposePpm; // / (1e6 × 12)
  }
  const grossInterest = roundHalfUpDiv(imputedNumeratorOver12, 12_000_000n);
  const netBeforeExemptions = grossInterest > args.interestActuallyPaidByEmployeePaise ? grossInterest - args.interestActuallyPaidByEmployeePaise : 0n;

  if (isThresholdExempt) {
    return { netTaxablePerquisitePaise: 0n, grossInterestImputedPaise: grossInterest, exemptUnderThresholdOrMedical: true };
  }
  if (args.isSpecifiedDiseaseMedicalLoan) {
    // Exemption applies only to non-insurance-reimbursed portion; proportionate exemption on imputed benefit
    const exemptInterest = args.aggregateLoanAmountPaise > 0n
      ? roundHalfUpDiv(netBeforeExemptions * medicalExemptAmount, args.aggregateLoanAmountPaise)
      : 0n;
    return { netTaxablePerquisitePaise: netBeforeExemptions - exemptInterest, grossInterestImputedPaise: grossInterest, exemptUnderThresholdOrMedical: true };
  }
  return { netTaxablePerquisitePaise: netBeforeExemptions, grossInterestImputedPaise: grossInterest, exemptUnderThresholdOrMedical: false };
}

// ── Rule 15(2) Table I: Residential accommodation perquisite ──
export interface AccommodationInputV2 {
  provider: 'GOVT' | 'OTHER_EMPLOYER';
  ownedByEmployer: boolean;          // false + OTHER_EMPLOYER = taken on lease/rent by employer
  govtLicenseFeePaise: bigint;       // for GOVT owned/leased
  population2011: number;            // city population per 2011 census: >40L -> 10%, >15L..40L -> 7.5%, else 5%
  leaseRentPaidByEmployerPaise: bigint; // for leased accommodation (period amount)
  salaryForOccupiedPeriodPaise: bigint; // Rule 15(8)(k) salary for period of occupation
  salaryForFullTaxYearPaise: bigint;    // for hotel 24% of salary paid/payable for tax year for period provided (caller supplies period proportionate annual salary as needed)
  isHotel: boolean;
  isFurnished: boolean;
  furnitureCostPaise: bigint;        // owned furniture cost (10% p.a.)
  furnitureHireChargesPaise: bigint; // if hired from third party: actual hire charges payable for period
  occupiedDaysInYear: number;
  occupiedOnTransferAtNewPlaceDays: number; // for 15-day hotel transfer exemption & 90-day dual-accommodation rule (handled by caller passing eligible days)
  rentRecoveredFromEmployeePaise: bigint;
  /** CII indexation cap (d)/(g): firstTaxYearUnindexedValuePaise for max(2023-24, initial provision year) and CII ratios — optional */
  ciiCurrentTimes1000?: bigint;
  ciiInitialTimes1000?: bigint;
  unindexedFirstYearValuePaise?: bigint;
}

export function computeAccommodationPerquisitePaise(input: AccommodationInputV2): { netTaxablePerquisitePaise: bigint; unfurnishedBasePaise: bigint; furnitureAdditionPaise: bigint } {
  let unfurnished = 0n;
  if (input.provider === 'GOVT') {
    unfurnished = input.govtLicenseFeePaise;
  } else if (input.isHotel) {
    // Table I Sl. 4: actual hotel charges OR 24% of salary paid/payable for tax year for period during which accommodation provided, whichever lower
    const hotelActual = input.leaseRentPaidByEmployerPaise; // actual charges paid/payable to hotel for period
    const cap24 = roundHalfUpDiv(input.salaryForFullTaxYearPaise * 24n, 100n); // caller passes salary for period provided here when non-annual
    unfurnished = hotelActual < cap24 ? hotelActual : cap24;
  } else if (input.ownedByEmployer) {
    const ppm = input.population2011 > 40_00_000 ? 100_000n : input.population2011 > 15_00_000 ? 75_000n : 50_000n;
    unfurnished = roundHalfUpDiv(input.salaryForOccupiedPeriodPaise * ppm, 1_000_000n);
  } else {
    // Leased by employer: min(actual lease rent for period, 10% of salary for period)
    const tenPct = roundHalfUpDiv(input.salaryForOccupiedPeriodPaise * 10n, 100n);
    unfurnished = input.leaseRentPaidByEmployerPaise < tenPct ? input.leaseRentPaidByEmployerPaise : tenPct;
  }

  // CII cap (d): Table I amount (unfurnished base before recovery) shall not exceed first-year amount × CII_current / CII_initial
  if (input.ciiCurrentTimes1000 !== undefined && input.ciiInitialTimes1000 !== undefined && input.ciiInitialTimes1000 > 0n && input.unindexedFirstYearValuePaise !== undefined) {
    const ciiCap = roundHalfUpDiv(input.unindexedFirstYearValuePaise * input.ciiCurrentTimes1000, input.ciiInitialTimes1000);
    if (unfurnished > ciiCap) unfurnished = ciiCap;
  }

  // Furnished addition (e): 10% p.a. of furniture cost (pro-rated for occupancy days/365) or actual hire charges, minus charges paid by employee (caller supplies recovery combined below)
  let furniture = 0n;
  if (input.isFurnished) {
    if (input.furnitureHireChargesPaise > 0n) {
      furniture = input.furnitureHireChargesPaise;
    } else if (input.furnitureCostPaise > 0n) {
      furniture = roundHalfUpDiv(input.furnitureCostPaise * 10n * BigInt(Math.max(0, input.occupiedDaysInYear)), 100n * 365n);
    }
  }
  const totalGross = unfurnished + furniture;
  const net = totalGross > input.rentRecoveredFromEmployeePaise ? totalGross - input.rentRecoveredFromEmployeePaise : 0n;
  return { netTaxablePerquisitePaise: net, unfurnishedBasePaise: unfurnished, furnitureAdditionPaise: furniture };
}

/**
 * Rule 15(2)(c): employee transferred to new place while retaining old accommodation — for up to 90 days
 * value of LOWER of the two accommodations; after 90 days value of BOTH.
 * Pure helper returning taxable days-weighted sum of daily values over window days.
 */
export function computeDualAccommodationOnTransferPaise(args: {
  oldDailyValuePaise: bigint;
  newDailyValuePaise: bigint;
  daysAtBothWithinWindow: number; // days simultaneously occupying both during transfer window (0..90 for lower-value period)
  daysAfterWindowBothCharged: number;
}): bigint {
  const d90 = Math.min(90, Math.max(0, args.daysAtBothWithinWindow));
  const lowerDaily = args.oldDailyValuePaise < args.newDailyValuePaise ? args.oldDailyValuePaise : args.newDailyValuePaise;
  return lowerDaily * BigInt(d90) + (args.oldDailyValuePaise + args.newDailyValuePaise) * BigInt(Math.max(0, args.daysAfterWindowBothCharged));
}

// ── Rule 15(3) Table II: Motor car perquisite (pack-year rates from EY 2026 alert + Rule 15 text) ──
export interface CarPerquisiteRates {
  ccLe16OrEvExpEmployerPerMonthPaise: bigint;   // 2026: 5000; 1962: 1800
  ccGt16ExpEmployerPerMonthPaise: bigint;       // 2026: 7000; 1962: 2400
  ccLe16OrEvExpEmployeePerMonthPaise: bigint;   // 2026: 2000; 1962: 600
  ccGt16ExpEmployeePerMonthPaise: bigint;       // 2026: 3000; 1962: 900
  chauffeurPerMonthPaise: bigint;               // 2026: 3000; 1962: 900
  otherConveyanceMixedDeductionPerMonthPaise: bigint; // 2026 Table II Sl. 8: ₹3,000; 1962 Rule 3(2)(c): ₹900? pass explicit
}

export const CAR_RATES_2026_RULE15: CarPerquisiteRates = {
  ccLe16OrEvExpEmployerPerMonthPaise: 500_000n,
  ccGt16ExpEmployerPerMonthPaise: 700_000n,
  ccLe16OrEvExpEmployeePerMonthPaise: 200_000n,
  ccGt16ExpEmployeePerMonthPaise: 300_000n,
  chauffeurPerMonthPaise: 300_000n,
  otherConveyanceMixedDeductionPerMonthPaise: 300_000n,
};
export const CAR_RATES_1962_RULE3: CarPerquisiteRates = {
  ccLe16OrEvExpEmployerPerMonthPaise: 180_000n,
  ccGt16ExpEmployerPerMonthPaise: 240_000n,
  ccLe16OrEvExpEmployeePerMonthPaise: 60_000n,
  ccGt16ExpEmployeePerMonthPaise: 90_000n,
  chauffeurPerMonthPaise: 90_000n,
  otherConveyanceMixedDeductionPerMonthPaise: 90_000n,
};

export function computeMotorCarPerquisiteMonthlyPaise(args: {
  packRates: CarPerquisiteRates;
  ownership: 'EMPLOYER' | 'EMPLOYEE';
  isEv: boolean;
  engineCc: number;
  usage: 'OFFICIAL_ONLY_WITH_LOGS' | 'PRIVATE_ONLY_EMPLOYER_EXP' | 'MIXED';
  employerBearsRunningExpense: boolean;
  chauffeurProvided: boolean;
  monthsInPeriod: number; // whole months in period
  /** Monthly running expense (incl. chauffeur & 10% wear-and-tear for PRIVATE_ONLY_EMPLOYER_EXP when employer-owned). */
  monthlyRunningExpensePaise?: bigint;
  monthlyOfficialActualExpensePaise?: bigint; // verified official-use share from logbook (Rule 15(3)(c))
}): { netTaxablePerquisitePaise: bigint; note: string } {
  const m = BigInt(Math.max(0, args.monthsInPeriod));
  const smallOrEv = args.isEv || args.engineCc <= 1600;
  const r = args.packRates;
  if (args.usage === 'OFFICIAL_ONLY_WITH_LOGS') {
    return { netTaxablePerquisitePaise: 0n, note: 'Table II Sl. 1 & 5: nil perquisite value where official-duty logbooks and employer certificate maintained (Rule 15(3)(c))' };
  }
  const mixedEmployerSlab = smallOrEv ? r.ccLe16OrEvExpEmployerPerMonthPaise : r.ccGt16ExpEmployerPerMonthPaise;
  const mixedEmployeeSlab = smallOrEv ? r.ccLe16OrEvExpEmployeePerMonthPaise : r.ccGt16ExpEmployeePerMonthPaise;
  const chauff = args.chauffeurProvided ? r.chauffeurPerMonthPaise : 0n;

  if (args.ownership === 'EMPLOYEE') {
    if (!args.employerBearsRunningExpense) {
      return { netTaxablePerquisitePaise: 0n, note: 'Employee-owned vehicle with no running-cost reimbursement by employer — no perquisite' };
    }
    const actualTotal = (args.monthlyRunningExpensePaise ?? 0n) * m;
    // Note: Rule 15(3) Table II Sl. 6/8 cross-reference prints legacy 'Sl. No. (1)(c)(i)' — map to mixed-use employer-exp slab for SME verification.
    if (args.monthlyOfficialActualExpensePaise !== undefined) {
      // Rule 15(3)(c): with complete journey log + employer certificate, higher official-use deduction may be claimed:
      // value = actual expenses minus official share (capped >= 0) vs fixed slab deduction — choose statutory alternative giving log-backed accuracy
      const officialActual = args.monthlyOfficialActualExpensePaise * m;
      const byLogs = actualTotal > officialActual ? actualTotal - officialActual : 0n;
      const bySlab = actualTotal > (mixedEmployerSlab + chauff) * m ? actualTotal - (mixedEmployerSlab + chauff) * m : 0n;
      return { netTaxablePerquisitePaise: byLogs < bySlab ? byLogs : bySlab, note: 'Employee-owned mixed reimbursement: min(actual minus log-verified official share, actual minus fixed mixed slab) — SME confirm Rule 15(3)(c) slab cross-ref' };
    }
    const net = actualTotal > (mixedEmployerSlab + chauff) * m ? actualTotal - (mixedEmployerSlab + chauff) * m : 0n;
    return { netTaxablePerquisitePaise: net, note: 'Employee-owned mixed use: actual employer running expense minus fixed slab (and chauffeur) per month' };
  }

  // Employer-owned / hired car
  if (args.usage === 'PRIVATE_ONLY_EMPLOYER_EXP') {
    return { netTaxablePerquisitePaise: (args.monthlyRunningExpensePaise ?? 0n) * m, note: 'Table II Sl. 1(b): actual running + chauffeur + 10% wear-and-tear (caller supplies monthlyRunningExpensePaise inclusive of wear-and-tear & chauffeur) less recovery (pass net)' };
  }
  const base = args.employerBearsRunningExpense ? mixedEmployerSlab : mixedEmployeeSlab;
  return { netTaxablePerquisitePaise: (base + chauff) * m, note: 'Table II Sl. 3/4 mixed use fixed monthly value plus chauffeur component' };
}

// ── Rule 15 Table IV Sl. 7 & 8: movable asset use & transfer ──
export function computeMovableAssetUsePerquisitePaise(args: {
  assetKind: 'LAPTOP_COMPUTER' | 'TABLET' | 'MOBILE_PHONE' | 'OTHER_MOVABLE';
  assetCostPaise: bigint;
  monthlyRentPaidByEmployerPaise?: bigint; // for hired assets: rent/charge paid or payable
  ownedByEmployer: boolean;
  occupiedMonths: number;
  recoveredFromEmployeePaise: bigint;
  packYear: 'FY2025_26_1961' | 'TY2026_27_2025';
}): bigint {
  if (args.assetKind === 'LAPTOP_COMPUTER') return 0n; // excluded in both rules
  if (args.packYear === 'TY2026_27_2025' && (args.assetKind === 'TABLET' || args.assetKind === 'MOBILE_PHONE')) {
    return 0n; // Rule 15 Table IV Sl. 7 explicitly excludes laptops, computers, tablets and mobile phones
  }
  const gross = args.ownedByEmployer
    ? roundHalfUpDiv(args.assetCostPaise * 10n * BigInt(args.occupiedMonths), 100n * 12n)
    : (args.monthlyRentPaidByEmployerPaise ?? 0n) * BigInt(Math.max(0, args.occupiedMonths));
  return gross > args.recoveredFromEmployeePaise ? gross - args.recoveredFromEmployeePaise : 0n;
}

/** Rule 15 Table IV Sl. 8: transfer of movable asset — WDV wear-and-tear for electronics (50% RB) & cars (20% RB), SLM 10% others. */
export function computeMovableAssetTransferPerquisitePaise(args: {
  assetClass: 'COMPUTER_OR_ELECTRONIC' | 'MOTOR_CAR' | 'OTHER';
  actualCostToEmployerPaise: bigint;
  completedYearsUsedByEmployer: number; // each COMPLETED year during which asset put to use by employer
  saleConsiderationPaidByEmployeePaise: bigint;
}): { netTaxablePerquisitePaise: bigint; wdvAfterWearAndTearPaise: bigint } {
  if (args.completedYearsUsedByEmployer < 0) throw new Error('completedYearsUsedByEmployer must be >= 0');
  const cost = args.actualCostToEmployerPaise;
  const n = BigInt(args.completedYearsUsedByEmployer);
  let wdv: bigint;
  if (args.assetClass === 'COMPUTER_OR_ELECTRONIC' || args.assetClass === 'MOTOR_CAR') {
    const retentionPpm = args.assetClass === 'COMPUTER_OR_ELECTRONIC' ? 500_000n : 800_000n; // 50% or 20% wear-and-tear
    // cost * (retentionPpm / 1e6)^n rounded half-up to integer paise at end — exact power in bigint
    const numPow = retentionPpm ** n;
    const denPow = 1_000_000n ** n;
    wdv = roundHalfUpDiv(cost * numPow, denPow);
  } else {
    // 10% of original cost per completed year (straight line), floored at 0
    const wear = roundHalfUpDiv(cost * 10n * n, 100n);
    wdv = wear < cost ? cost - wear : 0n;
  }
  const net = wdv > args.saleConsiderationPaidByEmployeePaise ? wdv - args.saleConsiderationPaidByEmployeePaise : 0n;
  return { netTaxablePerquisitePaise: net, wdvAfterWearAndTearPaise: wdv };
}

// ── Rule 15(6) & (8)(l): ESOP fair market value ──
export interface EsopFmvInput {
  listing: 'LISTED_ONE_EXCHANGE' | 'LISTED_MULTIPLE_EXCHANGES' | 'UNLISTED';
  exerciseDateIso: string;
  /** For LISTED_ONE_EXCHANGE: open & close settlement prices on exchange on exercise date */
  openPricePaise?: bigint;
  closePricePaise?: bigint;
  /** For LISTED_MULTIPLE_EXCHANGES: per-exchange open/close/volume on exercise date */
  exchanges?: ReadonlyArray<{ openPricePaise: bigint; closePricePaise: bigint; volumeShares: number }>;
  /** When no trading on exercise date: candidate prior trading dates' records (any exchange) with close price, volume and trade date */
  priorTradingRecords?: ReadonlyArray<{ dateIso: string; exchangeId: string; closePricePaise: bigint; volumeShares: number }>;
  /** Unlisted merchant banker valuation */
  merchantBankerValuePaise?: bigint;
  merchantBankerValuationDateIso?: string; // specified date — must be within 180 days before exercise (Rule 15(8)(l)(ii)) or exercise date
}

export function computeEsopFmvPaise(input: EsopFmvInput): bigint {
  if (input.listing === 'UNLISTED') {
    if (input.merchantBankerValuePaise === undefined || !input.merchantBankerValuationDateIso) {
      throw new Error('ESOP_UNLISTED_MERCHANT_BANKER_VALUATION_REQUIRED');
    }
    const diffDays = toDayNum(input.exerciseDateIso) - toDayNum(input.merchantBankerValuationDateIso);
    if (diffDays < 0 || diffDays > 180) {
      throw new Error(`ESOP_SPECIFIED_DATE_OUTSIDE_180_DAYS: diff=${diffDays} must be in [0, 180] (Rule 15(8)(l)(ii))`);
    }
    return input.merchantBankerValuePaise;
  }
  if (input.listing === 'LISTED_ONE_EXCHANGE' && input.openPricePaise !== undefined && input.closePricePaise !== undefined) {
    return roundHalfUpDiv(input.openPricePaise + input.closePricePaise, 2n);
  }
  // LISTED_MULTIPLE_EXCHANGES: check if any trading on exercise date
  const tradedToday = (input.exchanges ?? []).filter((e) => e.volumeShares > 0);
  if (tradedToday.length > 0) {
    tradedToday.sort((a, b) => {
      const dVol = b.volumeShares - a.volumeShares;
      if (dVol !== 0) return dVol;
      return a.closePricePaise < b.closePricePaise ? -1 : a.closePricePaise > b.closePricePaise ? 1 : 0;
    });
    const top = tradedToday[0]!;
    return roundHalfUpDiv(top.openPricePaise + top.closePricePaise, 2n);
  }
  // No trading on exercise date -> closing price on closest preceding date (Rule 15(6)(c)); if multiple exchanges on that date, highest volume exchange
  const prior = (input.priorTradingRecords ?? []).filter((r) => r.dateIso <= input.exerciseDateIso);
  if (prior.length === 0) throw new Error('ESOP_NO_PRECEDING_TRADING_PRICE_AVAILABLE');
  prior.sort((a, b) => (a.dateIso < b.dateIso ? 1 : a.dateIso > b.dateIso ? -1 : b.volumeShares - a.volumeShares));
  const latestDate = prior[0]!.dateIso;
  const sameDay = prior.filter((r) => r.dateIso === latestDate).sort((a, b) => b.volumeShares - a.volumeShares);
  return sameDay[0]!.closePricePaise;
}

// ── Rule 278: LTA exemption (Schedule III Sl. 8 — OLD regime only per s.202(2)(a)(i)) ──
export function countLtaEligibleChildren(children: ReadonlyArray<{ dobIso: string; bornInMultipleBirthAfterFirstChild?: boolean }>): number {
  let unlimitedCount = 0; // children born before 1 Oct 1998 (not subject to 2-child cap per Rule 278(5)-(6))
  let cappedPoolCount = 0;
  for (const c of children) {
    const beforeCutoff = c.dobIso < '1998-10-01'; // strictly before 1 Oct 1998 — born on 1998-10-01 IS subject (rule says "born before 1st October, 1998")
    if (beforeCutoff || c.bornInMultipleBirthAfterFirstChild) unlimitedCount += 1;
    else cappedPoolCount += 1;
  }
  return unlimitedCount + Math.min(2, cappedPoolCount);
}

export function computeLtaExemptionRule278Paise(args: {
  regime: 'NEW' | 'OLD';
  ltcReceivedPaise: bigint;
  actualTravelCostIncurredPaise: bigint;
  journeyMode: 'AIR' | 'RAIL_CONNECTED_NON_AIR' | 'NO_RAIL_PUBLIC_TRANSPORT' | 'NO_RAIL_NO_PUBLIC_TRANSPORT';
  shortestRouteFareCapPaise: number | bigint; // entitled class shortest-route air / AC 1st rail / 1st-deluxe bus fare per Rule 278(1)(i)-(iii)(A)
  shortestDistanceKm?: number;               // for NO_RAIL_NO_PUBLIC_TRANSPORT @ ₹30/km (Rule 278(1)(iii)(B))
  journeysUsedInCurrentFourYearBlock: number; // 0, 1, or 2 (Rule 278(2)) — excludes carry-over journeys per (4)
  isCarryOverJourneyInFirstYearOfNextBlock: boolean; // Rule 278(3)-(4): carry-over allowed only in first calendar year of next block, 1 journey max
  calendarYearOfJourney: number;             // block starts at 2022, 2026, 2030... (Rule 278(2): block of four calendar years commencing from 2022)
}): { exemptPaise: bigint; reason: string } {
  if (args.regime === 'NEW') return { exemptPaise: 0n, reason: 'LTA (Schedule III Sl. 8) disallowed under s.202(2)(a)(i) in new regime' };
  const blockStart = 2022 + 4 * Math.floor((args.calendarYearOfJourney - 2022) / 4);
  let slotAvailable = false;
  if (args.isCarryOverJourneyInFirstYearOfNextBlock) {
    // Carry-over journey must be availed in FIRST calendar year of succeeding block (e.g. 2026 for 2022-25 block)
    slotAvailable = args.calendarYearOfJourney === blockStart;
    if (slotAvailable) return computeLtaAmountCap(args); // carry-over does not consume fresh block slots
  } else {
    slotAvailable = args.journeysUsedInCurrentFourYearBlock < 2;
    if (slotAvailable) return computeLtaAmountCap(args);
  }
  return { exemptPaise: 0n, reason: `LTA journey limit exhausted for block or carry-over year (calendar year ${args.calendarYearOfJourney}, block ${blockStart}-${blockStart + 3})` };
}

function computeLtaAmountCap(args: Parameters<typeof computeLtaExemptionRule278Paise>[0]): { exemptPaise: bigint; reason: string } {
  let travelCap = args.shortestRouteFareCapPaise as bigint;
  if (typeof travelCap !== 'bigint') travelCap = BigInt(travelCap);
  if (args.journeyMode === 'NO_RAIL_NO_PUBLIC_TRANSPORT') {
    travelCap = BigInt(Math.max(0, Math.round(args.shortestDistanceKm ?? 0))) * 30n * 100n; // ₹30/km exact
  }
  // Rule 278(1): exemption = amount actually incurred on performance of travel, subject to fare caps, bounded by LTC received from employer
  let eligibleIncurred = args.actualTravelCostIncurredPaise;
  if (eligibleIncurred > travelCap) eligibleIncurred = travelCap;
  const exempt = args.ltcReceivedPaise < eligibleIncurred ? args.ltcReceivedPaise : eligibleIncurred;
  return { exemptPaise: exempt < 0n ? 0n : exempt, reason: `Rule 278(1) min(LTC received, actual incurred, prescribed shortest-route fare cap)` };
}

export { daysBetweenInclusive };
