import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { parsePerquisiteAndLtaItems } from '@hrms/payroll-engine';
import { writeAuditLog } from '../audit/audit-log.js';
import { isUuid } from '../common/validation.js';
import { DatabaseService } from '../db/database.service.js';
import type { TenantContext } from '../tenancy/tenant-context.js';

function requireIsoDate(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new BadRequestException(`${field} must be a YYYY-MM-DD date`);
  }
  return value;
}

@Injectable()
export class PerquisitesService {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  async get(context: TenantContext, employeeId: string, periodStart?: string, periodEnd?: string): Promise<Record<string, unknown>> {
    if (!isUuid(employeeId)) throw new BadRequestException('employeeId must be a uuid');
    const ps = requireIsoDate(periodStart, 'periodStart');
    const pe = requireIsoDate(periodEnd, 'periodEnd');
    return this.db.withTenant(context.tenantId, async (client) => {
      const rows = await client.query(
        `SELECT employee_id, period_start::text AS period_start, period_end::text AS period_end, items, updated_at
           FROM employee_perquisite_inputs
          WHERE tenant_id = $1 AND employee_id = $2 AND period_start = $3::date AND period_end = $4::date`,
        [context.tenantId, employeeId, ps, pe],
      );
      const items = rows.rows[0]?.items ?? [];
      return {
        employeeId,
        periodStart: ps,
        periodEnd: pe,
        items,
        present: rows.rows.length > 0,
        verification: { status: 'UNVERIFIED', note: 'Perquisite/LTA declaration inputs recorded in HRMS; valuation follows Rule 15 / Rule 278 but Form 123/130 layouts are UNVERIFIED.' },
      };
    });
  }

  async save(context: TenantContext, employeeId: string, body: unknown): Promise<Record<string, unknown>> {
    if (!isUuid(employeeId)) throw new BadRequestException('employeeId must be a uuid');
    const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const ps = requireIsoDate(b.periodStart, 'periodStart');
    const pe = requireIsoDate(b.periodEnd, 'periodEnd');
    if (ps > pe) throw new BadRequestException('periodStart must be on or before periodEnd');

    const parsed = parsePerquisiteAndLtaItems(b.items);
    if (parsed.errors.length > 0) {
      throw new BadRequestException({ code: 'PERQUISITE_INPUT_INVALID', issues: parsed.errors.slice(0, 100), message: 'perquisite/LTA items failed validation' });
    }
    // Store canonical integer-string paise JSON (validated shape re-serialised
    // so every bigint paise field is an integer string, never a float).
    const canonicalItems = JSON.parse(
      JSON.stringify(b.items, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)),
    );

    return this.db.withTenant(context.tenantId, async (client) => {
      const emp = await client.query(`SELECT id FROM employees WHERE tenant_id = $1 AND id = $2`, [context.tenantId, employeeId]);
      if (emp.rows.length === 0) throw new NotFoundException('employee not found');

      const saved = await client.query(
        `INSERT INTO employee_perquisite_inputs (tenant_id, employee_id, period_start, period_end, items, created_by)
         VALUES ($1,$2,$3::date,$4::date,$5::jsonb,$6)
         ON CONFLICT (tenant_id, employee_id, period_start, period_end)
         DO UPDATE SET items = EXCLUDED.items, updated_at = now()
         RETURNING id, employee_id, period_start::text AS period_start, period_end::text AS period_end, items`,
        [context.tenantId, employeeId, ps, pe, JSON.stringify(canonicalItems), context.userId ?? null],
      );
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId ?? null,
        action: 'payroll.perquisite_inputs_saved',
        entity: 'employee_perquisite_inputs',
        entityId: saved.rows[0].id,
        after: {
          employeeId,
          periodStart: ps,
          periodEnd: pe,
          itemCount: Array.isArray(canonicalItems) ? canonicalItems.length : 0,
          kinds: Array.isArray(b.items) ? b.items.map((x) => String((x as Record<string, unknown> | null)?.['kind'] ?? '')) : [],
        },
      });
      return {
        employeeId,
        periodStart: ps,
        periodEnd: pe,
        items: saved.rows[0].items,
        validation: { perquisiteCount: parsed.perquisites.length, ltaClaimCount: parsed.ltaClaims.length },
        verification: { status: 'UNVERIFIED' },
      };
    });
  }
}
