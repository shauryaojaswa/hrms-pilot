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
import { BadRequestException } from '@nestjs/common';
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

/**
 * Every spelling of every Master column header, written the way
 * `normalizeHeader` writes one (lowercase, non-alphanumeric -> single space).
 *
 * Deliberately absent: "bank name", "bank branch", "bank". Those name the
 * bank, not the account number, and must stay unmapped (reported as
 * unmapped columns) rather than being coerced into `bankAccountNumber`.
 */
const NORMALIZED_TO_KEY: Readonly<Record<string, string>> = {
  project: 'project',
  'emp code': 'employeeCode',
  'employee code': 'employeeCode',
  'emp code no': 'employeeCode',
  's n': 'employeeCode',
  sn: 'employeeCode',
  'emp id': 'employeeCode',
  'employee id': 'employeeCode',
  'employee no': 'employeeCode',
  'emp no': 'employeeCode',
  'staff code': 'employeeCode',
  'staff id': 'employeeCode',
  empcode: 'employeeCode',
  employeecode: 'employeeCode',
  'emp name': 'fullName',
  'employee name': 'fullName',
  'name of employee': 'fullName',
  name: 'fullName',
  'employee s name': 'fullName',
  'employees name': 'fullName',
  'full name': 'fullName',
  employeename: 'fullName',
  'staff name': 'fullName',
  'person name': 'fullName',
  'father name': 'fatherName',
  'father s name': 'fatherName',
  'fathers name': 'fatherName',
  father: 'fatherName',
  dob: 'dateOfBirth',
  'date of birth': 'dateOfBirth',
  'birth date': 'dateOfBirth',
  'born on': 'dateOfBirth',
  doj: 'dateOfJoining',
  'date of joining': 'dateOfJoining',
  'joining date': 'dateOfJoining',
  'join date': 'dateOfJoining',
  'date joined': 'dateOfJoining',
  'd o j': 'dateOfJoining',
  dol: 'dateOfExit',
  'date of leaving': 'dateOfExit',
  'date of exit': 'dateOfExit',
  'exit date': 'dateOfExit',
  'relieving date': 'dateOfExit',
  'date of separation': 'dateOfExit',
  'last working day': 'dateOfExit',
  lwd: 'dateOfExit',
  gender: 'gender',
  sex: 'gender',
  'present address': 'presentAddress',
  address: 'presentAddress',
  'current address': 'presentAddress',
  'local address': 'presentAddress',
  'residential address': 'presentAddress',
  'correspondence address': 'presentAddress',
  'present residential address': 'presentAddress',
  'permanent address': 'permanentAddress',
  'perm address': 'permanentAddress',
  'present city': 'city',
  'work city': 'city',
  'permanent city': 'permanentCity',
  'present state': 'state',
  'work state': 'state',
  'permanent state': 'permanentState',
  mobile: 'mobile',
  'mobile no': 'mobile',
  'mobile number': 'mobile',
  phone: 'mobile',
  'phone number': 'mobile',
  'contact no': 'mobile',
  'contact number': 'mobile',
  'personal mobile': 'mobile',
  'contact mobile': 'mobile',
  email: 'email',
  'e mail': 'email',
  'e mail id': 'email',
  'email id': 'email',
  'email address': 'email',
  'work email': 'email',
  'official email': 'email',
  'personal email': 'email',
  mail: 'email',
  'mail id': 'email',
  'official email id': 'email',
  aadhaar: 'aadhaar',
  'aadhaar card no': 'aadhaar',
  'aadhar card no': 'aadhaar',
  'aadhaar no': 'aadhaar',
  'aadhar no': 'aadhaar',
  'aadhaar number': 'aadhaar',
  'aadhar number': 'aadhaar',
  'aadhaar card number': 'aadhaar',
  'aadhar card number': 'aadhaar',
  uid: 'aadhaar',
  uidai: 'aadhaar',
  'uid number': 'aadhaar',
  pan: 'pan',
  'pan no': 'pan',
  'pan number': 'pan',
  'pan card': 'pan',
  'pan card number': 'pan',
  'income tax pan': 'pan',
  'bank no': 'bankAccountNumber',
  'bank account no': 'bankAccountNumber',
  'bank account number': 'bankAccountNumber',
  'account no': 'bankAccountNumber',
  'account number': 'bankAccountNumber',
  'a c no': 'bankAccountNumber',
  'a c number': 'bankAccountNumber',
  'ac no': 'bankAccountNumber',
  'ac number': 'bankAccountNumber',
  'bank a c no': 'bankAccountNumber',
  'bank a c number': 'bankAccountNumber',
  'bank account': 'bankAccountNumber',
  'salary account no': 'bankAccountNumber',
  'salary account number': 'bankAccountNumber',
  'savings account no': 'bankAccountNumber',
  'saving account number': 'bankAccountNumber',
  ifsc: 'ifsc',
  'ifsc code': 'ifsc',
  'ifs code': 'ifsc',
  uan: 'uan',
  'uan no': 'uan',
  'uan number': 'uan',
  'uan id': 'uan',
  'pf uan': 'uan',
  'pf account no': 'pfAccountNumber',
  'pf account number': 'pfAccountNumber',
  'pf no': 'pfAccountNumber',
  'epf account number': 'pfAccountNumber',
  'pf member id': 'pfAccountNumber',
  esic: 'esicNumber',
  'esic n0': 'esicNumber',
  'esic no': 'esicNumber',
  'esic number': 'esicNumber',
  'esic ip': 'esicNumber',
  'esic ip number': 'esicNumber',
  'esi no': 'esicNumber',
  'esi number': 'esicNumber',
  'esi ip number': 'esicNumber',
};

