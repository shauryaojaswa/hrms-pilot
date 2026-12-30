import { isNegativePaise, rupeesToPaise } from './money';
import { GENDERS, STATUSES } from './options';
import type {
  EmployeeFormValues,
  FieldDefinition,
  SalaryFormValues,
  TdsFormValues,
} from './types';

/** Same permissive UUID shape the API validates (any version/variant). */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const PHONE_RE = /^[+\d][\d\s()-]{5,19}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

/** YYYY-MM-DD and a real calendar date (2026-02-30 is rejected). */
export function isDateString(value: string): boolean {
  if (!DATE_RE.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

export type FormErrors = Record<string, string>;

/** The error key of one company-defined field, in the form's error map. */
export function customErrorKey(fieldKey: string): string {
  return `custom-${fieldKey}`;
}

/**
 * A draft is a name and a code, and whatever else was typed.
 *
 * The API's own rules decide what is really required: an employeeCode and a
 * fullName on every create, a date of joining only when the record is not a
 * DRAFT, and a company-defined required-to-save field on BOTH. So the draft
 * path asks for the same required-to-save fields as a full save, and skips
 * only the fields payroll needs later (date of birth, joining date, location,
 * required-for-payroll fields) - those are marked, not silently dropped.
 */
export interface ValidateEmployeeOptions {
  /** 'draft' skips the fields payroll needs; 'save' is the full form. */
  intent?: 'save' | 'draft';
  /** The company's field set. Without it only the typed system fields run. */
  definitions?: FieldDefinition[];
}

function validateCustomFieldValues(
  definitions: FieldDefinition[],
  values: EmployeeFormValues['customFields'],
  intent: 'save' | 'draft',
): FormErrors {
  const errors: FormErrors = {};
  for (const definition of definitions) {
    if (!definition.active || definition.isSystem) continue;
    const key = customErrorKey(definition.fieldKey);
    const value = values[definition.fieldKey];
    const empty =
      value === undefined ||
      value === null ||
      (typeof value === 'string' && value.trim() === '') ||
      (Array.isArray(value) && value.length === 0);

    if (definition.requiredToSave && empty) {
      errors[key] = `${definition.label} is required.`;
      continue;
    }
    if (definition.requiredForPayroll && intent === 'save' && empty) {
      errors[key] = `${definition.label} is needed for payroll - fill it or save as a draft.`;
      continue;
    }
    if (empty) continue;

    switch (definition.dataType) {
      case 'NUMBER':
        if (!/^-?\d+(\.\d+)?$/.test(String(value))) errors[key] = 'Enter a number.';
        break;
      case 'MONEY':
        if (rupeesToPaise(String(value)) === null)
          errors[key] = 'Enter an amount in rupees, like 5000 or 5000.50.';
        break;
      case 'DATE':
        if (!isDateString(String(value))) errors[key] = 'Use a real date in YYYY-MM-DD format.';
        break;
      case 'PHONE':
        if (!PHONE_RE.test(String(value))) errors[key] = 'Enter a phone number.';
        break;
      case 'EMAIL':
        if (!EMAIL_RE.test(String(value))) errors[key] = 'Enter an email address.';
        break;
      case 'SELECT':
        if (!definition.options.includes(String(value)))
          errors[key] = `Choose one of: ${definition.options.join(', ')}.`;
        break;
      case 'MULTISELECT':
        if (
          !Array.isArray(value) ||
          value.some((item) => !definition.options.includes(String(item)))
        )
          errors[key] = `Choose only from: ${definition.options.join(', ')}.`;
        break;
      default:
        break;
    }
  }
  return errors;
}

export function validateEmployeeForm(
  values: EmployeeFormValues,
  options: ValidateEmployeeOptions = {},
): FormErrors {
  const intent = options.intent ?? 'save';
  const errors: FormErrors = {};

  if (!values.employeeCode.trim()) errors.employeeCode = 'Employee code is required.';
  else if (!/^[A-Za-z0-9._/-]+$/.test(values.employeeCode.trim()))
    errors.employeeCode = 'Use letters, digits, dot, dash, underscore or slash.';

  if (!values.fullName.trim()) errors.fullName = 'Full name is required.';

  // Personal contact fields are optional, but a value that is given must be
  // the right shape. The messages never repeat the value back into the UI.
  const email = (values.email ?? '').trim();
  if (email && !EMAIL_RE.test(email)) errors.email = 'Enter a valid email address.';
  const mobile = (values.mobile ?? '').trim();
  if (mobile && !PHONE_RE.test(mobile)) errors.mobile = 'Enter a phone number, e.g. +91 98765 43210.';

  if (values.dateOfBirth) {
    if (!isDateString(values.dateOfBirth)) errors.dateOfBirth = 'Use a real date in YYYY-MM-DD format.';
    else if (values.dateOfBirth > todayIso()) errors.dateOfBirth = 'Date of birth cannot be in the future.';
  } else if (intent === 'save') {
    errors.dateOfBirth = 'Date of birth is required for a full save.';
  }

  if (values.gender && !GENDERS.includes(values.gender)) errors.gender = 'Choose a gender.';

  if (values.dateOfJoining) {
    if (!isDateString(values.dateOfJoining)) errors.dateOfJoining = 'Use a real date in YYYY-MM-DD format.';
    else if (isDateString(values.dateOfBirth) && values.dateOfJoining <= values.dateOfBirth)
      errors.dateOfJoining = 'Joining date must be after the date of birth.';
  } else if (intent === 'save') {
    errors.dateOfJoining = 'Date of joining is required for a full save.';
  }

  if (values.dateOfExit && !isDateString(values.dateOfExit))
    errors.dateOfExit = 'Use a real date in YYYY-MM-DD format.';
  else if (values.dateOfExit && isDateString(values.dateOfJoining) && values.dateOfExit < values.dateOfJoining)
    errors.dateOfExit = 'Exit date cannot be before the joining date.';

  const notice = values.noticePeriodDays.trim();
  if (notice) {
    if (!/^\d+$/.test(notice) || Number(notice) > 365)
      errors.noticePeriodDays = 'Enter whole days between 0 and 365.';
  }

  if (!STATUSES.includes(values.status)) errors.status = 'Choose a status.';

  if (values.locationId) {
    if (!isUuid(values.locationId)) errors.locationId = 'Work location must be a valid id.';
  } else if (intent === 'save') {
    errors.locationId = 'Choose a work location.';
  }

  if (values.departmentId && !isUuid(values.departmentId))
    errors.departmentId = 'Department must be a valid id.';
  if (values.designationId && !isUuid(values.designationId))
    errors.designationId = 'Designation must be a valid id.';

  const vpf = values.pfVpfRate.trim();
  if (vpf) {
    if (!/^\d+(\.\d+)?$/.test(vpf) || Number(vpf) < 0 || Number(vpf) > 1)
      errors.pfVpfRate = 'Enter a fraction between 0 and 1 (0.12 means 12%).';
  }

  if (values.ptExempt && !values.ptExemptReason.trim())
    errors.ptExemptReason = 'Explain why professional tax is exempt.';

  const bonusDays = values.bonusDaysWorkedInYear.trim();
  if (bonusDays) {
    if (!/^\d+$/.test(bonusDays) || Number(bonusDays) > 366)
      errors.bonusDaysWorkedInYear = 'Enter whole days between 0 and 366.';
  }

  const years = values.yearsOfService.trim();
  if (years && !/^\d+(\.\d+)?$/.test(years))
    errors.yearsOfService = 'Enter years as a number, e.g. 4.5.';

  if (options.definitions && options.definitions.length > 0) {
    Object.assign(errors, validateCustomFieldValues(options.definitions, values.customFields, intent));
  }

  return errors;
}

export function validateSalaryForm(values: SalaryFormValues): FormErrors {
  const errors: FormErrors = {};

  if (!isDateString(values.validFrom))
    errors.validFrom = 'Use a real date in YYYY-MM-DD format.';

  const ctc = rupeesToPaise(values.ctcRupees);
  if (!values.ctcRupees.trim()) errors.ctcRupees = 'CTC is required.';
  else if (ctc === null) errors.ctcRupees = 'Enter rupees like 24000 or 24000.50.';
  else if (isNegativePaise(ctc)) errors.ctcRupees = 'CTC cannot be negative.';

  if (values.rows.length === 0) errors.components = 'Add at least one component.';

  const seen = new Set<string>();
  for (const row of values.rows) {
    const codeKey = `row-${row.key}-code`;
    const nameKey = `row-${row.key}-name`;
    const formulaKey = `row-${row.key}-formula`;
    const monthlyKey = `row-${row.key}-monthly`;

    const code = row.code.trim().toUpperCase();
    if (!code) errors[codeKey] = 'Code is required.';
    else if (!/^[A-Z0-9_]+$/.test(code)) errors[codeKey] = 'Use A–Z, 0–9 and underscore.';
    else if (seen.has(code)) errors[codeKey] = 'Duplicate code.';
    if (code) seen.add(code);

    if (!row.name.trim()) errors[nameKey] = 'Name is required.';

    if (row.source === 'FORMULA' && !row.formula.trim())
      errors[formulaKey] = 'Formula components need a formula.';

    if (row.source === 'FIXED') {
      const monthly = rupeesToPaise(row.monthlyRupees);
      if (!row.monthlyRupees.trim()) errors[monthlyKey] = 'Monthly amount is required.';
      else if (monthly === null) errors[monthlyKey] = 'Enter rupees like 12000 or 12000.50.';
      else if (isNegativePaise(monthly)) errors[monthlyKey] = 'Amount cannot be negative.';
    }
  }

  return errors;
}

const TDS_MONEY_FIELDS: { key: keyof TdsFormValues; label: string }[] = [
  { key: 'hraMonthlyRent', label: 'HRA rent' },
  { key: 'lta', label: 'LTA claim' },
  { key: 'gift', label: 'Gift claim' },
  { key: 'medicalReimbursement', label: 'Medical reimbursement' },
  { key: 'section80C', label: '80C' },
  { key: 'section80D', label: '80D' },
  { key: 'section80CCD1B', label: '80CCD(1B)' },
  { key: 'section80G', label: '80G' },
  { key: 'section80TTA', label: '80TTA' },
  { key: 'section80E', label: '80E' },
  { key: 'section80GG', label: '80GG' },
  { key: 'previousEmployerIncome', label: 'Previous employer income' },
  { key: 'previousEmployerTds', label: 'Previous employer TDS' },
  { key: 'annualEmployerNps', label: 'Employer NPS' },
];

export function validateTdsForm(values: TdsFormValues): FormErrors {
  const errors: FormErrors = {};

  for (const field of TDS_MONEY_FIELDS) {
    const raw = String(values[field.key] ?? '').trim();
    if (!raw) continue;
    const paise = rupeesToPaise(raw);
    if (paise === null) errors[field.key] = `Enter ${field.label} in rupees, like 12000 or 12000.50.`;
    else if (isNegativePaise(paise)) errors[field.key] = `${field.label} cannot be negative.`;
  }

  const children = values.childrenCount.trim();
  if (children && (!/^\d+$/.test(children) || Number(children) > 20))
    errors.childrenCount = 'Enter a whole number between 0 and 20.';

  if (values.hraMonthlyRent.trim() && !values.hraCity.trim())
    errors.hraCity = 'Name the city so the 50% / 40% HRA limit can be picked.';

  return errors;
}
