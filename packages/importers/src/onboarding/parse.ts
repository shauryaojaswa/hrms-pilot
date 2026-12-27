/**
 * A workbook of employee sheets, read into canonical rows.
 *
 * This is the parser the owner's own files go through: the onboarding
 * template, the eligibility registers, the apprentice sheets. It is
 * deterministic - the same file always produces the same rows and the same
 * issues - and it is DUMB on purpose. It reads what is written, it never
 * guesses, and it never silently repairs a value:
 *
 *   • a date that can be read two ways is reported as ambiguous, and the
 *     reading the caller asked for is used;
 *   • an identifier that is not valid is an ERROR and the value stays
 *     empty - an eleven digit Aadhaar is never padded into twelve;
 *   • a placeholder in an identifier column ("No ESIC", "Out of ESIC", "0")
 *     is a WARNING and the value stays empty;
 *   • a column that is not mapped but holds data is reported, and nothing in
 *     it is read;
 *   • a column whose name looks like a secret is never mapped, whatever else
 *     it says;
 *   • two rows that share a UAN, a PF account or an ESIC number and carry
 *     different names are BOTH reported and BOTH kept - never merged.
 *
 * No message ever quotes a cell. A message names the sheet, the row and the
 * column, and the operator opens the file they already have.
 */
import { parseSpreadsheetDate } from '../dates.js';
import type { DateOrder } from '../dates.js';
import { parseIdentifier } from '../identifiers.js';
import type { IdentifierKind } from '../identifiers.js';
import { parseMoneyCell } from '../money.js';
import { headerFingerprint, isRepeatedHeaderRow, looksLikeCredentialHeader, normalizeHeader } from '../workbook.js';
import type { WorkbookCell, WorkbookSheet } from '../workbook.js';
import { classifySheet } from './detect.js';
import { canonicalFieldFor } from './headers.js';
import type { CanonicalField } from './headers.js';
import type { OnboardingIssue, ParsedEmployeeRow, ParsedSheet, ParsedWorkbook } from './types.js';

export interface ParseOptions {
  /** Which reading wins when a date can be read two ways. */
  dateOrder?: 'DAY_FIRST' | 'MONTH_FIRST';
}

/**
 * The words a person who filled a template writes into a cell to explain
 * the cell to the next person. A row made only of these is not a row of
 * employees.
 */
const INSTRUCTION_TEXTS: ReadonlySet<string> = new Set([
  'auto manual',
  'permanent present',
  'tick if both are same',
  'value',
  'y n',
  'state wise',
  'statewise applicability wise',
  'state wise applicability wise',
  'create componant',
]);

/** How a field is called in a sentence. Never a value. */
const FIELD_LABELS: Readonly<Record<CanonicalField, string>> = {
  employeeCode: 'employee code',
  fullName: 'name',
  fatherName: "father's name",
  dateOfBirth: 'date of birth',
  dateOfJoining: 'date of joining',
  dateOfExit: 'date of exit',
  gender: 'gender',
  mobile: 'mobile number',
  email: 'email address',
  pan: 'PAN',
  uan: 'UAN',
  esicNumber: 'ESIC number',
  aadhaar: 'aadhaar number',
  pfAccountNumber: 'PF account number',
  bankAccountNumber: 'bank account number',
  ifsc: 'IFSC code',
  bankName: 'bank name',
  address: 'address',
  city: 'city',
  state: 'state',
  entityRaw: 'entity',
  otherDocuments: 'other documents',
  contractNumber: 'contract number',
  studentId: 'student id',
  stipend: 'stipend',
  qualification: 'qualification',
  designation: 'designation',
};

/** The fields that are identifiers, and the kind of identifier each is. */
const IDENTIFIER_KINDS: Readonly<Partial<Record<CanonicalField, IdentifierKind>>> = {
  pan: 'PAN',
  uan: 'UAN',
  esicNumber: 'ESIC',
  mobile: 'MOBILE',
  aadhaar: 'AADHAAR',
  pfAccountNumber: 'PF_ACCOUNT',
  bankAccountNumber: 'BANK_ACCOUNT',
  ifsc: 'IFSC',
};

/** One column of the header, and what became of it. */
interface PlannedColumn {
  /** 1-based. */
  index: number;
  /** The heading as written, or '' when the cell held no text. */
  header: string;
  normalized: string;
  field: CanonicalField | null;
  hasData: boolean;
  credential: boolean;
  duplicate: boolean;
}

