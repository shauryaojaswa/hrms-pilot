/**
 * SUMMARY-SHAPE ATTENDANCE PREVIEW / RECONCILIATION (O8).
 *
 * A summary workbook states month totals (`Worked Days`, `Weekend`,
 * `Payable Days`, ...) and NOT what happened on each day. Payroll computes
 * from day marks (`attendance_days`), so importing summary counts as daily
 * rows would invent days nobody recorded — this endpoint NEVER writes
 * `attendance_days`.
 *
 * Instead it reads the summary sheet, checks the sheet's own `Payable Days`
 * against its component counts (a disagreement is an error and the stated
 * number is never replaced), and reconciles each matched employee's counts
 * against the tenant's stored `attendance_days` for the month. A row for an
 * unknown code is reported `UNKNOWN_CODE`, never created.
 *
 * Read-only (`hr.view`), bounded (5 MB workbook, 2,000 rows) and audited
 * with counts only (never names, codes or values in the audit payload).
 */
import { BadRequestException, Controller, HttpCode, Inject, Post, Query, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Body } from '@nestjs/common';
import { readWorkbook, type WorkbookSheet } from '@hrms/importers';
import { writeAuditLog } from '../audit/audit-log.js';
import { toJsonSafe } from '../common/serialize.js';
import { DatabaseService } from '../db/database.service.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { looksLikeSummaryAttendance, parseSummaryAttendance } from './summary-attendance.js';

const MAX_UPLOAD = 5 * 1024 * 1024;
const MAX_SUMMARY_ROWS = 2000;

function bytesOf(file?: { buffer?: Buffer }, body?: unknown): Buffer | null {
  if (file?.buffer && file.buffer.length > 0) return file.buffer;
  if (Buffer.isBuffer(body) && body.length > 0) return body;
  return null;
}

