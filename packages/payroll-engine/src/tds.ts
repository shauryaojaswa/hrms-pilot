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
  toDecimal,
  type Paise,
} from '@hrms/money';
import type { ExemptionKind, TdsInput, TraceNode } from './types.js';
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

/** Tax (including cess) payable if income were exactly `income` — for surcharge relief. */
function taxAtIncome(regime: RegimePayload, income: Decimal, cessRate: string): Decimal {
  let tax = computeSlabTax(regime.slabs, income);
  if (regime.rebate && income.lte(toDecimal(regime.rebate.thresholdPaise))) {
    tax = tax.minus(Decimal.min(tax, toDecimal(regime.rebate.maxRebatePaise)));
  }
  return tax.mul(new Decimal(1).plus(cessRate));
}

export function computeAnnualTax(args: {
  regime: 'NEW' | 'OLD';
  taxableIncomePaise: Paise;
  pack: RulePack<TdsPayload>;
}): AnnualTaxResult {
  const { payload } = args.pack;
  const regime = payload.regimes[args.regime];
  const income = toDecimal(args.taxableIncomePaise);
  const slabTax = computeSlabTax(regime.slabs, income);

  let tax = slabTax;
  let rebate = new Decimal(0);
  let marginalRelief = new Decimal(0);

  if (regime.rebate) {
    const threshold = toDecimal(regime.rebate.thresholdPaise);
    if (income.lte(threshold)) {
      rebate = Decimal.min(slabTax, toDecimal(regime.rebate.maxRebatePaise));
      tax = slabTax.minus(rebate);
    } else if (regime.rebate.marginalRelief) {
      // s.156 ITA 2025: tax payable must not exceed the amount by which income
      // exceeds the rebate threshold (relief runs out around ₹12.7L).
      const excess = income.minus(threshold);
      if (tax.gt(excess)) {
        marginalRelief = tax.minus(excess);
        tax = excess;
      }
    }
  }

  const applicable = regime.surcharge.filter((s) => income.gt(toDecimal(s.thresholdPaise)));
  let surcharge = new Decimal(0);
  let surchargeRelief = new Decimal(0);
  if (applicable.length > 0) {
    const highest = applicable[applicable.length - 1]!;
    surcharge = tax.mul(highest.rate);
    const computedTotal = tax.plus(surcharge).mul(new Decimal(1).plus(payload.cessRate));
    for (const slab of applicable) {
      const threshold = toDecimal(slab.thresholdPaise);
      const limit = taxAtIncome(regime, threshold, payload.cessRate).plus(income.minus(threshold));
      const relief = computedTotal.minus(limit);
      if (relief.gt(surchargeRelief)) surchargeRelief = relief;
    }
    surcharge = surcharge.minus(surchargeRelief);
    if (surcharge.lt(0)) surcharge = new Decimal(0);
  }

  const cess = tax.plus(surcharge).mul(payload.cessRate);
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
}

export interface TdsResult {
  tdsPaise: Paise;
  annual: AnnualTaxResult;
  projectedTaxableSalaryPaise: Paise;
  exemptionsPaise: Paise;
  deductionsPaise: Paise;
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
    let recurringMonthly = monthly;
    let annualOnly = annualClaim;
    if (rule.annualCapPaise !== null) {
      const cap = toDecimal(rule.annualCapPaise);
      const recurringTotal = monthly.mul(remainingDecimal);
      if (recurringTotal.gt(cap)) {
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

  const currentAfterExemptions = Decimal.max(
    new Decimal(0),
    toDecimal(args.currentMonthTaxablePaise).minus(monthlyExemptionTotal),
  );

  const projectedTaxableSalary = toDecimal(input.ytdTaxablePaise)
    .plus(currentAfterExemptions.mul(remainingDecimal))
    .plus(toDecimal(input.previousEmployerIncomePaise))
    .plus(annualOnlyExemptionTotal);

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
  for (const [section, amount] of Object.entries(declared)) {
    if (amount !== undefined && allowedDeductions.has(section)) {
      chapterVIA = chapterVIA.plus(toDecimal(amount));
    }
  }

  const npsCap = toDecimal(args.projectedAnnualSalaryPaise).mul(regime.employerNpsMaxRate);
  const employerNps = Decimal.min(toDecimal(input.annualEmployerNpsPaise), npsCap);

  const totalDeductions = standardDeduction.plus(ptDeduction).plus(chapterVIA).plus(employerNps);
  const taxableIncome = Decimal.max(new Decimal(0), projectedTaxableSalary.minus(totalDeductions));

  const annual = computeAnnualTax({
    regime: input.regime,
    taxableIncomePaise: fromDecimal(taxableIncome),
    pack,
  });

  const alreadyDeducted = toDecimal(input.ytdTdsPaise).plus(toDecimal(input.previousEmployerTdsPaise));
  const monthlyRaw = toDecimal(annual.totalTaxPaise).minus(alreadyDeducted).div(remainingDecimal);
  // The monthly instalment is a withholding, not "an amount payable under this
  // Act" — so s.516's ₹10 rounding applies to the annual figure only.
  const monthly = monthlyRaw.lt(0) ? ZERO : roundDecimalToRupee(monthlyRaw, RoundingMode.HALF_UP);

  return {
    tdsPaise: monthly,
    annual,
    projectedTaxableSalaryPaise: fromDecimal(projectedTaxableSalary),
    exemptionsPaise: fromDecimal(monthlyExemptionTotal.mul(remainingDecimal).plus(annualOnlyExemptionTotal)),
    deductionsPaise: fromDecimal(totalDeductions),
    trace: {
      rule: `TDS.monthly.${input.regime}`,
      rulePack: { code: pack.code, version: pack.version },
      rounding: 'monthly instalment rounded to the nearest rupee; annual tax rounded to ₹10',
      inputs: {
        monthsElapsedBefore: input.monthsElapsedBefore,
        remainingMonths: remaining,
        currentMonthTaxablePaise: args.currentMonthTaxablePaise.toString(),
        monthlyExemptions: JSON.stringify(
          Object.fromEntries(
            Object.entries(args.monthlyExemptions).map(([k, v]) => [k, (v ?? ZERO).toString()]),
          ),
        ),
        exemptionTotals: JSON.stringify(exemptionTrace),
        professionalTaxDeductible: regime.professionalTaxDeductible,
        projectedTaxableSalaryPaise: fromDecimal(projectedTaxableSalary).toString(),
        standardDeductionPaise: regime.standardDeductionPaise.toString(),
        ptDeductionPaise: fromDecimal(ptDeduction).toString(),
        chapterVIAPaise: fromDecimal(chapterVIA).toString(),
        employerNpsPaise: fromDecimal(employerNps).toString(),
        taxableIncomePaise: fromDecimal(taxableIncome).toString(),
        annualTaxPaise: annual.totalTaxPaise.toString(),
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