/** The header of a sheet, and the columns it means. */
interface SheetPlan {
  headerRow: number;
  headerRaw: unknown[];
  fingerprint: string;
  columns: PlannedColumn[];
  byField: Map<CanonicalField, PlannedColumn>;
  issues: OnboardingIssue[];
}

/**
 * Read one sheet into canonical rows and issues.
 *
 * A sheet that is not an employee sheet - an attendance matrix, or a sheet
 * nothing is understood of - comes back with its kind, no rows, and one
 * issue saying why it was left alone.
 */
export function parseEmployeeSheet(sheet: WorkbookSheet, options?: ParseOptions): ParsedSheet {
  const classification = classifySheet(sheet);

  if (classification.kind === 'ATTENDANCE') {
    return {
      name: sheet.name,
      kind: 'ATTENDANCE',
      headerRow: classification.headerRow,
      headerFingerprint:
        classification.headerRow === null ? null : fingerprintOfRow(sheet, classification.headerRow),
      columns: [],
      rows: [],
      issues: [
        {
          severity: 'warning',
          code: 'SHEET_SKIPPED_ATTENDANCE',
          sheet: sheet.name,
          row: null,
          column: null,
          field: null,
          message: `Sheet "${sheet.name}" has the shape of an attendance sheet, so it was not read as a list of employees.`,
        },
      ],
    };
  }

  if (classification.headerRow === null) {
    return {
      name: sheet.name,
      kind: 'OTHER',
      headerRow: null,
      headerFingerprint: null,
      columns: [],
      rows: [],
      issues: [
        {
          severity: 'warning',
          code: 'SHEET_NOT_RECOGNISED',
          sheet: sheet.name,
          row: null,
          column: null,
          field: null,
          message: `Sheet "${sheet.name}" has no header row in its first five rows, so no row of it was read.`,
        },
      ],
    };
  }

  const order: DateOrder = options?.dateOrder === 'MONTH_FIRST' ? 'MONTH_FIRST' : 'DAY_FIRST';
  const headerRow = classification.headerRow;
  const issues: OnboardingIssue[] = [];

  // A title above the header is not a row of employees.
  for (let rowNumber = 1; rowNumber < headerRow; rowNumber += 1) {
    issues.push({
      severity: 'warning',
      code: 'TITLE_ROW_SKIPPED',
      sheet: sheet.name,
      row: rowNumber,
      column: null,
      field: null,
      message: `Sheet "${sheet.name}", row ${rowNumber}: the row sits above the header, so it was skipped as a title row.`,
    });
  }

  const plan = planColumns(sheet, headerRow);
  issues.push(...plan.issues);

  const rows: ParsedEmployeeRow[] = [];
  for (let rowNumber = headerRow + 1; rowNumber <= sheet.rows.length; rowNumber += 1) {
    const cells = sheet.rows[rowNumber - 1];
    if (!cells) continue;

    const texts = cells.map((cell) => cell.text);
    if (texts.every((text) => text === '')) continue;

    if (isRepeatedHeaderRow(cells.map((cell) => cell.raw), plan.headerRaw)) {
      issues.push({
        severity: 'warning',
        code: 'REPEATED_HEADER_ROW',
        sheet: sheet.name,
        row: rowNumber,
        column: null,
        field: null,
        message: `Sheet "${sheet.name}", row ${rowNumber}: the row repeats the header, so it was skipped.`,
      });
      continue;
    }

    if (isInstructionRow(texts)) {
      issues.push({
        severity: 'warning',
        code: 'ROW_SKIPPED_INSTRUCTION',
        sheet: sheet.name,
        row: rowNumber,
        column: null,
        field: null,
        message: `Sheet "${sheet.name}", row ${rowNumber}: the row holds instructions for the person filling the file, so it was skipped.`,
      });
      continue;
    }

    const nameColumn = plan.byField.get('fullName');
    const codeColumn = plan.byField.get('employeeCode');
    const nameText = nameColumn ? cellText(cells, nameColumn.index) : '';
    const codeText = codeColumn ? cellText(cells, codeColumn.index) : '';

    if (nameText === '' && codeText === '') {
      issues.push({
        severity: 'warning',
        code: 'ROW_WITHOUT_NAME',
        sheet: sheet.name,
        row: rowNumber,
        column: null,
        field: null,
        message: `Sheet "${sheet.name}", row ${rowNumber}: the row holds neither a name nor an employee code, so it was skipped.`,
      });
      continue;
    }

    rows.push(parseDataRow(sheet, rowNumber, cells, plan, classification.kind, order));
  }

  return {
    name: sheet.name,
    kind: classification.kind,
    headerRow,
    headerFingerprint: plan.fingerprint,
    columns: plan.columns.map((column) => ({
      index: column.index,
      header: column.header,
      field: column.field,
    })),
    rows,
    issues,
  };
}

