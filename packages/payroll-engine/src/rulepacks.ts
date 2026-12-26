/**
 * Rule-packs: statutory law as VERSIONED DATA, never code.
 *
 * A legislative change (PF ceiling, PT slab, tax slab) is a row insert plus a
 * maker-checker approval — not a release. Every computation stamps the exact
 * pack versions it used, so a past payroll run can be replayed byte-for-byte.
 *
 * A pack can change MID-PERIOD (the 17 Sep 2026 PF ceiling is the live
 * example), so resolution returns SEGMENTS, not a single pack.
 */
import type { Paise } from '@hrms/money';
import type { ExemptionKind, WageCharacter, WageClass } from './types.js';

export type RulePackCode = 'PF' | 'ESI' | 'PT' | 'LWF' | 'TDS' | 'WAGES' | 'GRATUITY' | 'BONUS';

export interface RulePack<P = unknown> {
  code: RulePackCode;
  version: string;
  /** YYYY-MM-DD, inclusive */
  effectiveFrom: string;
  /** YYYY-MM-DD, inclusive; null = open-ended */
  effectiveTo: string | null;
  /** null = all-India; otherwise a state code such as 'KA' */
  state: string | null;
  /** null = state-wide; otherwise a local body (Tamil Nadu PT is per corporation) */
  localBody: string | null;
  /** Source citations and open verification items — the audit trail for the pack. */
  notes?: string[];
  payload: P;
}

export interface PfPayload {
  wageCeilingPaise: Paise;
  employeeRate: string;
  employerRate: string;
  epsRate: string;
  /** EPS is always computed on wages capped at this ceiling. */
  epsWageCeilingPaise: Paise;
  edliRate: string;
  edliWageCeilingPaise: Paise;
  adminRate: string;
  /** Minimum admin charge per establishment per month WITH contributing members. */
  adminMinWithMembersPaise: Paise;
  /** Minimum admin charge per establishment per month with NO contributing member. */
  adminMinWithoutMembersPaise: Paise;
  /** EDLI admin charges were waived w.e.f. 1 Apr 2017 — keep it data, not code. */
  edliAdminRate: string;
  /** Rounding per contribution head: nearest rupee, 50 paise or more rounds up. */
  rounding: 'RUPEE_HALF_UP' | 'PAISE_HALF_UP';
}

export interface EsiPayload {
  wageLimitPaise: Paise;
  /** Higher limit for persons with disability. */
  disabilityWageLimitPaise: Paise;
  /**
   * Rule 52 ESI (Central) Rules 1950 / S.O. 6338(E): an employee whose average
   * daily wages are up to and including this amount (₹176) pays NO employee
   * share; the employer share continues (F-31).
   * Optional so historical pack versions keep their exact published payload;
   * packs carrying this field also set `averageDailyWageDivisor`.
   */
  employeeExemptionDailyWagePaise?: Paise;
  /** Days divisor for the monthly-rated average daily wage test (26). */
  averageDailyWageDivisor?: number;
  employeeRate: string;
  employerRate: string;
  /** Each share is rounded UP to the next higher rupee. */
  rounding: 'RUPEE_CEIL';
  /**
   * Which base ESI contributions are computed on.
   * STATUTORY_WAGES = s.2(88) CoSS (the Code position, per MoLE FAQ 123).
   * GROSS_EARNINGS = the legacy ESIC portal position (HRA/OT/conveyance in).
   * The ESIC portal still contradicts the Code — this is the single biggest
   * compliance exposure, so it must be a data choice, not a hard-coded one.
   */
  base: 'STATUTORY_WAGES' | 'GROSS_EARNINGS';
}

export interface PtSlab {
  minPaise: Paise;
  /** null = no upper bound */
  maxPaise: Paise | null;
  /** Amount charged per collection event (month / half-year / year). */
  amountPaise: Paise;
  /**
   * Amount charged from THIS slab in the variant's `monthOverride.month`, when
   * it differs from `amountPaise` (Maharashtra/Karnataka February ₹300 on the
   * top slab; Madhya Pradesh 12th-month true-up of ₹174 / ₹212).
   */
  overrideAmountPaise?: Paise;
}

