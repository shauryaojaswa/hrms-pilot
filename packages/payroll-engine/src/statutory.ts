/**
 * Statutory engines. Every rate, ceiling, slab and rounding rule comes from a
 * rule-pack — this file contains only the SHAPE of the calculation, which is
 * what the law does not change every year.
 *
 * PF and ESI are computed PER SEGMENT because a pack can change mid-period
 * (the 17 Sep 2026 PF ceiling is the live example: 1–16 Sep at ₹15,000,
 * 17–30 Sep at ₹25,000, each segment rounded separately, one ECR).
 */
import {
  Decimal,
  RoundingMode,
  fromDecimal,
  paise,
  roundDecimalToRupee,
  toDecimal,
  type Paise,
} from '@hrms/money';
import type { PayrollLine, TraceNode } from './types.js';
import {
  RulePackError,
  type BonusPayload,
  type EsiPayload,
  type GratuityPayload,
  type LwfPayload,
  type PfPayload,
  type PtPayload,
  type PtVariant,
  type RulePack,
} from './rulepacks.js';

const ZERO = paise(0);

function packRef(pack: RulePack): { code: string; version: string } {
  return { code: pack.code, version: pack.version };
}

function line(
  code: string,
  name: string,
  kind: PayrollLine['kind'],
  amountPaise: Paise,
  trace: TraceNode,
): PayrollLine {
  return { code, name, kind, amountPaise, trace };
}

// ───────────────────────────── PF ─────────────────────────────

export interface PfSegmentInput {
  from: string;
  to: string;
  /** Statutory wages attributable to this segment. */
  wagesPaise: Paise;
  pack: RulePack<PfPayload>;
}

export interface PfInput {
  applicable: boolean;
  wageBasis: 'CEILING' | 'ACTUAL';
  epsEligible: boolean;
  vpfRate: string | null;
  segments: readonly PfSegmentInput[];
}

export interface PfResult {
  employeePaise: Paise;
  employerPaise: Paise;
  epsPaise: Paise;
  epfPaise: Paise;
  edliPaise: Paise;
  /** Raw admin charge before the establishment-level monthly minimum. */
  adminRawPaise: Paise;
  edliAdminPaise: Paise;
  vpfPaise: Paise;
  lines: PayrollLine[];
}

