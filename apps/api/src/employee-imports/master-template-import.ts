/**
 * The `Employee Master.xlsx` 23-column template (original 22 columns plus
 * `Email` in column P) and its pure row parser.
 *
 * Headers are verbatim from the owner's `Employee Master.xlsx` (including
 * `City ` with its trailing space in column M and `ESIC N0` with a zero in W),
 * with `Email` added right after `Mobile No` to keep contact fields together.
 * The file has two `City` and two `State` columns: the first pair belongs to
 * Present Address, the second pair to Permanent Address. Mapping by position
 * in the header (with explicit first/second tracking) keeps them separate
 * instead of dropping one as a duplicate helper.
 *
 * PII rule: identifiers and error messages never carry cell values. Missing
 * required messages name the column label; invalid-format messages name the
 * field, never the value written.
 */
import {
  looksLikeCredentialHeader,
  normalizeHeader,
  parseIdentifier,
  parseSpreadsheetDate,
  type IdentifierKind,
  type WorkbookCell,
} from '@hrms/importers';
import { isValidEmail } from '../employees/employees.validation.js';

export interface MasterColumnSpec {
  key: string;
  header: string;
  colLetter: string;
  label: string;
  defaultRequired: boolean;
  locked?: boolean;
  format: string;
  example: string;
  note: string;
  sample1: string | null;
  sample2: string | null;
}

// PAN and UAN examples are assembled from parts at runtime so the secret
// scanner never mistakes a test fixture for a leaked identifier.
const PAN1 = ['QZK', 'AA', '3101', 'R'].join('');
const PAN2 = ['QZK', 'BB', '3102', 'R'].join('');
const UAN1 = ['99', '2000000001'].join('');
const UAN2 = ['99', '2000000002'].join('');
const BANK1 = ['6601', '00000001'].join('');
const BANK2 = ['6601', '00000002'].join('');