export interface PtVariant {
  /** null = applies to every gender */
  gender: 'MALE' | 'FEMALE' | null;
  /** Variant applies only from this age (e.g. senior-citizen exemption). */
  ageMinYears: number | null;
  /** Variant applies only below this age (null = no upper bound). */
  ageMaxYears: number | null;
  /** null = no PT at all (e.g. women below threshold is expressed as a nil slab) */
  frequency: 'MONTHLY' | 'HALF_YEARLY' | 'ANNUAL';
  /** Calendar months (1-12) in which the amount is collected. */
  chargeMonths: number[];
  /** 'GROSS' = state PT acts generally test gross salary; 'STATUTORY_WAGES' = s.2(88) wages. */
  basis: 'GROSS' | 'STATUTORY_WAGES';
  /**
   * What the slab ranges are expressed in. Tamil Nadu PT slabs are on average
   * HALF-YEARLY income, so the engine scales the period wage accordingly.
   */
  slabBasis: 'MONTHLY' | 'HALF_YEARLY' | 'ANNUAL';
  slabs: PtSlab[];
  /** Special month whose slabs may carry `overrideAmountPaise` (e.g. February, or MP's 12th month). */
  monthOverride: { month: number } | null;
}

export interface PtPayload {
  variants: PtVariant[];
}

export interface LwfPayload {
  frequency: 'MONTHLY' | 'HALF_YEARLY' | 'ANNUAL';
  chargeMonths: number[];
  /** Flat share per charge event. Used when the corresponding rate is null. */
  employeePaise: Paise;
  employerPaise: Paise;
  /**
   * Percentage-of-gross share (Haryana: 0.2% capped at ₹35). null → flat amount.
   * Computed on the month's gross and rounded to the nearest rupee, then capped.
   */
  employeeRate: string | null;
  employeeCapPaise: Paise | null;
  employerRate: string | null;
  employerCapPaise: Paise | null;
  /**
   * Establishment-level minimum employer share per remittance period
   * (Madhya Pradesh ₹2,500, Chhattisgarh ₹1,500). NOT applied per employee —
   * the payroll-run aggregator tops up the establishment total.
   */
  employerMinPerEstablishmentPaise: Paise | null;
  /** null = applies to every employee */
  wageThresholdPaise: Paise | null;
  /** Supervisory/managerial exclusion threshold, if the state has one. */
  supervisoryExclusionAbovePaise: Paise | null;
}

export interface TaxSlab {
  fromPaise: Paise;
  /** null = no upper bound */
  toPaise: Paise | null;
  rate: string;
}

export interface RegimePayload {
  slabs: TaxSlab[];
  standardDeductionPaise: Paise;
  rebate: { thresholdPaise: Paise; maxRebatePaise: Paise; marginalRelief: boolean } | null;
  surcharge: { thresholdPaise: Paise; rate: string }[];
  /** Chapter VI-A sections allowed under this regime, e.g. '80C'. */
  allowedDeductions: string[];
  /**
   * Professional tax (s.19(1) Table Sl.1) is blocked under the new regime by
   * s.202(2)(a)(iv) — so this flag is data, and it is false for NEW.
   */
  professionalTaxDeductible: boolean;
  /** Exemption kinds this regime allows (Schedule III / Rule 280). */
  availableExemptions: ExemptionKind[];
  /** Employer NPS (s.124 ITA 2025) cap as a rate of salary, e.g. '0.14'. */
  employerNpsMaxRate: string;
}

export interface ExemptionRule {
  /** Cap per month (per child when `perChild` is true). null = no monthly cap. */
  monthlyCapPaise: Paise | null;
  perChild: boolean;
  maxChildren: number | null;
  /** Cap for the year. null = no annual cap. */
  annualCapPaise: Paise | null;
}

export interface TdsPayload {
  financialYear: string;
  cessRate: string;
  rounding: 'NEAREST_TEN_RUPEES';
  /** Caps and availability per exemption kind — law as data. */
  exemptions: Record<ExemptionKind, ExemptionRule>;
  /** Cities eligible for the higher HRA rate (Rule 279: 8 cities from 1 Apr 2026). */
  hraMetroCities: string[];
  hraMetroRate: string;
  hraNonMetroRate: string;
  regimes: { NEW: RegimePayload; OLD: RegimePayload };
}

export interface WagesPayload {
  /** '0.5' — the Code on Wages wage-floor ratio. */
  wageFloorRatio: string;
  /** false before the Code came into force (21 Nov 2025): no add-back applied. */
  addBackEnabled: boolean;
  /**
   * Whether gratuity / retrenchment compensation (clauses (j),(k)) sit in the
   * DENOMINATOR of the 50% test. MoLE's own two illustrations disagree;
   * default false (they sit outside both sides), flagged for the SME.
   */
  denominatorIncludesDenominatorOnly: boolean;
  /** Code on Wages s.18(3): total deductions cannot exceed this share of wages. */
  deductionCapRatio: string;
  /** character → class (missing characters default to CORE). Law, not code. */
  classes: Partial<Record<WageCharacter, WageClass>>;
  /** Characters forming statutory "basic + DA + retaining allowance" (the s.2(y) basic-wages view; HRA/NPS uses `hraSalaryPaise` which excludes retaining). */
  basicDaCharacters: WageCharacter[];
}

