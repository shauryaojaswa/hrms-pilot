/**
 * THE FOUR REPORTS, and the saved views over them.
 *
 * Every report is computed live from the tenant's own tables inside one
 * `withTenant` transaction - the database's row-level security decides what
 * the query can see, not a WHERE clause that a later edit could forget.
 *
 * A report answers JSON by default and a file on request (`format=csv|xlsx|
 * pdf`). The file is rendered from the same rows through the generic tabular
 * export, and its download leaves one `report.exported` audit row - report,
 * format, filters, row count and the sha256 of the bytes - written in the
 * same transaction as the read.
 *
 * The 2,000-row bound is checked BEFORE fetching: a report that matches more
 * refuses with the count and the limit, never a silently truncated file.
 */
import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import type pg from 'pg';
import {
  CSV_CONTENT_TYPE,
  PDF_CONTENT_TYPE,
  XLSX_CONTENT_TYPE,
  renderTableCsv,
  renderTablePdf,
  renderTableXlsx,
} from '@hrms/tabular-export';
import { writeAuditLog } from '../audit/audit-log.js';
import { isUuid } from '../common/validation.js';
import { DatabaseService } from '../db/database.service.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { readFilters, requireReportKind } from './reports.filters.js';
import { loadSavedViews, lockSavedViews, saveSavedViews } from './reports.saved-views.js';
import {
  employeeMasterTable,
  headcountTable,
  joinersLeaversTable,
  leaveBalancesTable,
} from './reports.tables.js';
import {
  REPORT_ROW_LIMIT,
  SAVED_VIEW_LIMIT,
  type EmployeeMasterReport,
  type HeadcountReport,
  type JoinersLeaversReport,
  type LeaveBalancesReport,
  type ReportFilters,
  type ReportFormat,
  type ReportKind,
  type ReportResult,
  type ReportTable,
  type SavedView,
} from './reports.types.js';

/** The fixed columns of the employee master, before the company's own. */
const EMPLOYEE_MASTER_COLUMNS = [
  { key: 'employeeCode', header: 'Employee code' },
  { key: 'fullName', header: 'Employee name' },
  { key: 'status', header: 'Status' },
  { key: 'employmentType', header: 'Employment type' },
  { key: 'dateOfJoining', header: 'Date of joining' },
  { key: 'locationName', header: 'Location' },
  { key: 'departmentName', header: 'Department' },
  { key: 'mobileMasked', header: 'Mobile (masked)' },
] as const;

/** The last four digits are all a report needs; the rest never leaves the database. */
function maskMobile(value: string | null): string | null {
  if (value === null || value === undefined || value === '') return null;
  const digits = String(value).replace(/\D/g, '');
  return digits.length <= 4 ? `****${digits}` : `****${digits.slice(-4)}`;
}

/** A custom field value as one cell: primitives as they are, objects compactly. */
function customFieldText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return cap(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    return cap(value.map((item) => (item === null || typeof item !== 'object' ? String(item) : jsonText(item))).join(', '));
  }
  return jsonText(value);
}

function jsonText(value: unknown): string {
  try {
    return cap(JSON.stringify(value) ?? '');
  } catch {
    // A value JSON cannot express is still not a reason to fail a report.
    return '';
  }
}