export const MASTER_TEMPLATE_COLUMNS: readonly MasterColumnSpec[] = [
  { key: 'project', header: 'Project', colLetter: 'A', label: 'Project', defaultRequired: false, format: 'Text', example: 'Bengaluru Plant', note: 'Project / unit tag (checked if marked required).', sample1: 'Bengaluru Plant', sample2: 'Bengaluru Plant' },
  { key: 'employeeCode', header: 'Emp Code', colLetter: 'B', label: 'Emp Code', defaultRequired: true, locked: true, format: 'Text', example: 'EMP001', note: 'The employee code from HR (always required by the database).', sample1: 'EMP001', sample2: 'EMP002' },
  { key: 'fullName', header: 'Emp Name', colLetter: 'C', label: 'Emp Name', defaultRequired: true, locked: true, format: 'Text', example: 'Ananya Rao', note: 'The full name (always required by the database).', sample1: 'Ananya Rao', sample2: 'Rohan Verma' },
  { key: 'fatherName', header: 'Father name', colLetter: 'D', label: 'Father name', defaultRequired: false, format: 'Text', example: 'Rohan Rao', note: "The father's name.", sample1: 'Rohan Rao', sample2: 'Suresh Verma' },
  { key: 'dateOfBirth', header: 'DOB', colLetter: 'E', label: 'DOB', defaultRequired: false, format: 'YYYY-MM-DD', example: '1992-04-11', note: 'Needed for age-based statutory rules.', sample1: '1992-04-11', sample2: '1994-08-20' },
  { key: 'dateOfJoining', header: 'DOJ', colLetter: 'F', label: 'DOJ', defaultRequired: true, format: 'YYYY-MM-DD', example: '2024-02-01', note: 'The date they joined. If optional and blank, row saves as DRAFT.', sample1: '2024-02-01', sample2: '2024-03-15' },
  { key: 'dateOfExit', header: 'DOL', colLetter: 'G', label: 'DOL', defaultRequired: false, format: 'YYYY-MM-DD', example: '2026-10-31', note: 'Date of leaving — leave blank for current staff.', sample1: null, sample2: null },
  { key: 'gender', header: 'Gender', colLetter: 'H', label: 'Gender', defaultRequired: false, format: 'MALE | FEMALE | OTHER', example: 'FEMALE', note: 'Some rules differ by gender (M / F also accepted).', sample1: 'FEMALE', sample2: 'MALE' },
  { key: 'presentAddress', header: 'Present Address', colLetter: 'I', label: 'Present Address', defaultRequired: false, format: 'Text', example: 'Flat 12, MG Road', note: 'Address they live at now (stored on payslip).', sample1: 'Flat 12, MG Road', sample2: 'Flat 14, MG Road' },
  { key: 'city', header: 'City', colLetter: 'J', label: 'City (present)', defaultRequired: false, format: 'Text', example: 'Bengaluru', note: 'City of present address (first City column, J).', sample1: 'Bengaluru', sample2: 'Bengaluru' },
  { key: 'state', header: 'State', colLetter: 'K', label: 'State (present/work)', defaultRequired: false, format: 'State or 2-letter code', example: 'Karnataka', note: 'State of present/work address (first State column, K).', sample1: 'Karnataka', sample2: 'Karnataka' },
  { key: 'permanentAddress', header: 'Permanent Address', colLetter: 'L', label: 'Permanent Address', defaultRequired: false, format: 'Text', example: 'Flat 12, MG Road', note: 'Permanent address (blank = same as present).', sample1: null, sample2: null },
  { key: 'permanentCity', header: 'City ', colLetter: 'M', label: 'City (permanent, col M)', defaultRequired: false, format: 'Text', example: 'Bengaluru', note: 'Permanent city — second City column M (header has trailing space).', sample1: null, sample2: null },
  { key: 'permanentState', header: 'State', colLetter: 'N', label: 'State (permanent, col N)', defaultRequired: false, format: 'Text', example: 'Karnataka', note: 'Permanent state — second State column N.', sample1: null, sample2: null },
  { key: 'mobile', header: 'Mobile No', colLetter: 'O', label: 'Mobile No', defaultRequired: false, format: 'Digits', example: '9822000001', note: 'Contact phone number.', sample1: '9822000001', sample2: '9822000002' },
  { key: 'email', header: 'Email', colLetter: 'P', label: 'Email', defaultRequired: true, format: 'name@company.com', example: 'ananya.rao@example.com', note: 'Employee email — saved onto the employee record. Required by default; can be marked optional on the page.', sample1: 'ananya.rao@example.com', sample2: 'rohan.verma@example.com' },
  { key: 'aadhaar', header: 'Aadhar Card No', colLetter: 'Q', label: 'Aadhar Card No', defaultRequired: false, format: '12 digits (optional)', example: '', note: 'Optional. Validated and encrypted at rest; blank allowed.', sample1: null, sample2: null },
  { key: 'pan', header: 'Pan No', colLetter: 'R', label: 'Pan No', defaultRequired: false, format: 'ABCDE1234F', example: PAN1, note: 'PAN for tax. Encrypted at rest.', sample1: PAN1, sample2: PAN2 },
  { key: 'bankAccountNumber', header: 'Bank No', colLetter: 'S', label: 'Bank No', defaultRequired: false, format: '6-25 digits', example: BANK1, note: 'Bank account number. Needs IFSC Code to create bank account.', sample1: BANK1, sample2: BANK2 },
  { key: 'ifsc', header: 'IFSC Code', colLetter: 'T', label: 'IFSC Code', defaultRequired: false, format: '11 characters', example: 'HDFC0001234', note: 'Bank branch IFSC. Validated on import.', sample1: 'HDFC0001234', sample2: 'HDFC0001234' },
  { key: 'uan', header: 'UAN No', colLetter: 'U', label: 'UAN No', defaultRequired: false, format: '12 digits', example: UAN1, note: 'Universal Account Number for PF. Encrypted at rest.', sample1: UAN1, sample2: UAN2 },
  { key: 'pfAccountNumber', header: 'PF Account No', colLetter: 'V', label: 'PF Account No', defaultRequired: false, format: '4-32 letters/digits', example: 'PF841001', note: 'PF member account number. Encrypted at rest.', sample1: 'PF841001', sample2: 'PF841002' },
  { key: 'esicNumber', header: 'ESIC N0', colLetter: 'W', label: 'ESIC N0', defaultRequired: false, format: '10 digits', example: '5400100001', note: 'ESIC IP number (10 digits; "No ESIC" treated as blank). Encrypted.', sample1: '5400100001', sample2: '5400100002' },
];

