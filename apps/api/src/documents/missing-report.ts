/**
 * WHO HAS NOT SUBMITTED WHICH DOCUMENT.
 *
 * Computed live from three tables - the requirements, the employees and the
 * documents on file - and never from a stored flag: a flag would say what was
 * true when it was written, and this report is the thing a payroll manager
 * reads to decide whether the month can be processed.
 *
 * Each employee gets a list of PROBLEMS, each with a reason:
 *
 *   MISSING             no document of that type was ever uploaded;
 *   REJECTED            one was, and it was rejected;
 *   WITHDRAWN           one was, and the employee withdrew it;
 *   EXPIRED             one was, and its expiry date has passed;
 *   NOT_VERIFIED        one is on file but its identity is not verified;
 *   NUMBER_WITHOUT_SCAN the employee's Aadhaar/PAN number is recorded, but no
 *                       document of that type is on file - a different
 *                       problem from having neither, and reported separately;
 *   SCAN_WITHOUT_NUMBER a document is on file, but the number it is supposed
 *                       to prove is not recorded.
 *
 * The report never shows a full identifier: a mobile number is masked, and a
 * document's identifier is whatever the vault already masked.
 */
import type pg from 'pg';
import { isSpreadsheetFormula } from '../common/spreadsheet.js';
import { appliesToEmployee } from './document-types.js';
import {
  renderTableCsv,
  renderTablePdf,
  renderTableXlsx,
  type TabularModel,
} from '@hrms/tabular-export';

export interface MissingReportFilters {
  documentType?: string;
  locationId?: string;
  departmentId?: string;
  employmentType?: string;
  joinedFrom?: string;
  joinedTo?: string;
}

export type MissingReason =
  | 'MISSING'
  | 'REJECTED'
  | 'WITHDRAWN'
  | 'EXPIRED'
  | 'NOT_VERIFIED'
  | 'NUMBER_WITHOUT_SCAN'
  | 'SCAN_WITHOUT_NUMBER';

export interface DocumentProblem {
  documentType: string;
  label: string;
  required: boolean;
  reason: MissingReason;
}

export interface MissingReportRow {
  employeeId: string;
  employeeCode: string;
  fullName: string;
  mobileMasked: string | null;
  dateOfJoining: string | null;
  locationName: string | null;
  departmentName: string | null;
  daysSinceJoining: number | null;
  problems: DocumentProblem[];
}

export interface MissingDocumentCount {
  documentType: string;
  label: string;
  required: boolean;
  missing: number;
  rejected: number;
  withdrawn: number;
  expired: number;
  notVerified: number;
  numberWithoutScan: number;
  scanWithoutNumber: number;
  employeesWithProblem: number;
}

export interface MissingReport {
  filters: MissingReportFilters;
  employeeCount: number;
  employeesWithProblems: number;
  counts: MissingDocumentCount[];
  rows: MissingReportRow[];
  truncated: boolean;
}

/** The largest number of employees a report returns. */
export const MISSING_REPORT_LIMIT = 5000;

/** Which employee column holds the number a document type is about. */
const NUMBER_COLUMN: Record<string, 'pan' | 'aadhaar_ref'> = {
  PAN: 'pan',
  AADHAAR: 'aadhaar_ref',
};

/** The mobile, masked: the last four digits are all a report needs. */
export function maskMobile(value: string | null): string | null {
  if (!value) return null;
  const digits = String(value).replace(/\D/g, '');
  if (digits.length <= 4) return `****${digits}`;
  return `****${digits.slice(-4)}`;
}

