/**
 * Bulk import — how 200 employees arrive at once.
 *
 * The importers package turns an incumbent's export (greytHR, Keka, Excel) into
 * rows; this module writes those rows through the SAME tables the UI writes to,
 * so a manually added employee and an imported one are indistinguishable.
 *
 * Idempotent by construction: re-importing the same file reports what was
 * already there and writes nothing twice.
 */
import { BadRequestException, Injectable, Inject } from '@nestjs/common';
import type pg from 'pg';
import { importExcel, importGreytHR, importKeka, type ImportResult } from '@hrms/importers';
import { DatabaseService } from '../db/database.service.js';
import type { TenantContext } from '../tenancy/tenant-context.js';

const IMPORTERS = {
  greytHR: importGreytHR,
  keka: importKeka,
  excel: importExcel,
} as const;

export type ImportSource = keyof typeof IMPORTERS;

/**
 * A CTC becomes a structure with a 50/50 basic/special-allowance split.
 *
 * Basic at 50% keeps the excluded allowances under half of remuneration, so the
 * Code on Wages 50% add-back never triggers on a default import — and a payroll
 * manager can re-cut the split afterwards. Monthly = CTC ÷ 12 (integer
 * division; the remainder is ignored, and the version can be edited).
 */
function structureFromCtc(ctcPaise: string): {
  ctcPaise: string;
  components: { components: unknown[]; monthly: Record<string, string> };
} {
  const ctc = BigInt(ctcPaise);
  const monthly = ctc / 12n;
  const basic = (monthly / 2n) as bigint;
  const special = (monthly - basic) as bigint;
  return {
    ctcPaise: ctcPaise,
    components: {
      components: [
        {
          code: 'BASIC',
          name: 'Basic',
          kind: 'EARNING',
          source: 'FIXED',
          rounding: 'PAISE_HALF_UP',
          prorate: true,
          balancing: false,
          character: 'BASIC',
          exemptUnder: 'NONE',
        },
        {
          code: 'SPECIAL_ALLOWANCE',
          name: 'Special Allowance',
          kind: 'EARNING',
          source: 'FIXED',
          rounding: 'PAISE_HALF_UP',
          prorate: true,
          balancing: false,
          character: 'SPECIAL_ALLOWANCE',
          exemptUnder: 'NONE',
        },
      ],
      monthly: { BASIC: basic.toString(), SPECIAL_ALLOWANCE: special.toString() },
    },
  };
}