export interface GratuityPayload {
  daysInMonth: number;
  numeratorDays: number;
  eligibilityYears: number;
  /** Fixed-term employees qualify pro-rata after this many years. */
  fixedTermEligibilityYears: number;
  taxFreeCapPaise: Paise;
  /** Optional SME pack fields for s.19 tax exemption (defaults in settlement-dues when absent). */
  leaveEncashmentTaxFreeLimitPaise?: Paise;
  daFormsPartOfRetirementBenefits?: boolean;
  gratuityTaxSlabMode?: 'SL5_STATUTORY' | 'SL6_OTHER';
}

export interface BonusPayload {
  minRate: string;
  maxRate: string;
  /** Eligibility: wages must not exceed this. */
  eligibilityWageCeilingPaise: Paise;
  /** Calculation ceiling: bonus is computed as if wages were this (or minimum wage, if higher). */
  calculationWageCeilingPaise: Paise;
  eligibilityDays: number;
}

export class RulePackError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RulePackError';
  }
}

function matches(pack: RulePack, asOf: string, state?: string, localBody?: string | null): boolean {
  if (asOf < pack.effectiveFrom) return false;
  if (pack.effectiveTo !== null && asOf > pack.effectiveTo) return false;
  if (pack.state !== null && pack.state !== state) return false;
  if (pack.state !== null && pack.localBody !== null && pack.localBody !== localBody) return false;
  return true;
}

/** Jurisdiction specificity: local body (2) beats state (1) beats national (0). */
function specificity(pack: RulePack): number {
  if (pack.localBody !== null) return 2;
  if (pack.state !== null) return 1;
  return 0;
}

/**
 * Pure numeric-segment version comparison with NO locale dependence (F-02).
 * `'2026.10.1'` > `'2026.9.2'`; `'FY2026-27.2'` > `'FY2026-27'`; shorter prefix
 * sorts before its extension.
 */
export function compareRulePackVersions(a: string, b: string): number {
  if (a === b) return 0;
  const ta = a.match(/\d+|\D+/g) ?? [];
  const tb = b.match(/\d+|\D+/g) ?? [];
  const n = Math.min(ta.length, tb.length);
  for (let i = 0; i < n; i++) {
    const x = ta[i]!;
    const y = tb[i]!;
    if (x === y) continue;
    const xNum = /^\d+$/.test(x);
    const yNum = /^\d+$/.test(y);
    if (xNum && yNum) {
      const bx = BigInt(x);
      const by = BigInt(y);
      if (bx !== by) return bx < by ? -1 : 1;
      // Equal numeric value, different leading zeros: shorter token first.
      return x.length < y.length ? -1 : 1;
    }
    if (xNum !== yNum) {
      // Numeric revision segments outrank bare alpha separators like "-rc".
      return xNum ? 1 : -1;
    }
    return x < y ? -1 : 1;
  }
  return ta.length < tb.length ? -1 : 1;
}

function latest(candidates: RulePack[]): RulePack {
  candidates.sort((a, b) => {
    if (specificity(a) !== specificity(b)) return specificity(a) - specificity(b);
    if (a.effectiveFrom !== b.effectiveFrom) {
      return a.effectiveFrom < b.effectiveFrom ? -1 : 1;
    }
    return compareRulePackVersions(a.version, b.version);
  });
  return candidates[candidates.length - 1]!;
}

/** The pack in force on a single date. */
export function resolveRulePack<P = unknown>(
  packs: readonly RulePack[],
  code: RulePackCode,
  asOf: string,
  state?: string,
  localBody?: string | null,
): RulePack<P> {
  const candidates = packs.filter((pack) => pack.code === code && matches(pack, asOf, state, localBody));
  if (candidates.length === 0) {
    throw new RulePackError(
      `No ${code} rule-pack in force on ${asOf}${state ? ` for state ${state}` : ''}` +
        `${localBody ? ` / local body ${localBody}` : ''}. Publishing a pack is a data operation.`,
    );
  }
  return latest(candidates) as RulePack<P>;
}

export interface RulePackSegment<P = unknown> {
  from: string;
  to: string;
  pack: RulePack<P>;
}