export async function buildMissingReport(
  client: pg.PoolClient,
  tenantId: string,
  filters: MissingReportFilters,
  today = new Date(),
): Promise<MissingReport> {
  const params: unknown[] = [tenantId];
  const where: string[] = [`e.tenant_id = $1`, `e.status <> 'EXITED'`];
  if (filters.locationId) {
    params.push(filters.locationId);
    where.push(`e.location_id = $${params.length}`);
  }
  if (filters.departmentId) {
    params.push(filters.departmentId);
    where.push(`e.department_id = $${params.length}`);
  }
  if (filters.employmentType) {
    params.push(filters.employmentType);
    where.push(`e.employment_type = $${params.length}`);
  }
  if (filters.joinedFrom) {
    params.push(filters.joinedFrom);
    where.push(`e.date_of_joining >= $${params.length}::date`);
  }
  if (filters.joinedTo) {
    params.push(filters.joinedTo);
    where.push(`e.date_of_joining <= $${params.length}::date`);
  }

  const employees = await client.query<{
    id: string;
    employee_code: string;
    full_name: string;
    mobile: string | null;
    date_of_joining: string | null;
    location_id: string | null;
    department_id: string | null;
    employment_type: string | null;
    location_name: string | null;
    department_name: string | null;
    pan: string | null;
    aadhaar_ref: string | null;
  }>(
    `SELECT e.id, e.employee_code, e.full_name, e.mobile,
            e.date_of_joining::text AS date_of_joining, e.location_id, e.department_id, e.employment_type,
            w.name AS location_name,
            d.name AS department_name, e.pan, e.aadhaar_ref
       FROM employees e
       LEFT JOIN work_locations w ON w.tenant_id = e.tenant_id AND w.id = e.location_id
       LEFT JOIN departments d ON d.tenant_id = e.tenant_id AND d.id = e.department_id
      WHERE ${where.join(' AND ')}
      ORDER BY e.employee_code
      LIMIT ${MISSING_REPORT_LIMIT + 1}`,
    params,
  );
  const truncated = employees.rows.length > MISSING_REPORT_LIMIT;
  const people = employees.rows.slice(0, MISSING_REPORT_LIMIT);

  const requirements = await client.query<{
    document_type: string;
    label: string;
    required: boolean;
    applies_to: unknown;
  }>(
    `SELECT document_type, label, required, applies_to FROM document_requirements
      WHERE tenant_id = $1 AND active
      ORDER BY required DESC, document_type`,
    [tenantId],
  );

  const documents = await client.query<{
    employee_id: string;
    document_type: string;
    status: string;
    verification_status: string;
    expires_at: string | null;
  }>(
    `SELECT employee_id, document_type, status, verification_status, expires_at::text AS expires_at
       FROM employee_documents
      WHERE tenant_id = $1
      ORDER BY uploaded_at DESC`,
    [tenantId],
  );
  // Which types CAN be verified by an authority (Aadhaar and PAN): an
  // uploaded marksheet or contract can never become VERIFIED, so being
  // NOT_VERIFIED is not a gap for a type that has no authority check.
  const typeRows = await client.query<{ code: string; verifiable: boolean }>(
    `SELECT code, verifiable FROM document_types WHERE tenant_id = $1`,
    [tenantId],
  );
  const verifiableByType = new Map(typeRows.rows.map((row) => [row.code, row.verifiable]));

  // The newest row of each type is the one that speaks for the employee.
  const byEmployeeType = new Map<string, (typeof documents.rows)[number]>();
  for (const document of documents.rows) {
    const key = `${document.employee_id}|${document.document_type}`;
    if (!byEmployeeType.has(key)) byEmployeeType.set(key, document);
  }

  const counts = new Map<string, MissingDocumentCount>();
  for (const requirement of requirements.rows) {
    counts.set(requirement.document_type, {
      documentType: requirement.document_type,
      label: requirement.label,
      required: requirement.required,
      missing: 0,
      rejected: 0,
      withdrawn: 0,
      expired: 0,
      notVerified: 0,
      numberWithoutScan: 0,
      scanWithoutNumber: 0,
      employeesWithProblem: 0,
    });
  }

  const todayIso = today.toISOString().slice(0, 10);
  const rows: MissingReportRow[] = [];

  for (const person of people) {
    const problems: DocumentProblem[] = [];
    for (const requirement of requirements.rows) {
      // The filter narrows the report to one document type, and a
      // requirement's applies_to narrows it to the people it asks.
      if (filters.documentType && requirement.document_type !== filters.documentType) continue;
      if (
        !appliesToEmployee(requirement.applies_to, {
          employmentType: person.employment_type,
          locationId: person.location_id,
          departmentId: person.department_id,
        })
      ) {
        continue;
      }
      const document = byEmployeeType.get(`${person.id}|${requirement.document_type}`);
      const counter = counts.get(requirement.document_type)!;
      const base = {
        documentType: requirement.document_type,
        label: requirement.label,
        required: requirement.required,
      };
      const numberColumn = NUMBER_COLUMN[requirement.document_type];
      const numberOnFile = numberColumn ? person[numberColumn] !== null : false;

      if (!document) {
        // A number with no scan is a different problem from neither: the
        // employee gave the number but never the document.
        if (numberOnFile) {
          counter.numberWithoutScan += 1;
          counter.employeesWithProblem += 1;
          problems.push({ ...base, reason: 'NUMBER_WITHOUT_SCAN' });
        } else if (requirement.required) {
          counter.missing += 1;
          counter.employeesWithProblem += 1;
          problems.push({ ...base, reason: 'MISSING' });
        }
        continue;
      }

      let reason: MissingReason | null = null;
      if (document.status !== 'UPLOADED') {
        // The newest row of this type is the one that speaks. A withdrawn one
        // was taken back; anything else that is not on file (pending upload,
        // superseded) is simply not there.
        reason = document.status === 'WITHDRAWN' ? 'WITHDRAWN' : 'MISSING';
      } else if (document.expires_at !== null && document.expires_at < todayIso) {
        reason = 'EXPIRED';
      } else if (
        document.verification_status === 'FAILED' ||
        document.verification_status === 'INCONCLUSIVE'
      ) {
        // The verifier looked and refused: the document is on file, the
        // identity is not accepted.
        reason = 'REJECTED';
      } else if (
        verifiableByType.get(requirement.document_type) === true &&
        document.verification_status !== 'VERIFIED'
      ) {
        reason = 'NOT_VERIFIED';
      }
      if (reason) {
        if (reason === 'REJECTED') counter.rejected += 1;
        else if (reason === 'WITHDRAWN') counter.withdrawn += 1;
        else if (reason === 'EXPIRED') counter.expired += 1;
        else counter.notVerified += 1;
        counter.employeesWithProblem += 1;
        problems.push({ ...base, reason });
      }
      // A scan without the number it proves: its own reason, on its own line.
      if (numberColumn && !numberOnFile) {
        counter.scanWithoutNumber += 1;
        problems.push({ ...base, reason: 'SCAN_WITHOUT_NUMBER' });
      }
    }

    if (problems.length === 0) continue;
    rows.push({
      employeeId: person.id,
      employeeCode: person.employee_code,
      fullName: person.full_name,
      mobileMasked: maskMobile(person.mobile),
      dateOfJoining: person.date_of_joining,
      locationName: person.location_name,
      departmentName: person.department_name,
      daysSinceJoining:
        person.date_of_joining === null
          ? null
          : Math.floor(
              (Date.parse(`${todayIso}T00:00:00Z`) -
                Date.parse(`${person.date_of_joining}T00:00:00Z`)) /
                86_400_000,
            ),
      problems,
    });
  }

  return {
    filters,
    employeeCount: people.length,
    employeesWithProblems: rows.length,
    counts: [...counts.values()],
    rows,
    truncated,
  };
}

