/**
 * TDS on salary — Income-tax Act, 2025 (s.392 for TDS on salary), which
 * replaced the 1961 Act for income from 1 April 2026.
 *
 * Method: annual projection (the standard employer method). Prior months come
 * from the YTD ledger; the current month is projected over the remaining
 * months; tax is computed once on the annual figure and spread back.
 *
 * Every slab, rebate, surcharge, exemption cap and rounding rule is rule-pack
 * data. This file is the SHAPE of the calculation only.
 */
import {
  Decimal,
  RoundingMode,
  fromDecimal,
  paise,
  roundDecimalToTenRupees,
  roundDecimalToRupee,
  rupeesToPaise,
  toDecimal,
  type Paise,
} from '@hrms/money';
import type { ExemptionKind, TdsInput, TraceNode } from './types.js';
import { computeSalaryArrearsReliefV2 } from './v2/arrears-relief.js';
import type { RegimePayload, RulePack, TaxSlab, TdsPayload } from './rulepacks.js';

const ZERO = paise(0);

/**
 * Slab tax on a total income.
 *
 * Slabs are stored as INCLUSIVE paise intervals: each slab starts one paise
 * after the previous one ends (the validator enforces `from = previous max + 1`),
 * so ₹4,00,000.01 is the first paise of the 5% slab. The portion of an income
 * that falls in a slab therefore counts that first paise:
 *
 *   portion = min(income, to) − (from − 1)      for from > 0
 *           = min(income, to)                   for the first slab (from = 0)
 *
 * Treating `from` as exclusive (the old `upper − from`) made every bracket one
 * paise short.
 */
export function computeSlabTax(slabs: readonly TaxSlab[], income: Decimal): Decimal {
  let tax = new Decimal(0);
  for (const slab of slabs) {
    const from = toDecimal(slab.fromPaise);
    const to = slab.toPaise === null ? null : toDecimal(slab.toPaise);
    if (income.lt(from)) continue;
    const upper = to === null ? income : Decimal.min(income, to);
    const lowerBound = from.isZero() ? from : from.minus(1);
    const taxableInSlab = upper.minus(lowerBound);
    if (taxableInSlab.gt(0)) tax = tax.plus(taxableInSlab.mul(slab.rate));
  }
  return tax;
}

export interface AnnualTaxResult {
  regime: 'NEW' | 'OLD';
  taxableIncomePaise: Paise;
  slabTaxPaise: Paise;
  rebatePaise: Paise;
  marginalReliefPaise: Paise;
  taxAfterReliefPaise: Paise;
  surchargePaise: Paise;
  surchargeReliefPaise: Paise;
  cessPaise: Paise;
  totalTaxPaise: Paise;
  trace: TraceNode;
}

/**
 * Income-tax (after s.156 rebate / new-regime marginal relief) BEFORE
 * surcharge and cess. Surcharge marginal relief is computed in this pre-cess
 * domain: comparing (tax + surcharge) against (tax at threshold + surcharge at
 * threshold + excess income). The earlier helper multiplied by (1 + cess)
 * while the relief was subtracted from a pre-cess surcharge (F-34).
 */
function taxBeforeSurcharge(
  regime: RegimePayload,
  income: Decimal,
  isResidentIndividual = true,
): { slabTax: Decimal; rebate: Decimal; marginalRelief: Decimal; taxAfterRelief: Decimal } {
  const slabTax = computeSlabTax(regime.slabs, income);
  let rebate = new Decimal(0);
  let marginalRelief = new Decimal(0);
  // s.156 rebates are available to a resident individual only.
  if (regime.rebate && isResidentIndividual) {
    const threshold = toDecimal(regime.rebate.thresholdPaise);
    if (income.lte(threshold)) {
      rebate = Decimal.min(slabTax, toDecimal(regime.rebate.maxRebatePaise));
    } else if (regime.rebate.marginalRelief) {
      // s.156(2)(b) + s.156(3): new-regime rebate marginal relief, pre-cess.
      const excess = income.minus(threshold);
      if (slabTax.gt(excess)) marginalRelief = Decimal.min(slabTax.minus(excess), slabTax);
    }
  }
  return { slabTax, rebate, marginalRelief, taxAfterRelief: slabTax.minus(rebate).minus(marginalRelief) };
}