function daysInMonth(periodMonth: string): number {
  if (!/^\d{4}-\d{2}$/.test(periodMonth)) {
    throw new BadRequestException('period must be YYYY-MM');
  }
  const year = Number(periodMonth.slice(0, 4));
  const month = Number(periodMonth.slice(5, 7));
  if (month < 1 || month > 12) throw new BadRequestException('period must be YYYY-MM');
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

interface StoredCounts {
  markedDays: number;
  presentDays: number;
  halfDays: number;
  absentDays: number;
  lopLeaveDays: number;
  paidLeaveDays: number;
  weeklyOffDays: number;
  holidayDays: number;
  onDutyDays: number;
}

@Controller('v1/attendance')
@UseGuards(TenantGuard)
export class SummaryAttendancePreviewController {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  @Post('summary-preview')
  @HttpCode(200)
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_UPLOAD } }))
  async preview(
    @Tenant() context: TenantContext,
    @UploadedFile() file?: { buffer: Buffer },
    @Body() body?: unknown,
    @Query('period') period?: string,
    @Query('sheet') sheetName?: string,
  ): Promise<unknown> {
    requireRoles(context, 'hr.view');
    const workbook = bytesOf(file, body);
    if (!workbook || workbook.length > MAX_UPLOAD) {
      throw new BadRequestException(
        `an .xlsx workbook of at most ${MAX_UPLOAD} bytes is required (multipart "file" or raw body)`,
      );
    }

    let sheets: WorkbookSheet[];
    try {
      sheets = await readWorkbook(workbook);
    } catch (error) {
      throw new BadRequestException(
        `the workbook could not be read: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    let chosen: WorkbookSheet | undefined;
    if (sheetName !== undefined) {
      chosen = sheets.find((s) => s.name === sheetName);
      if (!chosen) throw new BadRequestException('sheet does not exist in this workbook');
      const check = looksLikeSummaryAttendance(chosen);
      if (!check.isSummary) {
        throw new BadRequestException(`the selected sheet is not a summary attendance sheet (${check.reason})`);
      }
    } else {
      chosen = sheets.find((s) => looksLikeSummaryAttendance(s).isSummary);
      if (!chosen) {
        throw new BadRequestException(
          'no sheet in this workbook has the summary attendance shape (for a day-by-day matrix use /v1/attendance/import/xlsx)',
        );
      }
    }

    const preliminary = parseSummaryAttendance(chosen);
    const periodMonth = period ?? preliminary.periodMonth;
    if (!periodMonth) {
      throw new BadRequestException(
        'period is required (YYYY-MM): the sheet title carries no explicit month and a month is never guessed',
      );
    }
    const monthDays = daysInMonth(periodMonth);
    const parsed = parseSummaryAttendance(chosen, { expectedDaysInPeriod: monthDays });
    if (parsed.rows.length > MAX_SUMMARY_ROWS) {
      throw new BadRequestException(`the summary holds more than ${MAX_SUMMARY_ROWS} rows; split it before previewing`);
    }

    const periodEnd = `${periodMonth}-${String(monthDays).padStart(2, '0')}`;
    const periodStart = `${periodMonth}-01`;
    const codes = [...new Set(parsed.rows.map((r) => r.employeeCode).filter((c): c is string => !!c))];

    const result = await this.db.withTenant(context.tenantId, async (client) => {
      const empRows = codes.length
        ? await client.query<{
            id: string;
            employee_code: string;
            date_of_joining: string | null;
            date_of_exit: string | null;
          }>(
            `SELECT id, employee_code, date_of_joining::text AS date_of_joining, date_of_exit::text AS date_of_exit
               FROM employees WHERE tenant_id = $1 AND employee_code = ANY($2::text[])`,
            [context.tenantId, codes],
          )
        : { rows: [] as Array<{ id: string; employee_code: string; date_of_joining: string | null; date_of_exit: string | null }> };

      const byCode = new Map<string, typeof empRows.rows>();
      for (const e of empRows.rows) {
        const list = byCode.get(e.employee_code) ?? [];
        list.push(e);
        byCode.set(e.employee_code, list);
      }

      const ids = empRows.rows.map((e) => e.id);
      const attRows = ids.length
        ? await client.query<{ employee_id: string; status: string }>(
            `SELECT employee_id, status FROM attendance_days
              WHERE tenant_id = $1 AND employee_id = ANY($2::uuid[])
                AND day_date BETWEEN $3::date AND $4::date`,
            [context.tenantId, ids, periodStart, periodEnd],
          )
        : { rows: [] as Array<{ employee_id: string; status: string }> };

      const storedByEmp = new Map<string, StoredCounts>();
      for (const row of attRows.rows) {
        const c =
          storedByEmp.get(row.employee_id) ??
          ({
            markedDays: 0,
            presentDays: 0,
            halfDays: 0,
            absentDays: 0,
            lopLeaveDays: 0,
            paidLeaveDays: 0,
            weeklyOffDays: 0,
            holidayDays: 0,
            onDutyDays: 0,
          } satisfies StoredCounts);
        c.markedDays += 1;
        switch (row.status) {
          case 'PRESENT':
          case 'WFH':
          case 'MATERNITY':
            c.presentDays += 1;
            break;
          case 'HALF_DAY':
            c.halfDays += 1;
            break;
          case 'ABSENT':
            c.absentDays += 1;
            break;
          case 'LOP_LEAVE':
            c.lopLeaveDays += 1;
            break;
          case 'PAID_LEAVE':
            c.paidLeaveDays += 1;
            break;
          case 'WEEKLY_OFF':
            c.weeklyOffDays += 1;
            break;
          case 'HOLIDAY':
            c.holidayDays += 1;
            break;
          case 'ON_DUTY':
            c.onDutyDays += 1;
            break;
        }
        storedByEmp.set(row.employee_id, c);
      }

      let matched = 0;
      let unknown = 0;
      let differenceCount = 0;
      const rows = parsed.rows.map((r) => {
        const matches = r.employeeCode ? (byCode.get(r.employeeCode) ?? []) : [];
        const employee = matches.length === 1 ? matches[0]! : null;
        if (employee) matched += 1;
        if (!employee) unknown += 1;
        const stored = employee ? (storedByEmp.get(employee.id) ?? {
          markedDays: 0, presentDays: 0, halfDays: 0, absentDays: 0,
          lopLeaveDays: 0, paidLeaveDays: 0, weeklyOffDays: 0, holidayDays: 0, onDutyDays: 0,
        }) : null;

        const differences: Array<{ code: string; message: string }> = [];
        if (!employee) {
          differences.push({
            code: matches.length > 1 ? 'AMBIGUOUS_CODE' : 'UNKNOWN_CODE',
            message: 'no single employee of this company carries this code; nothing was created',
          });
        }
        if (stored) {
          // Compare worked days on the payroll definition: present + half*0.5 + on duty.
          const storedWorked = stored.presentDays + stored.halfDays * 0.5 + stored.onDutyDays;
          if (r.workedDays !== null && Math.abs(r.workedDays - storedWorked) > 1e-9) {
            differences.push({
              code: 'WORKED_DAYS_DIFFER',
              message: 'stated worked days differ from the day marks stored for this month',
            });
          }
          const statedLop = r.lopDays;
          if (statedLop !== null && Math.abs(statedLop - (stored.absentDays + stored.lopLeaveDays)) > 1e-9) {
            differences.push({
              code: 'LOP_DAYS_DIFFER',
              message: 'stated LOP days differ from absent plus LOP-leave days stored for this month',
            });
          }
          if (r.leaves !== null && Math.abs(r.leaves - stored.paidLeaveDays) > 1e-9) {
            differences.push({
              code: 'LEAVE_DAYS_DIFFER',
              message: 'stated leave days differ from paid leave days stored for this month',
            });
          }
          if (r.weekend !== null && Math.abs(r.weekend - stored.weeklyOffDays) > 1e-9) {
            differences.push({
              code: 'WEEKEND_DAYS_DIFFER',
              message: 'stated weekend days differ from weekly-off days stored for this month',
            });
          }
        }
        const parserErrors = r.issues.filter((i) => i.severity === 'error').map((i) => i.code);
        const rowUsable = r.usableAsInput && !!employee && differences.length === 0;
        if (differences.length > 0 || parserErrors.length > 0) differenceCount += 1;

        return {
          row: r.row,
          employeeCode: r.employeeCode,
          employeeName: r.employeeName,
          employeeId: employee?.id ?? null,
          matchStatus: employee ? 'MATCHED' : matches.length > 1 ? 'AMBIGUOUS_CODE' : 'UNKNOWN_CODE',
          stated: {
            workedDays: r.workedDays,
            weekend: r.weekend,
            holidays: r.holidays,
            paidOff: r.paidOff,
            leaves: r.leaves,
            leaveAdjustment: r.leaveAdjustment,
            lopDays: r.lopDays,
            payableDays: r.payableDays,
            monthDays: r.monthDays,
          },
          computedPayableDays: r.computedPayableDays,
          stored,
          issues: r.issues,
          differences,
          usableForReconciliation: rowUsable,
        };
      });

      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'attendance.summary_previewed',
        entity: 'attendance_sheet',
        after: {
          periodMonth,
          sheetName: chosen!.name,
          rows: rows.length,
          matched,
          unknown,
          differenceCount,
        },
      });

      return {
        periodMonth,
        sheetName: chosen!.name,
        headerRow: parsed.headerRow,
        coverage: parsed.coverage,
        issues: parsed.issues,
        summary: { rows: rows.length, matched, unknown, rowsWithDifferences: differenceCount },
        note:
          'Preview and reconciliation only: nothing was written to attendance_days. ' +
          "The sheet's Payable Days is a check; a disagreement or stored-sheet mismatch must be resolved on the day sheet before payroll.",
        rows,
      };
    });

    return toJsonSafe(result);
  }
}
