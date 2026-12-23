/**
 * The shapes an onboarding import speaks in.
 *
 * An uploaded workbook is turned into canonical employee rows and a list of
 * issues. Two rules hold for everything in this file:
 *
 *   • an issue NEVER quotes a cell. A name, an employee code, an Aadhaar,
 *     a UAN, a phone number - none of them travels in a message. An issue
 *     names the sheet, the row and the column, and the operator opens the
 *     file they already have;
 *   • a row that could not be understood is KEPT and reported. Nothing is
 *     merged, nothing is dropped, and no value is ever guessed.
 */

export type SheetKind = 'EMPLOYEE' | 'APPRENTICE' | 'ATTENDANCE' | 'OTHER';

export interface OnboardingIssue {
  severity: 'error' | 'warning';
  /** A machine code, e.g. DATE_AMBIGUOUS, IDENTIFIER_PLACEHOLDER. */
  code: string;
  sheet: string;
  /** 1-based sheet row; null for a sheet-level issue. */
  row: number | null;
  /** 1-based sheet column; null when it is not about one cell. */
  column: number | null;
  /** The canonical field name when the issue is about one. */
  field: string | null;
  /** A human sentence that NEVER contains a cell value. */
  message: string;
}

export interface ParsedEmployeeRow {
  sheet: string;
  /** 1-based sheet row of the DATA row. */
  row: number;
  /** Canonical field -> the 1-based column it came from. */
  sourceColumns: Record<string, number>;
  employeeCode: string | null;
  fullName: string | null;
  fatherName: string | null;
  /** YYYY-MM-DD */
  dateOfBirth: string | null;
  gender: 'MALE' | 'FEMALE' | 'OTHER' | null;
  dateOfJoining: string | null;
  dateOfExit: string | null;
  mobile: string | null;
  email: string | null;
  pan: string | null;
  uan: string | null;
  esicNumber: string | null;
  aadhaar: string | null;
  pfAccountNumber: string | null;
  bankAccountNumber: string | null;
  ifsc: string | null;
  bankName: string | null;
  /** Free text lines, in the order the file had them. */
  addressLines: string[];
  city: string | null;
  /** The employee's ADDRESS state, as written. */
  state: string | null;
  /** The register's Entity column - a client/vertical name, NOT a legal entity. */
  entityRaw: string | null;
  otherDocuments: string | null;
  employmentTypeHint: 'APPRENTICE_NAPS' | 'APPRENTICE_NATS' | null;
  contractNumber: string | null;
  studentId: string | null;
  stipendPaise: string | null;
  qualification: string | null;
  designation: string | null;
  issues: OnboardingIssue[];
}

export interface ParsedSheet {
  name: string;
  kind: SheetKind;
  /** 1-based. */
  headerRow: number | null;
  headerFingerprint: string | null;
  columns: Array<{ index: number; header: string; field: string | null }>;
  rows: ParsedEmployeeRow[];
  /**
   * Sheet-level issues. An issue that is about one cell still carries its
   * row and column, so a skipped row or an unmapped column is named the
   * same way a bad value is.
   */
  issues: OnboardingIssue[];
}

export interface ParsedWorkbook {
  sheets: ParsedSheet[];
  /** Every sheet-level issue of every sheet, plus the cross-row ones. */
  issues: OnboardingIssue[];
}