/**
 * Resident senior-citizen old-regime slabs (FA 2026 First Schedule Part I-B
 * Para A(II)/(III); same thresholds as the 1961 Act):
 *   60–79: nil up to ₹3,00,000; 5% ₹3L–5L; 20% ₹5L–10L; 30% above.
 *   80+  : nil up to ₹5,00,000; 20% ₹5L–10L; 30% above.
 */
function slabsForAge(slabs: readonly TaxSlab[], ageYears: number | undefined): readonly TaxSlab[] {
  if (ageYears === undefined || ageYears < 60) return slabs;
  if (ageYears >= 80) {
    return [
      { fromPaise: rupeesToPaise('0'), toPaise: rupeesToPaise('500000'), rate: '0' },
      { fromPaise: rupeesToPaise('500000.01'), toPaise: rupeesToPaise('1000000'), rate: '0.20' },
      { fromPaise: rupeesToPaise('1000000.01'), toPaise: null, rate: '0.30' },
    ];
  }
  return [
    { fromPaise: rupeesToPaise('0'), toPaise: rupeesToPaise('300000'), rate: '0' },
    { fromPaise: rupeesToPaise('300000.01'), toPaise: rupeesToPaise('500000'), rate: '0.05' },
    { fromPaise: rupeesToPaise('500000.01'), toPaise: rupeesToPaise('1000000'), rate: '0.20' },
    { fromPaise: rupeesToPaise('1000000.01'), toPaise: null, rate: '0.30' },
  ];
}