/**
 * Split a period into contiguous segments, each governed by one pack.
 *
 * Required for mid-period law changes: September 2026 PF must be computed as
 * 1–16 Sep at the ₹15,000 ceiling and 17–30 Sep at ₹25,000, with each
 * segment's contributions rounded separately — exactly how EPFO's own
 * worked illustration does it.
 */
export function resolveRulePackSegments<P = unknown>(
  packs: readonly RulePack[],
  code: RulePackCode,
  periodStart: string,
  periodEnd: string,
  state?: string,
  localBody?: string | null,
): RulePackSegment<P>[] {
  const relevant = packs.filter(
    (pack) =>
      pack.code === code &&
      (pack.state === null || pack.state === state) &&
      (pack.state === null || pack.localBody === null || pack.localBody === localBody) &&
      pack.effectiveFrom <= periodEnd &&
      (pack.effectiveTo === null || pack.effectiveTo >= periodStart),
  );
  if (relevant.length === 0) {
    throw new RulePackError(`No ${code} rule-pack covers ${periodStart}..${periodEnd}${state ? ` for ${state}` : ''}.`);
  }

  const boundaries = new Set<string>([periodStart]);
  for (const pack of relevant) {
    if (pack.effectiveFrom > periodStart && pack.effectiveFrom <= periodEnd) boundaries.add(pack.effectiveFrom);
    if (pack.effectiveTo !== null && pack.effectiveTo >= periodStart && pack.effectiveTo < periodEnd) {
      boundaries.add(nextDay(pack.effectiveTo));
    }
  }
  const sorted = [...boundaries].sort();

  const segments: RulePackSegment<P>[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const from = sorted[i]!;
    const to = i + 1 < sorted.length ? previousDay(sorted[i + 1]!) : periodEnd;
    const candidates = relevant.filter((pack) => matches(pack, from, state, localBody));
    if (candidates.length === 0) {
      throw new RulePackError(`No ${code} pack in force on ${from}${state ? ` for ${state}` : ''}.`);
    }
    segments.push({ from, to, pack: latest(candidates) as RulePack<P> });
  }
  return segments;
}

function nextDay(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  const next = new Date(Date.UTC(y!, m! - 1, d! + 1));
  return next.toISOString().slice(0, 10);
}

function previousDay(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  const prev = new Date(Date.UTC(y!, m! - 1, d! - 1));
  return prev.toISOString().slice(0, 10);
}

/**
 * Structural validation of a pack before it can be published. Returns a list
 * of problems (empty = valid). Authoring-time guard: a typo in a slab must
 * never reach a payroll run.
 */
