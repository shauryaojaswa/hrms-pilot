/**
 * The headers an employee sheet may carry, and the field each one means.
 *
 * The owner's files spell the same column half a dozen ways: "Emp Code",
 * "Employee Code", "employee_code" and "S.N" all mean the employee code,
 * and "Employee's Name", "Name of Employee" and "Name" all mean the name.
 * The mapping lives here, in ONE place, and every spelling in it is written
 * the way `normalizeHeader` writes a header: lower case, words only, no
 * punctuation. "Emp Code" is stored as `emp code`; "S.N" is stored as
 * `s n`; "ESIC N0" - with a zero, as the file has it - is stored as
 * `esic n0`.
 *
 * Two things are deliberately NOT here:
 *
 *   • "KYC Status". In the register that column holds mobile numbers, and a
 *     column whose contents are not what its name says must never be mapped
 *     by its name. It is reported as an unmapped column that holds data,
 *     and nothing in it is read;
 *   • anything that looks like a secret. `looksLikeCredentialHeader` has the
 *     last word: a header that names a password, a pass or a pin is never
 *     mapped, whatever else it says.
 */
import { looksLikeCredentialHeader, normalizeHeader } from '../workbook.js';

/** The canonical name of a field of an employee. */
export type CanonicalField =
  | 'employeeCode'
  | 'fullName'
  | 'fatherName'
  | 'dateOfBirth'
  | 'dateOfJoining'
  | 'dateOfExit'
  | 'gender'
  | 'mobile'
  | 'email'
  | 'pan'
  | 'uan'
  | 'esicNumber'
  | 'aadhaar'
  | 'pfAccountNumber'
  | 'bankAccountNumber'
  | 'ifsc'
  | 'bankName'
  | 'address'
  | 'city'
  | 'state'
  | 'entityRaw'
  | 'otherDocuments'
  | 'contractNumber'
  | 'studentId'
  | 'stipend'
  | 'qualification'
  | 'designation';

/**
 * Every spelling of every header, written the way `normalizeHeader` writes
 * one. The FIRST spelling of a field in this table is the one that is
 * reported to the operator.
 */
export const CANONICAL_HEADER_ALIASES: Readonly<Record<string, CanonicalField>> = {
  // The employee code. In the eligibility registers the code sits in the
  // column the file calls "S.N"; in the onboarding template it is "Emp Code".
  'emp code': 'employeeCode',
  'employee code': 'employeeCode',
  'emp code no': 'employeeCode',
  'emp id': 'employeeCode',
  'employee id': 'employeeCode',
  's n': 'employeeCode',
  'sn': 'employeeCode',
  'sno': 'employeeCode',
  's no': 'employeeCode',
  'serial no': 'employeeCode',
  'sr no': 'employeeCode',

  // The name.
  'employee s name': 'fullName',
  'name of employee': 'fullName',
  'emp name': 'fullName',
  'employee name': 'fullName',
  'employee full name': 'fullName',
  'full name': 'fullName',
  'name': 'fullName',

  // The father's name.
  'father s name': 'fatherName',
  'father name': 'fatherName',
  'father': 'fatherName',

  // The dates.
  'dob': 'dateOfBirth',
  'date of birth': 'dateOfBirth',
  'birth date': 'dateOfBirth',
  'doj': 'dateOfJoining',
  'date of joining': 'dateOfJoining',
  'joining date': 'dateOfJoining',
  'dol': 'dateOfExit',
  'date of leaving': 'dateOfExit',
  'date of exit': 'dateOfExit',
  'last working day': 'dateOfExit',

  // The gender.
  'gender': 'gender',
  'sex': 'gender',

  // The ways to reach a person.
  'mobile': 'mobile',
  'mobile no': 'mobile',
  'mobile number': 'mobile',
  'phone': 'mobile',
  'contact no': 'mobile',
  'email': 'email',
  'e mail': 'email',
  'email id': 'email',
  'email address': 'email',

  // The identifiers.
  pan: 'pan',
  'pan no': 'pan',
  'pan number': 'pan',
  uan: 'uan',
  'uan no': 'uan',
  'uan number': 'uan',
  esic: 'esicNumber',
  'esic n0': 'esicNumber',
  'esic no': 'esicNumber',
  'esi no': 'esicNumber',
  'esic number': 'esicNumber',
  'esic ip number': 'esicNumber',
  aadhaar: 'aadhaar',
  'aadhaar no': 'aadhaar',
  'aadhaar number': 'aadhaar',
  'aadhaar card no': 'aadhaar',
  'aadhar no': 'aadhaar',
  'aadhar card no': 'aadhaar',
  'aadhar card number': 'aadhaar',

  // The bank.
  'pf account no': 'pfAccountNumber',
  'pf account number': 'pfAccountNumber',
  'pf account': 'pfAccountNumber',
  'pf no': 'pfAccountNumber',
  'epf no': 'pfAccountNumber',
  'bank account no': 'bankAccountNumber',
  'bank account number': 'bankAccountNumber',
  'bank account': 'bankAccountNumber',
  'bank no': 'bankAccountNumber',
  'account no': 'bankAccountNumber',
  'account number': 'bankAccountNumber',
  ifsc: 'ifsc',
  'ifsc code': 'ifsc',
  'bank name': 'bankName',
  bank: 'bankName',

  // Where the person lives.
  address: 'address',
  'permanent address': 'address',
  'present address': 'address',
  city: 'city',
  state: 'state',

  // The register's own words.
  entity: 'entityRaw',
  vertical: 'entityRaw',
  client: 'entityRaw',
  project: 'entityRaw',
  'other documents': 'otherDocuments',
  documents: 'otherDocuments',

  // The apprentice shape.
  'contract no': 'contractNumber',
  'contract id': 'contractNumber',
  'contract number': 'contractNumber',
  'student id': 'studentId',
  stipend: 'stipend',
  'stipend amount': 'stipend',
  qualification: 'qualification',
  designation: 'designation',
};

/**
 * The field a header means, or null when it means nothing.
 *
 * `normalizeHeader` is the ONLY normaliser: the same table is used by the
 * detector, the mapper and the tests, so a header can never mean one thing
 * in one place and another thing somewhere else.
 */
export function canonicalFieldFor(header: unknown): CanonicalField | null {
  // A column that carries a secret is never mapped, whatever its name says.
  if (looksLikeCredentialHeader(header)) return null;

  const normalized = normalizeHeader(header);
  if (normalized === '') return null;

  return CANONICAL_HEADER_ALIASES[normalized] ?? null;
}