export function computeAnnualTax(args: {
  regime: 'NEW' | 'OLD';
  taxableIncomePaise: Paise;
  pack: RulePack<TdsPayload>;
  ageYears?: number;
  residentialStatus?: 'RESIDENT' | 'NON_RESIDENT';
}): AnnualTaxResult {
  const { payload } = args.pack;
  const baseRegime = payload.regimes[args.regime];
  const regime: RegimePayload =
    args.regime === 'OLD'
      ? { ...baseRegime, slabs: slabsForAge(baseRegime.slabs, args.ageYears) as TaxSlab[] }
      : baseRegime;
  const isResident = (args.residentialStatus ?? 'RESIDENT') === 'RESIDENT';
  // s.516: round total income to the nearest ₹10 before applying the slabs.
  const income = toDecimal(roundDecimalToTenRupees(toDecimal(args.taxableIncomePaise), RoundingMode.HALF_UP));
  const { slabTax, rebate, marginalRelief, taxAfterRelief: tax } = taxBeforeSurcharge(regime, income, isResident);

  const applicable = regime.surcharge.filter((s) => income.gt(toDecimal(s.thresholdPaise)));
  let surcharge = new Decimal(0);
  let surchargeRelief = new Decimal(0);
  let surchargeBeforeRelief = new Decimal(0);
  if (applicable.length > 0) {
    const top = applicable[applicable.length - 1]!;
    surchargeBeforeRelief = toDecimal(fromDecimal(tax.mul(top.rate), RoundingMode.HALF_UP));
    // Marginal relief compares tax + surcharge (pre-cess) at the threshold
    // (using the surcharge rate applicable AT the threshold, i.e. the highest
    // tier strictly below it) plus the excess income.
    let minAllowedAfterS = tax.plus(surchargeBeforeRelief);
    for (const slab of applicable) {
      const threshold = toDecimal(slab.thresholdPaise);
      const atThreshold = taxBeforeSurcharge(regime, threshold, isResident).taxAfterRelief;
      const lowerTiers = regime.surcharge.filter((t) => slab.thresholdPaise > t.thresholdPaise);
      const rateAtThreshold = lowerTiers.length > 0 ? lowerTiers[lowerTiers.length - 1]!.rate : new Decimal(0);
      const surchargeAtThreshold = toDecimal(
        fromDecimal(atThreshold.mul(rateAtThreshold), RoundingMode.HALF_UP),
      );
      const limit = atThreshold.plus(surchargeAtThreshold).plus(income.minus(threshold));
      if (limit.lt(minAllowedAfterS)) minAllowedAfterS = limit;
    }
    const allowedS = minAllowedAfterS.gt(tax) ? minAllowedAfterS.minus(tax) : new Decimal(0);
    surcharge = Decimal.min(surchargeBeforeRelief, allowedS);
    if (surcharge.lt(0)) surcharge = new Decimal(0);
    surchargeRelief = Decimal.max(new Decimal(0), surchargeBeforeRelief.minus(surcharge));
  }

  const cess = toDecimal(fromDecimal(tax.plus(surcharge).mul(payload.cessRate), RoundingMode.HALF_UP));
  const total = tax.plus(surcharge).plus(cess);
  // s.516 ITA 2025: round the ANNUAL amount payable to the nearest ₹10.
  const rounded = roundDecimalToTenRupees(total, RoundingMode.HALF_UP);

  return {
    regime: args.regime,
    taxableIncomePaise: args.taxableIncomePaise,
    slabTaxPaise: fromDecimal(slabTax),
    rebatePaise: fromDecimal(rebate),
    marginalReliefPaise: fromDecimal(marginalRelief),
    taxAfterReliefPaise: fromDecimal(tax),
    surchargePaise: fromDecimal(surcharge),
    surchargeReliefPaise: fromDecimal(surchargeRelief),
    cessPaise: fromDecimal(cess),
    totalTaxPaise: rounded,
    trace: {
      rule: `TDS.annual.${args.regime}`,
      rulePack: { code: args.pack.code, version: args.pack.version },
      rounding: 'NEAREST_TEN_RUPEES (s.516 ITA 2025, annual amount)',
      inputs: {
        taxableIncomePaise: args.taxableIncomePaise.toString(),
        slabTaxPaise: fromDecimal(slabTax).toString(),
        rebatePaise: fromDecimal(rebate).toString(),
        marginalReliefPaise: fromDecimal(marginalRelief).toString(),
        surchargePaise: fromDecimal(surcharge).toString(),
        surchargeReliefPaise: fromDecimal(surchargeRelief).toString(),
        cessPaise: fromDecimal(cess).toString(),
        totalTaxPaise: rounded.toString(),
      },
    },
  };
}

export interface TdsArgs {
  input: TdsInput;
  /** Taxable salary for THIS month, before exemptions. */
  currentMonthTaxablePaise: Paise;
  /** Monthly exemptions by kind, already capped per component by the engine. */
  monthlyExemptions: Partial<Record<ExemptionKind, Paise>>;
  currentMonthPtPaise: Paise;
  /** Projected annual salary (basic + DA) used for the s.124 NPS cap. */
  projectedAnnualSalaryPaise: Paise;
  pack: RulePack<TdsPayload>;
  /** Recurring monthly perquisite value expected this and future months (projected over remaining months) (F-37). */
  monthlyRecurringPerquisitePaise?: Paise;
  /** One-off taxable income of THIS period only (terminal dues, gifts, ESOP) — added ONCE, never multiplied (F-12/F-37). */
  nonRecurringTaxablePaise?: Paise;
  /** One-off exemption of THIS period only (Rule 278 LTA verified) — subtracted ONCE (F-33/F-37). */
  nonRecurringExemptionPaise?: Paise;
}

export interface TdsResult {
  tdsPaise: Paise;
  annual: AnnualTaxResult;
  projectedTaxableSalaryPaise: Paise;
  exemptionsPaise: Paise;
  deductionsPaise: Paise;
  /** Non-blocking audit warnings raised by Form 122 / PAN / arrears-relief rules. */
  warnings?: string[];
  trace: TraceNode;
}