export function computePf(input: PfInput): PfResult {
  const empty: PfResult = {
    employeePaise: ZERO,
    employerPaise: ZERO,
    epsPaise: ZERO,
    epfPaise: ZERO,
    edliPaise: ZERO,
    adminRawPaise: ZERO,
    edliAdminPaise: ZERO,
    vpfPaise: ZERO,
    lines: [],
  };
  if (!input.applicable || input.segments.length === 0) return empty;

  let employee = ZERO;
  let employerTotal = ZERO;
  let eps = ZERO;
  let edli = ZERO;
  let adminRaw = ZERO;
  let edliAdmin = ZERO;
  let vpf = ZERO;
  const segmentTraces: TraceNode[] = [];

  for (const segment of input.segments) {
    const { payload } = segment.pack;
    const wages = toDecimal(segment.wagesPaise);
    const ceiling = toDecimal(payload.wageCeilingPaise);
    const contributionWage = input.wageBasis === 'CEILING' ? Decimal.min(wages, ceiling) : wages;

    const round = (value: Decimal): Paise =>
      payload.rounding === 'RUPEE_HALF_UP'
        ? roundDecimalToRupee(value, RoundingMode.HALF_UP)
        : fromDecimal(value, RoundingMode.HALF_UP);

    const segmentEmployee = round(contributionWage.mul(payload.employeeRate));
    const segmentEmployer = round(contributionWage.mul(payload.employerRate));

    // EPS is computed on wages capped at the EPS ceiling, and only for members
    // whose wages did not exceed the ceiling at joining / implementation.
    const epsWage = Decimal.min(wages, toDecimal(payload.epsWageCeilingPaise));
    const epsRaw = round(epsWage.mul(payload.epsRate));
    const segmentEps = input.epsEligible ? (epsRaw > segmentEmployer ? segmentEmployer : epsRaw) : ZERO;

    const edliWage = Decimal.min(wages, toDecimal(payload.edliWageCeilingPaise));
    const segmentEdli = round(edliWage.mul(payload.edliRate));
    const segmentEdliAdmin = round(edliWage.mul(payload.edliAdminRate));
    const segmentAdmin = round(contributionWage.mul(payload.adminRate));
    const segmentVpf = input.vpfRate ? round(contributionWage.mul(input.vpfRate)) : ZERO;

    employee = (employee + segmentEmployee) as Paise;
    employerTotal = (employerTotal + segmentEmployer) as Paise;
    eps = (eps + segmentEps) as Paise;
    edli = (edli + segmentEdli) as Paise;
    edliAdmin = (edliAdmin + segmentEdliAdmin) as Paise;
    adminRaw = (adminRaw + segmentAdmin) as Paise;
    vpf = (vpf + segmentVpf) as Paise;

    segmentTraces.push({
      rule: 'PF.segment',
      rulePack: packRef(segment.pack),
      rounding: payload.rounding,
      inputs: {
        from: segment.from,
        to: segment.to,
        wagesPaise: segment.wagesPaise.toString(),
        wageBasis: input.wageBasis,
        contributionWagePaise: fromDecimal(contributionWage).toString(),
        wageCeilingPaise: payload.wageCeilingPaise.toString(),
        epsEligible: input.epsEligible,
        employeePaise: segmentEmployee.toString(),
        employerPaise: segmentEmployer.toString(),
        epsPaise: segmentEps.toString(),
        edliPaise: segmentEdli.toString(),
      },
      notes: input.epsEligible
        ? []
        : ['Not an EPS member — the full employer share goes to EPF.'],
    });
  }

  const epf = (employerTotal - eps) as Paise;
  const baseTrace: TraceNode = {
    rule: 'PF',
    formula: 'Σ over segments of round(contributionWage × rate)',
    children: segmentTraces,
  };

  const lines: PayrollLine[] = [
    line('PF_EMPLOYEE', 'Provident Fund (Employee)', 'DEDUCTION', employee, {
      ...baseTrace,
      formula: 'Σ segments round(contributionWage × employeeRate)',
    }),
    line('PF_EMPLOYER_EPS', 'Pension Fund (Employer)', 'EMPLOYER', eps, {
      ...baseTrace,
      formula: 'Σ segments round(min(wages, epsCeiling) × epsRate) — EPS members only',
    }),
    line('PF_EMPLOYER_EPF', 'Provident Fund (Employer)', 'EMPLOYER', epf, {
      ...baseTrace,
      formula: 'employerTotal − EPS',
    }),
    line('EDLI', 'EDLI Contribution', 'EMPLOYER', edli, {
      ...baseTrace,
      formula: 'Σ segments round(min(wages, edliCeiling) × edliRate)',
    }),
    line('PF_ADMIN', 'EPF Admin Charges', 'EMPLOYER', adminRaw, {
      ...baseTrace,
      formula: 'Σ segments round(contributionWage × adminRate)',
      notes: [
        'Establishment-level monthly minimum (₹500 with contributing members, ₹75 without) is applied at run level.',
      ],
    }),
  ];
  if (edliAdmin > ZERO) {
    lines.push(
      line('EDLI_ADMIN', 'EDLI Admin Charges', 'EMPLOYER', edliAdmin, {
        ...baseTrace,
        formula: 'Σ segments round(min(wages, edliCeiling) × edliAdminRate)',
      }),
    );
  }
  if (vpf > ZERO) {
    lines.push(
      line('VPF', 'Voluntary Provident Fund', 'DEDUCTION', vpf, {
        ...baseTrace,
        formula: `Σ segments round(contributionWage × ${input.vpfRate})`,
      }),
    );
  }

  return {
    employeePaise: employee,
    employerPaise: employerTotal,
    epsPaise: eps,
    epfPaise: epf,
    edliPaise: edli,
    adminRawPaise: adminRaw,
    edliAdminPaise: edliAdmin,
    vpfPaise: vpf,
    lines,
  };
}

// ───────────────────────────── ESI ─────────────────────────────

export interface EsiSegmentInput {
  from: string;
  to: string;
  wagesPaise: Paise;
  pack: RulePack<EsiPayload>;
}

export interface EsiInput {
  applicable: boolean;
  segments: readonly EsiSegmentInput[];
  /** Present only when a client-convention component base was configured. */
  convention?: {
    label: string;
    components: string[];
    /** Exact bigint paise: the sum of the configured earning components. */
    basePaise: Paise;
    statutoryBasePaise: Paise;
  };
}

export interface EsiResult {
  employeePaise: Paise;
  employerPaise: Paise;
  crossedLimit: boolean;
  lines: PayrollLine[];
}

