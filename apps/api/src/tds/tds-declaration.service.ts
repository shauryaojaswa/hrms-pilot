/**
 * Employee TDS declarations.
 *
 * Storage is versioned history (like salary versions): recording a declaration
 * closes the previous open row for the same employee + financial year and
 * inserts the new one. The current declaration is the row with
 * `recorded_until IS NULL`.
 *
 * `declarationToTdsInput` is the 1:1 bridge to the payroll engine's TdsInput:
 * the snapshot assembler can spread it into the TDS section of an employee
 * snapshot without reinterpreting any field.
 */
import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { paise, type Paise } from '@hrms/money';
import type { ExemptionKind, TdsDeductions, TdsInput } from '@hrms/payroll-engine';
import { DatabaseService } from '../db/database.service.js';
import { writeAuditLog } from '../audit/audit-log.js';
import { ValidationError } from '../common/validation.js';
import type { ActorKind, TenantContext } from '../tenancy/tenant-context.js';
import { TdsWindowService } from './tds-window.service.js';
import {
  currentFinancialYear,
  normalizeTdsDeclaration,
  requireFinancialYear,
  type NormalizedTdsDeclaration,
  type Regime,
} from './tds-declaration.validation.js';

/** One row of `tds_declarations`, as the pg driver returns it. */
type TdsDeclarationRow = {
  id: string;
  employee_id: string;
  regime: Regime;
  financial_year: string;
  hra_monthly_rent_paisa: string | null;
  hra_city: string | null;
  children_count: number;
  annual_claims: Record<string, string>;
  deductions: Record<string, string>;
  previous_employer_income_paisa: string;
  previous_employer_tds_paisa: string;
  annual_employer_nps_paisa: string;
  valid_from: string;
  valid_to: string | null;
  recorded_at: Date;
  recorded_until: Date | null;
};

/** The API shape (API-CONTRACT.md `TdsDeclaration`), money as paise strings. */
export type TdsDeclarationResource = {
  id: string;
  employeeId: string;
  regime: Regime;
  financialYear: string;
  hraMonthlyRentPaise: string | null;
  hraCity: string | null;
  childrenCount: number;
  annualClaims: Record<string, string>;
  section80CPaise: string;
  section80DPaise: string;
  section80CCD1BPaise: string;
  section80GPaise: string;
  section80TTAPaise: string;
  section80EPaise: string;
  section80GGPaise: string;
  previousEmployerIncomePaise: string;
  previousEmployerTdsPaise: string;
  annualEmployerNpsPaise: string;
  validFrom: string;
  validTo: string | null;
  recordedAt: string;
  recordedUntil: string | null;
};

