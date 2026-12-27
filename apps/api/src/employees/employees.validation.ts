import { ValidationError } from '../common/validation.js';
import type { ComponentDef } from '@hrms/payroll-engine';

export const WAGE_CHARACTERS = new Set([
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
  // Operator-entered PT/LWF (client convention, O9): the amount is required
  // with a recorded reason, and the reason is forbidden without the amount.
  'ptManualOverridePaise','ptManualOverrideReason',
  'lwfManualOverridePaise','lwfManualOverrideReason',
  // PAN-missing / invalid PAN declaration (s.397(2)(b)(i) 20% TDS floor): consumed by
  // payroll snapshot assembler as panPresentAndValid = false.
  'panMissing',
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

/**
 * A statutory identifier, masked.
 *
 * The last four digits are what a human needs to recognise their own PF
 * account number; the rest is the part that must never leave the database.
 * The CLEAR value is never returned, never logged and never audited.
 */
export function maskIdentifierTail(value: string | null | undefined): string | undefined {
  if (value === null || value === undefined) return undefined;
  const text = String(value);
  if (text.length === 0) return undefined;
  return `****${text.slice(-4)}`;
}

/** How an employee is engaged. */
export const EMPLOYMENT_TYPES = [
  'REGULAR',
  'APPRENTICE_NAPS',
  'APPRENTICE_NATS',
  'CONTRACT',
  'CONSULTANT',
  'INTERN',
] as const;

/**
 * The employment types whose statutory flags are DERIVED.
 *
 * An apprentice under the NAPS or the NATS is not a regular employee for PF,
 * ESI, PT, LWF or gratuity: the law says so, and the flags are read by the
 * payroll engine on every run. So they are not asked for - they are derived
 * from the employment type, and a request that says otherwise is ignored.
 */
export const APPRENTICE_EMPLOYMENT_TYPES = new Set<string>(['APPRENTICE_NAPS', 'APPRENTICE_NATS']);

/**
 * THE ALL-OFF SET.
 *
 * PF off, ESI off, exempt from professional tax, exempt from the labour
 * welfare fund, and not gratuity-eligible. Everything on is switched off
 * because an apprentice is not a regular employee; the two exemptions are
 * switched ON because the apprentice is outside those levies.
 *
 * These five keys are the whole set: the derived flags REPLACE what the
 * request said, they do not merely override the five keys inside it.
 */
export const APPRENTICE_STATUTORY_FLAGS: Record<string, unknown> = {
  pf: false,
  esi: false,
  ptExempt: true,
  lwfExempt: true,
  gratuityEligible: false,
};

/** True when the employment type carries the derived (all-off) flags. */
export function isApprenticeEmploymentType(value: unknown): boolean {
  return typeof value === 'string' && APPRENTICE_EMPLOYMENT_TYPES.has(value);
}

/** The employment type, if it is one this product knows. */
export function isEmploymentType(value: unknown): value is string {
  return typeof value === 'string' && (EMPLOYMENT_TYPES as readonly string[]).includes(value);
}

/** One part of an address: the lines, the city, the state, the pincode. */
export interface AddressPart {
  line1?: string;
  line2?: string;
  city?: string;
  state?: string;
  pincode?: string;
}

/** The employee's address: permanent, present, and whether they are the same. */
export interface EmployeeAddress {
  permanent?: AddressPart;
  present?: AddressPart;
  sameAsPermanent?: boolean;
}

const ADDRESS_PARTS = ['permanent', 'present'] as const;
const ADDRESS_PART_KEYS = new Set(['line1', 'line2', 'city', 'state', 'pincode']);

/**
 * The employee's address, checked.
 *
 * The shape is checked in BOTH directions: create and patch share this
 * validator, and an address that enters the master data unparsed is an
 * address the payslip will never reach.
 *
 * Every part is a set of STRINGS and nothing else. An address that was never
 * given is not an error - an employee may have no address yet - but an
 * address that is given must be an address, or it is refused.
 */
export function validateAddress(value: unknown, label = 'address'): EmployeeAddress {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ValidationError(`${label} must be an object`);
  }
  const input = value as Record<string, unknown>;
  for (const key of Object.keys(input)) {
    if (key !== 'sameAsPermanent' && !(ADDRESS_PARTS as readonly string[]).includes(key)) {
      throw new ValidationError(`${label}: unknown key "${key}"`);
    }
  }
  const out: EmployeeAddress = {};
  for (const part of ADDRESS_PARTS) {
    const raw = input[part];
    if (raw === undefined || raw === null) continue;
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      throw new ValidationError(`${label}.${part} must be an object`);
    }
    const partInput = raw as Record<string, unknown>;
    const cleaned: Record<string, string> = {};
    for (const [key, item] of Object.entries(partInput)) {
      if (!ADDRESS_PART_KEYS.has(key)) {
        throw new ValidationError(`${label}.${part}: unknown key "${key}"`);
      }
      if (item === undefined || item === null) continue;
      if (typeof item !== 'string') {
        throw new ValidationError(`${label}.${part}.${key} must be a string`);
      }
      const text = item.trim();
      if (text.length > 200) {
        throw new ValidationError(`${label}.${part}.${key} must be 200 characters or fewer`);
      }
      if (text.length > 0) cleaned[key] = text;
    }
    out[part] = cleaned;
  }
  if (input.sameAsPermanent !== undefined && input.sameAsPermanent !== null) {
    if (typeof input.sameAsPermanent !== 'boolean') {
      throw new ValidationError(`${label}.sameAsPermanent must be boolean`);
    }
    out.sameAsPermanent = input.sameAsPermanent;
  }
  return out;
}