/**
 * The same report as a CSV.
 *
 * The filter state is printed at the top, so a file someone saved last week
 * still says what it is a report OF. Every cell goes through the
 * formula-injection guard: the names in this report come from the employee
 * master, but the guard is cheap and a report must never run.
 */
export function missingReportCsv(report: MissingReport): string {
  const lines: string[] = [];
  lines.push('# Missing-document report');
  lines.push(`# filters: ${describeFilters(report.filters)}`);
  lines.push(
    `# employees: ${report.employeeCount}; with a problem: ${report.employeesWithProblems}` +
      (report.truncated ? `; TRUNCATED at ${MISSING_REPORT_LIMIT}` : ''),
  );
  lines.push('');
  lines.push(
    ['Employee code', 'Name', 'Joining date', 'Location', 'Department', 'Mobile', 'Document', 'Required', 'Reason']
      .map(csvCell)
      .join(','),
  );
  for (const row of report.rows) {
    for (const problem of row.problems) {
      lines.push(
        [
          row.employeeCode,
          row.fullName,
          row.dateOfJoining ?? '',
          row.locationName ?? '',
          row.departmentName ?? '',
          row.mobileMasked ?? '',
          problem.label,
          problem.required ? 'yes' : 'no',
          problem.reason,
        ]
          .map(csvCell)
          .join(','),
      );
    }
  }
  return `${lines.join('\r\n')}\r\n`;
}