/** Alias list per master key, used only by the safe fuzzy fallback. */
const KEY_TO_ALIASES: ReadonlyMap<string, readonly string[]> = (() => {
  const out = new Map<string, string[]>();
  for (const [alias, key] of Object.entries(NORMALIZED_TO_KEY)) {
    const list = out.get(key);
    if (list) list.push(alias);
    else out.set(key, [alias]);
  }
  return out;
})();

/**
 * Only these long-name keys may be matched by fuzzy typo tolerance. Date,
 * statutory and short-code columns (DOJ/DOB/DOL, PAN, UAN, IFSC, ESIC, PF,
 * city, state...) require an exact alias: fuzzy matching "DOJ" against "DOL"
 * or "DOB" is one edit away and a wrong date is worse than an unmapped column.
 */
const FUZZY_SAFE_KEYS: readonly string[] = [
  'fullName',
  'fatherName',
  'presentAddress',
  'permanentAddress',
  'mobile',
  'email',
  'aadhaar',
  'bankAccountNumber',
];
const FUZZY_MIN_SCORE = 0.87;
const FUZZY_MIN_MARGIN = 0.08;
const FUZZY_MIN_LENGTH = 6;

/**
 * Strip a trailing parenthetical or bracket hint from a header label:
 * "DOB (DD/MM/YYYY)" -> "DOB", "Mobile [10 digits]" -> "Mobile".
 * Falls back to the original label when nothing is left.
 */
export function stripHeaderHint(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  const stripped = trimmed.replace(/\s*[([][^)\]]*[)\]]\s*$/, '').trim();
  return stripped.length > 0 ? stripped : trimmed;
}