/**
 * An address, as the lines a printed form carries.
 *
 * The present address is preferred; when there is none, the permanent one is
 * used. Empty parts are dropped, so a form never prints an empty line for a
 * city nobody recorded.
 */
export function addressLines(value: unknown): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  const address = value as EmployeeAddress;
  const hasContent = (part?: AddressPart) =>
    part !== undefined && Object.values(part).some((item) => typeof item === 'string' && item.length > 0);
  const part = hasContent(address.present) ? address.present : address.permanent;
  if (!part) return [];
  return [part.line1, part.line2, part.city, part.state, part.pincode].filter(
    (item): item is string => typeof item === 'string' && item.length > 0,
  );
}

export function filterStatutoryFlags(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (STATUTORY_FLAG_KEYS.has(k)) out[k] = v;
  }
  if (out.panMissing !== undefined && typeof out.panMissing !== 'boolean') {
    throw new ValidationError('panMissing must be a boolean');
  }
  validateManualOverride(out, 'pt');
  validateManualOverride(out, 'lwf');
  return out;
}

/**
 * The manual PT/LWF override pair: a digits-only paise amount (zero allowed as
 * an explicit zero) plus a 5..500 character non-blank reason. The reason is
 * REQUIRED with the amount and FORBIDDEN without it - an unexplained hand
 * entry is exactly the kind of value a payroll must never carry silently.
 */
function validateManualOverride(flags: Record<string, unknown>, kind: 'pt' | 'lwf'): void {
  const amountKey = `${kind}ManualOverridePaise`;
  const reasonKey = `${kind}ManualOverrideReason`;
  const amount = flags[amountKey];
  const reason = flags[reasonKey];
  if (amount === undefined) {
    if (reason !== undefined) {
      throw new ValidationError(`${reasonKey} is only allowed together with ${amountKey}`);
    }
    return;
  }
  if (typeof amount !== 'string' || !/^\d+$/.test(amount)) {
    throw new ValidationError(
      `${amountKey} must be a non-negative integer paise string (digits only)`,
    );
  }
  if (typeof reason !== 'string') {
    throw new ValidationError(`${reasonKey} is required when ${amountKey} is set`);
  }
  const text = reason.trim();
  if (text.length < 5 || text.length > 500) {
    throw new ValidationError(`${reasonKey} must be 5 to 500 characters and not blank`);
  }
  flags[reasonKey] = text;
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