/**
 * Payslips.
 *
 * A payslip is generated long after a run is computed, and it must say exactly
 * what was said at the time — including the per-line trace that answers "why is
 * my professional tax ₹200?". The engine result is stored on the statement for
 * this reason (migration 0011); this module turns it back into a payslip.
 */
import { Injectable, NotFoundException, Inject } from '@nestjs/common';
import type pg from 'pg';
import type { PayrollResult } from '@hrms/payroll-engine';
import {
  buildPayslipModel,
  type PayslipInput,
  type PayslipModel,
} from '@hrms/payslip';
import { DatabaseService } from '../db/database.service.js';
import type { TenantContext } from '../tenancy/tenant-context.js';

/**
 * The stored result has money as integer strings (JSON cannot carry bigint).
 * Every field named *Paise is money, so the revival is mechanical.
 */
export function revivePaise(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(revivePaise);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (key.endsWith('Paise') && typeof item === 'string' && /^-?\d+$/.test(item)) {
        out[key] = BigInt(item);
      } else if (/Paise$/.test(key) && Array.isArray(item)) {
        out[key] = item.map(revivePaise);
      } else {
        out[key] = revivePaise(item);
      }
    }
    return out;
  }
  return value;
}

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

@Injectable()
export class PayslipService {
  constructor(
    // Explicit @Inject: esbuild does not emit design:paramtypes metadata.
    @Inject(DatabaseService) private readonly db: DatabaseService,
  ) {}

  async build(
    context: TenantContext,
    employeeId: string,
    runId: string,
  ): Promise<{ model: PayslipModel; input: PayslipInput }> {
    const items = await this.buildMany(context, [employeeId], runId);
    const found = items[0];
    if (!found) {
      throw new NotFoundException(
        'no computed payslip for this employee and run (the run may predate payslip storage)',
      );
    }
    return { model: found.model, input: found.input };
  }

