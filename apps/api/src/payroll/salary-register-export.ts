/**
 * THE SALARY REGISTER OF A RUN, AS A FILE.
 *
 * Two kinds of file exist for a run, and they never look alike:
 *
 *   FINAL   only for a LOCKED run. It carries the company name, the period,
 *           the run id and hash, who locked it and when, page numbers, a
 *           totals row and NO watermark. Re-downloading it produces the
 *           exact same bytes (the generic export pins its timestamps).
 *   DRAFT   for any run that is not locked. The same figures and columns,
 *           watermarked `DRAFT - not final` on every page of the PDF and in
 *           the CSV header, so a draft can never be mistaken for the money
 *           that was finalised.
 *
 * The figures come from `payroll_statements` and `payroll_lines` - the money
 * that was actually computed and frozen - never from a re-calculation.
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
import { writeAuditLog } from '../audit/audit-log.js';
import { isUuid } from '../common/validation.js';
import { DatabaseService } from '../db/database.service.js';
import { BrandingService } from '../branding/branding.service.js';
import type { TenantContext } from '../tenancy/tenant-context.js';

/** The 2,000-employee bound on in-process report files (O10). */
export const REGISTER_ROW_LIMIT = 2000;

export type RegisterFormat = 'csv' | 'xlsx' | 'pdf';

interface StatementRow {
  employee_id: string;
  employee_code: string;
  full_name: string;
  gross_paisa: string;
  deductions_paisa: string;
  net_paisa: string;
}

interface LineRow {
  employee_id: string;
  component_code: string;
  kind: string;
  amount_paisa: string;
}

/** The component columns of a per-company layout, when one is configured. */
interface LayoutSetting {
  version?: unknown;
  columns?: Array<{ code?: unknown; header?: unknown }>;
}