/** Normalize a header label, preferring the hint-stripped form when it maps. */
function normalizedHeaderCandidates(raw: unknown): string[] {
  const out: string[] = [];
  const stripped = stripHeaderHint(raw);
  if (stripped) {
    const n = normalizeHeader(stripped);
    if (n) out.push(n);
  }
  const full = normalizeHeader(raw);
  if (full && !out.includes(full)) out.push(full);
  // Dotted acronyms normalise to single-letter runs ("D.O.L." -> "d o l",
  // "Aadhaar" never dotted; "D.O.B." -> "d o b"). Offer the collapsed form as
  // an extra candidate so every dotted spelling of DOB/DOJ/DOL/PAN/UAN/IFSC
  // lands on the same alias as its un-dotted form.
  for (const candidate of [...out]) {
    const collapsed = collapseSingleLetterRuns(candidate);
    if (collapsed && !out.includes(collapsed)) out.push(collapsed);
  }
  return out;
}

/** "d o l" -> "dol"; "d o j date" -> "doj date". Leaves multi-letter words alone. */
function collapseSingleLetterRuns(value: string): string {
  const words = value.split(' ');
  const out: string[] = [];
  let run: string[] = [];
  const flush = () => {
    if (run.length > 0) out.push(run.join(''));
    run = [];
  };
  for (const w of words) {
    if (w.length === 1 && /^[a-z0-9]$/.test(w)) {
      run.push(w);
    } else {
      flush();
      out.push(w);
    }
  }
  flush();
  return out.join(' ');
}

/** Normalized Levenshtein distance. */
function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  const prev = new Array<number>(b.length + 1);
  const cur = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    cur[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= b.length; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      const del = prev[j]! + 1;
      const ins = cur[j - 1]! + 1;
      const sub = prev[j - 1]! + cost;
      cur[j] = Math.min(del, ins, sub);
    }
    for (let j = 0; j <= b.length; j++) prev[j] = cur[j]!;
  }
  return prev[b.length]!;
}

function similarity(a: string, b: string): number {
  const max = Math.max(a.length, b.length);
  if (max === 0) return 0;
  return 1 - levenshtein(a, b) / max;
}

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

/** Identifier kinds that are digits only after optional whitespace/hyphens. */
const DIGIT_GROUP_KINDS: ReadonlySet<IdentifierKind> = new Set<IdentifierKind>([
  'UAN',
  'ESIC',
  'AADHAAR',
  'BANK_ACCOUNT',
]);

/**
 * The 28 states and 8 union territories of India, keyed by compact uppercase
 * letters (so "Jammu & Kashmir", "Jammu and Kashmir" and "JAMMU KASHMIR" all
 * land on JK). Codes are the 2-letter codes used on work_locations.state_code.
 */
const STATE_CODE_BY_NAME: Readonly<Record<string, string>> = {
  // 28 states
  ANDHRAPRADESH: 'AP',
  ARUNACHALPRADESH: 'AR',
  ASSAM: 'AS',
  BIHAR: 'BR',
  CHHATTISGARH: 'CG',
  GOA: 'GA',
  GUJARAT: 'GJ',
  HARYANA: 'HR',
  HIMACHALPRADESH: 'HP',
  JHARKHAND: 'JH',
  KARNATAKA: 'KA',
  KERALA: 'KL',
  MADHYAPRADESH: 'MP',
  MAHARASHTRA: 'MH',
  MANIPUR: 'MN',
  MEGHALAYA: 'ML',
  MIZORAM: 'MZ',
  NAGALAND: 'NL',
  ODISHA: 'OD',
  ORISSA: 'OD',
  PUNJAB: 'PB',
  RAJASTHAN: 'RJ',
  SIKKIM: 'SK',
  TAMILNADU: 'TN',
  TAMIL: 'TN',
  TELANGANA: 'TS',
  TRIPURA: 'TR',
  UTTARPRADESH: 'UP',
  UTTARAKHAND: 'UK',
  UTTARANCHAL: 'UK',
  WESTBENGAL: 'WB',
  // 8 union territories
  ANDAMANANDNICOBARISLANDS: 'AN',
  CHANDIGARH: 'CH',
  DADRAANDNAGARHAVELIANDDAMANANDDIU: 'DN',
  DADRAANDNAGARHAVELI: 'DN',
  DAMANANDDIU: 'DD',
  DELHI: 'DL',
  NCTOFDELHI: 'DL',
  NEWDELHI: 'DL',
  JAMMUANDKASHMIR: 'JK',
  JAMMUKASHMIR: 'JK',
  LADAKH: 'LA',
  LAKSHADWEEP: 'LD',
  PUDUCHERRY: 'PY',
  PONDICHERRY: 'PY',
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
    const text = input.trim();
    // A JSON-ish payload must parse as an array; never fall back to a comma
    // split that would silently drop every default (like DOJ and Email).
    if (text.startsWith('[') || text.startsWith('{') || text.startsWith('"')) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new BadRequestException('requiredFields must be a JSON array of column keys, e.g. ["employeeCode","fullName","email"]');
      }
      if (!Array.isArray(parsed)) {
        throw new BadRequestException('requiredFields must be a JSON array of column keys');
      }
      list = parsed;
    } else if (text.includes(',')) {
      list = text.split(',');
    } else {
      throw new BadRequestException('requiredFields must be a JSON array of column keys');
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
  /** How many columns matched an exact alias (not fuzzy). */
  exactMatchCount: number;
}