@Injectable()
export class ImportersService {
  /** The tenant's default salary structure, created if it has none. */
  private async defaultStructureId(client: pg.PoolClient, tenantId: string): Promise<string> {
    const existing = await client.query<{ id: string }>(
      `SELECT id FROM salary_structures WHERE tenant_id = $1 ORDER BY created_at LIMIT 1`,
      [tenantId],
    );
    if (existing.rows[0]) return existing.rows[0].id;
    const created = await client.query<{ id: string }>(
      `INSERT INTO salary_structures (tenant_id, name, status) VALUES ($1, 'Default', 'PUBLISHED') RETURNING id`,
      [tenantId],
    );
    return created.rows[0]!.id;
  }
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  async import(
    context: TenantContext,
    source: ImportSource,
    csv: string,
    options: { defaultLocationId?: string; validFrom?: string } = {},
  ): Promise<{ imported: Record<string, number>; skipped: number; errors: { row: number; message: string }[] }> {
    const importer = IMPORTERS[source];
    if (!importer) {
      throw new BadRequestException(`unknown importer "${source}" (greytHR | keka | excel)`);
    }
    if (typeof csv !== 'string' || csv.trim().length === 0) {
      throw new BadRequestException('a CSV body is required');
    }

    const result: ImportResult = importer(csv);

    return this.db.withTenant(context.tenantId, async (client: pg.PoolClient) => {
      // A salary version belongs to a salary structure. A brand-new tenant has
      // none, so create a default one rather than silently inserting nothing.
      const structureId = await this.defaultStructureId(client, context.tenantId);
      let employees = 0;
      let salaryVersions = 0;
      let attendanceDays = 0;
      let skipped = 0;
      const errors = [...result.errors];

      // Locations are resolved (or created) by state, so imported employees land
      // in the right statutory jurisdiction — PT/LWF follow the work location.
      const locationForState = new Map<string, string>();
      const fallbackLocation = async (): Promise<string> => {
        if (options.defaultLocationId) return options.defaultLocationId;
        const existing = await client.query<{ id: string }>(
          `SELECT id FROM work_locations WHERE tenant_id = $1 ORDER BY created_at LIMIT 1`,
          [context.tenantId],
        );
        if (existing.rows[0]) return existing.rows[0].id;
        const entity = await client.query<{ id: string }>(
          `SELECT id FROM legal_entities WHERE tenant_id = $1 ORDER BY created_at LIMIT 1`,
          [context.tenantId],
        );
        if (!entity.rows[0]) {
          throw new BadRequestException(
            'no legal entity configured — create one before importing employees',
          );
        }
        const created = await client.query<{ id: string }>(
          `INSERT INTO work_locations (tenant_id, entity_id, name, state_code)
           VALUES ($1, $2, 'Imported', 'MH') RETURNING id`,
          [context.tenantId, entity.rows[0].id],
        );
        return created.rows[0]!.id;
      };

      const employeeIdByCode = new Map<string, string>();
      for (const employee of result.employees) {
        const code = String(employee.employeeCode ?? employee.employee_code ?? '').trim();
        if (code.length === 0) {
          errors.push({ row: 0, message: 'employee without a code was skipped' });
          continue;
        }

        const existing = await client.query<{ id: string }>(
          `SELECT id FROM employees WHERE tenant_id = $1 AND employee_code = $2`,
          [context.tenantId, code],
        );
        if (existing.rows[0]) {
          employeeIdByCode.set(code, existing.rows[0].id);
          skipped += 1;
          continue;
        }

        const state = String(employee.stateCode ?? employee.state_code ?? 'MH').toUpperCase();
        let locationId = locationForState.get(state);
        if (!locationId) {
          const found = await client.query<{ id: string }>(
            `SELECT id FROM work_locations WHERE tenant_id = $1 AND state_code = $2 ORDER BY created_at LIMIT 1`,
            [context.tenantId, state],
          );
          locationId = found.rows[0]?.id ?? (await fallbackLocation());
          locationForState.set(state, locationId);
        }

        const inserted = await client.query<{ id: string }>(
          `INSERT INTO employees
             (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining,
              location_id, status, statutory_flags)
           VALUES ($1, $2, $3, coalesce($4::date, '1990-01-01'), $5, coalesce($6::date, '2026-04-01'),
                   $7, 'ACTIVE', '{}'::jsonb)
           ON CONFLICT (tenant_id, employee_code) DO NOTHING
           RETURNING id`,
          [
            context.tenantId,
            code,
            String(employee.name ?? employee['fullName'] ?? code),
            employee.dateOfBirth ?? employee.date_of_birth ?? null,
            String(employee.gender ?? 'MALE').toUpperCase(),
            employee.dateOfJoining ?? employee.date_of_joining ?? null,
            locationId,
          ],
        );
        if (inserted.rows[0]) {
          employeeIdByCode.set(code, inserted.rows[0].id);
          employees += 1;
        } else {
          skipped += 1;
        }
      }

      for (const version of result.salaryVersions) {
        const code = String(version.employeeCode ?? version.employee_code ?? '').trim();
        const employeeId = employeeIdByCode.get(code);
        const ctc = version.ctcPaise ?? version.ctc_paise;
        if (!employeeId || !ctc) continue;

        const structure = structureFromCtc(String(ctc));
        const validFrom = String(
          version.validFrom ?? version.valid_from ?? options.validFrom ?? '2026-04-01',
        );

        // The ChangeSet rule: close whatever was open before this version.
        await client.query(
          `UPDATE employee_salary_versions
              SET valid_to = ($3::date - interval '1 day')::date, recorded_until = now()
            WHERE tenant_id = $1 AND employee_id = $2 AND valid_to IS NULL AND valid_from < $3::date`,
          [context.tenantId, employeeId, validFrom],
        );
        await client.query(
          `INSERT INTO employee_salary_versions
             (tenant_id, employee_id, structure_id, ctc_paisa, components, valid_from, created_by)
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::bigint, $5::jsonb, $6::date, $7::uuid)`,
          [
            context.tenantId,
            employeeId,
            structureId,
            structure.ctcPaise,
            JSON.stringify(structure.components),
            validFrom,
            context.userId,
          ],
        );
        salaryVersions += 1;
      }

      for (const day of result.attendanceDays) {
        const code = String(day.employeeCode ?? day.employee_code ?? '').trim();
        const employeeId = employeeIdByCode.get(code);
        if (!employeeId) continue;
        const written = await client.query(
          `INSERT INTO attendance_days
             (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version)
           VALUES ($1, $2, $3::date, $4, $5, $6, 'import')
           ON CONFLICT (tenant_id, employee_id, day_date) DO NOTHING`,
          [
            context.tenantId,
            employeeId,
            day.date ?? day.day_date,
            String(day.status).toUpperCase(),
            Number(day.workedMinutes ?? day.worked_minutes ?? 0),
            Number(day.otMinutes ?? day.ot_minutes ?? 0),
          ],
        );
        if (written.rowCount === 1) attendanceDays += 1;
        else skipped += 1;
      }

      return { imported: { employees, salaryVersions, attendanceDays }, skipped, errors };
    });
  }
}