@Injectable()
export class SalaryRegisterExportService {
  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(BrandingService) private readonly branding: BrandingService,
  ) {}

  async export(
    context: TenantContext,
    runId: string,
    format: RegisterFormat,
  ): Promise<{ filename: string; contentType: string; body: Buffer; sha256: string; locked: boolean }> {
    if (!isUuid(runId)) throw new BadRequestException('run id must be a uuid');
    if (!['csv', 'xlsx', 'pdf'].includes(format)) throw new BadRequestException('format must be csv, xlsx or pdf');

    // The company logo for the PDF, fetched BEFORE opening our own withTenant
    // transaction (logoBytes opens its own tenant transaction, and withTenant
    // is not re-entrant). Only PDF uses it (CSV/XLSX stay byte-identical), and
    // an unavailable/unconfigured object store never fails a money export —
    // the register then renders its clean text-only header instead.
    let logo: { bytes: Uint8Array } | undefined;
    if (format === 'pdf') {
      try {
        const found = await this.branding.logoBytes(context);
        if (
          found &&
          (found.contentType === 'image/png' || found.contentType === 'image/jpeg') &&
          found.body.length > 0
        ) {
          logo = { bytes: new Uint8Array(found.body) };
        }
      } catch {
        logo = undefined;
      }
    }

    return this.db.withTenant(context.tenantId, async (client) => {
      const runRows = await client.query<{
        id: string;
        status: string;
        run_kind: string;
        result_hash: string | null;
        snapshot_hash: string | null;
        locked_at: Date | null;
        locked_by_name: string | null;
        tenant_name: string;
        start_date: string;
        end_date: string;
        year: number;
        month: number;
      }>(
        `SELECT r.id, r.status, r.run_kind, r.result_hash, r.snapshot_hash, r.locked_at,
                u.full_name AS locked_by_name, t.name AS tenant_name,
                p.start_date::text AS start_date, p.end_date::text AS end_date, p.year, p.month
           FROM payroll_runs r
           JOIN payroll_periods p ON p.tenant_id = r.tenant_id AND p.id = r.period_id
           JOIN tenants t ON t.id = r.tenant_id
           LEFT JOIN users u ON u.tenant_id = r.tenant_id AND u.id = COALESCE(r.approved_by, r.created_by)
          WHERE r.tenant_id = $1 AND r.id = $2`,
        [context.tenantId, runId],
      );
      const run = runRows.rows[0];
      if (!run) throw new NotFoundException('payroll run not found');

      const statements = await client.query<StatementRow>(
        `SELECT s.employee_id, e.employee_code, e.full_name,
                s.gross_paisa::text AS gross_paisa, s.deductions_paisa::text AS deductions_paisa,
                s.net_paisa::text AS net_paisa
           FROM payroll_statements s
           JOIN employees e ON e.tenant_id = s.tenant_id AND e.id = s.employee_id
          WHERE s.tenant_id = $1 AND s.run_id = $2
          ORDER BY e.employee_code
          LIMIT ${REGISTER_ROW_LIMIT + 1}`,
        [context.tenantId, runId],
      );
      if (statements.rows.length > REGISTER_ROW_LIMIT) {
        throw new BadRequestException(
          `this run has more than ${REGISTER_ROW_LIMIT} employees; a register for that many employees must be rendered by the worker, which is not built yet`,
        );
      }

      const lines = await client.query<LineRow>(
        `SELECT employee_id, component_code, kind, amount_paisa::text AS amount_paisa
           FROM payroll_lines
          WHERE tenant_id = $1 AND run_id = $2
          ORDER BY seq`,
        [context.tenantId, runId],
      );

      // The component columns: a per-company layout from tenant_settings when
      // one is set, otherwise every earning/deduction component in the run,
      // in the order the lines were posted.
      const layoutRows = await client.query<{ value: LayoutSetting }>(
        `SELECT value FROM tenant_settings
          WHERE tenant_id = $1 AND key = 'salary_register_layout' AND recorded_until IS NULL
          ORDER BY valid_from DESC, recorded_at DESC LIMIT 1`,
        [context.tenantId],
      );
      const columns = buildComponentColumns(layoutRows.rows[0]?.value, lines.rows);

      // Per employee, sum each component into its column. EARNINGS and
      // DEDUCTIONS both add positively in their own column, so the gross and
      // deduction columns explain the net to the paisa.
      const byEmployee = new Map<string, Map<string, bigint>>();
      for (const line of lines.rows) {
        const key = componentKey(line.component_code, line.kind);
        let map = byEmployee.get(line.employee_id);
        if (!map) {
          map = new Map();
          byEmployee.set(line.employee_id, map);
        }
        map.set(key, (map.get(key) ?? 0n) + BigInt(line.amount_paisa));
      }

      const rows = statements.rows.map((s) => {
        const row: Record<string, unknown> = {
          employeeCode: s.employee_code,
          fullName: s.full_name,
        };
        const amounts = byEmployee.get(s.employee_id);
        for (const col of columns) {
          row[col.key] = amounts?.get(col.key)?.toString() ?? '0';
        }
        row.grossPaise = s.gross_paisa;
        row.deductionsPaise = s.deductions_paisa;
        row.netPaise = s.net_paisa;
        return row;
      });

      // Totals are computed by SUM over bigint paise from the STATEMENTS, so
      // the register's total row ties to the run to the last paisa.
      let totalGross = 0n;
      let totalDeductions = 0n;
      let totalNet = 0n;
      for (const s of statements.rows) {
        totalGross += BigInt(s.gross_paisa);
        totalDeductions += BigInt(s.deductions_paisa);
        totalNet += BigInt(s.net_paisa);
      }
      const totals: Record<string, unknown> = {
        grossPaise: totalGross.toString(),
        deductionsPaise: totalDeductions.toString(),
        netPaise: totalNet.toString(),
      };
      for (const col of columns) {
        let sum = 0n;
        for (const r of rows) sum += BigInt(String(r[col.key] ?? '0'));
        totals[col.key] = sum.toString();
      }

      const locked = run.status === 'LOCKED' || run.status === 'PUBLISHED';
      const periodLabel = `${run.start_date} to ${run.end_date}`;
      const runHash = run.result_hash ?? run.snapshot_hash ?? 'not recorded';
      const tabular: TabularModel = {
        ...(logo ? { logo } : {}),
        companyName: run.tenant_name,
        title: `Salary register ${periodLabel}`,
        subtitle: `Run kind: ${run.run_kind}; status: ${run.status}`,
        metaLines: [
          `Period: ${periodLabel}`,
          `Run id: ${run.id}`,
          `Run hash: ${runHash}`,
          locked
            ? `Finalized: locked at ${run.locked_at ? new Date(run.locked_at).toISOString() : 'recorded as locked'}`
            : 'Status: not locked - this is NOT a final salary register',
          `Employees: ${statements.rows.length}`,
        ],
        watermark: locked ? undefined : 'DRAFT - not final',
        columns: [
          { key: 'employeeCode', header: 'Employee code' },
          { key: 'fullName', header: 'Employee name' },
          ...columns.map((col) => ({
            key: col.key,
            header: col.header,
            format: 'paise' as const,
          })),
          { key: 'grossPaise', header: 'Gross pay', format: 'paise' },
          { key: 'deductionsPaise', header: 'Deductions', format: 'paise' },
          { key: 'netPaise', header: 'Net pay', format: 'paise' },
        ],
        rows,
        totals,
        footerLines: [
          `Run id: ${run.id}`,
          `Run hash: ${runHash}`,
          locked && run.locked_at
            ? `Finalized by ${run.locked_by_name ?? 'the approver'} on ${new Date(run.locked_at).toISOString()}`
            : 'Not finalized: this run is not locked.',
        ],
      };

      let body: Buffer;
      let contentType: string;
      if (format === 'csv') {
        body = Buffer.from(renderTableCsv(tabular), 'utf8');
        contentType = CSV_CONTENT_TYPE;
      } else if (format === 'xlsx') {
        body = await renderTableXlsx(tabular, 'Salary register');
        contentType = XLSX_CONTENT_TYPE;
      } else {
        body = await renderTablePdf(tabular);
        contentType = PDF_CONTENT_TYPE;
      }

      const sha256 = (await import('node:crypto')).createHash('sha256').update(body).digest('hex');
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'payroll.salary_register_exported',
        entity: 'payroll_run',
        entityId: runId,
        after: {
          format,
          locked,
          rows: rows.length,
          totalNetPaise: totalNet.toString(),
          logoEmbedded: Boolean(logo),
          sha256,
        },
      });

      return {
        filename: `salary-register-${run.year}-${String(run.month).padStart(2, '0')}${locked ? '' : '-DRAFT'}.${format}`,
        contentType,
        body,
        sha256,
        locked,
      };
    });
  }
}

