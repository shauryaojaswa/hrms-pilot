import { isNegativePaise, rupeesToPaise } from './money';
import { GENDERS, STATUSES } from './options';
import type { EmployeeFormValues, SalaryFormValues, TdsFormValues } from './types';

/** Same permissive UUID shape the API validates (any version/variant). */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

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

export function validateEmployeeForm(values: EmployeeFormValues): FormErrors {
  const errors: FormErrors = {};

  if (!values.employeeCode.trim()) errors.employeeCode = 'Employee code is required.';
  else if (!/^[A-Za-z0-9._/-]+$/.test(values.employeeCode.trim()))
    errors.employeeCode = 'Use letters, digits, dot, dash, underscore or slash.';

  if (!values.fullName.trim()) errors.fullName = 'Full name is required.';

  if (!isDateString(values.dateOfBirth)) errors.dateOfBirth = 'Use a real date in YYYY-MM-DD format.';
  else if (values.dateOfBirth > todayIso()) errors.dateOfBirth = 'Date of birth cannot be in the future.';

  if (!GENDERS.includes(values.gender)) errors.gender = 'Choose a gender.';

  if (!isDateString(values.dateOfJoining)) errors.dateOfJoining = 'Use a real date in YYYY-MM-DD format.';
  else if (isDateString(values.dateOfBirth) && values.dateOfJoining <= values.dateOfBirth)
    errors.dateOfJoining = 'Joining date must be after the date of birth.';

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

  if (!values.locationId) errors.locationId = 'Choose a work location.';
  else if (!isUuid(values.locationId)) errors.locationId = 'Work location must be a valid id.';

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
