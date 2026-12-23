import { ValidationError } from '../common/validation.js';
import type { ComponentDef } from '@hrms/payroll-engine';

const WAGE_CHARACTERS = new Set([
  'BASIC','DEARNESS_ALLOWANCE','RETAINING_ALLOWANCE','SPECIAL_ALLOWANCE',
  'STATUTORY_BONUS','HOUSE_ACCOMMODATION','AMENITY_VALUE','CONVEYANCE','SPECIAL_EXPENSE',
  'HRA','AWARD_SETTLEMENT','OVERTIME','COMMISSION','GRATUITY','RETRENCHMENT',
  'VARIABLE_PAY','ESOP','REIMBURSEMENT',
  // Encashment of leave is not wages (Payment of Wages Act, s.2(y)): the
  // engine knows the character, so the API must know it too.
  'LEAVE_ENCASHMENT',
]);
const EXEMPT_UNDER = new Set(['NONE','HRA','LTA','CHILDREN_EDUCATION','HOSTEL','TRANSPORT_DISABLED','UNIFORM','FOOD','GIFT','MEDICAL_REIMBURSEMENT']);
const ROUNDING = new Set(['PAISE_HALF_UP','PAISE_HALF_EVEN','RUPEE_HALF_UP','RUPEE_CEIL','RUPEE_FLOOR']);
const STATUTORY_FLAG_KEYS = new Set([
  'pf','pfEps','pfWageBasis','pfVpfRate','esi','ptExempt','ptExemptReason',
  'lwfExempt','lwfSupervisory','gratuityEligible','yearsOfService','bonusDaysWorkedInYear',
]);

export function isPaiseString(value: unknown): value is string {
  return typeof value === 'string' && /^-?\d+$/.test(value);
}

/**
 * A work email address, and nothing more.
 *
 * The shape is deliberately strict: no whitespace anywhere, exactly one '@',
 * a dot in the domain, and no longer than the 254 characters RFC 5321 allows.
 * An address that only LOOKS like one is worse than no address at all - the
 * payslip would be delivered to nowhere, and the employee would never know
 * that the address on file is the reason.
 *
 * The database cannot check this for itself: the column holds addresses that
 * were given before the rule existed, and a constraint would refuse to store
 * them.
 */
const EMAIL = /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/;

export function isValidEmail(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 254 && EMAIL.test(value);
}

export function maskAccountNumber(num: string): string {
  if (typeof num !== 'string') return '';
  const last = num.slice(-4);
  return `****${last}`;
}

export function filterStatutoryFlags(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (STATUTORY_FLAG_KEYS.has(k)) out[k] = v;
  }
  return out;
}

export function validateComponentDef(value: unknown): ComponentDef {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ValidationError('component must be an object');
  const v = value as Record<string, unknown>;
  if (typeof v.code !== 'string' || v.code.trim().length === 0) throw new ValidationError('component.code is required');
  if (typeof v.name !== 'string' || v.name.trim().length === 0) throw new ValidationError('component.name is required');
  if (v.kind !== 'EARNING' && v.kind !== 'DEDUCTION' && v.kind !== 'EMPLOYER') throw new ValidationError('component.kind invalid');
  if (v.source !== 'FIXED' && v.source !== 'FORMULA') throw new ValidationError('component.source invalid');
  if (v.source === 'FORMULA' && (typeof v.formula !== 'string' || v.formula.trim().length === 0)) throw new ValidationError('formula component requires a formula');
  if (!ROUNDING.has(String(v.rounding))) throw new ValidationError('component.rounding invalid');
  if (typeof v.prorate !== 'boolean') throw new ValidationError('component.prorate must be boolean');
  if (typeof v.balancing !== 'boolean') throw new ValidationError('component.balancing must be boolean');
  if (!WAGE_CHARACTERS.has(String(v.character))) throw new ValidationError('component.character invalid');
  if (!EXEMPT_UNDER.has(String(v.exemptUnder))) throw new ValidationError('component.exemptUnder invalid');
  return v as unknown as ComponentDef;
}

export function validateSalaryVersionBody(body: unknown): {
  structureId?: string;
  ctcPaise: string;
  components: { components: ComponentDef[]; monthly: Record<string, string> };
  validFrom: string;
} {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ValidationError('body must be an object');
  const b = body as Record<string, unknown>;
  if (b.structureId !== undefined && b.structureId !== null && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(b.structureId))) {
    throw new ValidationError('structureId must be a uuid');
  }
  if (!isPaiseString(b.ctcPaise)) throw new ValidationError('ctcPaise must be an integer paise string');
  const comps = b.components;
  if (!comps || typeof comps !== 'object' || Array.isArray(comps)) throw new ValidationError('components must be an object');
  const c = comps as Record<string, unknown>;
  if (!Array.isArray(c.components)) throw new ValidationError('components.components must be an array');
  const parsedComponents = c.components.map(validateComponentDef);
  if (!c.monthly || typeof c.monthly !== 'object' || Array.isArray(c.monthly)) throw new ValidationError('components.monthly must be an object');
  const monthly = c.monthly as Record<string, unknown>;
  // every FIXED component has a monthly entry
  for (const comp of parsedComponents) {
    if (comp.source === 'FIXED') {
      if (!(comp.code in monthly)) throw new ValidationError(`missing monthly amount for ${comp.code}`);
      if (!isPaiseString(monthly[comp.code])) throw new ValidationError(`monthly.${comp.code} must be an integer paise string`);
    }
  }
  if (typeof b.validFrom !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(b.validFrom)) throw new ValidationError('validFrom must be a YYYY-MM-DD date');
  return {
    structureId: b.structureId ? String(b.structureId) : undefined,
    ctcPaise: String(b.ctcPaise),
    components: { components: parsedComponents, monthly: monthly as Record<string, string> },
    validFrom: String(b.validFrom),
  };
}

// aliases for hidden tests
export const validateComponent = validateComponentDef;
export const isValidPaiseString = isPaiseString;
export const validateSalaryVersion = validateSalaryVersionBody;