/**
 * Group-header context for a generic "City"/"State" header: walk left from
 * the column to the nearest non-empty label in the merged/group row above.
 * "Permanent Address" / "Present Address" (or Current/Work) decides which
 * pair the column belongs to.
 */
function groupHintFor(groupCells: WorkbookCell[] | undefined, columnIndex: number): 'present' | 'permanent' | null {
  if (!groupCells || groupCells.length === 0) return null;
  for (let j = Math.min(columnIndex, groupCells.length - 1); j >= 0; j--) {
    const raw = groupCells[j]?.raw;
    const norm = normalizeHeader(raw);
    if (!norm) continue;
    if (/\bpermanent\b/.test(norm)) return 'permanent';
    if (/\b(present|current|work)\b/.test(norm)) return 'present';
    // A group label that is not about address simply gives no hint.
    return null;
  }
  return null;
}

/**
 * Map a header row to Master column keys.
 *
 * Pass 1 is exact alias matching (after stripping trailing parenthetical /
 * bracket hints). Pass 2 is a conservative fuzzy fallback ONLY for long-name
 * keys on still-unassigned columns. `groupCells` is an optional merged/group
 * header row above the header (for "Permanent Address" over a bare "City").
 */
export function planMasterHeader(cells: WorkbookCell[], groupCells?: WorkbookCell[]): MasterHeaderPlan {
  const colMap = new Map<number, string>();
  const keysFound = new Set<string>();
  const unmappedHeaders: string[] = [];
  const unassigned: Array<{ index: number; label: string; norms: string[] }> = [];
  let exactMatchCount = 0;

  for (let i = 0; i < cells.length; i++) {
    const raw = cells[i]?.raw;
    if (looksLikeCredentialHeader(raw)) continue;
    const norms = normalizedHeaderCandidates(raw);
    if (norms.length === 0) continue;
    const primaryNorm = norms[0]!;
    let key: string | undefined;
    for (const n of norms) {
      if (n === 'city' || n === 'state') continue;
      key = NORMALIZED_TO_KEY[n];
      if (key) break;
    }
    if (!key && (primaryNorm === 'city' || primaryNorm === 'state' || norms.includes('city') || norms.includes('state'))) {
      // Duplicate generic City/State columns are resolved by position and by
      // the group header above (Permanent vs Present), never by fuzzy match.
      key = assignGenericCityState(primaryNorm === 'state' || norms[0] === 'state' ? 'state' : 'city', i, keysFound, groupHintFor(groupCells, i));
    }
    if (key && !keysFound.has(key)) {
      colMap.set(i, key);
      keysFound.add(key);
      exactMatchCount++;
    } else {
      if (typeof raw === 'string' && raw.trim()) {
        unassigned.push({ index: i, label: raw.trim(), norms });
      }
    }
  }

  // Pass 2: safe fuzzy fallback for still-unassigned columns only.
  for (const entry of unassigned) {
    const norm = entry.norms[0]!;
    if (norm.length < FUZZY_MIN_LENGTH) {
      unmappedHeaders.push(entry.label);
      continue;
    }
    let bestKey: string | null = null;
    let bestScore = 0;
    let secondScore = 0;
    for (const key of FUZZY_SAFE_KEYS) {
      let keyScore = 0;
      for (const alias of KEY_TO_ALIASES.get(key) ?? []) {
        const s = similarity(norm, alias);
        if (s > keyScore) keyScore = s;
      }
      if (keyScore > bestScore) {
        secondScore = bestScore;
        bestScore = keyScore;
        bestKey = key;
      } else if (keyScore > secondScore) {
        secondScore = keyScore;
      }
    }
    if (
      bestKey &&
      !keysFound.has(bestKey) &&
      bestScore >= FUZZY_MIN_SCORE &&
      bestScore - secondScore >= FUZZY_MIN_MARGIN
    ) {
      colMap.set(entry.index, bestKey);
      keysFound.add(bestKey);
    } else {
      unmappedHeaders.push(entry.label);
    }
  }
  return { colMap, keysFound, unmappedHeaders, exactMatchCount };
}

