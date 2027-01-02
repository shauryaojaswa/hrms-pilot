/**
 * The identifiers on an employee sheet.
 *
 * Aadhaar, PAN, UAN, ESIC, a phone number, an IFSC, a bank account, a PF
 * account: every one of them is a NUMBER OF LETTERS AND DIGITS that must be
 * carried into the payroll exactly as the file states it.
 *
 * Two rules hold here:
 *
 *   • an identifier is TEXT. Excel turns a 12-digit Aadhaar into a number
 *     the moment nobody formats the column, and a number loses the leading
 *     zero ('012345678901' becomes '12345678901'), is printed in
 *     scientific notation, or is rounded. So a number is read back as the
 *     exact integer it holds - and an identifier that lost its leading zero
 *     is REPORTED, never quietly padded back: a padded Aadhaar is a
 *     different Aadhaar, and a wrong Aadhaar is a person who does not exist.
 *
 *   • the raw text of a cell NEVER travels in the result. These are
 *     personal numbers, and an error that quotes the cell puts them into a
 *     log file, an email and a ticket. The result carries a fixed machine
 *     code and nothing else.
 */

export type IdentifierKind =
  | 'AADHAAR'
  | 'PAN'
  | 'UAN'
  | 'ESIC'
  | 'MOBILE'
  | 'IFSC'
  | 'BANK_ACCOUNT'
  | 'PF_ACCOUNT';

export type ParsedIdentifierStatus = 'OK' | 'EMPTY' | 'PLACEHOLDER' | 'INVALID';

export interface ParsedIdentifier {
  /** The identifier, exactly as it must be carried into the payroll. */
  value: string | null;
  status: ParsedIdentifierStatus;
  /** A fixed machine code. Never the cell's own text. */
  code: string | null;
}

const IDENTIFIER_PLACEHOLDER = 'IDENTIFIER_PLACEHOLDER';
const IDENTIFIER_NOT_TEXT = 'IDENTIFIER_NOT_TEXT';
const AADHAAR_LENGTH = 'AADHAAR_LENGTH';
const AADHAAR_FORMAT = 'AADHAAR_FORMAT';
const PAN_FORMAT = 'PAN_FORMAT';
const UAN_FORMAT = 'UAN_FORMAT';
const ESIC_FORMAT = 'ESIC_FORMAT';
const MOBILE_FORMAT = 'MOBILE_FORMAT';
const IFSC_FORMAT = 'IFSC_FORMAT';
const BANK_ACCOUNT_FORMAT = 'BANK_ACCOUNT_FORMAT';
const PF_ACCOUNT_FORMAT = 'PF_ACCOUNT_FORMAT';

/**
 * The text a cell holds when it holds no identifier at all: a spreadsheet
 * error, a dash, "not applicable", or a run of zeros. "No ESIC" means the
 * employee is not covered by ESIC - which is not an error, and is certainly
 * not an ESIC number of zeros.
 */
const PLACEHOLDER_TEXT = new Set([
  '#n/a',
  '#value!',
  '#ref!',
  '-',
  '--',
  'na',
  'n/a',
  'nil',
  'null',
  'none',
  'not applicable',
  'no esic',
  'out of esic',
  '0',
  '00',
  '0000000000',
]);

/** The kinds that are digits only. */
const DIGIT_ONLY: ReadonlySet<IdentifierKind> = new Set<IdentifierKind>([
  'AADHAAR',
  'UAN',
  'ESIC',
  'MOBILE',
  'BANK_ACCOUNT',
]);

/**
 * Read an identifier out of a spreadsheet cell.
 *
 * The result never quotes the cell: a code says what is wrong, and the
 * operator reads the cell in the file they still have.
 */
export function parseIdentifier(kind: IdentifierKind, cell: unknown): ParsedIdentifier {
  if (cell === null || cell === undefined) return { value: null, status: 'EMPTY', code: null };

  if (typeof cell === 'string') {
    const trimmed = cell.trim();
    if (trimmed === '') return { value: null, status: 'EMPTY', code: null };
    if (PLACEHOLDER_TEXT.has(trimmed.toLowerCase())) {
      return { value: null, status: 'PLACEHOLDER', code: IDENTIFIER_PLACEHOLDER };
    }
    return validateIdentifier(kind, trimmed);
  }

  if (typeof cell === 'number') {
    if (!Number.isFinite(cell)) return { value: null, status: 'EMPTY', code: null };
    if (!Number.isInteger(cell)) {
      // A number with a fractional part is not an identifier: the digits
      // were damaged somewhere between the file and here.
      if (DIGIT_ONLY.has(kind)) {
        return { value: null, status: 'INVALID', code: IDENTIFIER_NOT_TEXT };
      }
      return validateIdentifier(kind, String(cell));
    }
    // BigInt keeps the exact integer, and never prints it in scientific
    // notation: '101477303893', not '1.01477303893e11'.
    let digits: string;
    try {
      digits = BigInt(cell).toString();
    } catch {
      digits = String(cell);
    }
    if (PLACEHOLDER_TEXT.has(digits.toLowerCase())) {
      return { value: null, status: 'PLACEHOLDER', code: IDENTIFIER_PLACEHOLDER };
    }
    return validateIdentifier(kind, digits);
  }

  // A boolean, an object, anything else: not an identifier.
  return { value: null, status: 'INVALID', code: IDENTIFIER_NOT_TEXT };
}