export function computeEsi(input: EsiInput): EsiResult {
  if (!input.applicable || input.segments.length === 0) {
    return { employeePaise: ZERO, employerPaise: ZERO, crossedLimit: false, lines: [] };
  }

  let employee = ZERO;
  let employer = ZERO;
  let crossedLimit = false;
  const traces: TraceNode[] = [];

  for (const segment of input.segments) {
    const { payload } = segment.pack;
    const wages = toDecimal(segment.wagesPaise);
    // Each share is rounded UP to the next higher rupee.
    const segmentEmployee = roundDecimalToRupee(wages.mul(payload.employeeRate), RoundingMode.CEIL);
    const segmentEmployer = roundDecimalToRupee(wages.mul(payload.employerRate), RoundingMode.CEIL);
    employee = (employee + segmentEmployee) as Paise;
    employer = (employer + segmentEmployer) as Paise;
    if (segment.wagesPaise > payload.wageLimitPaise) crossedLimit = true;
    traces.push({
      rule: 'ESI.segment',
      rulePack: packRef(segment.pack),
      rounding: 'RUPEE_CEIL (next higher rupee, each share separately)',
      inputs: {
        from: segment.from,
        to: segment.to,
        wagesPaise: segment.wagesPaise.toString(),
        wageLimitPaise: payload.wageLimitPaise.toString(),
        employeePaise: segmentEmployee.toString(),
        employerPaise: segmentEmployer.toString(),
      },
    });
  }

  const trace: TraceNode = {
    rule: 'ESI',
    formula: 'Σ segments ceil_rupee(wages × rate)',
    ...(input.convention
      ? {
          inputs: {
            baseMode: input.convention.label,
            componentCodes: input.convention.components.join(','),
            basePaise: input.convention.basePaise.toString(),
            statutoryBasePaise: input.convention.statutoryBasePaise.toString(),
          },
        }
      : {}),
    children: traces,
    notes: [
      ...(input.convention
        ? ['Client convention (RULE difference): ESI base computed from configured components rather than statutory wages.']
        : []),
      ...(crossedLimit
        ? ['Wages exceed the ESI limit — coverage continues only to the end of the contribution period (Apr–Sep / Oct–Mar).']
        : []),
    ],
  };

  return {
    employeePaise: employee,
    employerPaise: employer,
    crossedLimit,
    lines: [
      line('ESI_EMPLOYEE', 'ESI (Employee)', 'DEDUCTION', employee, trace),
      line('ESI_EMPLOYER', 'ESI (Employer)', 'EMPLOYER', employer, trace),
    ],
  };
}

// ───────────────────────────── PT ─────────────────────────────

export interface PtInput {
  grossPaise: Paise;
  statutoryWagesPaise: Paise;
  exempt: boolean;
  exemptReason?: string;
  gender: 'MALE' | 'FEMALE' | 'OTHER' | null;
  ageYears: number | null;
  /** Calendar month of the period (1-12) — decides whether the charge falls here. */
  month: number;
  pack: RulePack<PtPayload>;
}

export interface PtResult {
  amountPaise: Paise;
  lines: PayrollLine[];
  /** Which slab basis the pack used — MONTHLY, HALF_YEARLY or ANNUAL. */
  slabBasis: 'MONTHLY' | 'HALF_YEARLY' | 'ANNUAL';
  /** The amount the slab was tested against (basis × multiplier). */
  slabInputPaise: Paise;
  /** True when no variant matched the employee's gender/age and a fallback was applied. */
  variantFallback: boolean;
  /**
   * Set when the pack needed a datum the employee does not have, so no variant
   * could be chosen honestly. The caller must REFUSE (a BLOCKER), never charge
   * a guessed slab.
   */
  missingInput: 'GENDER' | 'AGE' | null;
}

interface VariantSelection {
  variant: PtVariant | null;
  /** false → the pack had no variant matching gender/age and a fallback was used. */
  matched: boolean;
  /** A variant would have matched if this datum were known. */
  missingInput: 'GENDER' | 'AGE' | null;
}

