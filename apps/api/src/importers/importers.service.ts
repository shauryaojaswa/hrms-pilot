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
import { assertSpreadsheetSafeText } from '../common/spreadsheet.js';
import { validateIfsc } from '../common/ifsc.js';
import type pg from 'pg';
import { importExcel, importGreytHR, importKeka, importXlsx, type ImportResult } from '@hrms/importers';
import { DatabaseService } from '../db/database.service.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import {
  normalizeTdsDeclaration,
  type NormalizedTdsDeclaration,
} from '../tds/tds-declaration.validation.js';

const IMPORTERS = {
  greytHR: importGreytHR,
  keka: importKeka,
  excel: importExcel,
} as const;

/**
 * Where the rows come from.
 *
 * `xlsx` is a real workbook; the others are the CSV an incumbent's export
 * produces.
 */
export type ImportSource = keyof typeof IMPORTERS | 'xlsx';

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
    payload: string | Buffer,
    options: { defaultLocationId?: string; validFrom?: string } = {},
  ): Promise<{ imported: Record<string, number>; skipped: number; errors: { row: number; message: string }[] }> {
    let result: ImportResult;
    if (source === 'xlsx') {
      // A real workbook: the same rows, the same column mappings, the same
      // row-level errors as the CSV importer.
      if (!Buffer.isBuffer(payload)) {
        throw new BadRequestException(
          'an .xlsx body is required (send the workbook itself as the request body)',
        );
      }
      try {
        result = await importXlsx(payload);
      } catch (error) {
        throw new BadRequestException(
          `the workbook could not be read: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    } else {
      const importer = IMPORTERS[source];
      if (!importer) {
        throw new BadRequestException(
          `unknown importer "${source}" (greytHR | keka | excel | xlsx)`,
        );
      }
      if (typeof payload !== 'string' || payload.trim().length === 0) {
        throw new BadRequestException('a CSV body is required');
      }
      result = importer(payload);
    }

    return this.write(context, result, options);
  }

  private async write(
    context: TenantContext,
    result: ImportResult,
    options: { defaultLocationId?: string; validFrom?: string },
  ): Promise<{ imported: Record<string, number>; skipped: number; errors: { row: number; message: string }[] }> {
    return this.db.withTenant(context.tenantId, async (client: pg.PoolClient) => {
      // A salary version belongs to a salary structure. A brand-new tenant has
      // none, so create a default one rather than silently inserting nothing.
      const structureId = await this.defaultStructureId(client, context.tenantId);
      let employees = 0;
      let salaryVersions = 0;
      let attendanceDays = 0;
      let bankAccounts = 0;
      let pendingBankAccounts = 0;
      let tdsDeclarations = 0;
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

        // The importer writes employees ITSELF, so it needs the same rule the
        // API has: a name a spreadsheet would read as a formula must not reach
        // the master, because it ends up in the statutory CSV. It is a ROW
        // error, not a refusal of the whole file.
        const importedName = String(employee.name ?? employee['fullName'] ?? code);
        try {
          assertSpreadsheetSafeText(code, 'employee code');
          assertSpreadsheetSafeText(importedName, 'name');
        } catch (error) {
          errors.push({
            row: 0,
            message: `employee ${code} was skipped: ${error instanceof Error ? error.message : String(error)}`,
          });
          continue;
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

        // F-23 (0093) non-overlap + assembler business-interval semantics:
        // a re-import of the same valid_from must never leave two overlapping
        // open rows (which previously inserted a duplicate open version and
        // tripped employee_salary_versions_no_overlap with 23P01).
        const sameDay = await client.query<{ id: string }>(
          `SELECT id FROM employee_salary_versions
            WHERE tenant_id = $1 AND employee_id = $2 AND valid_from = $3::date
            ORDER BY recorded_at DESC LIMIT 1`,
          [context.tenantId, employeeId, validFrom],
        );
        if (sameDay.rows[0]) {
          // Identical re-import is a pure no-op; a corrected file for the same
          // effective date updates that one version row in place so there is
          // still exactly one row per business effective date.
          await client.query(
            `UPDATE employee_salary_versions
                SET structure_id = $3::uuid, ctc_paisa = $4::bigint, components = $5::jsonb
              WHERE tenant_id = $1 AND id = $2
                AND NOT (ctc_paisa = $4::bigint AND components = $5::jsonb AND structure_id = $3::uuid)`,
            [
              context.tenantId,
              sameDay.rows[0].id,
              structureId,
              structure.ctcPaise,
              JSON.stringify(structure.components),
            ],
          );
          salaryVersions += 1;
          continue;
        }

        // Close business-open versions that started strictly before this version.
        await client.query(
          `UPDATE employee_salary_versions
              SET valid_to = ($3::date - interval '1 day')::date, recorded_until = now()
            WHERE tenant_id = $1 AND employee_id = $2 AND valid_to IS NULL AND valid_from < $3::date`,
          [context.tenantId, employeeId, validFrom],
        );
        // Tile before a later-starting version if one exists so business ranges
        // stay pairwise disjoint for both the assembler and the F-23 trigger.
        const nextRow = await client.query<{ valid_from: string | null }>(
          `SELECT (min(valid_from) - interval '1 day')::date::text AS valid_from
             FROM employee_salary_versions
            WHERE tenant_id = $1 AND employee_id = $2 AND valid_from > $3::date`,
          [context.tenantId, employeeId, validFrom],
        );
        await client.query(
          `INSERT INTO employee_salary_versions
             (tenant_id, employee_id, structure_id, ctc_paisa, components, valid_from, valid_to, created_by)
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::bigint, $5::jsonb, $6::date, $7::date, $8::uuid)`,
          [
            context.tenantId,
            employeeId,
            structureId,
            structure.ctcPaise,
            JSON.stringify(structure.components),
            validFrom,
            nextRow.rows[0]?.valid_from ?? null,
            context.userId,
          ],
        );
        salaryVersions += 1;
      }

      for (const day of result.attendanceDays) {
        const code = String(day.employeeCode ?? day.employee_code ?? '').trim();
        const employeeId = employeeIdByCode.get(code);
        if (!employeeId) {
          // An attendance row that matches no employee is a ROW ERROR, not a
          // silent skip and never a new employee. A mistyped code used to
          // become a person here: the importer created an employee for every
          // code it saw, so one character off in a sheet produced somebody
          // who then joined the payroll. The employee master is the only place
          // an employee may be created, and this row names the file row that
          // has to be fixed.
          errors.push({
            row: Number(day.row ?? 0),
            message:
              `attendance for "${code}" matches no employee - the row was NOT imported ` +
              'and no employee was created. Fix the employee_code in the file.',
          });
          continue;
        }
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

      // Bank accounts: arrive PENDING_APPROVAL and require a different user to approve.
      for (const ba of result.bankAccounts ?? []) {
        const code = String(ba.employeeCode ?? ba.employee_code ?? '').trim();
        const employeeId = employeeIdByCode.get(code);
        if (!employeeId) continue;
        const holder = String(ba.accountHolder ?? ba.account_holder ?? '').trim();
        const number = String(ba.accountNumber ?? ba.account_number ?? '').replace(/\s/g, '');
        const ifsc = String(ba.ifsc ?? '').trim().toUpperCase();
        if (holder.length === 0) { errors.push({ row: 0, message: `bank account for ${code}: accountHolder is required` }); continue; }
        if (!/^\d{6,25}$/.test(number)) { errors.push({ row: 0, message: `bank account for ${code}: accountNumber must be 6-25 digits` }); continue; }
        // The shape first, then the directory: a row that names no real branch
        // is reported on that row, and the rest of the file still imports.
        const ifscCheck = validateIfsc(ifsc);
        if (!ifscCheck.ok) { errors.push({ row: 0, message: `bank account for ${code}: ${ifscCheck.message}` }); continue; }

        const existing = await client.query<{ id: string }>(
          `SELECT id FROM employee_bank_accounts
            WHERE tenant_id = $1 AND employee_id = $2 AND account_number = $3 AND ifsc = $4`,
          [context.tenantId, employeeId, number, ifsc],
        );
        if (existing.rows[0]) { skipped += 1; continue; }

        await client.query(
          `INSERT INTO employee_bank_accounts
             (tenant_id, employee_id, account_holder, account_number, ifsc, bank_name, is_primary, status, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,coalesce($7,false),'PENDING_APPROVAL',$8)`,
          [
            context.tenantId,
            employeeId,
            holder,
            number,
            ifsc,
            ba.bankName ?? ba.bank_name ?? null,
            ba.isPrimary ?? ba.is_primary ?? true,
            context.userId,
          ],
        );
        bankAccounts += 1;
        pendingBankAccounts += 1;
      }

      // TDS declarations: validated strictly; an invalid one is refused.
      for (const td of result.tdsDeclarations ?? []) {
        const code = String(td.employeeCode ?? td.employee_code ?? '').trim();
        const employeeId = employeeIdByCode.get(code);
        if (!employeeId) continue;

        const body: Record<string, unknown> = {};
        if (td.regime) body.regime = String(td.regime).toUpperCase();
        const fy = td.financialYear ?? td.financial_year;
        if (fy) body.financialYear = fy;
        const rent = td.hraMonthlyRentPaise ?? td.hra_monthly_rent_paisa;
        if (rent !== undefined && rent !== null && rent !== '') body.hraMonthlyRentPaise = String(rent);
        const city = td.hraCity ?? td.hra_city;
        if (city !== undefined && city !== null) body.hraCity = city;
        const cc = td.childrenCount ?? td.children_count;
        if (cc !== undefined && cc !== null && cc !== '') body.childrenCount = Number(cc);
        const claims = td.annualClaims ?? td.annual_claims;
        if (claims) body.annualClaims = claims;
        for (const f of ['section80CPaise','section80DPaise','section80CCD1BPaise','section80GPaise','section80TTAPaise','section80EPaise','section80GGPaise']) {
          if (td[f] !== undefined && td[f] !== null && td[f] !== '') body[f] = String(td[f]);
        }
        const pei = td.previousEmployerIncomePaise ?? td.previous_employer_income_paisa;
        if (pei !== undefined && pei !== null && pei !== '') body.previousEmployerIncomePaise = String(pei);
        const pet = td.previousEmployerTdsPaise ?? td.previous_employer_tds_paisa;
        if (pet !== undefined && pet !== null && pet !== '') body.previousEmployerTdsPaise = String(pet);
        const nps = td.annualEmployerNpsPaise ?? td.annual_employer_nps_paisa;
        if (nps !== undefined && nps !== null && nps !== '') body.annualEmployerNpsPaise = String(nps);

        let declaration: NormalizedTdsDeclaration;
        try {
          declaration = normalizeTdsDeclaration(body);
        } catch (e: any) {
          errors.push({ row: 0, message: `TDS declaration for ${code}: ${e?.message ?? 'invalid'}` });
          continue;
        }

        // Idempotency: if an open declaration for the same year with identical
        // content already exists, do nothing.
        const existing = await client.query<{ id: string; regime: string; hra_monthly_rent_paisa: string | null; children_count: number; annual_claims: any; deductions: any; previous_employer_income_paisa: string; previous_employer_tds_paisa: string; annual_employer_nps_paisa: string }>(
          `SELECT id, regime, hra_monthly_rent_paisa, children_count, annual_claims, deductions,
                  previous_employer_income_paisa, previous_employer_tds_paisa, annual_employer_nps_paisa
             FROM tds_declarations
            WHERE tenant_id = $1 AND employee_id = $2 AND financial_year = $3 AND recorded_until IS NULL`,
          [context.tenantId, employeeId, declaration.financialYear],
        );
        if (existing.rows[0]) {
          const r = existing.rows[0];
          const same =
            r.regime === declaration.regime &&
            String(r.hra_monthly_rent_paisa ?? '') === String(declaration.hraMonthlyRentPaise ?? '') &&
            r.children_count === declaration.childrenCount &&
            JSON.stringify(r.annual_claims ?? {}) === JSON.stringify(declaration.annualClaims) &&
            JSON.stringify(r.deductions ?? {}) === JSON.stringify(declaration.deductions) &&
            String(r.previous_employer_income_paisa) === declaration.previousEmployerIncomePaise &&
            String(r.previous_employer_tds_paisa) === declaration.previousEmployerTdsPaise &&
            String(r.annual_employer_nps_paisa) === declaration.annualEmployerNpsPaise;
          if (same) { skipped += 1; continue; }
        }

        // Close the currently open version.
        await client.query(
          `UPDATE tds_declarations
              SET valid_to = current_date - 1,
                  recorded_until = now()
            WHERE tenant_id = $1 AND employee_id = $2 AND financial_year = $3
              AND recorded_until IS NULL AND valid_from < current_date`,
          [context.tenantId, employeeId, declaration.financialYear],
        );

        await client.query(
          `INSERT INTO tds_declarations
             (tenant_id, employee_id, regime, financial_year, hra_monthly_rent_paisa, hra_city,
              children_count, annual_claims, deductions, previous_employer_income_paisa,
              previous_employer_tds_paisa, annual_employer_nps_paisa, valid_from, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10, $11, $12, current_date, $13)
           ON CONFLICT (tenant_id, employee_id, financial_year, valid_from)
           DO UPDATE SET
             regime = EXCLUDED.regime,
             hra_monthly_rent_paisa = EXCLUDED.hra_monthly_rent_paisa,
             hra_city = EXCLUDED.hra_city,
             children_count = EXCLUDED.children_count,
             annual_claims = EXCLUDED.annual_claims,
             deductions = EXCLUDED.deductions,
             previous_employer_income_paisa = EXCLUDED.previous_employer_income_paisa,
             previous_employer_tds_paisa = EXCLUDED.previous_employer_tds_paisa,
             annual_employer_nps_paisa = EXCLUDED.annual_employer_nps_paisa,
             recorded_at = now(),
             recorded_until = NULL,
             valid_to = NULL,
             created_by = EXCLUDED.created_by`,
          [
            context.tenantId,
            employeeId,
            declaration.regime,
            declaration.financialYear,
            declaration.hraMonthlyRentPaise,
            declaration.hraCity,
            declaration.childrenCount,
            JSON.stringify(declaration.annualClaims),
            JSON.stringify(declaration.deductions),
            declaration.previousEmployerIncomePaise,
            declaration.previousEmployerTdsPaise,
            declaration.annualEmployerNpsPaise,
            context.userId,
          ],
        );
        tdsDeclarations += 1;
      }

      return {
        imported: { employees, salaryVersions, attendanceDays, bankAccounts, pendingBankAccounts, tdsDeclarations },
        skipped,
        errors,
      };
    });
  }
}