/** The count-card summary as text lines, carried into every format. */
export function missingReportCountLines(report: MissingReport): string[] {
  return report.counts.map(
    (c) =>
      `${c.label} (${c.documentType}): missing ${c.missing}, not verified ${c.notVerified}, ` +
      `rejected ${c.rejected}, expired ${c.expired}, withdrawn ${c.withdrawn}, ` +
      `number without scan ${c.numberWithoutScan}, scan without number ${c.scanWithoutNumber}` +
      (c.required ? ' [required]' : ' [optional]'),
  );
}

function missingReportModel(report: MissingReport): TabularModel {
  const rows: Array<Record<string, unknown>> = [];
  for (const row of report.rows) {
    for (const problem of row.problems) {
      rows.push({
        employeeCode: row.employeeCode,
        fullName: row.fullName,
        dateOfJoining: row.dateOfJoining ?? '',
        locationName: row.locationName ?? '',
        departmentName: row.departmentName ?? '',
        mobileMasked: row.mobileMasked ?? '',
        documentType: problem.documentType,
        required: problem.required ? 'Yes' : 'No',
        reason: problem.reason,
      });
    }
  }
  return {
    title: 'Missing documents report',
    subtitle: `${report.employeeCount} employees checked; ${report.rows.length} have a gap (${rows.length} gap rows)`,
    metaLines: [
      `filters: ${describeFilters(report.filters)}`,
      ...missingReportCountLines(report),
      ...(report.truncated ? [`TRUNCATED at ${MISSING_REPORT_LIMIT} employees`] : []),
    ],
    columns: [
      { key: 'employeeCode', header: 'Employee code' },
      { key: 'fullName', header: 'Employee name' },
      { key: 'dateOfJoining', header: 'Joining date' },
      { key: 'locationName', header: 'Location' },
      { key: 'departmentName', header: 'Department' },
      { key: 'mobileMasked', header: 'Mobile' },
      { key: 'documentType', header: 'Document' },
      { key: 'required', header: 'Required' },
      { key: 'reason', header: 'Reason' },
    ],
    rows,
  };
}

export function missingReportTabularCsv(report: MissingReport): string {
  return renderTableCsv(missingReportModel(report));
}

export function missingReportXlsx(report: MissingReport): Promise<Buffer> {
  return renderTableXlsx(missingReportModel(report), 'Missing documents');
}

export function missingReportPdf(report: MissingReport): Promise<Buffer> {
  return renderTablePdf(missingReportModel(report));
}

function describeFilters(filters: MissingReportFilters): string {
  const parts = Object.entries(filters)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([key, value]) => `${key}=${String(value)}`);
  return parts.length === 0 ? '(none)' : parts.join('; ');
}

function csvCell(value: unknown): string {
  const text = value === null || value === undefined ? '' : String(value);
  // A cell that a spreadsheet would run is prefixed with an apostrophe, which
  // Excel shows as text.
  const safe = isSpreadsheetFormula(text) ? `'${text}` : text;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}
