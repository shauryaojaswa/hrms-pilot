/**
 * PER-DAY SALARY - a report over a frozen run, never a second calculation path.
 *
 * Both views read ONLY what the run froze:
 *   - `payroll_inputs_snapshot.payload` (the attendance summary, the day rows
 *     and the monthly component amounts the engine was given);
 *   - `payroll_lines` (the component amounts and traces the engine wrote);
 *   - `payroll_statements` (gross, deductions and net the run actually paid).
 *
 * RATE VIEW: per employee and earning component - the monthly amount, the
 * per-day rate (`monthly / divisor`), payable days, LOP days and the EARNED
 * amount from the component line itself. Nothing is recomputed for "earned".
 *
 * DAY VIEW: per employee and day of the period - date, status, paid weight
 * (1, 0.5, 0, or 0 outside service) and that day's share of the run's GROSS.
 * Each day's share is `floor(gross * weight / totalWeight)` in integer paise;
 * whatever integer remainder is left over is shown on its OWN row
 * (`ROUNDING_RESIDUAL`), so the rows for an employee add up to the run's
 * statement gross to the exact paisa. That is arithmetic over the frozen
 * statement for a spreadsheet layout - it is never fed back into payroll.
 */
import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import {
  CSV_CONTENT_TYPE,
  PDF_CONTENT_TYPE,
  XLSX_CONTENT_TYPE,
  renderTableCsv,
  renderTablePdf,
  renderTableXlsx,
  type TabularModel,
} from '@hrms/tabular-export';
import { createHash } from 'node:crypto';
import { writeAuditLog } from '../audit/audit-log.js';
import { isUuid } from '../common/validation.js';
import { DatabaseService } from '../db/database.service.js';
import type { TenantContext } from '../tenancy/tenant-context.js';

export const PER_DAY_EMPLOYEE_LIMIT = 2000;
/** A PDF of more day rows than this is refused (XLSX/CSV still work). */
export const PER_DAY_PDF_ROW_LIMIT = 6000;

export type PerDayFormat = 'json' | 'csv' | 'xlsx' | 'pdf';

interface SnapshotPayload {
  attendance?: Record<string, number> | null;
  days?: Array<{ date: string; status?: string }> | null;
  monthly?: Record<string, string> | null;
  joinDate?: string | null;
  exitDate?: string | null;
}