/**
 * Read every sheet of a workbook.
 *
 * The sheets that are not employee sheets come back too, with their kind
 * and the reason they were left alone, so the caller can tell the operator
 * what was in the file.
 */
export function parseOnboardingWorkbook(sheets: WorkbookSheet[], options?: ParseOptions): ParsedWorkbook {
  const parsedSheets = sheets.map((sheet) => parseEmployeeSheet(sheet, options));

  const issues: OnboardingIssue[] = [];
  for (const sheet of parsedSheets) issues.push(...sheet.issues);

  const duplicates = findDuplicateIdentifiers(parsedSheets);
  for (const issue of duplicates) {
    for (const sheet of parsedSheets) {
      for (const row of sheet.rows) {
        if (row.sheet === issue.sheet && row.row === issue.row) row.issues.push(issue);
      }
    }
    issues.push(issue);
  }

  return { sheets: parsedSheets, issues };
}

/**
 * Work out what the columns of the header mean.
 *
 * Three things happen here:
 *
 *   • the first column that names a field claims that field. A second
 *     column with the same name - the helper block the register carries
 *     after the Entity column - repeats data that was already read, and is
 *     reported as a helper column;
 *   • a column whose heading is not text at all - a date written where a
 *     heading belongs - is mapped by its POSITION when that position is
 *     certain, and the repair is reported;
 *   • a column that means nothing is left unmapped, and is reported when it
 *     holds data.
 */
function planColumns(sheet: WorkbookSheet, headerRow: number): SheetPlan {
  const headerCells = sheet.rows[headerRow - 1] ?? [];
  const headerRaw = headerCells.map((cell) => cell.raw);
  const width = meaningfulWidth(headerCells);

  const columns: PlannedColumn[] = [];
  for (let index = 0; index < width; index += 1) {
    const cell = headerCells[index];
    const raw = cell ? cell.raw : undefined;
    const credential = looksLikeCredentialHeader(raw);
    columns.push({
      index: index + 1,
      header: typeof raw === 'string' ? raw.trim() : '',
      normalized: normalizeHeader(raw),
      field: credential ? null : canonicalFieldFor(raw),
      hasData: columnHasData(sheet, headerRow, index),
      credential,
      duplicate: false,
    });
  }

  const issues: OnboardingIssue[] = [];

  // The first column that names a field claims it.
  const claimedBy = new Map<CanonicalField, number>();
  for (const column of columns) {
    if (!column.field) continue;
    if (claimedBy.has(column.field)) {
      column.duplicate = true;
      column.field = null;
      continue;
    }
    claimedBy.set(column.field, column.index);
  }

  // A heading that is not text where the name column belongs: the column is
  // mapped by its position and the repair is reported.
  if (!claimedBy.has('fullName') && claimedBy.size >= 3) {
    const candidate = nameColumnByPosition(columns, headerCells, claimedBy);
    if (candidate !== null) {
      columns[candidate - 1]!.field = 'fullName';
      claimedBy.set('fullName', candidate);
      issues.push({
        severity: 'warning',
        code: 'HEADER_REPAIRED',
        sheet: sheet.name,
        row: headerRow,
        column: candidate,
        field: 'fullName',
        message: `Sheet "${sheet.name}", row ${headerRow}, column ${candidate}: the heading of the name column is not text, so the column was mapped by its position; the mapping should be checked.`,
      });
    }
  }

  // Everything after the last column that means something is a helper.
  const lastCanonical = claimedBy.size === 0 ? 0 : Math.max(...claimedBy.values());

  for (const column of columns) {
    if (column.credential) {
      column.field = null;
      issues.push({
        severity: 'warning',
        code: 'CREDENTIAL_COLUMN_IGNORED',
        sheet: sheet.name,
        row: null,
        column: column.index,
        field: null,
        message: `${columnWhere(sheet.name, column)}: the column looks like it carries a secret, so it was never mapped and nothing in it was read or stored.`,
      });
      continue;
    }

    if (column.duplicate) {
      column.field = null;
      issues.push({
        severity: 'warning',
        code: 'HELPER_COLUMN_IGNORED',
        sheet: sheet.name,
        row: null,
        column: column.index,
        field: null,
        message: `${columnWhere(sheet.name, column)}: the column repeats a column that was already read, so it was ignored and nothing in it was read.`,
      });
      continue;
    }

    if (column.index > lastCanonical) {
      column.field = null;
      if (column.hasData) {
        issues.push({
          severity: 'warning',
          code: 'HELPER_COLUMN_IGNORED',
          sheet: sheet.name,
          row: null,
          column: column.index,
          field: null,
          message: `${columnWhere(sheet.name, column)}: the column sits after the last column that means something, so it was ignored and nothing in it was read.`,
        });
      }
      continue;
    }

    if (!column.field && column.hasData) {
      issues.push({
        severity: 'warning',
        code: 'UNMAPPED_COLUMN_WITH_DATA',
        sheet: sheet.name,
        row: null,
        column: column.index,
        field: null,
        message: `${columnWhere(sheet.name, column)}: the column is not mapped to anything but it holds data, so the data was not read.`,
      });
    }
  }

  const byField = new Map<CanonicalField, PlannedColumn>();
  for (const column of columns) {
    if (column.field) byField.set(column.field, column);
  }

  return {
    headerRow,
    headerRaw,
    fingerprint: headerFingerprint(headerRaw),
    columns,
    byField,
    issues,
  };
}