function selectVariant(variants: readonly PtVariant[], input: PtInput): VariantSelection {
  let missing: 'GENDER' | 'AGE' | null = null;
  for (const variant of variants) {
    if (variant.gender !== null && variant.gender !== input.gender) {
      if (input.gender === null) missing = 'GENDER';
      continue;
    }
    if (variant.ageMinYears !== null && (input.ageYears === null || input.ageYears < variant.ageMinYears)) {
      if (input.ageYears === null) missing = missing ?? 'AGE';
      continue;
    }
    if (variant.ageMaxYears !== null && (input.ageYears === null || input.ageYears >= variant.ageMaxYears)) {
      if (input.ageYears === null) missing = missing ?? 'AGE';
      continue;
    }
    return { variant, matched: true, missingInput: null };
  }
  // Nothing matched, and there are two very different reasons.
  //
  //  1. The employee is MISSING a datum this pack needs - a Maharashtra
  //     employee with no gender, a Karnataka employee with no date of birth.
  //     Charging the default variant would be a guess about a real person's
  //     tax, so the answer is "no variant" and the caller refuses the run.
  //
  //  2. The data is complete and simply matches nothing (an employee recorded
  //     as OTHER in a gendered pack). Returning "no PT" there would silently
  //     UNDER-charge, so the pack's default variant is applied and flagged for
  //     payroll to correct the master data.
  if (missing !== null) {
    return { variant: null, matched: false, missingInput: missing };
  }
  const catchAll = variants.find(
    (v) => v.gender === null && v.ageMinYears === null && v.ageMaxYears === null,
  );
  const fallback = catchAll ?? variants[0];
  return { variant: fallback ?? null, matched: false, missingInput: null };
}

export function computePt(input: PtInput): PtResult {
  const { payload } = input.pack;
  if (input.exempt) {
    return {
      amountPaise: ZERO,
      slabBasis: 'MONTHLY',
      slabInputPaise: ZERO,
      variantFallback: false,
      missingInput: null,
      lines: [
        line('PT', 'Professional Tax', 'INFORMATIONAL', ZERO, {
          rule: 'PT.exempt',
          rulePack: packRef(input.pack),
          notes: [input.exemptReason ?? 'Employee is exempt from professional tax.'],
        }),
      ],
    };
  }

  const selection = selectVariant(payload.variants, input);
  const variant = selection.variant;
  if (!variant) {
    return {
      amountPaise: ZERO,
      slabBasis: 'MONTHLY',
      slabInputPaise: ZERO,
      variantFallback: false,
      missingInput: selection.missingInput,
      lines: [
        line('PT', 'Professional Tax', 'INFORMATIONAL', ZERO, {
          rule: 'PT.noVariant',
          rulePack: packRef(input.pack),
          inputs: { gender: input.gender, ageYears: input.ageYears },
          notes: [
            selection.missingInput === null
              ? 'No PT variant matches this employee — verify the pack covers this gender/age combination.'
              : `No PT variant could be chosen: this pack needs the employee's ${
                  selection.missingInput === 'GENDER' ? 'gender' : 'date of birth'
                } and the master data does not carry it.`,
          ],
        }),
      ],
    };
  }
  if (!variant.chargeMonths.includes(input.month)) {
    return {
      amountPaise: ZERO,
      slabBasis: variant.slabBasis,
      slabInputPaise: ZERO,
      variantFallback: !selection.matched,
      missingInput: null,
      lines: [],
    };
  }

  const basisAmount = variant.basis === 'GROSS' ? input.grossPaise : input.statutoryWagesPaise;
  const multiplier = variant.slabBasis === 'MONTHLY' ? 1 : variant.slabBasis === 'HALF_YEARLY' ? 6 : 12;
  const slabInput = (basisAmount * BigInt(multiplier)) as Paise;

  const slab = variant.slabs.find(
    (s) => slabInput >= s.minPaise && (s.maxPaise === null || slabInput <= s.maxPaise),
  );
  if (!slab) {
    throw new RulePackError(
      `PT pack ${input.pack.version} has no slab covering ${slabInput.toString()} paise (${variant.slabBasis}). ` +
        `The pack is malformed.`,
    );
  }

  const specialMonth = variant.monthOverride !== null && variant.monthOverride.month === input.month;
  const amount = specialMonth && slab.overrideAmountPaise !== undefined ? slab.overrideAmountPaise : slab.amountPaise;

  const notes: string[] = [];
  if (!selection.matched) {
    notes.push(
      `No PT variant matched gender "${input.gender}" / age ${input.ageYears ?? 'unknown'}; ` +
        'the default (highest-rate) variant was applied. Correct the master data.',
    );
  }
  if (variant.slabBasis !== 'MONTHLY') {
    notes.push(
      `Slab tested on ${variant.slabBasis.toLowerCase()} income projected from this month's ` +
        `${variant.basis.toLowerCase()} (×${multiplier}) — verify for mid-period joiners or LOP.`,
    );
  }
  if (specialMonth && slab.overrideAmountPaise !== undefined) {
    notes.push(`Month override applied (${slab.overrideAmountPaise.toString()} paise).`);
  }

  return {
    amountPaise: amount,
    slabBasis: variant.slabBasis,
    slabInputPaise: slabInput,
    variantFallback: !selection.matched,
    missingInput: null,
    lines: [
      line('PT', 'Professional Tax', 'DEDUCTION', amount, {
        rule: 'PT.slab',
        rulePack: packRef(input.pack),
        formula: `slab(${variant.basis} × ${multiplier})`,
        inputs: {
          basis: variant.basis,
          basisAmountPaise: basisAmount.toString(),
          slabBasis: variant.slabBasis,
          slabInputPaise: slabInput.toString(),
          slabMinPaise: slab.minPaise.toString(),
          slabMaxPaise: slab.maxPaise === null ? null : slab.maxPaise.toString(),
          frequency: variant.frequency,
          month: input.month,
          variantMatched: selection.matched,
        },
        notes,
      }),
    ],
  };
}