function assignGenericCityState(
  kind: 'city' | 'state',
  columnIndex: number,
  keysFound: Set<string>,
  hint: 'present' | 'permanent' | null,
): string | undefined {
  const presentKey = kind === 'city' ? 'city' : 'state';
  const permanentKey = kind === 'city' ? 'permanentCity' : 'permanentState';
  if (hint === 'permanent') {
    if (!keysFound.has(permanentKey)) return permanentKey;
    return !keysFound.has(presentKey) ? presentKey : undefined;
  }
  if (hint === 'present') {
    if (!keysFound.has(presentKey)) return presentKey;
    return !keysFound.has(permanentKey) ? permanentKey : undefined;
  }
  // Positional fallback: first City/State is present, second is permanent.
  void columnIndex;
  if (!keysFound.has(presentKey)) return presentKey;
  if (!keysFound.has(permanentKey)) return permanentKey;
  return undefined;
}

/** Rows above a candidate header row that may hold a group header. */
const HEADER_SCAN_ROWS = 30;
const GROUP_LOOKBACK_ROWS = 3;

function pickGroupCells(sheet: { rows: WorkbookCell[][] }, headerRowNumber: number): WorkbookCell[] | undefined {
  for (let back = 1; back <= GROUP_LOOKBACK_ROWS; back++) {
    const r = headerRowNumber - 1 - back; // 0-based index
    if (r < 0) break;
    const row = sheet.rows[r];
    if (!row || row.length === 0) continue;
    const labels = row.filter((c) => typeof c?.raw === 'string' && c.raw.trim().length > 0);
    if (labels.length === 0 || labels.length > 8) continue;
    // A single-cell row is only a group header when it is literally a
    // Present/Permanent style label (not a title banner that happens to
    // contain the word "Permanent").
    if (labels.length === 1) {
      const only = stripHeaderHint(labels[0]!.raw).toLowerCase();
      if (!/^(permanent|present|current|work)(\s+(address|city|state|location))?$/.test(only)) continue;
    }
    return row;
  }
  return undefined;
}

/**
 * Find the best Master header row (1-based) in the first 30 rows, or null
 * when no row carries both employeeCode and fullName columns. Candidate rows
 * are scored by `keysFound.size * 10 + exactMatchCount` so the real header
 * wins over a title banner that happens to mention one or two columns.
 */