/**
 * Where the name column belongs, when the heading that should have named it
 * is not text.
 *
 * The register's layout is known: the name follows the PF account column
 * and precedes the father's name. The column before the father's name is
 * therefore the name column - and, failing that, the column two places
 * before the date of birth.
 */
function nameColumnByPosition(
  columns: PlannedColumn[],
  headerCells: WorkbookCell[],
  claimedBy: Map<CanonicalField, number>,
): number | null {
  const candidates: number[] = [];

  const father = claimedBy.get('fatherName');
  if (father !== undefined) candidates.push(father - 1);

  const birth = claimedBy.get('dateOfBirth');
  if (birth !== undefined) candidates.push(birth - 2);

  for (const candidate of candidates) {
    if (candidate < 1) continue;
    const column = columns[candidate - 1];
    if (!column) continue;
    if (column.field) continue;
    if (column.credential) continue;
    // Only a heading that was corrupted into something else is repaired. An
    // empty heading is not evidence of anything.
    if (!isCorruptedHeading(headerCells, candidate)) continue;
    return candidate;
  }

  return null;
}

/**
 * Is the heading of this column something that is not text?
 *
 * A date, a number, a boolean or an error in the place of a heading is a
 * heading somebody broke; it is worth repairing by position.
 */
function isCorruptedHeading(headerCells: WorkbookCell[], columnIndex: number): boolean {
  const cell = headerCells[columnIndex - 1];
  if (!cell) return false;
  return (
    cell.kind === 'DATE' ||
    cell.kind === 'NUMBER' ||
    cell.kind === 'BOOLEAN' ||
    cell.kind === 'ERROR_TEXT'
  );
}

/**
 * Read one row of employees.
 */