function weightForStatus(status: string): string {
  const s = status.toUpperCase();
  if (s === 'HALF_DAY' || s === 'HALF' || s === 'HALF_PAID' || s === 'HD') return '0.5';
  if (s === 'PRESENT' || s === 'P' || s === 'WEEKLY_OFF' || s === 'WO' || s === 'HOLIDAY' || s === 'H' || s === 'PAID_LEAVE' || s === 'PL' || s === 'ON_DUTY' || s === 'OD' || s === 'CL' || s === 'EL' || s === 'SL') {
    return '1';
  }
  return '0';
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

function calendarDates(start: string, end: string): string[] {
  const out: string[] = [];
  let t = Date.parse(`${start}T00:00:00Z`);
  const last = Date.parse(`${end}T00:00:00Z`);
  while (t <= last) {
    const d = new Date(t);
    out.push(`${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`);
    t += 86_400_000;
  }
  return out;
}

@Injectable()
export class PerDaySalaryService {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  async report(
    context: TenantContext,
    runId: string,
    options: { view?: string; format?: string; employeeId?: string },
  ): Promise<
    | { kind: 'json'; body: unknown }
    | { kind: 'file'; filename: string; contentType: string; body: Buffer; sha256: string }
  > {
    if (!isUuid(runId)) throw new BadRequestException('run id must be a uuid');
    const view = options.view === undefined ? 'rate' : options.view;
    if (view !== 'rate' && view !== 'day') throw new BadRequestException("view must be 'rate' or 'day'");
    const format = (options.format ?? 'json') as PerDayFormat;
    if (!['json', 'csv', 'xlsx', 'pdf'].includes(format)) {
      throw new BadRequestException('format must be json, csv, xlsx or pdf');
    }
    if (options.employeeId !== undefined && !isUuid(options.employeeId)) {
      throw new BadRequestException('employeeId must be a uuid');
    }

    return this.db.withTenant(context.tenantId, async (client) => {
      const runRows = await client.query<{
        id: string;
        status: string;
        result_hash: string | null;
        tenant_name: string;
        start_date: string;
        end_date: string;
        manifest: any;
      }>(
        `SELECT r.id, r.status, r.result_hash, t.name AS tenant_name,
                p.start_date::text AS start_date, p.end_date::text AS end_date, r.manifest
           FROM payroll_runs r
           JOIN payroll_periods p ON p.tenant_id = r.tenant_id AND p.id = r.period_id
           JOIN tenants t ON t.id = r.tenant_id
          WHERE r.tenant_id = $1 AND r.id = $2`,
        [context.tenantId, runId],
      );
      const run = runRows.rows[0];
      if (!run) throw new NotFoundException('payroll run not found');

      const params: unknown[] = [context.tenantId, runId];
      let empFilter = '';
      if (options.employeeId) {
        params.push(options.employeeId);
        empFilter = ` AND s.employee_id = $${params.length}`;
      }
      const statements = await client.query<{
        employee_id: string;
        employee_code: string;
        full_name: string;
        gross_paisa: string;
        net_paisa: string;
      }>(
        `SELECT s.employee_id, e.employee_code, e.full_name,
                s.gross_paisa::text AS gross_paisa, s.net_paisa::text AS net_paisa
           FROM payroll_statements s
           JOIN employees e ON e.tenant_id = s.tenant_id AND e.id = s.employee_id
          WHERE s.tenant_id = $1 AND s.run_id = $2${empFilter}
          ORDER BY e.employee_code
          LIMIT ${PER_DAY_EMPLOYEE_LIMIT + 1}`,
        params,
      );
      if (statements.rows.length > PER_DAY_EMPLOYEE_LIMIT) {
        throw new BadRequestException(
          `this run has more than ${PER_DAY_EMPLOYEE_LIMIT} employees in this selection; narrow by employeeId or split the report`,
        );
      }
      if (statements.rows.length === 0) {
        throw new NotFoundException('no computed statements exist for this run and employee selection');
      }

      const snapshots = await client.query<{ employee_id: string; payload: SnapshotPayload }>(
        `SELECT employee_id, payload FROM payroll_inputs_snapshot
          WHERE tenant_id = $1 AND run_id = $2`,
        [context.tenantId, runId],
      );
      const snapshotByEmp = new Map(snapshots.rows.map((s) => [s.employee_id, s.payload]));

      const lines = await client.query<{
        employee_id: string;
        component_code: string;
        kind: string;
        amount_paisa: string;
        trace: any;
      }>(
        `SELECT employee_id, component_code, kind, amount_paisa::text AS amount_paisa, trace
           FROM payroll_lines
          WHERE tenant_id = $1 AND run_id = $2 AND kind = 'EARNING'
          ORDER BY employee_id, component_code`,
        [context.tenantId, runId],
      );
      const linesByEmp = new Map<string, typeof lines.rows>();
      for (const line of lines.rows) {
        const list = linesByEmp.get(line.employee_id) ?? [];
        list.push(line);
        linesByEmp.set(line.employee_id, list);
      }

      const locked = run.status === 'LOCKED' || run.status === 'PUBLISHED';
      const policy = run.manifest?.policy ?? {};
      const divisor = Number(policy.lopDivisor ?? 30);
      const lopModel = String(policy.lopModel ?? 'FIXED_DIVISOR');

      const rateRows: Array<Record<string, unknown>> = [];
      const dayRows: Array<Record<string, unknown>> = [];

      for (const s of statements.rows) {
        const payload = snapshotByEmp.get(s.employee_id) ?? {};
        const att = payload.attendance ?? {};
        const num = (key: string) => Number(att[key] ?? 0);
        const present = num('presentDays');
        const halfDays = num('halfDays');
        const weeklyOff = num('weeklyOffDays');
        const holiday = num('holidayDays');
        const paidLeave = num('paidLeaveDays');
        const onDuty = num('onDutyDays');
        const lopDays = num('absentDays') + num('lopLeaveDays');
        const basisPayableDays =
          lopModel === 'FIXED_DIVISOR' ? divisor - lopDays : (present + weeklyOff + holiday + paidLeave + onDuty) + halfDays * 0.5;

        const empLines = linesByEmp.get(s.employee_id) ?? [];
        for (const line of empLines) {
          const monthlyText = String(line.trace?.inputs?.monthlyPaise ?? payload.monthly?.[line.component_code] ?? line.amount_paisa);
          const monthlyPaise = /^\d+$/.test(monthlyText) ? BigInt(monthlyText) : BigInt(line.amount_paisa);
          // Per-day rate in paise (two decimals shown for display), exact division.
          const ratePaise = divisor > 0 ? monthlyPaise / BigInt(divisor) : 0n;
          rateRows.push({
            employeeCode: s.employee_code,
            fullName: s.full_name,
            componentCode: line.component_code,
            monthlyPaise: monthlyPaise.toString(),
            perDayRatePaise: ratePaise.toString(),
            payableDays: basisPayableDays,
            calendarPayableDays: (present + weeklyOff + holiday + paidLeave + onDuty) + halfDays * 0.5,
            lopDays,
            earnedPaise: line.amount_paisa,
          });
        }

        // Day view: frozen day rows (or calendar fallback labelled NOT_ON_SHEET).
        const frozenDays = new Map<string, string>();
        for (const d of payload.days ?? []) {
          if (d && typeof d.date === 'string') frozenDays.set(d.date, String(d.status ?? 'UNKNOWN'));
        }
        const joinDate = payload.joinDate ? String(payload.joinDate).slice(0, 10) : null;
        const exitDate = payload.exitDate ? String(payload.exitDate).slice(0, 10) : null;
        const dates = calendarDates(run.start_date, run.end_date);
        const entries: Array<{ date: string; status: string; weightHundredths: number }> = dates.map((date) => {
          const outside = (joinDate !== null && date < joinDate) || (exitDate !== null && date > exitDate);
          const status = outside ? 'OUTSIDE_SERVICE' : (frozenDays.get(date) ?? 'NOT_ON_SHEET');
          const weightText = outside ? '0' : weightForStatus(status);
          const weightHundredths = weightText === '1' ? 100 : weightText === '0.5' ? 50 : 0;
          return { date, status, weightHundredths };
        });

        const gross = BigInt(s.gross_paisa);
        const totalWeight = entries.reduce((sum, e) => sum + e.weightHundredths, 0);
        let allocated = 0n;
        for (const entry of entries) {
          const share =
            totalWeight > 0 ? (gross * BigInt(entry.weightHundredths)) / BigInt(totalWeight) : 0n;
          allocated += share;
          dayRows.push({
            employeeCode: s.employee_code,
            fullName: s.full_name,
            date: entry.date,
            status: entry.status,
            paidWeight: entry.weightHundredths === 100 ? '1' : entry.weightHundredths === 50 ? '0.5' : '0',
            earnedPaise: share.toString(),
            kind: 'DAY',
          });
        }
        // The residual goes on its OWN line, so day rows + residual === statement gross.
        const residual = gross - allocated;
        dayRows.push({
          employeeCode: s.employee_code,
          fullName: s.full_name,
          date: run.end_date,
          status: 'RESIDUAL',
          paidWeight: '',
          earnedPaise: residual.toString(),
          kind: 'ROUNDING_RESIDUAL',
        });
      }

      const provenance = [
        `run=${run.id}`,
        `status=${run.status}`,
        `period=${run.start_date}..${run.end_date}`,
        ...(run.result_hash ? [`runHash=${run.result_hash}`] : []),
      ];

      if (format === 'json') {
        return {
          kind: 'json',
          body: {
            runId: run.id,
            view,
            locked,
            summary:
              view === 'rate'
                ? {
                    rows: rateRows.length,
                    employees: statements.rows.length,
                    // Σ earned in the rate view is EARNINGS lines only; the
                    // statement's gross also includes non-component lines -
                    // so report both numbers explicitly rather than implying
                    // they are identical when they are not.
                    componentsTotalPaise: rateRows.reduce((t, r) => t + BigInt(String(r.earnedPaise)), 0n).toString(),
                    statementGrossPaise: statements.rows.reduce((t, r) => t + BigInt(r.gross_paisa), 0n).toString(),
                  }
                : (() => {
                    const totalPaise = dayRows.reduce((t, r) => t + BigInt(String(r.earnedPaise)), 0n).toString();
                    const statementGrossPaise = statements.rows.reduce((t, r) => t + BigInt(r.gross_paisa), 0n).toString();
                    return { rows: dayRows.length, employees: statements.rows.length, totalPaise, statementGrossPaise, tiesToStatement: totalPaise === statementGrossPaise };
                  })(),
            rows: view === 'rate' ? rateRows : dayRows,
          },
        };
      }

      const isRate = view === 'rate';
      if (!isRate && format === 'pdf' && dayRows.length > PER_DAY_PDF_ROW_LIMIT) {
        throw new BadRequestException(
          `this day view holds ${dayRows.length} rows and the PDF limit is ${PER_DAY_PDF_ROW_LIMIT}; download XLSX or CSV, or narrow with employeeId`,
        );
      }

      const model: TabularModel = {
        companyName: run.tenant_name,
        title: isRate ? 'Per-day salary (rate view)' : 'Per-day salary (day view)',
        subtitle: `Period ${run.start_date} to ${run.end_date}; run ${run.id}`,
        metaLines: [
          ...provenance,
          isRate
            ? 'Earned is the run component line; per-day rate = monthly / divisor. Basis payable days = divisor - LOP (FIXED_DIVISOR).'
            : 'Day earned = statement gross allocated by paid weight; each employee has one ROUNDING_RESIDUAL row so rows sum to statement gross.',
        ],
        watermark: locked ? undefined : 'DRAFT - not final',
        columns: isRate
          ? [
              { key: 'employeeCode', header: 'Employee code' },
              { key: 'fullName', header: 'Employee name' },
              { key: 'componentCode', header: 'Component' },
              { key: 'monthlyPaise', header: 'Monthly (Rs.)', format: 'paise' },
              { key: 'perDayRatePaise', header: 'Per-day rate (Rs.)', format: 'paise' },
              { key: 'payableDays', header: 'Payable days (basis)' },
              { key: 'lopDays', header: 'LOP days' },
              { key: 'earnedPaise', header: 'Earned (Rs.)', format: 'paise' },
            ]
          : [
              { key: 'employeeCode', header: 'Employee code' },
              { key: 'fullName', header: 'Employee name' },
              { key: 'date', header: 'Date' },
              { key: 'status', header: 'Status' },
              { key: 'paidWeight', header: 'Paid weight' },
              { key: 'earnedPaise', header: 'Earned (Rs.)', format: 'paise' },
            ],
        rows: isRate ? rateRows : dayRows,
      };

      let body: Buffer;
      let contentType: string;
      if (format === 'csv') {
        body = Buffer.from(renderTableCsv(model, 100_000), 'utf8');
        contentType = CSV_CONTENT_TYPE;
      } else if (format === 'xlsx') {
        body = await renderTableXlsx(model, isRate ? 'Rate' : 'Day', 100_000);
        contentType = XLSX_CONTENT_TYPE;
      } else {
        body = await renderTablePdf(model, 100_000);
        contentType = PDF_CONTENT_TYPE;
      }

      const sha256 = createHash('sha256').update(body).digest('hex');
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'payroll.per_day_salary_exported',
        entity: 'payroll_run',
        entityId: runId,
        after: { view, format, employeeId: options.employeeId ?? null, rows: isRate ? rateRows.length : dayRows.length, sha256 },
      });

      return {
        kind: 'file',
        filename: `per-day-${view}-${runId.slice(0, 8)}${locked ? '' : '-DRAFT'}.${format}`,
        contentType,
        body,
        sha256,
      };
    });
  }
}