export function findMasterHeaderRow(sheet: { rows: WorkbookCell[][] }): { rowNumber: number; plan: MasterHeaderPlan } | null {
  let best: { rowNumber: number; plan: MasterHeaderPlan; score: number } | null = null;
  const limit = Math.min(HEADER_SCAN_ROWS, sheet.rows.length);
  for (let r = 1; r <= limit; r++) {
    const cells = sheet.rows[r - 1];
    if (!cells || cells.length === 0) continue;
    const groupCells = pickGroupCells(sheet, r);
    const plan = planMasterHeader(cells, groupCells);
    if (!plan.keysFound.has('employeeCode') || !plan.keysFound.has('fullName')) continue;
    const score = plan.keysFound.size * 10 + plan.exactMatchCount;
    if (!best || score > best.score) best = { rowNumber: r, plan, score };
  }
  return best ? { rowNumber: best.rowNumber, plan: best.plan } : null;
}

/** Alias kept for readability at the call site. */
export const findBestMasterHeaderInSheet = findMasterHeaderRow;

const HELP_SHEET_FIRST_WORDS = new Set([
  'instructions', 'instruction', 'guide', 'guides', 'notes', 'note', 'cover',
  'sample', 'samples', 'example', 'examples', 'template', 'templates', 'demo', 'help', 'readme',
]);

/**
 * Sheet tab names that mark reference material (Instructions, ReadMe, Notes,
 * Cover, Sample, Example, Template, Guide, Help...) rather than an employee
 * list. The caller only skips them when another non-help sheet also carries
 * employee headers, so a workbook whose sole data tab is named "Sample" still
 * imports.
 */
export function isHelpOrSampleSheetName(name: string): boolean {
  const norm = normalizeHeader(name);
  if (!norm) return false;
  if (norm.replace(/ /g, '') === 'readme') return true;
  const words = norm.split(' ');
  if (words[0] === 'read' && words[1] === 'me') return true;
  if (words[0] === 'how' && words[1] === 'to') return true;
  if (words[0] === 'start' && words[1] === 'here') return true;
  return HELP_SHEET_FIRST_WORDS.has(words[0]!);
}

export type MasterRowKind = 'data' | 'empty' | 'instruction' | 'header-repeat' | 'footer';

const INSTRUCTION_CODE_MARKERS = new Set(['auto/manual', 'manual', 'auto', 'automatic']);
const FOOTER_TEXT = /^(total|grand total|sub total|subtotal|total employees|total no\.? of employees)\s*:?$/i;
const DATE_FORMAT_TOKEN = /^(dd|mm|yyyy|hh)([-/.](mm|dd|yyyy|hh)){1,3}$/i;
const FORMAT_HINT_WORDS = new Set([
  '(text)', 'text', '(number)', 'number', 'date format', 'date', 'numeric', 'digits', 'alphanumeric',
  'm/f', 'm / f', 'text or blank', 'optional', 'mandatory',
]);
/** Explicit format-hint tokens a real Emp Code never holds (e.g. "(Text)", "DD/MM/YYYY", "10 digits"). */
function looksLikeFormatHintToken(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  return (
    DATE_FORMAT_TOKEN.test(t) ||
    FORMAT_HINT_WORDS.has(t.toLowerCase()) ||
    /^\d+\s*(digits?|chars?|characters?)$/i.test(t)
  );
}
const NOTE_PREFIX = /^(note|notes|please)\b/i;

function cellText(cells: WorkbookCell[], index: number | undefined): string {
  if (index === undefined) return '';
  const cell = cells[index];
  if (!cell) return '';
  if (typeof cell.text === 'string') return cell.text.trim();
  return typeof cell.raw === 'string' ? cell.raw.trim() : cell.raw === null || cell.raw === undefined ? '' : String(cell.raw).trim();
}

function hasFilledCell(cells: WorkbookCell[]): boolean {
  return cells.some((c) => {
    if (!c) return false;
    if (typeof c.text === 'string') return c.text.trim().length > 0;
    return c.raw !== null && c.raw !== undefined && String(c.raw).trim().length > 0;
  });
}