function parseDataRow(
  sheet: WorkbookSheet,
  rowNumber: number,
  cells: WorkbookCell[],
  plan: SheetPlan,
  kind: ParsedSheet['kind'],
  order: DateOrder,
): ParsedEmployeeRow {
  const issues: OnboardingIssue[] = [];

  const sourceColumns: Record<string, number> = {};
  for (const column of plan.columns) {
    if (column.field) sourceColumns[column.field] = column.index;
  }

  const text = (field: CanonicalField): string => {
    const column = plan.byField.get(field);
    return column ? cellText(cells, column.index) : '';
  };

  const raw = (field: CanonicalField): unknown => {
    const column = plan.byField.get(field);
    return column ? cellRaw(cells, column.index) : undefined;
  };

  // The plain text fields.
  const fullName = emptyToNull(text('fullName'));
  const fatherName = emptyToNull(text('fatherName'));
  const city = emptyToNull(text('city'));
  const state = emptyToNull(text('state'));
  const entityRaw = emptyToNull(text('entityRaw'));
  const otherDocuments = emptyToNull(text('otherDocuments'));
  const bankName = emptyToNull(text('bankName'));
  const qualification = emptyToNull(text('qualification'));
  const designation = emptyToNull(text('designation'));
  const studentId = emptyToNull(text('studentId'));
  const contractNumber = emptyToNull(text('contractNumber'));
  const email = emptyToNull(text('email'));

  if (email !== null && !looksLikeEmail(email)) {
    const column = plan.byField.get('email');
    issues.push({
      severity: 'warning',
      code: 'EMAIL_INVALID',
      sheet: sheet.name,
      row: rowNumber,
      column: column ? column.index : null,
      field: 'email',
      message: `Sheet "${sheet.name}", row ${rowNumber}${column ? `, column ${column.index}` : ''}: the email address does not look like an email address.`,
    });
  }

  // The employee code. On an apprentice sheet the first column is a running
  // number, not a code, and is never read as one.
  let employeeCode = emptyToNull(text('employeeCode'));
  const codeColumn = plan.byField.get('employeeCode');
  if (kind === 'APPRENTICE' && codeColumn && isRunningNumber(cells, codeColumn.index)) {
    employeeCode = null;
    issues.push({
      severity: 'warning',
      code: 'CODE_MISSING_APPRENTICE',
      sheet: sheet.name,
      row: rowNumber,
      column: codeColumn.index,
      field: 'employeeCode',
      message: `Sheet "${sheet.name}", row ${rowNumber}, column ${codeColumn.index}: the column holds a running number rather than an employee code, so no employee code was read.`,
    });
  }

  // The dates.
  const dateOfBirth = readDateField(sheet, rowNumber, plan, 'dateOfBirth', raw('dateOfBirth'), order, issues);
  const dateOfJoining = readDateField(sheet, rowNumber, plan, 'dateOfJoining', raw('dateOfJoining'), order, issues);
  const dateOfExit = readDateField(sheet, rowNumber, plan, 'dateOfExit', raw('dateOfExit'), order, issues);

  // The gender.
  const gender = readGenderField(sheet, rowNumber, plan, raw('gender'), issues);

  // The identifiers.
  const pan = readIdentifierField(sheet, rowNumber, plan, 'pan', raw('pan'), issues);
  const uan = readIdentifierField(sheet, rowNumber, plan, 'uan', raw('uan'), issues);
  const esicNumber = readIdentifierField(sheet, rowNumber, plan, 'esicNumber', raw('esicNumber'), issues);
  const aadhaar = readIdentifierField(sheet, rowNumber, plan, 'aadhaar', raw('aadhaar'), issues);
  const mobile = readIdentifierField(sheet, rowNumber, plan, 'mobile', raw('mobile'), issues);
  const pfAccountNumber = readIdentifierField(sheet, rowNumber, plan, 'pfAccountNumber', raw('pfAccountNumber'), issues);
  const bankAccountNumber = readIdentifierField(sheet, rowNumber, plan, 'bankAccountNumber', raw('bankAccountNumber'), issues);
  const ifsc = readIdentifierField(sheet, rowNumber, plan, 'ifsc', raw('ifsc'), issues);
  // Explicitly flag bank-account/IFSC transposition without ever correcting it
  // silently: operator gets one actionable reason instead of two format codes.
  const rawBankCell = String(raw('bankAccountNumber') ?? '').trim();
  const rawIfscCell = String(raw('ifsc') ?? '').trim();
  if (
    bankAccountNumber === null &&
    ifsc === null &&
    rawBankCell !== '' &&
    rawIfscCell !== '' &&
    /^[A-Za-z]{4}0[A-Za-z0-9]{6}$/.test(rawBankCell.replace(/\s/g, '')) &&
    /^\d{6,25}$/.test(rawIfscCell.replace(/[\s-]/g, ''))
  ) {
    issues.push({
      severity: 'error',
      code: 'BANK_ACCOUNT_IFSC_SWAPPED',
      sheet: sheet.name,
      row: rowNumber,
      column: plan.byField.get('bankAccountNumber')?.index ?? null,
      field: 'bankAccountNumber',
      message: `Sheet "${sheet.name}", row ${rowNumber}: Bank account number and IFSC code appear to be swapped in the file — swap the two cells back and re-upload (neither value was corrected automatically).`,
    });
  }

  // The stipend.
  const stipendPaise = readMoneyField(sheet, rowNumber, plan, raw('stipend'), issues);

  // The address, as the lines the file had.
  const addressLines = text('address')
    .split(/\r\n|\r|\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');

  // The apprentice shape.
  const employmentTypeHint = employmentHint(sheet.name, kind);

  // The dates that disagree with each other.
  if (dateOfBirth !== null && dateOfJoining !== null) {
    if (dateOfBirth > dateOfJoining) {
      issues.push({
        severity: 'warning',
        code: 'DOB_AFTER_DOJ',
        sheet: sheet.name,
        row: rowNumber,
        column: null,
        field: 'dateOfBirth',
        message: `Sheet "${sheet.name}", row ${rowNumber}: the date of birth is after the date of joining, so one of the two dates is wrong.`,
      });
    } else if (isUnder18(dateOfBirth, dateOfJoining)) {
      issues.push({
        severity: 'warning',
        code: 'AGE_UNDER_18',
        sheet: sheet.name,
        row: rowNumber,
        column: null,
        field: 'dateOfBirth',
        message: `Sheet "${sheet.name}", row ${rowNumber}: the employee would be under 18 on the date of joining.`,
      });
    }
  }

  if (dateOfExit !== null && dateOfJoining !== null && dateOfExit < dateOfJoining) {
    issues.push({
      severity: 'warning',
      code: 'EXIT_BEFORE_JOIN',
      sheet: sheet.name,
      row: rowNumber,
      column: null,
      field: 'dateOfExit',
      message: `Sheet "${sheet.name}", row ${rowNumber}: the date of exit is before the date of joining.`,
    });
  }

  return {
    sheet: sheet.name,
    row: rowNumber,
    sourceColumns,
    employeeCode,
    fullName,
    fatherName,
    dateOfBirth,
    gender,
    dateOfJoining,
    dateOfExit,
    mobile,
    email,
    pan,
    uan,
    esicNumber,
    aadhaar,
    pfAccountNumber,
    bankAccountNumber,
    ifsc,
    bankName,
    addressLines,
    city,
    state,
    entityRaw,
    otherDocuments,
    employmentTypeHint,
    contractNumber,
    studentId,
    stipendPaise,
    qualification,
    designation,
    issues,
  };
}

/**
 * The two identifiers or three that appear on more than one row.
 *
 * Two rows that share a UAN, a PF account number or an ESIC number and
 * carry different names are a question for a person, not something to
 * merge. Every row of such a group is reported, and every row is kept.
 */
function findDuplicateIdentifiers(sheets: ParsedSheet[]): OnboardingIssue[] {
  const groups = new Map<string, { field: CanonicalField; code: string; rows: ParsedEmployeeRow[] }>();

  const add = (field: CanonicalField, code: string, value: string | null, row: ParsedEmployeeRow): void => {
    if (!value) return;
    const key = `${field}:${value}`;
    const group = groups.get(key);
    if (group) group.rows.push(row);
    else groups.set(key, { field, code, rows: [row] });
  };

  for (const sheet of sheets) {
    for (const row of sheet.rows) {
      add('uan', 'DUPLICATE_UAN', row.uan, row);
      add('pfAccountNumber', 'DUPLICATE_PF_ACCOUNT', row.pfAccountNumber, row);
      add('esicNumber', 'DUPLICATE_ESIC', row.esicNumber, row);
    }
  }

  const issues: OnboardingIssue[] = [];
  for (const group of groups.values()) {
    if (group.rows.length < 2) continue;
    const names = new Set(group.rows.map((row) => row.fullName));
    if (names.size < 2) continue;

    for (const row of group.rows) {
      issues.push({
        severity: 'warning',
        code: group.code,
        sheet: row.sheet,
        row: row.row,
        column: null,
        field: group.field,
        message: `Sheet "${row.sheet}", row ${row.row}: the same ${FIELD_LABELS[group.field]} appears on more than one row with different names, so every row was kept and none of them was merged.`,
      });
    }
  }

  return issues;
}

/* ------------------------------------------------------------------ *
 * The reading of one cell.
 * ------------------------------------------------------------------ */

/** Read a date cell of a field. */
function readDateField(
  sheet: WorkbookSheet,
  rowNumber: number,
  plan: SheetPlan,
  field: CanonicalField,
  value: unknown,
  order: DateOrder,
  issues: OnboardingIssue[],
): string | null {
  const column = plan.byField.get(field);

  const text = typeof value === 'string' ? value.trim() : '';
  if (text.startsWith('=')) {
    issues.push({
      severity: 'warning',
      code: 'FORMULA_NO_VALUE',
      sheet: sheet.name,
      row: rowNumber,
      column: column ? column.index : null,
      field,
      message: `Sheet "${sheet.name}", row ${rowNumber}${column ? `, column ${column.index}` : ''}: the ${FIELD_LABELS[field]} is a formula, so nothing could be read out of it.`,
    });
    return null;
  }

  const parsed = parseSpreadsheetDate(value, { order });

  if (parsed.status === 'OK') return parsed.value;

  if (parsed.status === 'AMBIGUOUS') {
    issues.push({
      severity: 'warning',
      code: 'DATE_AMBIGUOUS',
      sheet: sheet.name,
      row: rowNumber,
      column: column ? column.index : null,
      field,
      message: `Sheet "${sheet.name}", row ${rowNumber}${column ? `, column ${column.index}` : ''}: the ${FIELD_LABELS[field]} can be read in two ways; the ${order === 'MONTH_FIRST' ? 'month-first' : 'day-first'} reading was used and the cell should be checked.`,
    });
    return parsed.value;
  }

  if (parsed.status === 'INVALID') {
    issues.push({
      severity: 'error',
      code: parsed.code ?? 'DATE_INVALID',
      sheet: sheet.name,
      row: rowNumber,
      column: column ? column.index : null,
      field,
      message: `Sheet "${sheet.name}", row ${rowNumber}${column ? `, column ${column.index}` : ''}: the ${FIELD_LABELS[field]} is not a date that exists, so it was left empty.`,
    });
    return null;
  }

  if (parsed.code !== null) {
    issues.push({
      severity: 'warning',
      code: parsed.code,
      sheet: sheet.name,
      row: rowNumber,
      column: column ? column.index : null,
      field,
      message: `Sheet "${sheet.name}", row ${rowNumber}${column ? `, column ${column.index}` : ''}: the ${FIELD_LABELS[field]} holds a placeholder rather than a date, so it was left empty.`,
    });
  }

  return null;
}

/** Read an identifier cell of a field. */
function readIdentifierField(
  sheet: WorkbookSheet,
  rowNumber: number,
  plan: SheetPlan,
  field: CanonicalField,
  raw: unknown,
  issues: OnboardingIssue[],
): string | null {
  const column = plan.byField.get(field);
  const kind = IDENTIFIER_KINDS[field];
  if (!kind) return null;

  const parsed = parseIdentifier(kind, raw);

  if (parsed.status === 'OK') return parsed.value;

  if (parsed.status === 'PLACEHOLDER') {
    issues.push({
      severity: 'warning',
      code: parsed.code ?? 'IDENTIFIER_PLACEHOLDER',
      sheet: sheet.name,
      row: rowNumber,
      column: column ? column.index : null,
      field,
      message: `Sheet "${sheet.name}", row ${rowNumber}${column ? `, column ${column.index}` : ''}: the ${FIELD_LABELS[field]} holds a placeholder rather than a number, so it was left empty.`,
    });
    return null;
  }

  if (parsed.status === 'INVALID') {
    issues.push({
      severity: 'error',
      code: parsed.code ?? 'IDENTIFIER_INVALID',
      sheet: sheet.name,
      row: rowNumber,
      column: column ? column.index : null,
      field,
      message: `Sheet "${sheet.name}", row ${rowNumber}${column ? `, column ${column.index}` : ''}: the ${FIELD_LABELS[field]} is not valid, so it was left empty and was not corrected.`,
    });
    return null;
  }

  return null;
}

/** Read the gender cell. */
function readGenderField(
  sheet: WorkbookSheet,
  rowNumber: number,
  plan: SheetPlan,
  raw: unknown,
  issues: OnboardingIssue[],
): 'MALE' | 'FEMALE' | 'OTHER' | null {
  const column = plan.byField.get('gender');
  const text = typeof raw === 'string' ? raw.trim() : raw === null || raw === undefined ? '' : String(raw).trim();
  if (text === '') return null;

  const key = text.toLowerCase().replace(/[^a-z]/g, '');
  if (key === 'm' || key === 'male') return 'MALE';
  if (key === 'f' || key === 'female') return 'FEMALE';
  if (key === 'o' || key === 'other') return 'OTHER';

  issues.push({
    severity: 'error',
    code: 'GENDER_INVALID',
    sheet: sheet.name,
    row: rowNumber,
    column: column ? column.index : null,
    field: 'gender',
    message: `Sheet "${sheet.name}", row ${rowNumber}${column ? `, column ${column.index}` : ''}: the gender is not one of male, female or other, so it was left empty.`,
  });
  return null;
}

/** Read the stipend cell. */
function readMoneyField(
  sheet: WorkbookSheet,
  rowNumber: number,
  plan: SheetPlan,
  raw: unknown,
  issues: OnboardingIssue[],
): string | null {
  const column = plan.byField.get('stipend');
  const parsed = parseMoneyCell(raw);

  if (parsed.status === 'OK') return parsed.paise;
  if (parsed.status === 'EMPTY') return null;

  issues.push({
    severity: 'error',
    code: parsed.code ?? 'MONEY_INVALID',
    sheet: sheet.name,
    row: rowNumber,
    column: column ? column.index : null,
    field: 'stipend',
    message: `Sheet "${sheet.name}", row ${rowNumber}${column ? `, column ${column.index}` : ''}: the stipend is not an amount, so it was left empty.`,
  });
  return null;
}

/* ------------------------------------------------------------------ *
 * Small helpers.
 * ------------------------------------------------------------------ */

/** The trimmed text of a cell, by its 1-based column. */
function cellText(cells: WorkbookCell[], columnIndex: number): string {
  const cell = cells[columnIndex - 1];
  return cell ? cell.text : '';
}

/** The value of a cell as the file held it, by its 1-based column. */
function cellRaw(cells: WorkbookCell[], columnIndex: number): unknown {
  const cell = cells[columnIndex - 1];
  return cell ? cell.raw : undefined;
}

/** Empty text is no value at all. */
function emptyToNull(text: string): string | null {
  return text === '' ? null : text;
}

/** How many columns of the header actually say something. */
function meaningfulWidth(cells: WorkbookCell[]): number {
  let width = 0;
  for (let index = 0; index < cells.length; index += 1) {
    const cell = cells[index];
    if (cell && cell.kind !== 'EMPTY') width = index + 1;
  }
  return width;
}

/** Does this column hold anything below the header? */
function columnHasData(sheet: WorkbookSheet, headerRow: number, columnIndex: number): boolean {
  for (let index = headerRow; index < sheet.rows.length; index += 1) {
    const row = sheet.rows[index];
    if (!row) continue;
    const cell = row[columnIndex];
    if (cell && cell.text !== '') return true;
  }
  return false;
}

/** Is this row nothing but instructions for the person filling the file? */
export function isInstructionRow(texts: string[]): boolean {
  let filled = false;
  for (const text of texts) {
    if (text === '') continue;
    filled = true;
    // A formula is not an instruction, but it is not data either.
    if (text.startsWith('=')) continue;
    if (!INSTRUCTION_TEXTS.has(normalizeHeader(text))) return false;
  }
  return filled;
}

/** Is this cell a running number rather than a code? */
function isRunningNumber(cells: WorkbookCell[], columnIndex: number): boolean {
  const cell = cells[columnIndex - 1];
  if (!cell) return false;
  if (cell.kind === 'NUMBER') return true;
  return /^\d+$/.test(cell.text);
}

/** The apprentice shape of a sheet, from its name. */
function employmentHint(sheetName: string, kind: ParsedSheet['kind']): 'APPRENTICE_NAPS' | 'APPRENTICE_NATS' | null {
  if (kind !== 'APPRENTICE') return null;
  const normalized = normalizeHeader(sheetName);
  if (/\bnaps\b/.test(normalized)) return 'APPRENTICE_NAPS';
  if (/\bnats\b/.test(normalized)) return 'APPRENTICE_NATS';
  return null;
}

/** Would a person born on this day be under 18 on this day? */
function isUnder18(birth: string, on: string): boolean {
  const born = parseIsoDate(birth);
  const day = parseIsoDate(on);
  if (!born || !day) return false;
  const eighteenth = new Date(
    Date.UTC(born.getUTCFullYear() + 18, born.getUTCMonth(), born.getUTCDate()),
  );
  return day.getTime() < eighteenth.getTime();
}

/** 'YYYY-MM-DD' as a date. */
function parseIsoDate(text: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCFullYear(year);
  return date;
}

/** Does this look like an email address? */
function looksLikeEmail(text: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text);
}

/** Where a column is, in a sentence. */
function columnWhere(sheetName: string, column: PlannedColumn): string {
  return column.header === ''
    ? `Sheet "${sheetName}", column ${column.index}`
    : `Sheet "${sheetName}", column ${column.index} ("${column.header}")`;
}

/** The fingerprint of a row of headings. */
function fingerprintOfRow(sheet: WorkbookSheet, rowNumber: number): string {
  const row = sheet.rows[rowNumber - 1] ?? [];
  return headerFingerprint(row.map((cell) => cell.raw));
}
