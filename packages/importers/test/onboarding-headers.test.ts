import { describe, expect, it } from 'vitest';
import { CANONICAL_HEADER_ALIASES, canonicalFieldFor } from '../src/onboarding/headers.js';

/**
 * The header table is the one place where a file's spelling is turned into a
 * field. Everything else in the importer asks this table and never guesses.
 */
describe('onboarding headers: the spelling of a column', () => {
  const cases: Array<[string, string]> = [
    ['Emp Code', 'employeeCode'],
    ['employee code', 'employeeCode'],
    ['employee_code', 'employeeCode'],
    ['EMP CODE', 'employeeCode'],
    ['S.N', 'employeeCode'],
    ['S No', 'employeeCode'],
    ['SN', 'employeeCode'],
    ['Serial No', 'employeeCode'],
    ["Employee's Name", 'fullName'],
    ['Name of Employee', 'fullName'],
    ['Employee Name', 'fullName'],
    ['Name', 'fullName'],
    ["Father's Name", 'fatherName'],
    ['Father Name', 'fatherName'],
    ['DOB', 'dateOfBirth'],
    ['Date of Birth', 'dateOfBirth'],
    ['Birth Date', 'dateOfBirth'],
    ['DOJ', 'dateOfJoining'],
    ['Date of Joining', 'dateOfJoining'],
    ['DOL', 'dateOfExit'],
    ['Date of Leaving', 'dateOfExit'],
    ['Last Working Day', 'dateOfExit'],
    ['Gender', 'gender'],
    ['Mobile', 'mobile'],
    ['Mobile No', 'mobile'],
    ['Email', 'email'],
    ['E Mail', 'email'],
    ['Pan No', 'pan'],
    ['PAN', 'pan'],
    ['UAN', 'uan'],
    ['UAN No', 'uan'],
    ['ESIC', 'esicNumber'],
    ['ESIC N0', 'esicNumber'],
    ['ESIC No', 'esicNumber'],
    ['ESIC IP Number', 'esicNumber'],
    ['Aadhaar No', 'aadhaar'],
    ['Aadhar Card No', 'aadhaar'],
    ['Aadhar No', 'aadhaar'],
    ['PF Account No', 'pfAccountNumber'],
    ['PF No', 'pfAccountNumber'],
    ['EPF No', 'pfAccountNumber'],
    ['Bank Account no', 'bankAccountNumber'],
    ['Account No', 'bankAccountNumber'],
    ['IFSC Code', 'ifsc'],
    ['bank Name', 'bankName'],
    ['Address', 'address'],
    ['City', 'city'],
    ['State', 'state'],
    ['Entity', 'entityRaw'],
    ['Vertical', 'entityRaw'],
    ['Other Documents', 'otherDocuments'],
    ['Contract No', 'contractNumber'],
    ['Contract Id', 'contractNumber'],
    ['Student ID', 'studentId'],
    ['Stipend', 'stipend'],
    ['Qualification', 'qualification'],
    ['Designation', 'designation'],
  ];

  it.each(cases)('reads %s as %s', (header, expected) => {
    expect(canonicalFieldFor(header)).toBe(expected);
  });
});

describe('onboarding headers: the columns that mean nothing', () => {
  it('never maps the KYC column, whose contents are not what its name says', () => {
    expect(canonicalFieldFor('KYC Status')).toBeNull();
    expect(canonicalFieldFor('kyc status')).toBeNull();
  });

  it('never maps a column that carries a secret', () => {
    for (const header of ['Pass', 'Password', 'pwd', 'OTP', 'PIN Code', 'API Key', 'Secret', 'Token']) {
      expect(canonicalFieldFor(header)).toBeNull();
    }
  });

  it('never maps an empty or broken heading', () => {
    expect(canonicalFieldFor('')).toBeNull();
    expect(canonicalFieldFor(null)).toBeNull();
    expect(canonicalFieldFor(undefined)).toBeNull();
    expect(canonicalFieldFor(new Date(Date.UTC(2024, 0, 1)))).toBeNull();
    expect(canonicalFieldFor(42)).toBeNull();
  });

  it('never maps a heading that is only noise', () => {
    for (const header of ['Remarks', 'Sl No', 'KYC Status', 'EPF Code :', 'Name of Establishment']) {
      expect(canonicalFieldFor(header)).toBeNull();
    }
  });
});

describe('onboarding headers: the table itself', () => {
  it('is written the way normalizeHeader writes a heading', () => {
    // Every key must be the normalised form of the spelling it stands for,
    // or the lookup would never find it.
    for (const key of Object.keys(CANONICAL_HEADER_ALIASES)) {
      expect(key).toBe(key.toLowerCase());
      expect(key).not.toMatch(/[^a-z0-9 ]/);
    }
  });

  it('maps every alias back to the field it belongs to', () => {
    for (const [alias, field] of Object.entries(CANONICAL_HEADER_ALIASES)) {
      expect(canonicalFieldFor(alias)).toBe(field);
    }
  });
});