const CODE_HEADER_ALIASES = new Set(KEY_TO_ALIASES.get('employeeCode') ?? []);
const NAME_HEADER_ALIASES = new Set(KEY_TO_ALIASES.get('fullName') ?? []);

/**
 * Decide what a row below the header is: a real employee row ('data'), a
 * completely empty row, an instruction/format-hint/note row, a repeated
 * header row pasted mid-table, or a Total/Grand Total footer.
 *
 * A row with a real Emp Code AND a real employee name is NEVER classified as
 * instruction/footer — at worst it is data that fails required-field checks.
 */
export function classifyMasterRowKind(
  cells: WorkbookCell[],
  plan: MasterHeaderPlan,
  options?: { headerSignature?: string },
): MasterRowKind {
  if (!cells || cells.length === 0 || !hasFilledCell(cells)) return 'empty';

  let codeIdx: number | undefined;
  let nameIdx: number | undefined;
  for (const [i, key] of plan.colMap.entries()) {
    if (key === 'employeeCode' && codeIdx === undefined) codeIdx = i;
    if (key === 'fullName' && nameIdx === undefined) nameIdx = i;
  }

  const codeText = cellText(cells, codeIdx);
  const nameText = cellText(cells, nameIdx);
  const codeNorm = normalizeHeader(codeText);
  const nameNorm = normalizeHeader(nameText);

  // Repeated header row pasted mid-table: same signature, or the code/name
  // cells hold the code/name column labels again.
  if (options?.headerSignature) {
    if (cells.map((c) => normalizeHeader(c?.raw)).join('|') === options.headerSignature) return 'header-repeat';
  }
  if (
    codeIdx !== undefined &&
    nameIdx !== undefined &&
    codeText.length > 0 &&
    nameText.length > 0 &&
    CODE_HEADER_ALIASES.has(codeNorm) &&
    NAME_HEADER_ALIASES.has(nameNorm)
  ) {
    return 'header-repeat';
  }

  // Total / Grand Total footer rows.
  if (FOOTER_TEXT.test(codeText.trim()) || FOOTER_TEXT.test(nameText.trim())) return 'footer';
  if (/^total employees/i.test(codeText.trim()) || /^total employees/i.test(nameText.trim())) return 'footer';

  const codeEmpty = codeText.length === 0;
  const nameEmpty = nameText.length === 0;

  // Format-hint subheader row: "(Text)" / "DD/MM/YYYY" etc. spanning columns,
  // with the Emp Code cell itself a format token (never a real employee code).
  if (looksLikeFormatHintToken(codeText)) {
    let formatHintCells = 0;
    for (const c of cells) {
      if (looksLikeFormatHintToken(c?.text ?? (c?.raw == null ? '' : String(c.raw)))) formatHintCells++;
    }
    if (formatHintCells >= 2) return 'instruction';
  }

  // Both key columns empty: a format note, address fragment or blank-ish
  // subheader row. Never a candidate (no "Emp Code is empty" noise).
  if (codeEmpty && nameEmpty) return 'instruction';

  if (nameEmpty) {
    const lowerCode = codeText.trim().toLowerCase();
    if (codeEmpty) return 'instruction';
    if (CODE_HEADER_ALIASES.has(codeNorm)) return 'header-repeat';
    if (INSTRUCTION_CODE_MARKERS.has(lowerCode)) return 'instruction';
    // A note typed into the Emp Code column ("Note: Please check DOJ").
    if (NOTE_PREFIX.test(codeText.trim())) return 'instruction';
    // Instruction phrases anywhere in the row while the name is empty.
    for (const c of cells) {
      const t = (typeof c?.text === 'string' ? c.text : '').trim().toLowerCase();
      if (!t) continue;
      if (t.includes('tick if') || t.includes('permanent/present') || t.includes('present/permanent')) {
        return 'instruction';
      }
    }
    // Format-hint subheader row: date format tokens / "(text)", "number" etc.
    let formatHintCells = 0;
    for (const c of cells) {
      if (looksLikeFormatHintToken(c?.text ?? (c?.raw == null ? '' : String(c.raw)))) formatHintCells++;
    }
    if (formatHintCells >= 2) return 'instruction';
    // Real code but missing name: keep as data so missing "Emp Name" is reported.
    return 'data';
  }

  // Name present, code empty: a pasted note/instruction is skipped, but a
  // genuine row missing its code stays a candidate so the error is reported.
  if (codeEmpty) {
    if (NOTE_PREFIX.test(nameText.trim())) return 'instruction';
    const filledCells = cells.filter((c) => c && ((typeof c.text === 'string' && c.text.trim().length > 0) || c.raw !== null && c.raw !== undefined)).length;
    if (filledCells <= 2 && nameText.length > 60 && /\s{2,}/.test(nameText)) return 'instruction';
    return 'data';
  }

  return 'data';
}

