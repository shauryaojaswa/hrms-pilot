/**
 * Validation and normalisation for employee TDS declarations.
 *
 * The declaration is the employee's own claim (regime, rent, children, Chapter
 * VI-A deductions, previous-employer figures). It is NOT trusted input: every
 * money field must be an integer string of paise (never a JSON number, never
 * rupees), the regime must be one the engine knows, and the financial year
 * must be a real April–March year.
 *
 * The normalised shape maps 1:1 onto the payroll engine's `TdsInput`
 * (packages/payroll-engine/src/types.ts), so the snapshot assembler can hand it
 * to the engine without reinterpreting it.
 */
import type { ExemptionKind } from '@hrms/payroll-engine';
import { ValidationError, requireObject } from '../common/validation.js';

export const REGIMES = ['NEW', 'OLD'] as const;
export type Regime = (typeof REGIMES)[number];

/**
 * The two decisions the employer can take on a declaration.
 *
 * They are the outcome vocabulary of a REVIEW, not a status column: the
 * decision lives in its own record, and the declaration itself is never
 * rewritten by a review.
 */
export const REVIEW_DECISIONS = ['APPROVED', 'REJECTED'] as const;
export type ReviewDecision = (typeof REVIEW_DECISIONS)[number];

/**
 * Exemption kinds the engine consumes in `TdsInput.annualClaims`. `NONE` is
 * not a claim and is rejected.
 */
export const DECLARATION_EXEMPTION_KINDS: readonly ExemptionKind[] = [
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

/** API field → Chapter VI-A section key stored in `tds_declarations.deductions`. */
export const SECTION_FIELDS: Readonly<Record<string, string>> = {
  section80CPaise: '80C',
  section80DPaise: '80D',
  section80CCD1BPaise: '80CCD1B',
  section80GPaise: '80G',
  section80TTAPaise: '80TTA',
  section80EPaise: '80E',
  section80GGPaise: '80GG',
  // Form 122 / s.392(4)(a) other declarations (stored in deductions JSONB under
  // their own keys; assembler maps them to dedicated TdsInput fields):
  housePropertyLossPaisa: 'housePropertyLossPaisa',
  otherHeadIncomePaisa: 'otherHeadIncomePaisa',
  otherTdsTcsCreditPaisa: 'otherTdsTcsCreditPaisa',
};

const PAISE_INTEGER = /^\d+$/;
const FINANCIAL_YEAR = /^(\d{4})-(\d{2})$/;

/** The Indian financial year (April–March) containing `today`, e.g. '2026-27'. */
export function currentFinancialYear(today: Date = new Date()): string {
  const year = today.getFullYear();
  const month = today.getMonth() + 1;
  const start = month >= 4 ? year : year - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}

/** `YYYY-YY`, where the second part is the first plus one (e.g. 2026-27). */
export function requireFinancialYear(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new ValidationError(`${field} must be a financial year string like 2026-27`);
  }
  const match = FINANCIAL_YEAR.exec(value.trim());
  if (!match) {
    throw new ValidationError(`${field} must look like YYYY-YY (for example 2026-27)`);
  }
  const start = Number(match[1]);
  const end = Number(match[2]);
  if ((start + 1) % 100 !== end) {
    throw new ValidationError(`${field} is not a valid financial year: ${value}`);
  }
  return value.trim();
}

/**
 * The calendar bounds of a financial year: 1 April to 31 March.
 *
 * This is the SAME boundary the form rule uses (apps/api/src/exports/tds-form.ts
 * decides the form from these dates); this helper only turns the year into the
 * two dates every other date check is made against. It decides no form.
 */
export function financialYearBounds(financialYear: string): { start: string; end: string } {
  const year = requireFinancialYear(financialYear, 'financialYear');
  const start = Number(year.slice(0, 4));
  return {
    start: `${start}-04-01`,
    end: `${start + 1}-03-31`,
  };
}

/** The calendar day in India (UTC+05:30) right now, as YYYY-MM-DD. */
export function todayInIndia(now: Date = new Date()): string {
  return new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 10);
}

/** 'YYYY-MM-DD', and a REAL date (2026-02-30 is refused). */
export function requireIsoDay(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value.trim())) {
    throw new ValidationError(`${field} must be a YYYY-MM-DD date`);
  }
  const day = value.trim();
  const parsed = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== day) {
    throw new ValidationError(`${field} must be a real date`);
  }
  return day;
}

/** The decision on a declaration: APPROVED or REJECTED, and nothing else. */
export function requireReviewDecision(value: unknown): ReviewDecision {
  const decision = String(value ?? '').trim().toUpperCase();
  if (decision !== 'APPROVED' && decision !== 'REJECTED') {
    throw new ValidationError('decision must be APPROVED or REJECTED');
  }
  return decision;
}

/**
 * The remark on a decision.
 *
 * A rejection without a reason is a refusal the employee cannot act on, so a
 * rejection MUST carry one. An approval may carry one (it is read back to the
 * employee), but it is not required.
 */
