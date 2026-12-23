/**
 * ATTENDANCE REGISTER EXPORT (O8).
 *
 * One row per employee: day-by-day marks for the month from `attendance_days`
 * (the stored sheet, never recomputed), then the totals and the COVERAGE of
 * the sheet — how many days in service are marked and which how many are
 * unmarked (`unmarkedDays`). A day with no row on the sheet is shown blank and
 * counted as unmarked; nothing is defaulted to PRESENT.
 *
 * Downloads are XLSX (the register format) or CSV via `@hrms/tabular-export`
 * (formula-safe, deterministic, DRAFT-free since attendance is its own record),
 * bounded at 2,000 employees and audited.
 */
import { BadRequestException, Controller, Get, Inject, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import {
  CSV_CONTENT_TYPE,
  XLSX_CONTENT_TYPE,
  renderTableCsv,
  renderTableXlsx,
  type TabularModel,
} from '@hrms/tabular-export';
import { writeAuditLog } from '../audit/audit-log.js';
import { toJsonSafe } from '../common/serialize.js';
import { isUuid } from '../common/validation.js';
import { DatabaseService } from '../db/database.service.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';

const MAX_REGISTER_EMPLOYEES = 2000;

/** The code a spreadsheet column shows for each stored attendance status. */
export const STATUS_MARK: Record<string, string> = {
  PRESENT: 'P',
  ABSENT: 'A',
  HALF_DAY: '0.5',
  WEEKLY_OFF: 'WO',
  PAID_LEAVE: 'PL',
  HOLIDAY: 'H',
  ON_DUTY: 'OD',
};

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

function daysOfMonth(period: string): { start: string; end: string; dates: string[] } {
  if (!/^\d{4}-\d{2}$/.test(period)) {
    throw new BadRequestException('period must be YYYY-MM');
  }
  const year = Number(period.slice(0, 4));
  const month = Number(period.slice(5, 7));
  if (month < 1 || month > 12) throw new BadRequestException('period must be a valid YYYY-MM month');
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const dates = Array.from({ length: lastDay }, (_, i) => `${year}-${pad(month)}-${pad(i + 1)}`);
  return { start: dates[0]!, end: dates[lastDay - 1]!, dates };
}

@Controller('v1/attendance')
@UseGuards(TenantGuard)
export class AttendanceRegisterController {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  @Get('register')
  async get(
    @Tenant() context: TenantContext,
    @Res() response: Response,
    @Query('period') period?: string,
    @Query('locationId') locationId?: string,
    @Query('format') format?: string,
  ): Promise<void> {
    const wantsFile = format !== undefined && format !== 'json';
    requireRoles(context, wantsFile ? 'payroll.export' : 'payroll.view');
    if (!period) throw new BadRequestException('period is required (YYYY-MM)');
    if (locationId !== undefined && !isUuid(locationId)) {
      throw new BadRequestException('locationId must be a uuid');
    }
    const { start, end, dates } = daysOfMonth(period);

    const result = await this.db.withTenant(context.tenantId, async (client) => {
      const empParams: unknown[] = [context.tenantId];
      let locFilter = '';
      if (locationId) {
        empParams.push(locationId);
        locFilter = ` AND e.location_id = $${empParams.length}`;
      }
      const emps = await client.query<{
        id: string;
        employee_code: string;
        full_name: string;
        date_of_joining: string | null;
        date_of_exit: string | null;
      }>(
        `SELECT e.id, e.employee_code, e.full_name,
                e.date_of_joining::text AS date_of_joining, e.date_of_exit::text AS date_of_exit
           FROM employees e
          WHERE e.tenant_id = $1 AND e.status <> 'EXITED' ${locFilter}
          ORDER BY e.employee_code
          LIMIT ${MAX_REGISTER_EMPLOYEES + 1}`,
        empParams,
      );
      if (emps.rows.length > MAX_REGISTER_EMPLOYEES) {
        throw new BadRequestException(
          `this register would hold more than ${MAX_REGISTER_EMPLOYEES} employees; narrow by locationId`,
        );
      }

      const days = await client.query<{
        employee_id: string;
        day_date: string;
        status: string;
      }>(
        `SELECT employee_id, to_char(day_date, 'YYYY-MM-DD') AS day_date, status
           FROM attendance_days
          WHERE tenant_id = $1 AND day_date BETWEEN $2::date AND $3::date`,
        [context.tenantId, start, end],
      );
      const byEmpDate = new Map<string, string>();
      for (const d of days.rows) byEmpDate.set(`${d.employee_id}|${d.day_date}`, d.status);

      const rows = emps.rows.map((e) => {
        const row: Record<string, unknown> = {
          employeeCode: e.employee_code,
          fullName: e.full_name,
        };
        const join = e.date_of_joining ? e.date_of_joining.slice(0, 10) : null;
        const exit = e.date_of_exit ? e.date_of_exit.slice(0, 10) : null;
        let expected = 0;
        let marked = 0;
        let present = 0;
        let lop = 0;
        for (const date of dates) {
          const inService = (join === null || date >= join) && (exit === null || date <= exit);
          if (inService) expected += 1;
          const status = byEmpDate.get(`${e.id}|${date}`);
          row[`d_${date.slice(8)}`] = status ? (STATUS_MARK[status] ?? status.slice(0, 2)) : '';
          if (status) {
            marked += 1;
            if (status === 'PRESENT') present += 1;
            if (status === 'ABSENT') lop += 1;
          }
        }
        row.present = present;
        row.lop = lop;
        row.markedDays = marked;
        row.expectedDays = expected;
        row.unmarkedDays = Math.max(0, expected - marked);
        return row;
      });

      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'attendance.register_exported',
        entity: 'attendance_sheet',
        after: { period, locationId: locationId ?? null, format: format ?? 'json', rows: rows.length },
      });

      const model: TabularModel = {
        title: `Attendance register ${period}`,
        subtitle: `${rows.length} employees; marks: ${Object.entries(STATUS_MARK).map(([k, v]) => `${v}=${k}`).join(', ')}; blank = not on sheet`,
        metaLines: [
          `period=${period}`,
          ...(locationId ? [`locationId=${locationId}`] : []),
          'unmarkedDays = days in service (join/exit bounded) with no attendance row on the sheet',
        ],
        columns: [
          { key: 'employeeCode', header: 'Employee code' },
          { key: 'fullName', header: 'Employee name' },
          ...dates.map((d) => ({ key: `d_${d.slice(8)}`, header: d.slice(8) })),
          { key: 'present', header: 'Present' },
          { key: 'lop', header: 'Absent' },
          { key: 'markedDays', header: 'Marked' },
          { key: 'expectedDays', header: 'In service' },
          { key: 'unmarkedDays', header: 'Unmarked' },
        ],
        rows,
      };

      if (!wantsFile || format === 'json') {
        return { kind: 'json' as const, body: { period, rows, columns: model.columns } };
      }
      const body =
        format === 'csv'
          ? Buffer.from(renderTableCsv(model, 100_000), 'utf8')
          : await renderTableXlsx(model, 'Attendance', 100_000);
      const contentType = format === 'csv' ? CSV_CONTENT_TYPE : XLSX_CONTENT_TYPE;
      return { kind: 'file' as const, body, contentType, filename: `attendance-register-${period}.${format}` };
    });

    if (result.kind === 'json') {
      response.status(200).type('application/json').send(toJsonSafe(result.body));
      return;
    }
    response
      .status(200)
      .type(result.contentType)
      .setHeader('content-disposition', `attachment; filename="${result.filename}"`)
      .setHeader('x-content-type-options', 'nosniff')
      .send(result.body);
  }
}
