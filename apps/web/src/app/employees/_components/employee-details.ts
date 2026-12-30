/**
 * ONE MASTER-DATA CARD, EVERY LOGICAL FIELD ONCE.
 *
 * The employee detail page used to draw the same facts twice: once in a
 * hand-written "Profile" card (employee code, gender, date of birth, ...) and
 * again in "Employee fields", because the sixteen SYSTEM field definitions
 * (`isSystem: true`) read their values straight from the employee's typed
 * columns. On top of that, a company could define a custom field whose label
 * was a synonym of a standard one ("Work location", "Full name"), so the
 * screen repeated a third time.
 *
 * This module owns the de-duplication rules and is plain TypeScript so the
 * rules can be pinned by a test without a browser:
 *
 *   - the core master-data rows are a fixed list, each shown once;
 *   - system fields that carry a recorded value but are not core rows
 *     (employment type, address, statutory identifiers) are shown in their
 *     own "Other recorded details" group, never as a second core row;
 *   - a custom field is shown in "Additional company fields" only when its
 *     key is not a standard key and its normalised label is not a synonym of
 *     a standard label.
 */

import { formatDate, rupees } from '@/lib/format';
import { groupBySection } from './fields';
import { titleCase } from './options';
import type { Employee, FieldDefinition } from './types';

/** The core rows of the unified "Employee details" card, in display order. */
export const CORE_DETAIL_KEYS = [
  'full_name',
  'employee_code',
  'status',
  'email',
  'mobile',
  'gender',
  'date_of_birth',
  'date_of_joining',
  'date_of_exit',
  'notice_period_days',
  'location_id',
  'department_id',
  'designation_id',
  'father_name',
] as const;

/** System fields shown in the "Other recorded details" group (not core rows). */
export const EXTRA_SYSTEM_KEYS = [
  'employment_type',
  'address',
  'pan',
  'uan',
  'esic_ip_number',
  'aadhaar_ref',
  'pf_account_number',
] as const;

const EXTRA_SYSTEM_LABELS: Record<string, string> = {
  employment_type: 'Employment type',
  address: 'Address',
  pan: 'PAN',
  uan: 'UAN',
  esic_ip_number: 'ESIC number',
  aadhaar_ref: 'Aadhaar',
  pf_account_number: 'PF account number',
};

/**
 * Normalised labels that mean the same thing as a standard field.
 *
 * A custom field called "Work Location" or "Full Name" is a mirror of the
 * standard column, not new information: the unified card already shows the
 * column, so the custom copy is suppressed.
 */
const STANDARD_LABEL_SYNONYMS: Record<string, string[]> = {
  full_name: ['full name', 'name', 'employee name', 'employee full name', 'fullname'],
  employee_code: ['employee code', 'emp code', 'employee id', 'emp id', 'code'],
  status: ['status', 'employee status', 'employment status'],
  email: ['email', 'email address', 'e mail', 'work email', 'personal email', 'official email'],
  mobile: [
    'mobile',
    'mobile number',
    'mobile no',
    'phone',
    'phone number',
    'phone no',
    'contact number',
    'primary phone',
    'cell',
    'cell phone',
  ],
  gender: ['gender', 'sex'],
  date_of_birth: ['date of birth', 'dob', 'birth date', 'birthday'],
  date_of_joining: ['date of joining', 'joining date', 'doj', 'hire date', 'date of hire'],
  date_of_exit: ['date of exit', 'exit date', 'relieving date', 'date of leaving', 'last working day'],
  notice_period_days: ['notice period', 'notice period days', 'notice'],
  location_id: ['location', 'work location', 'office location', 'base location', 'work site', 'location name'],
  department_id: ['department', 'dept', 'department name'],
  designation_id: ['designation', 'designation name', 'job title', 'title', 'role', 'position'],
  father_name: ['father name', 'fathers name', 'father s name'],
};

/** Labels that mirror one of the extra system fields. */
const EXTRA_LABEL_SYNONYMS: Record<string, string[]> = {
  employment_type: ['employment type', 'employee type', 'engagement type'],
  address: ['address', 'permanent address', 'present address', 'residential address'],
  pan: ['pan', 'pan number', 'pan card', 'pan card number'],
  uan: ['uan', 'uan number'],
  esic_ip_number: ['esic number', 'esic ip number', 'esic', 'esic number ip'],
  aadhaar_ref: ['aadhaar', 'aadhaar number', 'aadhaar ref', 'aadhar', 'aadhar number'],
  pf_account_number: ['pf account number', 'pf number', 'pf account', 'pf account no'],
};