export function requireRemarks(value: unknown, decision: ReviewDecision): string | null {
  if (value === undefined || value === null) {
    if (decision === 'REJECTED') {
      throw new ValidationError('a rejection must say why');
    }
    return null;
  }
  if (typeof value !== 'string') {
    throw new ValidationError('remarks must be text');
  }
  const remarks = value.trim();
  if (remarks.length === 0) {
    if (decision === 'REJECTED') {
      throw new ValidationError('a rejection must say why');
    }
    return null;
  }
  if (remarks.length > 500) {
    throw new ValidationError('remarks must be 500 characters or fewer');
  }
  return remarks;
}

/**
 * A money field: a non-negative integer string of PAISE. JSON numbers are
 * rejected on purpose — a float cannot carry paise exactly, and a rupees value
 * passed as paise would be a 100× error.
 */
export function requirePaiseString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !PAISE_INTEGER.test(value.trim())) {
    throw new ValidationError(`${field} must be a non-negative integer string of paise`);
  }
  const trimmed = value.trim();
  try {
    return BigInt(trimmed).toString();
  } catch {
    throw new ValidationError(`${field} is outside the bigint range`);
  }
}

export function optionalPaiseString(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  return requirePaiseString(value, field);
}

export function requireRegime(value: unknown): Regime {
  if (value !== 'NEW' && value !== 'OLD') {
    throw new ValidationError("regime must be 'NEW' or 'OLD'");
  }
  return value;
}

export function requireChildrenCount(value: unknown): number {
  if (value === undefined || value === null) return 0;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 100) {
    throw new ValidationError('childrenCount must be an integer between 0 and 100');
  }
  return value;
}

function normalizeAnnualClaims(value: unknown): Record<string, string> {
  if (value === undefined || value === null) return {};
  const claims = requireObject(value, 'annualClaims');
  const out: Record<string, string> = {};
  for (const [kind, amount] of Object.entries(claims)) {
    if (!DECLARATION_EXEMPTION_KINDS.includes(kind as ExemptionKind)) {
      throw new ValidationError(
        `annualClaims.${kind} is not an exemption kind the engine consumes ` +
          `(${DECLARATION_EXEMPTION_KINDS.join(', ')})`,
      );
    }
    out[kind] = requirePaiseString(amount, `annualClaims.${kind}`);
  }
  return out;
}

function normalizeDeductions(source: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [field, section] of Object.entries(SECTION_FIELDS)) {
    if (source[field] === undefined || source[field] === null) continue;
    out[section] = requirePaiseString(source[field], field);
  }
  return out;
}

export interface NormalizedTdsDeclaration {
  regime: Regime;
  financialYear: string;
  /**
   * The day the declaration takes effect.
   *
   * It is a DATE and not a timestamp: a declaration is effective-dated, and
   * the payroll snapshot asks "which declaration was in force on the day the
   * period ended". Today by default; it may be backdated inside the financial
   * year, and it may NEVER be in the future - a claim cannot take effect
   * before it was made.
   */
  validFrom: string;
  hraMonthlyRentPaise: string | null;
  hraCity: string | null;
  childrenCount: number;
  annualClaims: Record<string, string>;
  deductions: Record<string, string>;
  previousEmployerIncomePaise: string;
  previousEmployerTdsPaise: string;
  annualEmployerNpsPaise: string;
}

/** Validates a POST body and returns the canonical declaration. */
export function normalizeTdsDeclaration(body: unknown): NormalizedTdsDeclaration {
  const source = requireObject(body, 'body');

  const regime = requireRegime(source['regime']);
  const financialYear =
    source['financialYear'] === undefined
      ? currentFinancialYear()
      : requireFinancialYear(source['financialYear'], 'financialYear');

  const today = new Date().toISOString().slice(0, 10);
  const bounds = financialYearBounds(financialYear);
  const validFrom =
    source['validFrom'] === undefined || source['validFrom'] === null
      ? today
      : requireIsoDay(source['validFrom'], 'validFrom');
  if (validFrom > today) {
    throw new ValidationError('validFrom cannot be in the future');
  }
  if (validFrom < bounds.start) {
    throw new ValidationError(
      `validFrom cannot be before the financial year starts (${bounds.start})`,
    );
  }

  let hraCity: string | null = null;
  if (source['hraCity'] !== undefined && source['hraCity'] !== null) {
    if (typeof source['hraCity'] !== 'string') {
      throw new ValidationError('hraCity must be a string');
    }
    hraCity = source['hraCity'].trim() === '' ? null : source['hraCity'].trim();
  }

  return {
    regime,
    financialYear,
    validFrom,
    hraMonthlyRentPaise: optionalPaiseString(source['hraMonthlyRentPaise'], 'hraMonthlyRentPaise'),
    hraCity,
    childrenCount: requireChildrenCount(source['childrenCount']),
    annualClaims: normalizeAnnualClaims(source['annualClaims']),
    deductions: normalizeDeductions(source),
    previousEmployerIncomePaise:
      optionalPaiseString(source['previousEmployerIncomePaise'], 'previousEmployerIncomePaise') ?? '0',
    previousEmployerTdsPaise:
      optionalPaiseString(source['previousEmployerTdsPaise'], 'previousEmployerTdsPaise') ?? '0',
    annualEmployerNpsPaise:
      optionalPaiseString(source['annualEmployerNpsPaise'], 'annualEmployerNpsPaise') ?? '0',
  };
}