function isoOrNull(value: Date | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

function toResource(row: TdsDeclarationRow): TdsDeclarationResource {
  const deductions = row.deductions ?? {};
  return {
    id: row.id,
    employeeId: row.employee_id,
    regime: row.regime,
    financialYear: row.financial_year,
    hraMonthlyRentPaise:
      row.hra_monthly_rent_paisa === null ? null : String(row.hra_monthly_rent_paisa),
    hraCity: row.hra_city,
    childrenCount: row.children_count,
    annualClaims: row.annual_claims ?? {},
    section80CPaise: deductions['80C'] ?? '0',
    section80DPaise: deductions['80D'] ?? '0',
    section80CCD1BPaise: deductions['80CCD1B'] ?? '0',
    section80GPaise: deductions['80G'] ?? '0',
    section80TTAPaise: deductions['80TTA'] ?? '0',
    section80EPaise: deductions['80E'] ?? '0',
    section80GGPaise: deductions['80GG'] ?? '0',
    previousEmployerIncomePaise: String(row.previous_employer_income_paisa),
    previousEmployerTdsPaise: String(row.previous_employer_tds_paisa),
    annualEmployerNpsPaise: String(row.annual_employer_nps_paisa),
    validFrom: row.valid_from,
    validTo: row.valid_to,
    recordedAt: row.recorded_at instanceof Date ? row.recorded_at.toISOString() : String(row.recorded_at),
    recordedUntil: isoOrNull(row.recorded_until),
  };
}

/**
 * The part of `TdsInput` an employee declaration supplies. The YTD figures,
 * months elapsed and monthly exemptions come from the payroll run, not here.
 */
export function declarationToTdsInput(
  declaration: TdsDeclarationResource,
): Pick<
  TdsInput,
  | 'regime'
  | 'hra'
  | 'childrenCount'
  | 'annualClaims'
  | 'deductions'
  | 'previousEmployerIncomePaise'
  | 'previousEmployerTdsPaise'
  | 'annualEmployerNpsPaise'
> {
  const annualClaims: Partial<Record<ExemptionKind, Paise>> = {};
  for (const [kind, amount] of Object.entries(declaration.annualClaims)) {
    annualClaims[kind as ExemptionKind] = paise(amount);
  }

  const deductions: TdsDeductions = {
    section80C: paise(declaration.section80CPaise),
    section80D: paise(declaration.section80DPaise),
    section80CCD1B: paise(declaration.section80CCD1BPaise),
    section80G: paise(declaration.section80GPaise),
    section80TTA: paise(declaration.section80TTAPaise),
    section80E: paise(declaration.section80EPaise),
    section80GG: paise(declaration.section80GGPaise),
  };

  return {
    regime: declaration.regime,
    hra:
      declaration.hraMonthlyRentPaise === null
        ? null
        : { monthlyRentPaise: paise(declaration.hraMonthlyRentPaise), city: declaration.hraCity ?? '' },
    childrenCount: declaration.childrenCount,
    annualClaims,
    deductions,
    previousEmployerIncomePaise: paise(declaration.previousEmployerIncomePaise),
    previousEmployerTdsPaise: paise(declaration.previousEmployerTdsPaise),
    annualEmployerNpsPaise: paise(declaration.annualEmployerNpsPaise),
  };
}

const SELECT_COLUMNS = `id, employee_id, regime, financial_year, hra_monthly_rent_paisa, hra_city,
  children_count, annual_claims, deductions, previous_employer_income_paisa,
  previous_employer_tds_paisa, annual_employer_nps_paisa, valid_from, valid_to,
  recorded_at, recorded_until`;

@Injectable()
export class TdsDeclarationsService {
  // Explicit @Inject: esbuild emits no design:paramtypes metadata.
  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(TdsWindowService) private readonly window: TdsWindowService,
  ) {}

  /** The current declaration (open row), else the latest recorded one for the year. */
  async get(
    context: TenantContext,
    employeeId: string,
    financialYear?: string,
  ): Promise<TdsDeclarationResource> {
    const year = this.parseYear(financialYear);
    return this.db.withTenant(context.tenantId, async (client) => {
      const { rows } = await client.query<TdsDeclarationRow>(
        `SELECT ${SELECT_COLUMNS}
           FROM tds_declarations
          WHERE tenant_id = $1 AND employee_id = $2 AND financial_year = $3
          ORDER BY (recorded_until IS NULL) DESC, valid_from DESC, recorded_at DESC
          LIMIT 1`,
        [context.tenantId, employeeId, year],
      );
      const row = rows[0];
      if (!row) {
        throw new NotFoundException(`no TDS declaration for employee ${employeeId} in ${year}`);
      }
      return toResource(row);
    });
  }

  /**
   * Record a new declaration version; the previous open one is closed.
   *
   * `actorKind` decides what the audit trail keeps:
   *
   *   `TENANT_USER`    the officer who recorded it - the whole declaration is
   *                     kept, because the officer's own act IS the record.
   *   `EMPLOYEE_SELF`  the employee declaring their own figures - the audit
   *                     row keeps the FACT (who, when, which year, which
   *                     regime, from which day) and not the rupee amounts.
   *                     The self surface's own rule: an audit row cannot be
   *                     withdrawn when the person leaves, so it does not
   *                     carry what the declaration row already holds.
   *
   * The WINDOW is checked inside the same transaction as the write: a window
   * that closed a second ago must refuse this declaration, and one that
   * closes a second later must not.
   */
  async record(
    context: TenantContext,
    employeeId: string,
    body: unknown,
    options: { actorKind?: ActorKind } = {},
  ): Promise<TdsDeclarationResource> {
    const declaration = this.parse(body);
    const actorKind = options.actorKind ?? 'TENANT_USER';
    return this.db.withTenant(context.tenantId, async (client) => {
      const employee = await client.query<{ id: string }>(
        `SELECT id FROM employees WHERE tenant_id = $1 AND id = $2`,
        [context.tenantId, employeeId],
      );
      if (employee.rows.length === 0) throw new NotFoundException('employee not found');

      // The window is the employer's deadline. A declaration filed after it
      // closed is refused, and the refusal names the day it closed.
      await this.window.assertAcceptsDeclarations(
        client,
        context.tenantId,
        declaration.financialYear,
      );

      // Close the currently open version. A declaration recorded today
      // supersedes yesterday's; earlier rows keep their own dates. The row
      // that is closed is the one that was in force BEFORE the new one, so
      // it ends the day before the new declaration begins.
      await client.query(
        `UPDATE tds_declarations
            SET valid_to = $4::date - 1,
                recorded_until = now()
          WHERE tenant_id = $1 AND employee_id = $2 AND financial_year = $3
            AND recorded_until IS NULL AND valid_from < $4::date`,
        [context.tenantId, employeeId, declaration.financialYear, declaration.validFrom],
      );

      // A same-day re-declaration corrects that day's row instead of keeping two.
      const { rows } = await client.query<TdsDeclarationRow>(
        `INSERT INTO tds_declarations
           (tenant_id, employee_id, regime, financial_year, hra_monthly_rent_paisa, hra_city,
            children_count, annual_claims, deductions, previous_employer_income_paisa,
            previous_employer_tds_paisa, annual_employer_nps_paisa, valid_from, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10, $11, $12, $13::date, $14)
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
           created_by = EXCLUDED.created_by
         RETURNING ${SELECT_COLUMNS}`,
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
          declaration.validFrom,
          context.userId,
        ],
      );
      const row = rows[0]!;
      const resource = toResource(row);

      if (actorKind === 'EMPLOYEE_SELF') {
        // The FACT of the declaration, not its rupee amounts.
        await writeAuditLog(client, {
          tenantId: context.tenantId,
          actorId: context.userId,
          action: 'tds.declaration.self_declared',
          entity: 'tds_declaration',
          entityId: row.id,
          after: {
            actorKind: 'EMPLOYEE_SELF',
            financialYear: declaration.financialYear,
            validFrom: declaration.validFrom,
            regime: declaration.regime,
          },
        });
      } else {
        await writeAuditLog(client, {
          tenantId: context.tenantId,
          actorId: context.userId,
          action: 'tds.declaration.recorded',
          entity: 'tds_declaration',
          entityId: row.id,
          after: resource,
        });
      }
      return resource;
    });
  }

  private parseYear(value: string | undefined): string {
    if (value === undefined || value === '') return currentFinancialYear();
    try {
      return requireFinancialYear(value, 'financialYear');
    } catch (error) {
      if (error instanceof ValidationError) throw new BadRequestException(error.message);
      throw error;
    }
  }

  private parse(body: unknown): NormalizedTdsDeclaration {
    try {
      return normalizeTdsDeclaration(body);
    } catch (error) {
      if (error instanceof ValidationError) throw new BadRequestException(error.message);
      throw error;
    }
  }
}