const EXTRA_SYSTEM_KEYS_SET = new Set<string>(EXTRA_SYSTEM_KEYS);

/** Normalise a label for comparison: case, punctuation and spacing ignored. */
export function normalizeFieldLabel(label: string): string {
  return String(label ?? '')
    .toLowerCase()
    .replace(/['\u2019]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

const STANDARD_KEYS = new Set<string>([
  ...CORE_DETAIL_KEYS,
  ...EXTRA_SYSTEM_KEYS,
  // aliases a custom field key might use for the same column
  'name',
  'fullname',
  'employee_name',
  'emp_code',
  'phone',
  'phone_number',
  'mobile_number',
  'email_address',
  'dob',
  'birth_date',
  'joining_date',
  'notice_period',
  'department',
  'designation',
  'location',
  'work_location',
  'office_location',
]);

const STANDARD_LABELS = new Set<string>([
  ...Object.keys(STANDARD_LABEL_SYNONYMS).flatMap((key) => STANDARD_LABEL_SYNONYMS[key] ?? []),
  ...Object.keys(EXTRA_LABEL_SYNONYMS).flatMap((key) => EXTRA_LABEL_SYNONYMS[key] ?? []),
]);

/**
 * True when a company-defined field merely repeats a standard field.
 *
 * System definitions are always excluded from the custom list because the
 * unified card renders their typed columns itself.
 */
export function isStandardMirror(definition: FieldDefinition): boolean {
  if (definition.isSystem) return true;
  const key = String(definition.fieldKey ?? '').trim().toLowerCase();
  if (STANDARD_KEYS.has(key)) return true;
  return STANDARD_LABELS.has(normalizeFieldLabel(definition.label));
}

/** The employee property a SYSTEM field reads from. */
export function systemValue(employee: Employee, fieldKey: string, locationName?: string): unknown {
  switch (fieldKey) {
    case 'full_name':
      return employee.fullName;
    case 'employee_code':
      return employee.employeeCode;
    case 'date_of_joining':
      return employee.dateOfJoining;
    case 'date_of_birth':
      return employee.dateOfBirth;
    case 'gender':
      return employee.gender ? titleCase(employee.gender) : '';
    case 'location_id':
      return locationName ?? employee.locationId;
    case 'father_name':
      return employee.fatherName;
    case 'mobile':
      return employee.mobile;
    case 'email':
      return employee.email;
    case 'employment_type':
      return employee.employmentType ? titleCase(employee.employmentType) : '';
    case 'address':
      return employee.address;
    case 'pan':
      return employee.pan;
    case 'uan':
      return employee.uan;
    case 'esic_ip_number':
      return employee.esicIpNumber;
    case 'aadhaar_ref':
      return employee.aadhaarRef;
    case 'pf_account_number':
      return employee.pfAccountNumberMasked;
    default:
      return undefined;
  }
}

/** A field value in words, by its data type. Empty string when nothing to show. */
export function displayFieldValue(definition: FieldDefinition, value: unknown): string {
  if (value === undefined || value === null || value === '') return '';
  switch (definition.dataType) {
    case 'BOOLEAN':
      return value === true ? 'Yes' : value === false ? 'No' : '';
    case 'MULTISELECT':
      return Array.isArray(value) ? value.join(', ') : String(value);
    case 'DATE':
      return formatDate(String(value));
    case 'MONEY':
      return rupees(String(value));
    case 'ADDRESS': {
      if (typeof value !== 'object' || Array.isArray(value)) return '';
      const address = value as {
        permanent?: Record<string, string>;
        present?: Record<string, string>;
      };
      const part = address.present ?? address.permanent ?? {};
      return ['line1', 'line2', 'city', 'state', 'pincode']
        .map((key) => part[key])
        .filter((item): item is string => !!item && item.trim().length > 0)
        .join(', ');
    }
    default:
      return String(value);
  }
}

export interface DetailRow {
  key: string;
  label: string;
  value: string;
  /** Render the value in the monospace face (codes and identifiers). */
  mono?: boolean;
  /** True when the value comes from a retired field definition. */
  retired?: boolean;
}

export interface DetailNameLookup {
  locationName?: string;
  departmentName?: string;
  designationName?: string;
  managerName?: string;
  entityLabel?: string;
}

/** The core master-data rows: each logical field exactly once. */
export function coreDetailRows(employee: Employee, names: DetailNameLookup = {}): DetailRow[] {
  const rows: DetailRow[] = [
    { key: 'full_name', label: 'Full name', value: employee.fullName || '—' },
    { key: 'employee_code', label: 'Employee code', value: employee.employeeCode || '—', mono: true },
    { key: 'status', label: 'Status', value: employee.status },
    { key: 'email', label: 'Email', value: employee.email?.trim() || 'Not recorded' },
    { key: 'mobile', label: 'Phone number', value: employee.mobile?.trim() || 'Not recorded' },
    { key: 'gender', label: 'Gender', value: employee.gender ? titleCase(employee.gender) : 'Not recorded' },
    { key: 'date_of_birth', label: 'Date of birth', value: formatDate(employee.dateOfBirth) },
    { key: 'date_of_joining', label: 'Date of joining', value: formatDate(employee.dateOfJoining) },
    {
      key: 'date_of_exit',
      label: 'Date of exit',
      value: employee.dateOfExit ? formatDate(employee.dateOfExit) : '—',
    },
    {
      key: 'notice_period_days',
      label: 'Notice period',
      value:
        employee.noticePeriodDays === undefined || employee.noticePeriodDays === null
          ? '—'
          : `${employee.noticePeriodDays} days`,
    },
    {
      key: 'location_id',
      label: 'Location',
      value: names.locationName ?? employee.locationId ?? 'Not recorded',
    },
    {
      key: 'department_id',
      label: 'Department',
      value: names.departmentName ?? employee.departmentId ?? '—',
    },
    {
      key: 'designation_id',
      label: 'Designation',
      value: names.designationName ?? employee.designationId ?? '—',
    },
  ];
  if (employee.fatherName?.trim()) {
    rows.push({ key: 'father_name', label: 'Father name', value: employee.fatherName.trim() });
  }
  if (names.managerName) {
    rows.push({ key: 'manager', label: 'Manager', value: names.managerName });
  }
  if (names.entityLabel) {
    rows.push({ key: 'entity', label: 'Entity', value: names.entityLabel });
  }
  return rows;
}

/**
 * Recorded values of the non-core system fields: employment type, address,
 * statutory identifiers. Each one only when it has a value.
 */
export function extraSystemRows(
  employee: Employee,
  definitions: FieldDefinition[],
  options: { showRetired: boolean; locationName?: string } = { showRetired: false },
): DetailRow[] {
  const rows: DetailRow[] = [];
  for (const key of EXTRA_SYSTEM_KEYS) {
    const definition = definitions.find((item) => item.isSystem && item.fieldKey === key);
    if (!definition) continue;
    if (!definition.active && !options.showRetired) continue;
    const value = displayFieldValue(
      definition,
      systemValue(employee, key, options.locationName),
    );
    if (!value) continue;
    rows.push({
      key,
      label: definition.label || EXTRA_SYSTEM_LABELS[key] || key,
      value,
      mono: key === 'pan' || key === 'uan' || key === 'esic_ip_number' ||
        key === 'aadhaar_ref' || key === 'pf_account_number',
      retired: !definition.active,
    });
  }
  return rows;
}

export interface CustomFieldRow {
  definition: FieldDefinition;
  value: string;
}

export interface CustomFieldGroup {
  section: string;
  rows: CustomFieldRow[];
}

/**
 * The company's own fields that are NOT mirrors of the standard columns,
 * grouped by their section, with retired fields hidden unless asked for.
 * Values are de-duplicated by normalised label as well as by field key.
 */
export function customFieldGroups(
  employee: Employee,
  definitions: FieldDefinition[],
  showRetired: boolean,
): CustomFieldGroup[] {
  const visible = definitions.filter(
    (definition) => !definition.isSystem && (definition.active || showRetired) && !isStandardMirror(definition),
  );
  const seenLabels = new Set<string>();
  const groups: CustomFieldGroup[] = [];
  for (const group of groupBySection(visible)) {
    const rows: CustomFieldRow[] = [];
    for (const definition of group.definitions) {
      const value = displayFieldValue(definition, employee.customFields?.[definition.fieldKey]);
      if (!value) continue;
      const labelKey = normalizeFieldLabel(definition.label) || definition.fieldKey;
      if (seenLabels.has(labelKey)) continue;
      seenLabels.add(labelKey);
      rows.push({ definition, value });
    }
    if (rows.length > 0) groups.push({ section: group.section, rows });
  }
  return groups;
}
