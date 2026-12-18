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
    return this.db.withTenant(context.tenantId, async (client: pg.PoolClient) => {
      const statement = await client.query<{
        result: Record<string, unknown>;
        gross_paisa: string;
      }>(
        `SELECT result, gross_paisa
           FROM payroll_statements
          WHERE tenant_id = $1 AND run_id = $2 AND employee_id = $3`,
        [context.tenantId, runId, employeeId],
      );
      const row = statement.rows[0];
      if (!row || !row.result) {
        throw new NotFoundException(
          'no computed payslip for this employee and run (the run may predate payslip storage)',
        );
      }

      const employee = await client.query<{
        employee_code: string;
        full_name: string;
        date_of_joining: string;
        designation_id: string | null;
        department_id: string | null;
        location_id: string;
      }>(
        `SELECT employee_code, full_name, date_of_joining, designation_id, department_id, location_id
           FROM employees WHERE tenant_id = $1 AND id = $2`,
        [context.tenantId, employeeId],
      );
      const person = employee.rows[0];
      if (!person) throw new NotFoundException('employee not found');

      const location = await client.query<{ name: string; entity_id: string }>(
        `SELECT name, entity_id FROM work_locations WHERE tenant_id = $1 AND id = $2`,
        [context.tenantId, person.location_id],
      );
      const entity = await client.query<{
        name: string;
        pan: string | null;
        gstin: string | null;
        pf_code: string | null;
        esi_code: string | null;
        address: { lines?: string[] } | null;
      }>(
        `SELECT name, pan, gstin, pf_code, esi_code, address
           FROM legal_entities WHERE tenant_id = $1 AND id = $2`,
        [context.tenantId, location.rows[0]?.entity_id ?? ''],
      );

      const run = await client.query<{ period_id: string }>(
        `SELECT period_id FROM payroll_runs WHERE tenant_id = $1 AND id = $2`,
        [context.tenantId, runId],
      );
      const period = await client.query<{ year: number; month: number; start_date: string; end_date: string }>(
        `SELECT year, month, start_date, end_date FROM payroll_periods
          WHERE tenant_id = $1 AND id = $2`,
        [context.tenantId, run.rows[0]?.period_id ?? ''],
      );
      const p = period.rows[0];

      const designation = person.designation_id
        ? (
            await client.query<{ name: string }>(
              `SELECT name FROM designations WHERE tenant_id = $1 AND id = $2`,
              [context.tenantId, person.designation_id],
            )
          ).rows[0]?.name
        : undefined;
      const department = person.department_id
        ? (
            await client.query<{ name: string }>(
              `SELECT name FROM departments WHERE tenant_id = $1 AND id = $2`,
              [context.tenantId, person.department_id],
            )
          ).rows[0]?.name
        : undefined;

      const result = revivePaise(row.result) as unknown as PayrollResult;

      const input: PayslipInput = {
        employee: {
          employeeCode: person.employee_code,
          fullName: person.full_name,
          designation,
          department,
          location: location.rows[0]?.name,
          dateOfJoining: String(person.date_of_joining),
        },
        period: {
          year: p?.year ?? 0,
          month: p?.month ?? 0,
          label: p ? `${MONTHS[p.month - 1]} ${p.year}` : '',
          periodStart: String(p?.start_date ?? ''),
          periodEnd: String(p?.end_date ?? ''),
        },
        company: {
          name: entity.rows[0]?.name ?? '',
          addressLines: entity.rows[0]?.address?.lines,
          gstin: entity.rows[0]?.gstin ?? undefined,
          pan: entity.rows[0]?.pan ?? undefined,
          pfCode: entity.rows[0]?.pf_code ?? undefined,
          esiCode: entity.rows[0]?.esi_code ?? undefined,
        },
        result,
        rulePackVersions: result.rulePackVersions,
      };

      return { model: buildPayslipModel(input), input };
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
