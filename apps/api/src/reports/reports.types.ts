/**
 * THE REPORTS MODULE: four tenant reports, one export path.
 *
 * Every report answers twice from the same computation:
 *
 *   - JSON (the default), for the screen;
 *   - CSV / XLSX / PDF, rendered by the generic tabular export
 *     (`@hrms/tabular-export`), so every file gets the same formula-injection
 *     guard, the same bounds check and the same deterministic bytes.
 *
 * The file is always a DOWNLOAD of the same rows the JSON shows - never a
 * second query - and every file download is audited (`report.exported`) with
 * who asked, which report, which filters, how many rows and the sha256 of the
 * bytes, in the same transaction as the read.
 *
 * The row bound is O11's: 2,000 rows per report file. A report that matches
 * more REFUSES with the count and the limit in the message - it never
 * truncates silently.
 */
import type { TabularModel } from '@hrms/tabular-export';

/** The four reports, and the only kinds a saved view may name. */
export const REPORT_KINDS = ['employee-master', 'headcount', 'joiners-leavers', 'leave-balances'] as const;
export type ReportKind = (typeof REPORT_KINDS)[number];

/** What a report may be rendered as. JSON is the default. */
export const REPORT_FORMATS = ['json', 'csv', 'xlsx', 'pdf'] as const;
export type ReportFormat = (typeof REPORT_FORMATS)[number];

/** The 2,000-row bound on an in-process report file (O11). */
export const REPORT_ROW_LIMIT = 2000;

/** A saved view is a filter preset, bounded per tenant. */
export const SAVED_VIEW_LIMIT = 50;

/** The employee status values the employee master knows. */
export const EMPLOYEE_STATUSES = ['DRAFT', 'ACTIVE', 'NOTICE', 'EXITED'] as const;

/**
 * The filters a report accepts, already validated.
 *
 * It is one bag rather than a type per report because a saved view stores the
 * same bag: `readFilters` is the one place that says which keys a report
 * allows and what each value must look like, and it is used for the query
 * string and for a saved view's filters alike.
 */
export interface ReportFilters {
  status?: string;
  locationId?: string;
  departmentId?: string;
  employmentType?: string;
  joinedFrom?: string;
  joinedTo?: string;
  from?: string;
  to?: string;
  kind?: 'joiners' | 'leavers' | 'both';
}

/** What a report answers: JSON, or a rendered file. */
export type ReportResult =
  | { kind: 'json'; body: unknown }
  | {
      kind: 'file';
      filename: string;
      contentType: string;
      body: Buffer;
      sha256: string;
    };

/** A table spec: the tabular model plus the XLSX sheet's name. */
export interface ReportTable {
  sheetName: string;
  model: TabularModel;
}

// ── the JSON shapes of the four reports ─────────────────────────────────

export interface EmployeeMasterReport {
  report: 'employee-master';
  filters: ReportFilters;
  rowCount: number;
  limit: number;
  /** The columns, in order: the fixed ones then the company's own fields. */
  columns: Array<{ key: string; header: string }>;
  rows: Array<Record<string, unknown>>;
}

export interface HeadcountReport {
  report: 'headcount';
  /** Which people are counted: every employee whose status is not EXITED. */
  basis: 'NON_EXITED';
  filters: ReportFilters;
  total: number;
  byStatus: Array<{ status: string; count: number }>;
  byLocation: Array<{ locationId: string | null; locationName: string | null; count: number }>;
  byEmploymentType: Array<{ employmentType: string | null; count: number }>;
}

export interface JoinersLeaversRow {
  employeeCode: string;
  fullName: string;
  event: 'JOINER' | 'LEAVER';
  eventDate: string;
  locationName: string | null;
  employmentType: string | null;
}

export interface JoinersLeaversReport {
  report: 'joiners-leavers';
  filters: ReportFilters;
  from: string;
  to: string;
  kind: 'joiners' | 'leavers' | 'both';
  /** Counts of the whole period, whichever `kind` narrowed the rows to. */
  joiners: number;
  leavers: number;
  rowCount: number;
  limit: number;
  rows: JoinersLeaversRow[];
}

export interface LeaveBalanceRow {
  employeeCode: string;
  fullName: string;
  leaveTypeCode: string;
  leaveTypeName: string;
  /** Days, two decimals, as a string: the ledger is numeric, never a float. */
  balance: string;
}

export interface LeaveBalancesReport {
  report: 'leave-balances';
  /** Every employee is listed, whatever their status: it is a ledger report. */
  basis: 'ALL_EMPLOYEES';
  filters: ReportFilters;
  rowCount: number;
  limit: number;
  rows: LeaveBalanceRow[];
}

/** A stored filter preset for one of the four reports. */
export interface SavedView {
  id: string;
  report: ReportKind;
  name: string;
  filters: ReportFilters;
  updatedAt: string;
}