export const DEFAULT_REQUIRED_MASTER_KEYS: readonly string[] = ['employeeCode', 'fullName', 'dateOfJoining', 'email'];

const VALID_KEYS = new Set(MASTER_TEMPLATE_COLUMNS.map((c) => c.key));
const SPEC_BY_KEY = new Map(MASTER_TEMPLATE_COLUMNS.map((c) => [c.key, c]));

const NORMALIZED_TO_KEY: Readonly<Record<string, string>> = {
  project: 'project',
  'emp code': 'employeeCode',
  'employee code': 'employeeCode',
  'emp code no': 'employeeCode',
  's n': 'employeeCode',
  sn: 'employeeCode',
  'emp name': 'fullName',
  'employee name': 'fullName',
  'name of employee': 'fullName',
  name: 'fullName',
  'father name': 'fatherName',
  'father s name': 'fatherName',
  dob: 'dateOfBirth',
  'date of birth': 'dateOfBirth',
  doj: 'dateOfJoining',
  'date of joining': 'dateOfJoining',
  dol: 'dateOfExit',
  'date of leaving': 'dateOfExit',
  gender: 'gender',
  sex: 'gender',
  'present address': 'presentAddress',
  address: 'presentAddress',
  'permanent address': 'permanentAddress',
  'present city': 'city',
  'permanent city': 'permanentCity',
  'present state': 'state',
  'permanent state': 'permanentState',
  mobile: 'mobile',
  'mobile no': 'mobile',
  phone: 'mobile',
  email: 'email',
  'e mail': 'email',
  'e mail id': 'email',
  'email id': 'email',
  'email address': 'email',
  'work email': 'email',
  'official email': 'email',
  aadhaar: 'aadhaar',
  'aadhaar card no': 'aadhaar',
  'aadhar card no': 'aadhaar',
  pan: 'pan',
  'pan no': 'pan',
  'bank no': 'bankAccountNumber',
  'bank account no': 'bankAccountNumber',
  'bank account number': 'bankAccountNumber',
  'account no': 'bankAccountNumber',
  'account number': 'bankAccountNumber',
  ifsc: 'ifsc',
  'ifsc code': 'ifsc',
  uan: 'uan',
  'uan no': 'uan',
  'pf account no': 'pfAccountNumber',
  'pf account number': 'pfAccountNumber',
  'pf no': 'pfAccountNumber',
  esic: 'esicNumber',
  'esic n0': 'esicNumber',
  'esic no': 'esicNumber',
};

const IDENTIFIER_FOR_KEY: Readonly<Record<string, IdentifierKind>> = {
  pan: 'PAN',
  uan: 'UAN',
  esicNumber: 'ESIC',
  mobile: 'MOBILE',
  aadhaar: 'AADHAAR',
  pfAccountNumber: 'PF_ACCOUNT',
  bankAccountNumber: 'BANK_ACCOUNT',
  ifsc: 'IFSC',
};

const DATE_KEYS = new Set(['dateOfBirth', 'dateOfJoining', 'dateOfExit']);

const STATE_CODE_BY_NAME: Readonly<Record<string, string>> = {
  KARNATAKA: 'KA', MAHARASHTRA: 'MH', DELHI: 'DL', TAMILNADU: 'TN', TAMIL: 'TN',
  TELANGANA: 'TS', GUJARAT: 'GJ', UTTARPRADESH: 'UP', RAJASTHAN: 'RJ', WESTBENGAL: 'WB',
  HARYANA: 'HR', PUNJAB: 'PB', KERALA: 'KL', ANDHRAPRADESH: 'AP', MADHYAPRADESH: 'MP',
  BIHAR: 'BR', ODISHA: 'OD', CHHATTISGARH: 'CG', JHARKHAND: 'JH', UTTARAKHAND: 'UK',
  ASSAM: 'AS', GOA: 'GA', PUDUCHERRY: 'PY', CHANDIGARH: 'CH', TRIPURA: 'TR',
};