/** The rule of the identifier kind. */
function validateIdentifier(kind: IdentifierKind, text: string): ParsedIdentifier {
  switch (kind) {
    case 'AADHAAR':
      return parseAadhaar(text);
    case 'PAN':
      return parsePan(text);
    case 'UAN':
      return parseDigits(text, 12, UAN_FORMAT);
    case 'ESIC':
      return parseDigits(text, 10, ESIC_FORMAT);
    case 'MOBILE':
      return parseMobile(text);
    case 'IFSC':
      return parseIfsc(text);
    case 'BANK_ACCOUNT':
      return parseBankAccount(text);
    case 'PF_ACCOUNT':
      return parsePfAccount(text);
  }
}

/**
 * An Aadhaar is twelve digits.
 *
 * Eleven digits is an Aadhaar whose leading zero Excel ate. It is REPORTED
 * and never padded back: the number that was in the file is the number that
 * goes into the payroll, and the operator fixes the file.
 */
function parseAadhaar(text: string): ParsedIdentifier {
  const digits = text.replace(/[\s-]/g, '');
  if (/^\d{12}$/.test(digits)) return { value: digits, status: 'OK', code: null };
  if (/^\d{11}$/.test(digits)) return { value: null, status: 'INVALID', code: AADHAAR_LENGTH };
  return { value: null, status: 'INVALID', code: AADHAAR_FORMAT };
}

/** A PAN is five letters, four digits and one letter. */
function parsePan(text: string): ParsedIdentifier {
  const pan = text.replace(/\s/g, '').toUpperCase();
  if (/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(pan)) return { value: pan, status: 'OK', code: null };
  return { value: null, status: 'INVALID', code: PAN_FORMAT };
}

/** A number of exactly this many digits, and nothing else. */
function parseDigits(text: string, length: number, code: string): ParsedIdentifier {
  const digits = text.replace(/\s/g, '');
  if (new RegExp(`^\\d{${length}}$`).test(digits)) {
    return { value: digits, status: 'OK', code: null };
  }
  return { value: null, status: 'INVALID', code };
}

/**
 * A phone number is ten digits that start with 6, 7, 8 or 9.
 *
 * The '+91', a bare '91' country prefix and the leading '0' an Indian number
 * is written with are dropped: what is carried into the payroll is the ten
 * digits. A bare '91' is only a prefix when ten digits that start with 6-9
 * follow it, so a ten-digit number that merely begins with 91 is untouched.
 */
function parseMobile(text: string): ParsedIdentifier {
  let digits = text.replace(/[\s-]/g, '');
  if (digits.startsWith('+91')) {
    digits = digits.slice(3);
  } else if (/^91[6-9]\d{9}$/.test(digits)) {
    digits = digits.slice(2);
  } else if (digits.startsWith('0')) {
    digits = digits.slice(1);
  }
  if (/^[6-9]\d{9}$/.test(digits)) return { value: digits, status: 'OK', code: null };
  return { value: null, status: 'INVALID', code: MOBILE_FORMAT };
}

/**
 * An IFSC is four letters, a zero, and six letters or digits.
 *
 * The SHAPE only: whether the code belongs to a real bank is the RBI
 * directory's business, and that lookup lives in the API, not here.
 */
function parseIfsc(text: string): ParsedIdentifier {
  const ifsc = text.replace(/\s/g, '').toUpperCase();
  if (/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) return { value: ifsc, status: 'OK', code: null };
  return { value: null, status: 'INVALID', code: IFSC_FORMAT };
}

/** A bank account number is 6 to 25 digits. */
function parseBankAccount(text: string): ParsedIdentifier {
  const account = text.replace(/[\s-]/g, '');
  if (/^\d{6,25}$/.test(account)) return { value: account, status: 'OK', code: null };
  return { value: null, status: 'INVALID', code: BANK_ACCOUNT_FORMAT };
}

/**
 * A PF account number is 5 to 30 letters or digits.
 *
 * Spaces and the '/' separators EPFO uses in its member formats
 * (e.g. KN/BNG/12345/000/1234) are dropped before the shape check.
 */
function parsePfAccount(text: string): ParsedIdentifier {
  const account = text.replace(/[\s/]/g, '').toUpperCase();
  if (/^[A-Z0-9]{5,30}$/.test(account)) return { value: account, status: 'OK', code: null };
  return { value: null, status: 'INVALID', code: PF_ACCOUNT_FORMAT };
}