// ───────────────────────────── LWF ─────────────────────────────

export interface LwfInput {
  grossPaise: Paise;
  exempt: boolean;
  supervisory: boolean;
  month: number;
  pack: RulePack<LwfPayload>;
}

export function computeLwf(input: LwfInput): PayrollLine[] {
  const { payload } = input.pack;
  if (input.exempt) return [];
  if (!payload.chargeMonths.includes(input.month)) return [];
  if (payload.wageThresholdPaise !== null && input.grossPaise > payload.wageThresholdPaise) return [];
  if (payload.supervisoryExclusionAbovePaise !== null && input.supervisory) {
    if (input.grossPaise > payload.supervisoryExclusionAbovePaise) return [];
  }

  const cap = (amount: Paise, capPaise: Paise | null): Paise =>
    capPaise !== null && amount > capPaise ? capPaise : amount;
  const share = (
    rate: string | null,
    flatPaise: Paise,
    capPaise: Paise | null,
  ): Paise =>
    rate === null
      ? flatPaise
      : cap(
          roundDecimalToRupee(toDecimal(input.grossPaise).mul(rate), RoundingMode.HALF_UP),
          capPaise,
        );
  const employeeAmount = share(payload.employeeRate, payload.employeePaise, payload.employeeCapPaise);
  const employerAmount = share(payload.employerRate, payload.employerPaise, payload.employerCapPaise);

  const trace: TraceNode = {
    rule: 'LWF',
    rulePack: packRef(input.pack),
    inputs: {
      grossPaise: input.grossPaise.toString(),
      frequency: payload.frequency,
      month: input.month,
      employeeAmountPaise: employeeAmount.toString(),
      employerAmountPaise: employerAmount.toString(),
    },
  };
  const lines: PayrollLine[] = [];
  if (employeeAmount > ZERO) {
    lines.push(line('LWF_EMPLOYEE', 'Labour Welfare Fund (Employee)', 'DEDUCTION', employeeAmount, trace));
  }
  if (employerAmount > ZERO) {
    lines.push(line('LWF_EMPLOYER', 'Labour Welfare Fund (Employer)', 'EMPLOYER', employerAmount, trace));
  }
  return lines;
}

// ───────────────────── Gratuity & bonus provisions ─────────────────────

export function computeGratuityProvision(args: {
  gratuityBasePaise: Paise;
  rate: string;
  eligible: boolean;
  pack: RulePack<GratuityPayload>;
}): PayrollLine[] {
  if (!args.eligible) return [];
  const amount = fromDecimal(toDecimal(args.gratuityBasePaise).mul(args.rate), RoundingMode.HALF_UP);
  return [
    line('GRATUITY_PROVISION', 'Gratuity Provision', 'EMPLOYER', amount, {
      rule: 'GRATUITY.provision',
      rulePack: packRef(args.pack),
      formula: `round(wages × ${args.rate})`,
      inputs: { gratuityBasePaise: args.gratuityBasePaise.toString(), rate: args.rate },
      notes: [
        'Provision only — payout is wages × 15 ÷ 26 × completed years at separation.',
        'Tax exemption still follows basic+DA (not yet aligned with the Code wage base) — flag to tax.',
      ],
    }),
  ];
}

export function computeBonusProvision(args: {
  bonusBasePaise: Paise;
  rate: string;
  pack: RulePack<BonusPayload>;
}): PayrollLine[] {
  const amount = fromDecimal(toDecimal(args.bonusBasePaise).mul(args.rate), RoundingMode.HALF_UP);
  return [
    line('BONUS_PROVISION', 'Statutory Bonus Provision', 'EMPLOYER', amount, {
      rule: 'BONUS.provision',
      rulePack: packRef(args.pack),
      formula: `round(bonusBase × ${args.rate})`,
      inputs: { bonusBasePaise: args.bonusBasePaise.toString(), rate: args.rate },
      notes: ['Provision only — actual bonus is paid per the Code on Wages cycle.'],
    }),
  ];
}