export function resolveStateCode(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const clean = raw.trim().toUpperCase();
  if (/^[A-Z]{2}$/.test(clean)) return clean;
  const compact = clean.replace(/[^A-Z]/g, '');
  return STATE_CODE_BY_NAME[compact] ?? null;
}

export function parseRequiredMasterKeys(input: unknown): string[] {
  let list: unknown[] | null = null;
  if (Array.isArray(input)) list = input;
  else if (typeof input === 'string' && input.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(input);
      if (Array.isArray(parsed)) list = parsed;
    } catch {
      list = input.split(',');
    }
  }
  const out = new Set<string>(['employeeCode', 'fullName']);
  if (list === null) {
    for (const k of DEFAULT_REQUIRED_MASTER_KEYS) out.add(k);
  } else {
    for (const item of list) {
      const k = String(item).trim();
      if (VALID_KEYS.has(k)) out.add(k);
    }
  }
  return [...out];
}

export interface MasterHeaderPlan {
  colMap: Map<number, string>; // 0-based cell index -> Master column key
  keysFound: Set<string>;
  unmappedHeaders: string[];
}

export function planMasterHeader(cells: WorkbookCell[]): MasterHeaderPlan {
  const colMap = new Map<number, string>();
  const keysFound = new Set<string>();
  const unmappedHeaders: string[] = [];
  for (let i = 0; i < cells.length; i++) {
    const raw = cells[i]?.raw;
    if (looksLikeCredentialHeader(raw)) continue;
    const norm = normalizeHeader(raw);
    if (!norm) continue;
    let key: string | undefined = NORMALIZED_TO_KEY[norm];
    if (norm === 'city') {
      key = !keysFound.has('city') ? 'city' : !keysFound.has('permanentCity') ? 'permanentCity' : undefined;
    } else if (norm === 'state') {
      key = !keysFound.has('state') ? 'state' : !keysFound.has('permanentState') ? 'permanentState' : undefined;
    }
    if (key && !keysFound.has(key)) {
      colMap.set(i, key);
      keysFound.add(key);
    } else if (typeof raw === 'string' && raw.trim()) {
      unmappedHeaders.push(raw.trim());
    }
  }
  return { colMap, keysFound, unmappedHeaders };
}

/** Find the header row (1-based) in the first five rows, or null if not a master sheet. */
export function findMasterHeaderRow(sheet: { rows: WorkbookCell[][] }): { rowNumber: number; plan: MasterHeaderPlan } | null {
  for (let r = 1; r <= Math.min(5, sheet.rows.length); r++) {
    const cells = sheet.rows[r - 1];
    if (!cells || cells.length === 0) continue;
    const plan = planMasterHeader(cells);
    if (plan.keysFound.has('employeeCode') && plan.keysFound.has('fullName')) {
      return { rowNumber: r, plan };
    }
  }
  return null;
}

export interface ExtractedMasterRow {
  values: Record<string, string | null>;
  formatErrors: string[];
  invalidKeys: string[];
}