export function computeMonthlyTds(args: TdsArgs): TdsResult {
  const { input, pack } = args;
  const { payload } = pack;
  const regime = payload.regimes[input.regime];
  const remaining = Math.max(1, 12 - input.monthsElapsedBefore);
  const remainingDecimal = new Decimal(remaining);

  // ── Exemptions, filtered by what the regime actually allows ──
  const allowed = new Set<ExemptionKind>(regime.availableExemptions);
  let monthlyExemptionTotal = new Decimal(0);
  let annualOnlyExemptionTotal = new Decimal(0);
  const exemptionTrace: Record<string, string> = {};

  for (const kind of Object.keys(payload.exemptions) as ExemptionKind[]) {
    if (!allowed.has(kind)) {
      exemptionTrace[kind] = 'not available under this regime';
      continue;
    }
    const rule = payload.exemptions[kind];
    const monthly = toDecimal(args.monthlyExemptions[kind] ?? ZERO);
    const annualClaim = toDecimal(input.annualClaims[kind] ?? ZERO);

    // Project the exemption over the remaining months plus the annual-only
    // claim, capped at the annual cap. The projection is split into a recurring
    // monthly part (applied to every remaining month, including this one) and
    // an annual-only part, both of which must stay NON-NEGATIVE: a cap that
    // binds below `monthly * remaining` may never make us subtract money that
    // was never exempted (which previously drove projected taxable salary up).
    // Defence in depth: enforce the pack's MONTHLY cap here too. compute.ts
    // already caps per component before calling, but a direct caller could
    // otherwise pass more than the statutory monthly limit — or a non-zero
    // FOOD claim when the pack sets the FOOD monthly cap to 0 (F-35). For
    // per-child kinds the upper bound is cap × maxChildren (compute.ts has
    // already multiplied by the actual child count).
    let recurringMonthly = monthly;
    if (rule.monthlyCapPaise !== null) {
      const monthlyCap = toDecimal(rule.monthlyCapPaise);
      const effectiveCap =
        rule.perChild && rule.maxChildren !== null ? monthlyCap.mul(rule.maxChildren) : monthlyCap;
      recurringMonthly = Decimal.min(monthly, effectiveCap);
    }
    let annualOnly = annualClaim;
    if (rule.annualCapPaise !== null) {
      const cap = toDecimal(rule.annualCapPaise);
      const recurringTotal = recurringMonthly.mul(remainingDecimal);
      if (kind === 'GIFT') {
        // Rule 15 Table IV Sl. 4: gifts are exempt only while the aggregate
        // value in the tax year is STRICTLY BELOW the threshold. At exactly
        // ₹15,000 the whole value is taxable (cliff, not a deduction) (F-35).
        const aggregate = recurringTotal.plus(annualClaim);
        if (aggregate.gte(cap)) {
          recurringMonthly = new Decimal(0);
          annualOnly = new Decimal(0);
        }
      } else if (recurringTotal.gt(cap)) {
        // The recurring exemption alone exceeds the cap: scale it down and
        // drop the annual-only claim entirely.
        recurringMonthly = cap.div(remainingDecimal);
        annualOnly = new Decimal(0);
      } else {
        const leftover = cap.minus(recurringTotal);
        annualOnly = Decimal.min(annualClaim, leftover);
      }
    }
    const total = recurringMonthly.mul(remainingDecimal).plus(annualOnly);

    monthlyExemptionTotal = monthlyExemptionTotal.plus(recurringMonthly);
    annualOnlyExemptionTotal = annualOnlyExemptionTotal.plus(annualOnly);
    exemptionTrace[kind] = fromDecimal(total).toString();
  }

  const currentTaxableBeforeExemptions = toDecimal(args.currentMonthTaxablePaise).plus(
    toDecimal(args.monthlyRecurringPerquisitePaise ?? ZERO),
  );
  const currentAfterExemptions = Decimal.max(
    new Decimal(0),
    currentTaxableBeforeExemptions.minus(monthlyExemptionTotal),
  );
  // One-off perquisites / terminal dues belong to THIS period only — never projected.
  const nonRecurringTaxable = Decimal.max(new Decimal(0), toDecimal(args.nonRecurringTaxablePaise ?? ZERO));
  const nonRecurringExemption = Decimal.max(new Decimal(0), toDecimal(args.nonRecurringExemptionPaise ?? ZERO));

  // Annual-only exemptions REDUCE projected taxable salary. They were added
  // with a plus sign, turning an exemption claim into extra taxable income
  // (F-33) and letting e.g. uncapped Chapter VI-A deductions mask the error.
  const projectedTaxableSalary = Decimal.max(
    new Decimal(0),
    toDecimal(input.ytdTaxablePaise)
      .plus(currentAfterExemptions.mul(remainingDecimal))
      .plus(nonRecurringTaxable)
      .plus(toDecimal(input.previousEmployerIncomePaise))
      .minus(annualOnlyExemptionTotal)
      .minus(nonRecurringExemption),
  );

  // ── Deductions ──
  const standardDeduction = toDecimal(regime.standardDeductionPaise);

  // Professional tax: deductible u/s 19(1) Table Sl.1 ONLY where the regime
  // allows it. s.202(2)(a)(iv) expressly blocks it under the new regime.
  const ptDeduction = regime.professionalTaxDeductible
    ? toDecimal(input.ytdPtPaise).plus(toDecimal(args.currentMonthPtPaise))
    : new Decimal(0);

  const allowedDeductions = new Set(regime.allowedDeductions);
  let chapterVIA = new Decimal(0);
  const declared: Record<string, Paise | undefined> = {
    '80C': input.deductions.section80C,
    '80D': input.deductions.section80D,
    '80CCD1B': input.deductions.section80CCD1B,
    '80G': input.deductions.section80G,
    '80TTA': input.deductions.section80TTA,
    '80E': input.deductions.section80E,
    '80GG': input.deductions.section80GG,
  };
  // Statutory ceilings. Scalar declarations carry no itemisation/senior-age
  // evidence, so each cap is the conservative statutory maximum: 80C ₹1.5L,
  // 80CCD(1B) ₹50k, 80TTA ₹10k, 80D ₹25k (below-60 self/family scalar),
  // 80GG ₹60k. 80G and 80E are uncapped here (quantum/qualifying limits need
  // documents). Previously every declared amount was deducted uncapped (F-34).
  const ceiling: Record<string, bigint> = {
    '80C': 15_000_000n,
    '80CCD1B': 5_000_000n,
    '80TTA': 1_000_000n,
    '80D': 2_500_000n,
    '80GG': 6_000_000n,
  };
  const hasHraExemption =
    (args.monthlyExemptions.HRA ?? ZERO) > ZERO || (input.annualClaims.HRA ?? ZERO) > ZERO;
  for (const [section, amount] of Object.entries(declared)) {
    if (amount === undefined || !allowedDeductions.has(section)) continue;
    // 80GG is not available to an employee who receives HRA exemption.
    if (section === '80GG' && hasHraExemption) continue;
    const cap = ceiling[section];
    const requested = toDecimal(amount);
    chapterVIA = chapterVIA.plus(cap === undefined ? requested : Decimal.min(requested, toDecimal(cap)));
  }

  const npsCap = toDecimal(args.projectedAnnualSalaryPaise).mul(regime.employerNpsMaxRate);
  const employerNps = Decimal.min(toDecimal(input.annualEmployerNpsPaise), npsCap);

  const totalDeductions = standardDeduction.plus(ptDeduction).plus(chapterVIA).plus(employerNps);

  // ── Form 122 inputs under s.392(4)(a): HP loss set-off & other-head income ──
  // HP loss is set off against salary ONLY under old regime (s.202(2)(b)(ii)
  // blocks it in new regime), capped at ₹2,00,000 (s.109(1)(b) inter-head limit).
  const hpDeclared = Decimal.max(new Decimal(0), toDecimal(input.housePropertyLossPaise ?? ZERO));
  const hpCap = toDecimal(rupeesToPaise('200000'));
  const hpAllowed = input.regime === 'OLD' && hpDeclared.gt(0) ? Decimal.min(hpDeclared, hpCap) : new Decimal(0);
  const otherHeadIncome = Decimal.max(new Decimal(0), toDecimal(input.otherHeadIncomePaise ?? ZERO));
  const taxableIncome = Decimal.max(
    new Decimal(0),
    projectedTaxableSalary.minus(totalDeductions).minus(hpAllowed).plus(otherHeadIncome),
  );

  const annual = computeAnnualTax({
    regime: input.regime,
    taxableIncomePaise: fromDecimal(taxableIncome),
    pack,
    ...(input.ageYears !== undefined ? { ageYears: input.ageYears } : {}),
    ...(input.residentialStatus !== undefined ? { residentialStatus: input.residentialStatus } : {}),
  });

  // ── s.397(2)(b)(i) PAN-less 20% floor, other TDS/TCS credits (s.392(4)(a)(v)) ──
  const nonPanFloorApplies =
    input.panPresentAndValid === false &&
    !(input.residentialStatus === 'NON_RESIDENT' && input.nonResidentPanExemptionVerified === true);
  const nonPanFloorPaise = nonPanFloorApplies
    ? BigInt(fromDecimal(projectedTaxableSalary.mul('0.2'), RoundingMode.HALF_UP))
    : 0n;
  const annualTaxBig = BigInt(annual.totalTaxPaise);
  const taxBeforeCreditsPaise = nonPanFloorPaise > annualTaxBig ? nonPanFloorPaise : annualTaxBig;
  const otherCreditsPaise = BigInt(input.otherTdsTcsCreditPaise ?? 0n);
  // s.392(4)(b) credits reduce total tax ONCE (never added to alreadyDeducted too).
  let taxAfterCreditsPaise = taxBeforeCreditsPaise - otherCreditsPaise;
  if (taxAfterCreditsPaise < 0n) taxAfterCreditsPaise = 0n;

  // ── s.157 (or 1961 s.89) arrears relief — gated on Form 39 / Form 10E + PAN ──
  let arrearsReliefAppliedPaise = 0n;
  let arrearsGateBlockedReason: string | null = null;
  const arrearsTrace: Record<string, string> = {};
  if (input.arrearsRelief) {
    const ar = input.arrearsRelief;
    const tiBig = BigInt(fromDecimal(taxableIncome));
    const totalAdd = BigInt(ar.totalAdditionalArrearsReceivedPaise);
    const currentTiWithoutAdd = tiBig > totalAdd ? tiBig - totalAdd : 0n;
    const quotes = new Map(ar.priorYearTaxQuotes.map((q) => [q.financialYear, q]));
    const receiptYear = pack.payload.financialYear;
    const rel = computeSalaryArrearsReliefV2({
      receiptTaxYear: receiptYear,
      currentTotalIncomeBeforeAdditionalPaise: currentTiWithoutAdd,
      currentAdditionalSalaryPaise: totalAdd,
      priorYears: ar.priorYears.map((y) => ({
        financialYear: y.financialYear,
        totalIncomeBeforeArrearsPaise: BigInt(y.totalIncomeBeforeArrearsPaise),
        additionalSalaryPaise: BigInt(y.additionalSalaryPaise),
      })),
      taxForFinancialYear: (fy, income) => {
        if (fy === receiptYear) {
          return BigInt(
            computeAnnualTax({
              regime: input.regime,
              taxableIncomePaise: paise(income),
              pack,
              ...(input.ageYears !== undefined ? { ageYears: input.ageYears } : {}),
              ...(input.residentialStatus !== undefined ? { residentialStatus: input.residentialStatus } : {}),
            }).totalTaxPaise,
          );
        }
        const q = quotes.get(fy);
        const yRow = ar.priorYears.find((p) => p.financialYear === fy);
        if (!q || !yRow) {
          throw new Error(`ARREARS_PRIOR_YEAR_TAX_QUOTE_MISSING: supply precomputed tax quotes for prior FY ${fy} under its own law.`);
        }
        const baseTi = BigInt(yRow.totalIncomeBeforeArrearsPaise);
        if (income === baseTi) return BigInt(q.withoutArrearsTotalTaxPaise);
        if (income === baseTi + BigInt(yRow.additionalSalaryPaise)) return BigInt(q.withArrearsTotalTaxPaise);
        throw new Error(`ARREARS_PRIOR_YEAR_TAX_QUOTE_MISMATCH: quote for ${fy} does not cover income ${income}.`);
      },
      claimFormFiledAndVerified: ar.claimFormFiledAndVerified,
      panPresentAndValid: !nonPanFloorApplies,
      employeePanMatchesForm: ar.employeePanMatchesForm,
    });
    arrearsReliefAppliedPaise = rel.reliefAppliedInTdsPaise;
    arrearsGateBlockedReason = rel.gateBlockedReason;
    arrearsTrace['arrearsA'] = rel.A.toString();
    arrearsTrace['arrearsB'] = rel.B.toString();
    arrearsTrace['arrearsComputedReliefPaise'] = rel.reliefComputedPaise.toString();
    arrearsTrace['arrearsReliefFormNumber'] = rel.form39FormNumber;
    arrearsTrace['arrearsReliefGateBlockedReason'] = rel.gateBlockedReason ?? '';
    taxAfterCreditsPaise -= arrearsReliefAppliedPaise;
    if (taxAfterCreditsPaise < 0n) taxAfterCreditsPaise = 0n;
  }

  const annualPayableRounded = BigInt(
    roundDecimalToTenRupees(toDecimal(taxAfterCreditsPaise), RoundingMode.HALF_UP),
  );
  const alreadyDeducted = BigInt(input.ytdTdsPaise) + BigInt(input.previousEmployerTdsPaise);
  const balanceToDeduct = annualPayableRounded > alreadyDeducted ? annualPayableRounded - alreadyDeducted : 0n;
  const monthlyRaw = toDecimal(balanceToDeduct).div(remainingDecimal);
  // The monthly instalment is a withholding, not "an amount payable under this
  // Act" — so s.516's ₹10 rounding applies to the annual figure only.
  const monthly = monthlyRaw.lt(0) ? ZERO : roundDecimalToRupee(monthlyRaw, RoundingMode.HALF_UP);

  const warnings: string[] = [];
  if (nonPanFloorApplies) {
    warnings.push('PAN_MISSING_TDS_RAISED_TO_20PCT_FLOOR_S397_2_B_I');
    warnings.push('PAN_MISSING_FOR_TDS');
  }
  if (input.regime === 'NEW' && hpDeclared.gt(0)) {
    warnings.push('HP_LOSS_SET_OFF_BLOCKED_NEW_REGIME_S202_2_B_II');
  }
  if (arrearsGateBlockedReason) warnings.push(arrearsGateBlockedReason);

  return {
    tdsPaise: monthly,
    annual,
    projectedTaxableSalaryPaise: fromDecimal(projectedTaxableSalary),
    exemptionsPaise: fromDecimal(monthlyExemptionTotal.mul(remainingDecimal).plus(annualOnlyExemptionTotal).plus(nonRecurringExemption)),
    deductionsPaise: fromDecimal(totalDeductions),
    ...(warnings.length > 0 ? { warnings } : {}),
    trace: {
      rule: `TDS.monthly.${input.regime}`,
      rulePack: { code: pack.code, version: pack.version },
      rounding: 'monthly instalment rounded to the nearest rupee; annual tax rounded to ₹10',
      inputs: {
        monthsElapsedBefore: input.monthsElapsedBefore,
        remainingMonths: remaining,
        currentMonthTaxablePaise: args.currentMonthTaxablePaise.toString(),
        monthlyRecurringPerquisitePaise: BigInt(args.monthlyRecurringPerquisitePaise ?? ZERO).toString(),
        nonRecurringTaxablePaise: BigInt(args.nonRecurringTaxablePaise ?? ZERO).toString(),
        nonRecurringExemptionPaise: fromDecimal(nonRecurringExemption).toString(),
        monthlyExemptions: JSON.stringify(
          Object.fromEntries(
            Object.entries(args.monthlyExemptions).map(([k, v]) => [k, (v ?? ZERO).toString()]),
          ),
        ),
        exemptionTotals: JSON.stringify(exemptionTrace),
        professionalTaxDeductible: regime.professionalTaxDeductible,
        // Basic + DA (excluding retaining allowance) × 12 — the s.124 NPS cap
        // base, pinned in the trace so the exclusion is auditable (F-40).
        projectedAnnualSalaryPaise: args.projectedAnnualSalaryPaise.toString(),
        projectedTaxableSalaryPaise: fromDecimal(projectedTaxableSalary).toString(),
        standardDeductionPaise: regime.standardDeductionPaise.toString(),
        ptDeductionPaise: fromDecimal(ptDeduction).toString(),
        chapterVIAPaise: fromDecimal(chapterVIA).toString(),
        hpLossAllowedPaise: fromDecimal(hpAllowed).toString(),
        otherHeadIncomePaise: fromDecimal(otherHeadIncome).toString(),
        otherTdsTcsCreditPaise: otherCreditsPaise.toString(),
        employerNpsPaise: fromDecimal(employerNps).toString(),
        taxableIncomePaise: fromDecimal(taxableIncome).toString(),
        annualTaxPaise: annual.totalTaxPaise.toString(),
        nonPanTwentyPercentFloorPaise: nonPanFloorPaise.toString(),
        arrearsReliefAppliedPaise: arrearsReliefAppliedPaise.toString(),
        annualTaxPayableAfterCreditsAndReliefPaise: annualPayableRounded.toString(),
        ...arrearsTrace,
        ytdTdsPaise: input.ytdTdsPaise.toString(),
        previousEmployerTdsPaise: input.previousEmployerTdsPaise.toString(),
        monthlyTdsPaise: monthly.toString(),
      },
      children: [annual.trace],
    },
  };
}