  /**
   * Batch variant of `build` for run-level ZIP archives.
   *
   * `build` performs ~8 sequential queries per employee inside its own tenant
   * transaction; calling it in a loop for ~90 payslips made ~900 round-trips and
   * pushed the synchronous archive request past CloudFront's origin response
   * timeout (HTTP 504). This loads every requested payslip's inputs in ONE
   * tenant transaction and ONE set-based query, returning items in the exact
   * order of `employeeIds` with the identical model to `build`.
   */
  async buildMany(
    context: TenantContext,
    employeeIds: string[],
    runId: string,
  ): Promise<Array<{ employeeId: string; model: PayslipModel; input: PayslipInput }>> {
    if (employeeIds.length === 0) return [];
    return this.db.withTenant(context.tenantId, async (client: pg.PoolClient) => {
      const res = await client.query<{
        employee_id: string;
        result: Record<string, unknown> | null;
        employee_code: string;
        full_name: string;
        date_of_joining: unknown;
        location_name: string | null;
        entity_name: string | null;
        entity_pan: string | null;
        entity_gstin: string | null;
        entity_pf_code: string | null;
        entity_esi_code: string | null;
        entity_address: { lines?: string[] } | null;
        period_year: number | null;
        period_month: number | null;
        period_start: unknown;
        period_end: unknown;
        designation_name: string | null;
        department_name: string | null;
      }>(
        `SELECT s.employee_id, s.result,
                e.employee_code, e.full_name, e.date_of_joining,
                l.name AS location_name,
                le.name AS entity_name, le.pan AS entity_pan, le.gstin AS entity_gstin,
                le.pf_code AS entity_pf_code, le.esi_code AS entity_esi_code,
                le.address AS entity_address,
                p.year AS period_year, p.month AS period_month,
                p.start_date AS period_start, p.end_date AS period_end,
                d.name AS designation_name, dp.name AS department_name
           FROM payroll_statements s
           JOIN employees e ON e.tenant_id = s.tenant_id AND e.id = s.employee_id
      LEFT JOIN work_locations l ON l.tenant_id = e.tenant_id AND l.id = e.location_id
      LEFT JOIN legal_entities le ON le.tenant_id = l.tenant_id AND le.id = l.entity_id
      LEFT JOIN payroll_runs r ON r.tenant_id = s.tenant_id AND r.id = s.run_id
      LEFT JOIN payroll_periods p ON p.tenant_id = r.tenant_id AND p.id = r.period_id
      LEFT JOIN designations d ON d.tenant_id = e.tenant_id AND d.id = e.designation_id
      LEFT JOIN departments dp ON dp.tenant_id = e.tenant_id AND dp.id = e.department_id
          WHERE s.tenant_id = $1 AND s.run_id = $2 AND s.employee_id = ANY($3::uuid[])`,
        [context.tenantId, runId, employeeIds],
      );

      const byEmployee = new Map<string, PayslipModel>();
      const byEmployeeInput = new Map<string, PayslipInput>();
      for (const row of res.rows) {
        if (!row.result) continue;
        const result = revivePaise(row.result) as unknown as PayrollResult;
        const month = row.period_month ?? 0;
        const year = row.period_year ?? 0;
        const hasPeriod = row.period_year !== null && row.period_month !== null;
        const input: PayslipInput = {
          employee: {
            employeeCode: row.employee_code,
            fullName: row.full_name,
            designation: row.designation_name ?? undefined,
            department: row.department_name ?? undefined,
            location: row.location_name ?? undefined,
            dateOfJoining: String(row.date_of_joining),
          },
          period: {
            year,
            month,
            label: hasPeriod ? `${MONTHS[month - 1]} ${year}` : '',
            periodStart: row.period_start != null ? String(row.period_start) : '',
            periodEnd: row.period_end != null ? String(row.period_end) : '',
          },
          company: {
            name: row.entity_name ?? '',
            addressLines: row.entity_address?.lines,
            gstin: row.entity_gstin ?? undefined,
            pan: row.entity_pan ?? undefined,
            pfCode: row.entity_pf_code ?? undefined,
            esiCode: row.entity_esi_code ?? undefined,
          },
          result,
          rulePackVersions: result.rulePackVersions,
        };
        byEmployeeInput.set(row.employee_id, input);
        byEmployee.set(row.employee_id, buildPayslipModel(input));
      }

      const out: Array<{ employeeId: string; model: PayslipModel; input: PayslipInput }> = [];
      for (const id of employeeIds) {
        const model = byEmployee.get(id);
        const input = byEmployeeInput.get(id);
        if (model && input) out.push({ employeeId: id, model, input });
      }
      return out;
    });
  }

  async list(context: TenantContext, employeeId: string): Promise<Array<{
    runId: string;
    year: number;
    month: number;
    label: string;
    grossPaisa: string;
    deductionsPaisa: string;
    netPaisa: string;
  }>> {
    return this.db.withTenant(context.tenantId, async (client: pg.PoolClient) => {
      const rows = await client.query<{
        run_id: string;
        year: number;
        month: number;
        gross_paisa: string;
        deductions_paisa: string;
        net_paisa: string;
      }>(
        `SELECT s.run_id, p.year, p.month, s.gross_paisa, s.deductions_paisa, s.net_paisa
           FROM payroll_statements s
           JOIN payroll_runs r ON r.tenant_id = s.tenant_id AND r.id = s.run_id
           JOIN payroll_periods p ON p.tenant_id = r.tenant_id AND p.id = r.period_id
          WHERE s.tenant_id = $1 AND s.employee_id = $2
          ORDER BY p.year DESC, p.month DESC, r.created_at DESC`,
        [context.tenantId, employeeId],
      );
      const MONTHS = [
        'January', 'February', 'March', 'April', 'May', 'June',
        'July', 'August', 'September', 'October', 'November', 'December',
      ];
      return rows.rows.map((row) => ({
        runId: row.run_id,
        year: row.year,
        month: row.month,
        label: `${MONTHS[row.month - 1]} ${row.year}`,
        grossPaisa: String(row.gross_paisa),
        deductionsPaisa: String(row.deductions_paisa),
        netPaisa: String(row.net_paisa),
      }));
    });
  }
}
