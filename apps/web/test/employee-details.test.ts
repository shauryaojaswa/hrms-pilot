/**
 * ONE MASTER-DATA CARD, EVERY LOGICAL FIELD ONCE.
 *
 * Pins the de-duplication rules of the unified Employee details card and the
 * "Additional company fields" section:
 *   1. core rows carry Full name, Employee code, Status, Email, Phone number,
 *      Gender, Date of birth, Date of joining, Date of exit, Notice period,
 *      Location, Department, Designation - each label exactly once;
 *   2. custom fields that mirror a standard column (by field key or by a
 *      normalised label synonym) are not repeated;
 *   3. genuine custom fields survive, grouped by section, with retired fields
 *      hidden unless asked for;
 *   4. a custom field value is never printed empty.
 */
import { describe, expect, it } from 'vitest';
import {
  coreDetailRows,
  customFieldGroups,
  extraSystemRows,
  isStandardMirror,
  normalizeFieldLabel,
} from '../src/app/employees/_components/employee-details';
import { validateEmployeeForm } from '../src/app/employees/_components/validation';
import type {
  Employee,
  EmployeeFormValues,
  FieldDefinition,
} from '../src/app/employees/_components/types';

function definition(over: Partial<FieldDefinition>): FieldDefinition {
  return {
    id: over.fieldKey ?? 'id',
    fieldKey: over.fieldKey ?? 'custom',
    label: over.label ?? 'Custom',
    section: over.section ?? 'CUSTOM',
    dataType: over.dataType ?? 'TEXT',
    isSystem: over.isSystem ?? false,
    requiredToSave: false,
    requiredForPayroll: false,
    options: [],
    defaultValue: null,
    helpText: null,
    sortOrder: '100',
    showInList: false,
    showInExport: true,
    active: true,
    ...over,
  };
}

const employee: Employee = {
  id: '11111111-1111-4111-8111-111111111111',
  employeeCode: 'EMP-001',
  fullName: 'Asha Sharma',
  email: 'asha@example.com',
  mobile: '+91 98765 43210',
  dateOfBirth: '1992-04-12',
  gender: 'FEMALE',
  dateOfJoining: '2024-06-01',
  dateOfExit: undefined,
  noticePeriodDays: 30,
  status: 'ACTIVE',
  locationId: 'loc-1',
  departmentId: 'dep-1',
  designationId: 'des-1',
  fatherName: 'Rakesh Sharma',
  customFields: {
    shirt_size: 'M',
    work_location: 'Pune',
    outlet_name: 'Main Road',
    empty_note: '',
  },
};

describe('the unified Employee details card', () => {
  it('shows every core logical field exactly once, Email and Phone included', () => {
    const rows = coreDetailRows(employee, {
      locationName: 'Mumbai HQ',
      departmentName: 'Engineering',
      designationName: 'Software Engineer',
    });
    const labels = rows.map((row) => row.label);
    for (const label of [
      'Full name',
      'Employee code',
      'Status',
      'Email',
      'Phone number',
      'Gender',
      'Date of birth',
      'Date of joining',
      'Date of exit',
      'Notice period',
      'Location',
      'Department',
      'Designation',
    ]) {
      expect(labels.filter((item) => item === label), label).toHaveLength(1);
    }
    expect(labels).toContain('Father name');
    // Location is the resolved name, not a second "Work location" row.
    expect(rows.find((row) => row.key === 'location_id')?.value).toBe('Mumbai HQ');
    expect(labels).not.toContain('Work location');
    expect(rows.find((row) => row.key === 'email')?.value).toBe('asha@example.com');
    expect(rows.find((row) => row.key === 'mobile')?.value).toBe('+91 98765 43210');
    expect(rows.find((row) => row.key === 'notice_period_days')?.value).toBe('30 days');
  });

  it('says "Not recorded" for missing contact values instead of inventing one', () => {
    const rows = coreDetailRows({
      ...employee,
      email: undefined,
      mobile: undefined,
      fatherName: undefined,
    });
    expect(rows.find((row) => row.key === 'email')?.value).toBe('Not recorded');
    expect(rows.find((row) => row.key === 'mobile')?.value).toBe('Not recorded');
    expect(rows.map((row) => row.label)).not.toContain('Father name');
  });

  it('keeps recorded non-core system fields in their own group, never as core rows', () => {
    const defs: FieldDefinition[] = [
      definition({ fieldKey: 'full_name', label: 'Full name', section: 'PERSONAL', isSystem: true }),
      definition({ fieldKey: 'pan', label: 'PAN', section: 'IDENTITY', isSystem: true }),
      definition({ fieldKey: 'address', label: 'Address', section: 'ADDRESS', dataType: 'ADDRESS', isSystem: true }),
      definition({ fieldKey: 'uan', label: 'UAN', section: 'IDENTITY', isSystem: true }),
    ];
    const rows = extraSystemRows(
      {
        ...employee,
        pan: 'ABCDE1234F',
        address: { present: { line1: '12 Main St', city: 'Pune', pincode: '411001' } },
      },
      defs,
      { showRetired: false },
    );
    expect(rows.map((row) => row.label)).toEqual(['Address', 'PAN']);
    expect(rows.find((row) => row.key === 'pan')?.value).toBe('ABCDE1234F');
    expect(rows.find((row) => row.key === 'address')?.value).toContain('12 Main St');
    // Value-less system fields are not rendered.
    expect(rows.map((row) => row.key)).not.toContain('uan');
  });
});