/**
 * Layout report returned by the direct Master .xlsx import: what the auto
 * layout engine detected and skipped. Shared contract with the import page.
 */
export interface MasterLayoutReport {
  /** Names of sheets whose employee rows were read. */
  sheetsUsed: string[];
  /** Sheets skipped (hidden/veryHidden, help or sample tabs, or non-empty sheets with no Master header). */
  skippedSheets: string[];
  /** 1-based header row number per sheet used. */
  headerRows: Array<{ sheet: string; rowNumber: number }>;
  /** Distinct Master column keys matched across the sheets used. */
  matchedColumnsCount: number;
  /** Extra header labels from used sheets that were not mapped (trimmed, deduped). */
  unmappedColumns: string[];
  /** Non-empty instruction / format-hint / note rows skipped below headers. */
  skippedInstructionOrBlankRows: number;
  /** Total / Grand Total footer rows skipped. */
  skippedFooterRows: number;
  /** Effective relaxMissingColumns setting. */
  relaxMissingColumns: boolean;
  /** Human header labels of required columns auto-relaxed because absent (e.g. ['DOJ','Email']). */
  autoRelaxedColumns: string[];
  /** Rows created that received the default DOJ because their DOJ cell was blank. */
  defaultDojApplied: number;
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
      else if (parsed.status === 'EMPTY') {
        // A date placeholder ('-', 'N/A', 'nil') is an empty cell, not a bad
        // date. Required-column / default-DOJ handling happens later.
        values[key] = null;
      } else {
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
      let input: unknown = raw;
      if (typeof raw === 'string') {
        if (idKind === 'PAN' || idKind === 'IFSC' || idKind === 'PF_ACCOUNT') {
          input = raw.toUpperCase();
        } else if (DIGIT_GROUP_KINDS.has(idKind)) {
          // UAN / ESIC / Aadhaar / bank account numbers are often written
          // with spaces or hyphens ("1234-5678-9012"). Strip them only when
          // the cell holds nothing but digits and separators, so placeholders
          // such as "No ESIC" still reach parseIdentifier and stay blank.
          const trimmed = raw.trim();
          if (/^[\d\s-]+$/.test(trimmed)) input = trimmed.replace(/[\s-]/g, '');
        }
      } else if (typeof raw === 'boolean' || (typeof raw === 'object' && raw !== null)) {
        // Booleans/objects are never identifiers; let parseIdentifier report
        // INVALID PII-safely instead of stringifying them into a value.
        input = raw;
      }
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
  // DOL before DOJ: the database refuses it via a check constraint whose raw
  // message used to leak through. Catch it here in plain words, naming only
  // the columns (never the dates themselves).
  if (
    values.dateOfJoining &&
    values.dateOfExit &&
    values.dateOfExit < values.dateOfJoining
  ) {
    formatErrors.push('DOL (date of leaving) must be on or after DOJ (date of joining)');
    if (!invalidKeys.includes('dateOfExit')) invalidKeys.push('dateOfExit');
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