function cap(text: string, max = 200): string {
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

@Injectable()
export class ReportsService {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  /** Run one report, as JSON or as a file. */
  async run(
    context: TenantContext,
    kind: ReportKind,
    filters: ReportFilters,
    format: ReportFormat,
  ): Promise<ReportResult> {
    switch (kind) {
      case 'employee-master':
        return this.employeeMaster(context, filters, format);
      case 'headcount':
        return this.headcount(context, filters, format);
      case 'joiners-leavers':
        return this.joinersLeavers(context, filters, format);
      case 'leave-balances':
        return this.leaveBalances(context, filters, format);
    }
  }

  // ── the reports ─────────────────────────────────────────────────────

  private async employeeMaster(
    context: TenantContext,
    filters: ReportFilters,
    format: ReportFormat,
  ): Promise<ReportResult> {
    return this.db.withTenant(context.tenantId, async (client) => {
      const params: unknown[] = [context.tenantId];
      const where = ['e.tenant_id = $1'];
      const add = (sql: (index: number) => string, value: unknown): void => {
        params.push(value);
        where.push(sql(params.length));
      };
      if (filters.status) add((i) => `e.status = $${i}`, filters.status);
      if (filters.locationId) add((i) => `e.location_id = $${i}`, filters.locationId);
      if (filters.departmentId) add((i) => `e.department_id = $${i}`, filters.departmentId);
      if (filters.employmentType) add((i) => `e.employment_type = $${i}`, filters.employmentType);
      if (filters.joinedFrom) add((i) => `e.date_of_joining >= $${i}::date`, filters.joinedFrom);
      if (filters.joinedTo) add((i) => `e.date_of_joining <= $${i}::date`, filters.joinedTo);
      const whereSql = where.join(' AND ');

      const counted = await client.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM employees e WHERE ${whereSql}`,
        params,
      );
      this.refuseAboveLimit(Number(counted.rows[0]?.count ?? 0), 'employees');

      const people = await client.query<{
        employee_code: string;
        full_name: string;
        status: string;
        employment_type: string | null;
        date_of_joining: string | null;
        location_name: string | null;
        department_name: string | null;
        mobile: string | null;
        custom_fields: Record<string, unknown> | null;
      }>(
        `SELECT e.employee_code, e.full_name, e.status, e.employment_type,
                e.date_of_joining::text AS date_of_joining,
                w.name AS location_name, d.name AS department_name,
                e.mobile, e.custom_fields
           FROM employees e
           LEFT JOIN work_locations w ON w.tenant_id = e.tenant_id AND w.id = e.location_id
           LEFT JOIN departments d ON d.tenant_id = e.tenant_id AND d.id = e.department_id
          WHERE ${whereSql}
          ORDER BY e.employee_code
          LIMIT ${REPORT_ROW_LIMIT + 1}`,
        params,
      );
      this.refuseAboveLimit(people.rows.length, 'employees');

      // Only the company's own ACTIVE fields, and only those it still shows
      // in an export: a system field already has its typed column here, and a
      // retired field is not part of the company's shape any more.
      const definitions = await client.query<{ field_key: string; label: string }>(
        `SELECT field_key, label FROM employee_field_definitions
          WHERE tenant_id = $1 AND active AND NOT is_system AND show_in_export
          ORDER BY sort_order, field_key`,
        [context.tenantId],
      );
      const columns = [
        ...EMPLOYEE_MASTER_COLUMNS.map((column) => ({ ...column })),
        ...definitions.rows.map((definition) => ({ key: `cf_${definition.field_key}`, header: definition.label })),
      ];
      const rows = people.rows.map((person) => {
        const custom = person.custom_fields ?? {};
        const row: Record<string, unknown> = {
          employeeCode: person.employee_code,
          fullName: person.full_name,
          status: person.status,
          employmentType: person.employment_type,
          dateOfJoining: person.date_of_joining,
          locationName: person.location_name,
          departmentName: person.department_name,
          mobileMasked: maskMobile(person.mobile),
        };
        for (const definition of definitions.rows) {
          row[`cf_${definition.field_key}`] = customFieldText(custom[definition.field_key]);
        }
        return row;
      });

      const report: EmployeeMasterReport = {
        report: 'employee-master',
        filters,
        rowCount: rows.length,
        limit: REPORT_ROW_LIMIT,
        columns,
        rows,
      };
      if (format === 'json') return { kind: 'json', body: report };
      return this.finish(client, context, 'employee-master', format, filters, rows.length, employeeMasterTable(report));
    });
  }

  private async headcount(
    context: TenantContext,
    filters: ReportFilters,
    format: ReportFormat,
  ): Promise<ReportResult> {
    return this.db.withTenant(context.tenantId, async (client) => {
      const params: unknown[] = [context.tenantId];
      let location = '';
      if (filters.locationId) {
        params.push(filters.locationId);
        location = ` AND e.location_id = $${params.length}`;
      }
      // One base predicate for all four questions: the people currently on
      // the rolls. EXITED employees are not headcount, and that is said here
      // once instead of being re-decided per query.
      const base = `FROM employees e WHERE e.tenant_id = $1 AND e.status <> 'EXITED'${location}`;
      const total = await client.query<{ count: number }>(`SELECT count(*)::int AS count ${base}`, params);
      const byStatus = await client.query<{ status: string; count: number }>(
        `SELECT e.status AS status, count(*)::int AS count ${base} GROUP BY e.status ORDER BY e.status`,
        params,
      );
      const byLocation = await client.query<{ location_id: string | null; location_name: string | null; count: number }>(
        `SELECT e.location_id, w.name AS location_name, count(*)::int AS count
           FROM employees e
           LEFT JOIN work_locations w ON w.tenant_id = e.tenant_id AND w.id = e.location_id
          WHERE e.tenant_id = $1 AND e.status <> 'EXITED'${location}
          GROUP BY e.location_id, w.name
          ORDER BY w.name NULLS LAST, e.location_id`,
        params,
      );
      const byEmploymentType = await client.query<{ employment_type: string | null; count: number }>(
        `SELECT e.employment_type, count(*)::int AS count ${base}
          GROUP BY e.employment_type ORDER BY e.employment_type NULLS LAST`,
        params,
      );

      const report: HeadcountReport = {
        report: 'headcount',
        basis: 'NON_EXITED',
        filters,
        total: total.rows[0]?.count ?? 0,
        byStatus: byStatus.rows.map((row) => ({ status: row.status, count: row.count })),
        byLocation: byLocation.rows.map((row) => ({
          locationId: row.location_id,
          locationName: row.location_name,
          count: row.count,
        })),
        byEmploymentType: byEmploymentType.rows.map((row) => ({
          employmentType: row.employment_type,
          count: row.count,
        })),
      };
      if (format === 'json') return { kind: 'json', body: report };
      return this.finish(client, context, 'headcount', format, filters, report.total, headcountTable(report));
    });
  }

  private async joinersLeavers(
    context: TenantContext,
    filters: ReportFilters,
    format: ReportFormat,
  ): Promise<ReportResult> {
    const from = filters.from;
    const to = filters.to;
    if (!from || !to) {
      // The controller validates the query; a saved-view caller could still
      // reach here without a period, and a silent default period would be a
      // report of a period nobody asked for.
      throw new BadRequestException('from and to are required (YYYY-MM-DD)');
    }
    const kind = filters.kind ?? 'both';
    return this.db.withTenant(context.tenantId, async (client) => {
      const summary = await client.query<{ joiners: number; leavers: number }>(
        `SELECT count(*) FILTER (WHERE date_of_joining BETWEEN $2::date AND $3::date)::int AS joiners,
                count(*) FILTER (WHERE date_of_exit BETWEEN $2::date AND $3::date)::int AS leavers
           FROM employees
          WHERE tenant_id = $1`,
        [context.tenantId, from, to],
      );
      const joiners = summary.rows[0]?.joiners ?? 0;
      const leavers = summary.rows[0]?.leavers ?? 0;
      this.refuseAboveLimit(
        (kind === 'leavers' ? 0 : joiners) + (kind === 'joiners' ? 0 : leavers),
        'rows',
      );

      const branches: string[] = [];
      if (kind !== 'leavers') {
        branches.push(
          `SELECT e.employee_code, e.full_name, 'JOINER'::text AS event, e.date_of_joining AS event_date,
                  w.name AS location_name, e.employment_type
             FROM employees e
             LEFT JOIN work_locations w ON w.tenant_id = e.tenant_id AND w.id = e.location_id
            WHERE e.tenant_id = $1 AND e.date_of_joining BETWEEN $2::date AND $3::date`,
        );
      }
      if (kind !== 'joiners') {
        branches.push(
          `SELECT e.employee_code, e.full_name, 'LEAVER'::text AS event, e.date_of_exit AS event_date,
                  w.name AS location_name, e.employment_type
             FROM employees e
             LEFT JOIN work_locations w ON w.tenant_id = e.tenant_id AND w.id = e.location_id
            WHERE e.tenant_id = $1 AND e.date_of_exit BETWEEN $2::date AND $3::date`,
        );
      }
      const events = await client.query<{
        employee_code: string;
        full_name: string;
        event: 'JOINER' | 'LEAVER';
        event_date: string;
        location_name: string | null;
        employment_type: string | null;
      }>(
        `SELECT employee_code, full_name, event, event_date::text AS event_date, location_name, employment_type
           FROM (${branches.join(' UNION ALL ')}) events
          ORDER BY event_date, employee_code, event
          LIMIT ${REPORT_ROW_LIMIT + 1}`,
        [context.tenantId, from, to],
      );
      this.refuseAboveLimit(events.rows.length, 'rows');

      const report: JoinersLeaversReport = {
        report: 'joiners-leavers',
        filters,
        from,
        to,
        kind,
        joiners,
        leavers,
        rowCount: events.rows.length,
        limit: REPORT_ROW_LIMIT,
        rows: events.rows.map((row) => ({
          employeeCode: row.employee_code,
          fullName: row.full_name,
          event: row.event,
          eventDate: row.event_date,
          locationName: row.location_name,
          employmentType: row.employment_type,
        })),
      };
      if (format === 'json') return { kind: 'json', body: report };
      return this.finish(client, context, 'joiners-leavers', format, filters, report.rowCount, joinersLeaversTable(report));
    });
  }

  private async leaveBalances(
    context: TenantContext,
    filters: ReportFilters,
    format: ReportFormat,
  ): Promise<ReportResult> {
    return this.db.withTenant(context.tenantId, async (client) => {
      const params: unknown[] = [context.tenantId];
      let location = '';
      if (filters.locationId) {
        params.push(filters.locationId);
        location = ` AND e.location_id = $${params.length}`;
      }
      // The row count of the report is employees x leave types, so it is
      // known BEFORE the join and the bound is checked on it.
      const counted = await client.query<{ count: string }>(
        `SELECT (count(*) * (SELECT count(*) FROM leave_types lt WHERE lt.tenant_id = $1))::text AS count
           FROM employees e
          WHERE e.tenant_id = $1${location}`,
        params,
      );
      this.refuseAboveLimit(Number(counted.rows[0]?.count ?? 0), 'rows');

      // CROSS JOIN the types and LEFT JOIN the ledger: an employee with no
      // ledger row still appears, with a real zero - a missing balance and a
      // zero balance must not look alike.
      const balances = await client.query<{
        employee_code: string;
        full_name: string;
        leave_type_code: string;
        leave_type_name: string;
        balance: string;
      }>(
        `SELECT e.employee_code, e.full_name,
                lt.code AS leave_type_code, lt.name AS leave_type_name,
                COALESCE(SUM(ll.qty), 0)::numeric(12, 2)::text AS balance
           FROM employees e
           CROSS JOIN leave_types lt
           LEFT JOIN leave_ledger ll
             ON ll.tenant_id = e.tenant_id AND ll.employee_id = e.id AND ll.leave_type_id = lt.id
          WHERE e.tenant_id = $1 AND lt.tenant_id = $1${location}
          GROUP BY e.id, e.employee_code, e.full_name, lt.id, lt.code, lt.name
          ORDER BY e.employee_code, lt.code
          LIMIT ${REPORT_ROW_LIMIT + 1}`,
        params,
      );
      this.refuseAboveLimit(balances.rows.length, 'rows');

      const report: LeaveBalancesReport = {
        report: 'leave-balances',
        basis: 'ALL_EMPLOYEES',
        filters,
        rowCount: balances.rows.length,
        limit: REPORT_ROW_LIMIT,
        rows: balances.rows.map((row) => ({
          employeeCode: row.employee_code,
          fullName: row.full_name,
          leaveTypeCode: row.leave_type_code,
          leaveTypeName: row.leave_type_name,
          balance: row.balance,
        })),
      };
      if (format === 'json') return { kind: 'json', body: report };
      return this.finish(client, context, 'leave-balances', format, filters, report.rowCount, leaveBalancesTable(report));
    });
  }

  // ── the export tail: render, hash, audit ────────────────────────────

  private async finish(
    client: pg.PoolClient,
    context: TenantContext,
    report: ReportKind,
    format: ReportFormat,
    filters: ReportFilters,
    rows: number,
    table: ReportTable,
  ): Promise<ReportResult> {
    let body: Buffer;
    let contentType: string;
    if (format === 'csv') {
      body = Buffer.from(renderTableCsv(table.model), 'utf8');
      contentType = CSV_CONTENT_TYPE;
    } else if (format === 'xlsx') {
      body = await renderTableXlsx(table.model, table.sheetName);
      contentType = XLSX_CONTENT_TYPE;
    } else if (format === 'pdf') {
      body = await renderTablePdf(table.model);
      contentType = PDF_CONTENT_TYPE;
    } else {
      // finish() is only reached for a file format; the guard keeps the
      // types honest if that ever changes.
      throw new BadRequestException('format must be csv, xlsx or pdf for a download');
    }
    const sha256 = createHash('sha256').update(body).digest('hex');
    await writeAuditLog(client, {
      tenantId: context.tenantId,
      actorId: context.userId,
      action: 'report.exported',
      entity: 'report',
      entityId: report,
      after: { report, format, filters, rows, sha256 },
    });
    return { kind: 'file', filename: `${report}.${format}`, contentType, body, sha256 };
  }

  private refuseAboveLimit(count: number, unit: string): void {
    if (count > REPORT_ROW_LIMIT) {
      throw new BadRequestException(
        `this report holds ${count} ${unit} and the limit is ${REPORT_ROW_LIMIT}; narrow the filters or the period so it fits in one request`,
      );
    }
  }

  // ── saved views ─────────────────────────────────────────────────────

  async listSavedViews(
    context: TenantContext,
    report?: string,
  ): Promise<{ items: SavedView[]; total: number }> {
    const kind = report === undefined || report === '' ? undefined : requireReportKind(report);
    return this.db.withTenant(context.tenantId, async (client) => {
      const views = await loadSavedViews(client, context.tenantId);
      const items = kind === undefined ? views : views.filter((view) => view.report === kind);
      return { items, total: items.length };
    });
  }

  async createSavedView(context: TenantContext, body: unknown): Promise<SavedView> {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new BadRequestException('body must be an object');
    }
    const input = body as Record<string, unknown>;
    for (const key of Object.keys(input)) {
      if (!['report', 'name', 'filters'].includes(key)) {
        throw new BadRequestException(`unknown key "${key}"`);
      }
    }
    const report = requireReportKind(input.report);
    const name = this.readViewName(input.name);
    const filters = readFilters(report, this.readFiltersObject(input.filters), { partial: true });

    return this.db.withTenant(context.tenantId, async (client) => {
      await lockSavedViews(client, context.tenantId);
      const views = await loadSavedViews(client, context.tenantId);
      if (views.length >= SAVED_VIEW_LIMIT) {
        throw new BadRequestException(
          `this tenant already has ${views.length} saved views and the limit is ${SAVED_VIEW_LIMIT}; delete one first`,
        );
      }
      const view: SavedView = {
        id: randomUUID(),
        report,
        name,
        filters,
        updatedAt: new Date().toISOString(),
      };
      await saveSavedViews(client, context.tenantId, context.userId, [...views, view]);
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'report.saved_view.created',
        entity: 'report_saved_view',
        entityId: view.id,
        after: { report, name, filters },
      });
      return view;
    });
  }

  async deleteSavedView(context: TenantContext, id: string): Promise<{ deleted: true; id: string }> {
    if (!isUuid(id)) throw new BadRequestException('id must be a uuid');
    return this.db.withTenant(context.tenantId, async (client) => {
      await lockSavedViews(client, context.tenantId);
      const views = await loadSavedViews(client, context.tenantId);
      const view = views.find((candidate) => candidate.id === id);
      // Another tenant's view is not a permission error but a 404: the row is
      // not in this tenant's setting at all, and saying "forbidden" would say
      // it exists.
      if (!view) throw new NotFoundException('saved view not found');
      await saveSavedViews(
        client,
        context.tenantId,
        context.userId,
        views.filter((candidate) => candidate.id !== id),
      );
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'report.saved_view.deleted',
        entity: 'report_saved_view',
        entityId: id,
        before: { report: view.report, name: view.name, filters: view.filters },
      });
      return { deleted: true, id };
    });
  }

  private readViewName(value: unknown): string {
    if (typeof value !== 'string' || value.trim() === '') {
      throw new BadRequestException('name is required');
    }
    const name = value.trim();
    if (name.length > 100) {
      throw new BadRequestException('name must be 100 characters or fewer');
    }
    return name;
  }

  private readFiltersObject(value: unknown): Record<string, unknown> {
    if (value === undefined || value === null) return {};
    if (typeof value !== 'object' || Array.isArray(value)) {
      throw new BadRequestException('filters must be an object');
    }
    return value as Record<string, unknown>;
  }
}