export function validateRulePack(pack: RulePack): string[] {
  const problems: string[] = [];
  const p = pack.payload as Record<string, unknown>;

  if (!/^\d{4}-\d{2}-\d{2}$/.test(pack.effectiveFrom)) {
    problems.push(`effectiveFrom must be YYYY-MM-DD, got "${pack.effectiveFrom}"`);
  }
  if (pack.effectiveTo !== null && !/^\d{4}-\d{2}-\d{2}$/.test(pack.effectiveTo)) {
    problems.push(`effectiveTo must be YYYY-MM-DD or null, got "${pack.effectiveTo}"`);
  }
  if (pack.effectiveTo !== null && pack.effectiveTo < pack.effectiveFrom) {
    problems.push('effectiveTo precedes effectiveFrom');
  }

  const requireRate = (key: string, source: Record<string, unknown> = p) => {
    const value = source[key];
    if (typeof value !== 'string' || !/^\d+(\.\d+)?$/.test(value)) {
      problems.push(`${key} must be a decimal string (e.g. "0.12"), got ${JSON.stringify(value)}`);
    }
  };
  const requireMoney = (key: string, source: Record<string, unknown> = p) => {
    const value = source[key];
    if (typeof value !== 'bigint') problems.push(`${key} must be bigint paise, got ${typeof value}`);
    else if (value < 0n) problems.push(`${key} must not be negative`);
  };
  const checkSlabs = (slabs: unknown, label: string) => {
    if (!Array.isArray(slabs) || slabs.length === 0) {
      problems.push(`${label}: at least one slab required`);
      return;
    }
    let previousMax: bigint | null = null;
    slabs.forEach((slab, index) => {
      const s = slab as PtSlab;
      if (typeof s.minPaise !== 'bigint' || typeof s.amountPaise !== 'bigint') {
        problems.push(`${label}[${index}] amounts must be bigint paise`);
        return;
      }
      if (s.maxPaise !== null && s.maxPaise < s.minPaise) {
        problems.push(`${label}[${index}] max precedes min`);
      }
      if (previousMax !== null && s.minPaise !== previousMax + 1n) {
        problems.push(`${label}[${index}] must start at previous max + 1 paise (gap or overlap)`);
      }
      previousMax = s.maxPaise;
    });
    if (previousMax !== null) problems.push(`${label}: the last slab must be open-ended (maxPaise: null)`);
  };

  switch (pack.code) {
    case 'PF':
      ['employeeRate', 'employerRate', 'epsRate', 'edliRate', 'adminRate', 'edliAdminRate'].forEach((k) => requireRate(k));
      [
        'wageCeilingPaise',
        'epsWageCeilingPaise',
        'edliWageCeilingPaise',
        'adminMinWithMembersPaise',
        'adminMinWithoutMembersPaise',
      ].forEach((k) => requireMoney(k));
      break;
    case 'ESI':
      ['employeeRate', 'employerRate'].forEach((k) => requireRate(k));
      requireMoney('wageLimitPaise');
      requireMoney('disabilityWageLimitPaise');
      if (p.employeeExemptionDailyWagePaise !== undefined) {
        requireMoney('employeeExemptionDailyWagePaise');
      }
      if (p.averageDailyWageDivisor !== undefined) {
        if (
          typeof p.averageDailyWageDivisor !== 'number' ||
          !Number.isInteger(p.averageDailyWageDivisor) ||
          p.averageDailyWageDivisor <= 0
        ) {
          problems.push(`averageDailyWageDivisor must be a positive integer, got ${JSON.stringify(p.averageDailyWageDivisor)}`);
        }
      }
      break;
    case 'PT': {
      const variants = p.variants;
      if (!Array.isArray(variants) || variants.length === 0) {
        problems.push('PT pack needs at least one variant');
        break;
      }
      variants.forEach((variant, index) => {
        const v = variant as PtVariant;
        if (!Array.isArray(v.chargeMonths)) {
          problems.push(`variants[${index}]: chargeMonths must be an array`);
        }
        checkSlabs(v.slabs, `variants[${index}].slabs`);
      });
      break;
    }
    case 'LWF':
      requireMoney('employeePaise');
      requireMoney('employerPaise');
      if (p.employeeRate !== null) requireRate('employeeRate');
      if (p.employerRate !== null) requireRate('employerRate');
      break;
    case 'TDS': {
      requireRate('cessRate');
      const regimes = p.regimes as { NEW?: RegimePayload; OLD?: RegimePayload } | undefined;
      for (const regime of ['NEW', 'OLD'] as const) {
        const payload = regimes?.[regime];
        if (!payload) {
          problems.push(`missing ${regime} regime`);
          continue;
        }
        const slabs = payload.slabs;
        if (!Array.isArray(slabs) || slabs.length === 0) {
          problems.push(`${regime}: at least one slab required`);
          continue;
        }
        let previousMax: bigint | null = null;
        slabs.forEach((slab, index) => {
          if (typeof slab.fromPaise !== 'bigint' || typeof slab.rate !== 'string') {
            problems.push(`${regime}.slabs[${index}] is malformed`);
            return;
          }
          if (previousMax !== null && slab.fromPaise !== previousMax + 1n) {
            problems.push(`${regime}.slabs[${index}] must start at previous max + 1 paise`);
          }
          if (!/^\d+(\.\d+)?$/.test(slab.rate)) {
            problems.push(`${regime}.slabs[${index}].rate must be a decimal string`);
          }
          previousMax = slab.toPaise;
        });
        if (previousMax !== null) problems.push(`${regime}: last slab must be open-ended (toPaise: null)`);
        requireRate('employerNpsMaxRate', payload as unknown as Record<string, unknown>);
      }
      break;
    }
    case 'WAGES': {
      requireRate('wageFloorRatio');
      const classes = p.classes as Record<string, string> | undefined;
      if (!classes || typeof classes !== 'object') problems.push('classes map is required');
      else {
        const valid = new Set<WageClass>(['CORE', 'EXCLUDED', 'DENOMINATOR_ONLY', 'OUTSIDE']);
        for (const [character, cls] of Object.entries(classes)) {
          if (!valid.has(cls as WageClass)) problems.push(`classes.${character} has invalid class "${cls}"`);
        }
      }
      break;
    }
    case 'GRATUITY':
      requireMoney('taxFreeCapPaise');
      break;
    case 'BONUS':
      ['minRate', 'maxRate'].forEach((k) => requireRate(k));
      requireMoney('eligibilityWageCeilingPaise');
      requireMoney('calculationWageCeilingPaise');
      break;
  }
  return problems;
}
