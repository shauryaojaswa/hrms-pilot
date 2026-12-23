/**
 * THE FOUR REPORTS AS TABLES.
 *
 * One builder per report turns its JSON shape into a `TabularModel` - the
 * columns, the rows, the title and the filter state printed on the file. The
 * renderers (CSV / XLSX / PDF) then come from `@hrms/tabular-export`, so the
 * formula-injection guard, the bounds check and the deterministic bytes are
 * the same for every report and are not re-implemented here.
 *
 * The JSON of a report and its file are built from the SAME rows: the file is
 * a rendering of the report, never a second query.
 */
import type { TabularModel } from '@hrms/tabular-export';
import { describeFilters } from './reports.filters.js';
import type {
  EmployeeMasterReport,
  HeadcountReport,
  JoinersLeaversReport,
  LeaveBalancesReport,
  ReportFilters,
  ReportTable,
} from './reports.types.js';

function metaLines(filters: ReportFilters, extra: string[] = []): string[] {
  return [`Filters: ${describeFilters(filters)}`, ...extra];
}

export function employeeMasterTable(report: EmployeeMasterReport): ReportTable {
  const model: TabularModel = {
    title: 'Employee master',
    subtitle:
      "Mobile numbers are masked. The extra columns are the company's active custom fields.",
    metaLines: metaLines(report.filters, [`Rows: ${report.rowCount} (limit ${report.limit})`]),
    columns: report.columns.map((column) => ({ key: column.key, header: column.header })),
    rows: report.rows,
  };
  return { sheetName: 'Employee master', model };
}

export function headcountTable(report: HeadcountReport): ReportTable {
  const rows: Array<Record<string, unknown>> = [];
  for (const row of report.byStatus) {
    rows.push({ dimension: 'STATUS', value: row.status, headcount: row.count });
  }
  for (const row of report.byLocation) {
    rows.push({ dimension: 'LOCATION', value: row.locationName ?? '(not set)', headcount: row.count });
  }
  for (const row of report.byEmploymentType) {
    rows.push({ dimension: 'EMPLOYMENT_TYPE', value: row.employmentType ?? '(not set)', headcount: row.count });
  }
  const model: TabularModel = {
    title: 'Headcount',
    subtitle: 'Employees whose status is not EXITED, grouped by status, location and employment type.',
    metaLines: metaLines(report.filters, [`Total headcount: ${report.total}`]),
    columns: [
      { key: 'dimension', header: 'Grouped by' },
      { key: 'value', header: 'Value' },
      { key: 'headcount', header: 'Headcount', format: 'integer', align: 'right' },
    ],
    rows,
    // The group rows overlap (a person is in one status AND one location AND
    // one employment type), so the only honest total is the people counted.
    totals: { headcount: report.total },
  };
  return { sheetName: 'Headcount', model };
}

export function joinersLeaversTable(report: JoinersLeaversReport): ReportTable {
  const model: TabularModel = {
    title: 'Joiners and leavers',
    metaLines: metaLines(report.filters, [
      `Period: ${report.from} to ${report.to}`,
      `Kind: ${report.kind}`,
      `Joiners: ${report.joiners}; leavers: ${report.leavers}`,
      `Rows: ${report.rowCount} (limit ${report.limit})`,
    ]),
    columns: [
      { key: 'employeeCode', header: 'Employee code' },
      { key: 'fullName', header: 'Employee name' },
      { key: 'event', header: 'Event' },
      { key: 'eventDate', header: 'Date' },
      { key: 'locationName', header: 'Location' },
      { key: 'employmentType', header: 'Employment type' },
    ],
    rows: report.rows.map((row) => ({ ...row })),
  };
  return { sheetName: 'Joiners leavers', model };
}

export function leaveBalancesTable(report: LeaveBalancesReport): ReportTable {
  const model: TabularModel = {
    title: 'Leave balances',
    subtitle: 'The sum of the leave ledger, per employee and leave type. A zero is a real balance.',
    metaLines: metaLines(report.filters, [`Rows: ${report.rowCount} (limit ${report.limit})`]),
    columns: [
      { key: 'employeeCode', header: 'Employee code' },
      { key: 'fullName', header: 'Employee name' },
      { key: 'leaveTypeCode', header: 'Leave type code' },
      { key: 'leaveTypeName', header: 'Leave type' },
      { key: 'balance', header: 'Balance (days)', align: 'right' },
    ],
    rows: report.rows.map((row) => ({ ...row })),
  };
  return { sheetName: 'Leave balances', model };
}