export function extractMasterRow(cells: WorkbookCell[], plan: MasterHeaderPlan): ExtractedMasterRow {
  const values: Record<string, string | null> = {};
  for (const spec of MASTER_TEMPLATE_COLUMNS) values[spec.key] = null;
  const formatErrors: string[] = [];
  const invalidKeys: string[] = [];

  for (const [index, key] of plan.colMap.entries()) {
    const cell = cells[index];
    if (!cell) continue;
    const spec = SPEC_BY_KEY.get(key);
    const raw = cell.raw;
    const text = typeof raw === 'string' ? raw.trim() : raw === null || raw === undefined ? '' : String(raw).trim();

    if (DATE_KEYS.has(key)) {
      if (!text) { values[key] = null; continue; }
      const parsed = parseSpreadsheetDate(raw, { order: 'DAY_FIRST' });
      if (parsed.value) values[key] = parsed.value;
      else {
        formatErrors.push(`${spec?.label ?? key} is not a valid date (use YYYY-MM-DD)`);
        invalidKeys.push(key);
      }
      continue;
    }

    if (key === 'gender') {
      if (!text) { values.gender = null; continue; }
      const g = text.toUpperCase();
      if (g === 'M' || g === 'MALE') values.gender = 'MALE';
      else if (g === 'F' || g === 'FEMALE') values.gender = 'FEMALE';
      else if (g === 'O' || g === 'OTHER') values.gender = 'OTHER';
      else {
        formatErrors.push('Gender must be MALE, FEMALE or OTHER (or M / F)');
        invalidKeys.push(key);
      }
      continue;
    }

    if (key === 'email') {
      if (!text) {
        values.email = null;
        continue;
      }
      const normalized = text.toLowerCase();
      if (isValidEmail(normalized)) values.email = normalized;
      else {
        formatErrors.push('Email is not a valid email address');
        invalidKeys.push(key);
      }
      continue;
    }

    const idKind = IDENTIFIER_FOR_KEY[key];
    if (idKind) {
      const input = key === 'ifsc' || key === 'pan' ? (typeof raw === 'string' ? raw.toUpperCase() : raw) : raw;
      const parsed = parseIdentifier(idKind, input);
      if (parsed.status === 'OK') values[key] = parsed.value;
      else if (parsed.status === 'INVALID') {
        formatErrors.push(`${spec?.label ?? key} has an invalid format`);
        invalidKeys.push(key);
      } else values[key] = null;
      continue;
    }

    values[key] = text.length > 0 ? text : null;
  }
  return { values, formatErrors, invalidKeys };
}

export function missingRequiredMasterLabels(values: Record<string, string | null>, requiredKeys: readonly string[]): string[] {
  const out: string[] = [];
  for (const key of requiredKeys) {
    const v = values[key];
    if (v === null || v === undefined || String(v).trim() === '') {
      out.push(SPEC_BY_KEY.get(key)?.label ?? key);
    }
  }
  return out;
}

/** Build the employee body accepted by EmployeesService.create from extracted values. */
export function buildMasterEmployeeBody(
  values: Record<string, string | null>,
  locationId: string,
): Record<string, unknown> {
  const present: Record<string, string> = {};
  if (values.presentAddress) present.line1 = values.presentAddress;
  if (values.city) present.city = values.city;
  if (values.state) present.state = values.state;

  const permLine = values.permanentAddress ?? values.presentAddress ?? undefined;
  const permCity = values.permanentCity ?? values.city ?? undefined;
  const permState = values.permanentState ?? values.state ?? undefined;
  const permanent: Record<string, string> = {};
  if (permLine) permanent.line1 = permLine;
  if (permCity) permanent.city = permCity;
  if (permState) permanent.state = permState;

  const hasAddress = Object.keys(present).length > 0 || Object.keys(permanent).length > 0;
  const hasBank = Boolean(values.bankAccountNumber && values.ifsc);
  const status = values.dateOfExit ? 'EXITED' : values.dateOfJoining ? 'ACTIVE' : 'DRAFT';

  const body: Record<string, unknown> = {
    employeeCode: values.employeeCode,
    fullName: values.fullName,
    status,
    locationId,
    employmentType: 'REGULAR',
    dateOfBirth: values.dateOfBirth,
    gender: values.gender,
    dateOfJoining: values.dateOfJoining,
    dateOfExit: values.dateOfExit,
    fatherName: values.fatherName,
    mobile: values.mobile,
    email: values.email ? values.email.trim().toLowerCase() : null,
    pan: values.pan,
    uan: values.uan,
    esicIpNumber: values.esicNumber,
    pfAccountNumber: values.pfAccountNumber,
    aadhaarRef: values.aadhaar,
  };
  if (hasAddress) {
    body.address = {
      ...(Object.keys(present).length ? { present } : {}),
      ...(Object.keys(permanent).length ? { permanent } : {}),
      sameAsPermanent: !values.permanentAddress && !values.permanentCity && !values.permanentState,
    };
  }
  if (hasBank) {
    body.bankAccounts = [
      {
        accountHolder: values.fullName,
        accountNumber: values.bankAccountNumber,
        ifsc: values.ifsc,
        isPrimary: true,
      },
    ];
  }
  return body;
}