describe('Additional company fields: genuine fields only, no mirrors', () => {
  it('normalises labels so synonyms compare equal', () => {
    expect(normalizeFieldLabel('Work Location')).toBe('work location');
    expect(normalizeFieldLabel("Father's name")).toBe('fathers name');
    expect(isStandardMirror(definition({ fieldKey: 'work_location', label: 'Anything' }))).toBe(true);
    expect(isStandardMirror(definition({ fieldKey: 'site', label: 'Work Location' }))).toBe(true);
    expect(isStandardMirror(definition({ fieldKey: 'nm', label: 'Full Name' }))).toBe(true);
    expect(isStandardMirror(definition({ fieldKey: 'ph', label: 'Mobile Number' }))).toBe(true);
    expect(isStandardMirror(definition({ fieldKey: 'dob_x', label: 'DOB' }))).toBe(true);
    expect(isStandardMirror(definition({ fieldKey: 'dept_name', label: 'Department' }))).toBe(true);
    expect(isStandardMirror(definition({ fieldKey: 'email', label: 'Email', isSystem: true }))).toBe(true);
    expect(isStandardMirror(definition({ fieldKey: 'shirt_size', label: 'Shirt size' }))).toBe(false);
  });

  it('shows genuine custom fields with values, hiding mirrors and empty values', () => {
    const defs: FieldDefinition[] = [
      definition({ fieldKey: 'shirt_size', label: 'Shirt size', section: 'CUSTOM', sortOrder: '10' }),
      definition({ fieldKey: 'work_location', label: 'Work location', section: 'EMPLOYMENT', sortOrder: '20' }),
      definition({ fieldKey: 'office', label: 'Location', section: 'EMPLOYMENT', sortOrder: '25' }),
      definition({ fieldKey: 'alt_mail', label: 'Personal email', section: 'PERSONAL', sortOrder: '30' }),
      definition({ fieldKey: 'outlet_name', label: 'Outlet name', section: 'CUSTOM', active: false, sortOrder: '40' }),
      definition({ fieldKey: 'empty_note', label: 'Empty note', section: 'CUSTOM', sortOrder: '50' }),
      // System fields never appear in the custom section.
      definition({ fieldKey: 'pan', label: 'PAN', section: 'IDENTITY', isSystem: true }),
    ];

    const active = customFieldGroups(employee, defs, false);
    expect(active.flatMap((group) => group.rows.map((row) => row.definition.fieldKey))).toEqual([
      'shirt_size',
    ]);
    expect(active[0]?.section).toBe('CUSTOM');

    const withRetired = customFieldGroups(employee, defs, true);
    const keys = withRetired.flatMap((group) => group.rows.map((row) => row.definition.fieldKey));
    expect(keys).toContain('shirt_size');
    expect(keys).toContain('outlet_name');
    expect(keys).not.toContain('work_location');
    expect(keys).not.toContain('office');
    expect(keys).not.toContain('alt_mail');
    expect(keys).not.toContain('empty_note');
    expect(keys).not.toContain('pan');
  });

  it('does not repeat two custom fields that share the same label', () => {
    const defs: FieldDefinition[] = [
      definition({ fieldKey: 'shirt_size', label: 'Shirt size', section: 'CUSTOM', sortOrder: '1' }),
      definition({ fieldKey: 'tee_size', label: 'Shirt Size', section: 'CUSTOM', sortOrder: '2' }),
    ];
    const groups = customFieldGroups(
      { ...employee, customFields: { shirt_size: 'M', tee_size: 'L' } },
      defs,
      false,
    );
    expect(groups.flatMap((group) => group.rows)).toHaveLength(1);
  });
});

describe('email and phone validation on the employee form', () => {
  const base: EmployeeFormValues = {
    employeeCode: 'EMP-9',
    fullName: 'Test Person',
    email: '',
    mobile: '',
    dateOfBirth: '1990-01-01',
    gender: 'OTHER',
    dateOfJoining: '2024-01-01',
    dateOfExit: '',
    noticePeriodDays: '',
    status: 'ACTIVE',
    locationId: '11111111-1111-4111-8111-111111111111',
    departmentId: '',
    designationId: '',
    pf: false,
    pfEps: false,
    pfWageBasis: 'CEILING',
    pfVpfRate: '',
    esi: false,
    ptExempt: false,
    ptExemptReason: '',
    lwfExempt: false,
    lwfSupervisory: false,
    gratuityEligible: false,
    yearsOfService: '',
    bonusDaysWorkedInYear: '',
    customFields: {},
  };

  it('accepts empty optional contact fields', () => {
    expect(validateEmployeeForm(base)).toEqual({});
  });

  it('accepts a valid email and phone number', () => {
    expect(
      validateEmployeeForm({ ...base, email: 'a@b.co', mobile: '+91 98765 43210' }),
    ).toEqual({});
  });

  it('rejects a malformed email and phone without echoing the value', () => {
    const errors = validateEmployeeForm({
      ...base,
      email: 'secret-person@invalid',
      mobile: 'call-me',
    });
    expect(errors.email).toBe('Enter a valid email address.');
    expect(errors.mobile).toMatch(/phone number/i);
    expect(errors.email).not.toContain('secret-person');
    expect(errors.mobile).not.toContain('call-me');
  });
});