function componentKey(code: string, kind: string): string {
  return kind === 'DEDUCTION' ? `DED:${code}` : `ERN:${code}`;
}

function buildComponentColumns(
  setting: LayoutSetting | undefined,
  lines: LineRow[],
): Array<{ key: string; code: string; header: string }> {
  if (setting && Array.isArray(setting.columns) && setting.columns.length > 0) {
    const out: Array<{ key: string; code: string; header: string }> = [];
    for (const entry of setting.columns) {
      if (!entry || typeof entry.code !== 'string' || typeof entry.header !== 'string') continue;
      const code = entry.code;
      // The setting names codes without a kind prefix; an earning column
      // and a deduction column are distinct.
      const isDeduction = /^DED:/.test(code);
      const bare = code.replace(/^(DED|ERN):/, '');
      out.push({
        key: componentKey(bare, isDeduction ? 'DEDUCTION' : 'EARNING'),
        code: bare,
        header: entry.header,
      });
    }
    if (out.length > 0) return out;
  }
  const seen = new Map<string, { key: string; code: string; header: string }>();
  for (const line of lines) {
    if (line.kind !== 'EARNING' && line.kind !== 'DEDUCTION') continue;
    const key = componentKey(line.component_code, line.kind);
    if (!seen.has(key)) {
      seen.set(key, {
        key,
        code: line.component_code,
        header: line.kind === 'DEDUCTION' ? `${line.component_code} (ded.)` : line.component_code,
      });
    }
  }
  return [...seen.values()].sort((a, b) => a.code.localeCompare(b.code) || a.key.localeCompare(b.key));
}