/**
 * HRA exemption (s.11 + Schedule III Sl.11 ITA 2025; Rule 279, Income-tax
 * Rules 2026): least of
 *   (a) actual HRA received,
 *   (b) 50% (metro) / 40% (non-metro) of salary,
 *   (c) rent paid − 10% of salary.
 * Salary = basic + dearness allowance (+ commission on turnover).
 * The metro list is rule-pack data — it grew from 4 cities to 8 in 2026.
 */
export function computeHraExemption(args: {
  hraReceivedPaise: Paise;
  monthlySalaryPaise: Paise;
  monthlyRentPaise: Paise;
  city: string;
  pack: RulePack<TdsPayload>;
}): Paise {
  const { payload } = args.pack;
  const isMetro = payload.hraMetroCities.some(
    (metro) => metro.toLowerCase() === args.city.trim().toLowerCase(),
  );
  const rate = isMetro ? payload.hraMetroRate : payload.hraNonMetroRate;
  const salary = toDecimal(args.monthlySalaryPaise);
  const optionB = salary.mul(rate);
  const optionC = toDecimal(args.monthlyRentPaise).minus(salary.mul('0.10'));
  const exemption = Decimal.min(toDecimal(args.hraReceivedPaise), optionB, optionC);
  return exemption.lt(0) ? ZERO : fromDecimal(exemption, RoundingMode.HALF_UP);
}
