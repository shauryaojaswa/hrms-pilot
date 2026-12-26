/**
 * THE COMPANY'S SALARY COMPONENT CATALOGUE (O5).
 *
 * A component used to exist only inside an employee's salary version: the
 * same code could mean different things for two employees, and there was no
 * company-wide vocabulary to author a formula against. `salary_components` is
 * that vocabulary, and this service is its only writer.
 *
 * VERSIONS, NOT EDITS
 *
 * A catalogue entry is effective-dated. A change is a NEW row with a new id
 * that closes the previous version the day before it starts (`valid_to =
 * validFrom - 1`); the old row keeps its amounts, its formula and its history.
 * Nothing here ever updates a closed row, and the database grants no DELETE.
 *
 * THE STARTER SET IS ONE LIST, IN TWO PLACES
 *
 * The migration (0086) seeds the tenants that existed when it ran; this
 * module seeds a tenant created afterwards - on its first read or its first
 * write. `STARTER_SALARY_COMPONENTS` below is that list, and the migration's
 * seed block is its SQL twin.
 *
 * EVERY FORMULA IS CHECKED BEFORE IT IS SAVED
 *
 * A new or changed component is put through `assertValidComponentDag` against
 * the rest of the effective catalogue: a circular formula, or one naming a
 * code that does not exist, is a 400 at save time - never a payroll-day
 * surprise.
 */
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type pg from 'pg';
import type { ComponentDef, ExemptionKind, RoundingPolicy, WageCharacter } from '@hrms/payroll-engine';
import { writeAuditLog } from '../audit/audit-log.js';
import { isDateString } from '../common/validation.js';
import { DatabaseService } from '../db/database.service.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import {
  assertValidComponentDag,
  normalizeComponentCode,
  toComponentDef,
  validateSalaryComponentInput,
  type SalaryComponentInput,
  type SalaryComponentKind,
  type SalaryComponentSource,
} from './salary-components.validation.js';

/** A catalogue row, as the API hands it out. */
export interface SalaryComponent {
  id: string;
  code: string;
  label: string;
  kind: SalaryComponentKind;
  source: SalaryComponentSource;
  formula: string | null;
  rounding: RoundingPolicy;
  prorate: boolean;
  balancing: boolean;
  /** The WageCharacter, under the API's field name. */
  character: WageCharacter;
  exemptUnder: ExemptionKind;
  exportColumn: string | null;
  /** A bigint, as a string: the API never hands out a number that may not fit. */
  sortOrder: string;
  active: boolean;
  validFrom: string;
  validTo: string | null;
}

/**
 * THE STARTER SET.
 *
 * The owner's own component vocabulary at the time the catalogue was built.
 * The order is the order a company sees them in, and the rows are exactly the
 * rows the seed block of migration 0086 writes.
 */
export const STARTER_SALARY_COMPONENTS: readonly SalaryComponentInput[] = [
  {
    code: 'BASIC',
    label: 'Basic + DA',
    kind: 'EARNING',
    source: 'FIXED',
    formula: null,
    rounding: 'PAISE_HALF_UP',
    prorate: true,
    balancing: false,
    character: 'BASIC',
    exemptUnder: 'NONE',
    exportColumn: null,
    sortOrder: 10,
  },
  {
    code: 'STIPEND',
    label: 'Stipend',
    kind: 'EARNING',
    source: 'FIXED',
    formula: null,
    rounding: 'PAISE_HALF_UP',
    prorate: true,
    balancing: false,
    // Variable pay is not wages; a stipend is an ordinary allowance, so it
    // carries the ordinary character.
    character: 'SPECIAL_ALLOWANCE',
    exemptUnder: 'NONE',
    exportColumn: null,
    sortOrder: 20,
  },
  {
    code: 'HRA',
    label: 'HRA',
    kind: 'EARNING',
    source: 'FIXED',
    formula: null,
    rounding: 'PAISE_HALF_UP',
    prorate: true,
    balancing: false,
    // Clause (f) house rent allowance (second proviso item), not house accommodation.
    character: 'HRA',
    exemptUnder: 'HRA',
    exportColumn: null,
    sortOrder: 30,
  },
  {
    code: 'MOBILE',
    label: 'Mobile',
    kind: 'EARNING',
    source: 'FIXED',
    formula: null,
    rounding: 'PAISE_HALF_UP',
    prorate: true,
    balancing: false,
    character: 'SPECIAL_ALLOWANCE',
    exemptUnder: 'NONE',
    exportColumn: null,
    sortOrder: 40,
  },
  {
    code: 'TA',
    label: 'TA',
    kind: 'EARNING',
    source: 'FIXED',
    formula: null,
    rounding: 'PAISE_HALF_UP',
    prorate: true,
    balancing: false,
    character: 'CONVEYANCE',
    exemptUnder: 'NONE',
    exportColumn: null,
    sortOrder: 50,
  },
  {
    code: 'WASHING_ALLOWANCE',
    label: 'Washing Allowance',
    kind: 'EARNING',
    source: 'FIXED',
    formula: null,
    rounding: 'PAISE_HALF_UP',
    prorate: true,
    balancing: false,
    character: 'SPECIAL_EXPENSE',
    exemptUnder: 'NONE',
    exportColumn: null,
    sortOrder: 60,
  },
  {
    code: 'OTHER',
    label: 'Other earning',
    kind: 'EARNING',
    source: 'FIXED',
    formula: null,
    rounding: 'PAISE_HALF_UP',
    prorate: true,
    balancing: false,
    character: 'SPECIAL_ALLOWANCE',
    exemptUnder: 'NONE',
    exportColumn: null,
    sortOrder: 70,
  },
  {
    code: 'STATUTORY_BONUS',
    label: 'Statutory_ Bonus',
    kind: 'EARNING',
    source: 'FIXED',
    formula: null,
    rounding: 'PAISE_HALF_UP',
    prorate: true,
    balancing: false,
    character: 'STATUTORY_BONUS',
    exemptUnder: 'NONE',
    exportColumn: null,
    sortOrder: 80,
  },
  {
    code: 'EMP_PF',
    label: 'Emp_PF',
    kind: 'DEDUCTION',
    source: 'FIXED',
    formula: null,
    rounding: 'PAISE_HALF_UP',
    prorate: false,
    balancing: false,
    character: 'BASIC',
    exemptUnder: 'NONE',
    exportColumn: null,
    sortOrder: 90,
  },
  {
    code: 'EMP_ESIC',
    label: 'Emp_Esic',
    kind: 'DEDUCTION',
    source: 'FIXED',
    formula: null,
    rounding: 'PAISE_HALF_UP',
    prorate: false,
    balancing: false,
    character: 'BASIC',
    exemptUnder: 'NONE',
    exportColumn: null,
    sortOrder: 100,
  },
  {
    code: 'PT',
    label: 'PT',
    kind: 'DEDUCTION',
    source: 'FIXED',
    formula: null,
    rounding: 'PAISE_HALF_UP',
    prorate: false,
    balancing: false,
    character: 'BASIC',
    exemptUnder: 'NONE',
    exportColumn: null,
    sortOrder: 110,
  },
  {
    code: 'LWF',
    label: 'LWF',
    kind: 'DEDUCTION',
    source: 'FIXED',
    formula: null,
    rounding: 'PAISE_HALF_UP',
    prorate: false,
    balancing: false,
    character: 'BASIC',
    exemptUnder: 'NONE',
    exportColumn: null,
    sortOrder: 120,
  },
  {
    code: 'TDS',
    label: 'TDS',
    kind: 'DEDUCTION',
    source: 'FIXED',
    formula: null,
    rounding: 'PAISE_HALF_UP',
    prorate: false,
    balancing: false,
    character: 'BASIC',
    exemptUnder: 'NONE',
    exportColumn: null,
    sortOrder: 130,
  },
  {
    code: 'ADVANCE',
    label: 'Advance',
    kind: 'DEDUCTION',
    source: 'FIXED',
    formula: null,
    rounding: 'PAISE_HALF_UP',
    prorate: false,
    balancing: false,
    character: 'BASIC',
    exemptUnder: 'NONE',
    exportColumn: null,
    sortOrder: 140,
  },
  {
    code: 'OTHER_DEDUCTION',
    label: 'Other deduction',
    kind: 'DEDUCTION',
    source: 'FIXED',
    formula: null,
    rounding: 'PAISE_HALF_UP',
    prorate: false,
    balancing: false,
    character: 'BASIC',
    exemptUnder: 'NONE',
    exportColumn: null,
    sortOrder: 150,
  },
  {
    code: 'CO_PF',
    label: 'Co_PF',
    kind: 'EMPLOYER',
    source: 'FIXED',
    formula: null,
    rounding: 'PAISE_HALF_UP',
    prorate: true,
    balancing: false,
    character: 'BASIC',
    exemptUnder: 'NONE',
    exportColumn: null,
    sortOrder: 160,
  },
  {
    code: 'CO_ESIC',
    label: 'CO_ESIC',
    kind: 'EMPLOYER',
    source: 'FIXED',
    formula: null,
    rounding: 'PAISE_HALF_UP',
    prorate: true,
    balancing: false,
    character: 'BASIC',
    exemptUnder: 'NONE',
    exportColumn: null,
    sortOrder: 170,
  },
  {
    code: 'CO_LWF',
    label: 'CO_LWF',
    kind: 'EMPLOYER',
    source: 'FIXED',
    formula: null,
    rounding: 'PAISE_HALF_UP',
    prorate: true,
    balancing: false,
    character: 'BASIC',
    exemptUnder: 'NONE',
    exportColumn: null,
    sortOrder: 180,
  },
  {
    code: 'GRATUITY',
    label: 'Gratuity',
    kind: 'EMPLOYER',
    source: 'FIXED',
    formula: null,
    rounding: 'PAISE_HALF_UP',
    prorate: true,
    balancing: false,
    character: 'BASIC',
    exemptUnder: 'NONE',
    exportColumn: null,
    sortOrder: 190,
  },
];

/** The day the starter set takes effect: before any payroll a tenant can have. */
export const STARTER_SALARY_COMPONENTS_VALID_FROM = '2020-01-01';

const COMPONENT_COLUMNS = `
  id, code, label, kind, source, formula, rounding, prorate, balancing,
  wage_character, exempt_under, export_column, sort_order, active, valid_from, valid_to
`;

/** A date column, whatever the client's parser did with it. */
function toDateString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

/** A row as the API hands it out. */
function toSalaryComponent(row: any): SalaryComponent {
  return {
    id: String(row.id),
    code: String(row.code),
    label: String(row.label),
    kind: String(row.kind) as SalaryComponentKind,
    source: String(row.source) as SalaryComponentSource,
    formula: row.formula === null || row.formula === undefined ? null : String(row.formula),
    rounding: String(row.rounding) as RoundingPolicy,
    prorate: Boolean(row.prorate),
    balancing: Boolean(row.balancing),
    character: String(row.wage_character) as WageCharacter,
    exemptUnder: String(row.exempt_under) as ExemptionKind,
    exportColumn:
      row.export_column === null || row.export_column === undefined ? null : String(row.export_column),
    sortOrder: String(row.sort_order),
    active: Boolean(row.active),
    validFrom: toDateString(row.valid_from) ?? '',
    validTo: toDateString(row.valid_to),
  };
}

/** A catalogue row, in the shape the validators speak. */
function toInput(component: SalaryComponent): SalaryComponentInput {
  return {
    code: component.code,
    label: component.label,
    kind: component.kind,
    source: component.source,
    formula: component.formula,
    rounding: component.rounding,
    prorate: component.prorate,
    balancing: component.balancing,
    character: component.character,
    exemptUnder: component.exemptUnder,
    exportColumn: component.exportColumn,
    sortOrder: Number(component.sortOrder),
  };
}

/** Today, as the calendar date the catalogue uses (UTC, like the database). */
function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

/** `validFrom` from a body: an optional YYYY-MM-DD, default today. */
function readValidFrom(body: unknown): string {
  const value =
    body && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>).validFrom
      : undefined;
  if (value === undefined || value === null || value === '') return todayIso();
  if (!isDateString(value)) throw new BadRequestException('validFrom must be a YYYY-MM-DD date');
  return value;
}

/** `active` from a body: an optional boolean, defaulting to the current value. */
function readActive(body: unknown, fallback: boolean): boolean {
  const value =
    body && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>).active
      : undefined;
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'boolean') throw new BadRequestException('active must be boolean');
  return value;
}

/**
 * Seed the starter set for one tenant.
 *
 * Idempotent: the unique key (tenant_id, code, valid_from) is the arbiter, so
 * a tenant that already has a component is left exactly as it is - including
 * the labels a company has since changed. Re-seeding never undoes a company's
 * own choice, so nothing here is an UPDATE.
 */
export async function seedStarterSalaryComponents(
  client: pg.PoolClient,
  tenantId: string,
): Promise<number> {
  const values: unknown[] = [];
  const tuples = STARTER_SALARY_COMPONENTS.map((component, index) => {
    const base = index * 14 + 1;
    values.push(
      tenantId,
      component.code,
      component.label,
      component.kind,
      component.source,
      component.formula,
      component.rounding,
      component.prorate,
      component.balancing,
      component.character,
      component.exemptUnder,
      component.exportColumn,
      component.sortOrder,
      STARTER_SALARY_COMPONENTS_VALID_FROM,
    );
    return `($${base}, $${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8}, $${base + 9}, $${base + 10}, $${base + 11}, $${base + 12}, $${base + 13}::date)`;
  });
  const result = await client.query(
    `INSERT INTO salary_components
       (tenant_id, code, label, kind, source, formula, rounding, prorate, balancing,
        wage_character, exempt_under, export_column, sort_order, valid_from)
     VALUES ${tuples.join(', ')}
     ON CONFLICT (tenant_id, code, valid_from) DO NOTHING`,
    values,
  );
  return result.rowCount ?? 0;
}

/**
 * The effective catalogue of one tenant on one date.
 *
 * One row per code: the LATEST version whose window contains the date. A
 * tenant that has never been seeded is seeded NOW - the same rows the
 * migration seeds for the tenants that existed when it ran - so a company that
 * never opens the component screen still has the owner's vocabulary, and its
 * formulas can reference it from the first day.
 */
export async function loadSalaryComponents(
  client: pg.PoolClient,
  tenantId: string,
  onDate?: string,
  options: { includeInactive?: boolean } = {},
): Promise<SalaryComponent[]> {
  const date = onDate ?? todayIso();
  const existing = await client.query(
    `SELECT 1 FROM salary_components WHERE tenant_id = $1 LIMIT 1`,
    [tenantId],
  );
  if (existing.rows.length === 0) {
    await seedStarterSalaryComponents(client, tenantId);
  }
  const rows = await client.query(
    `SELECT * FROM (
       SELECT DISTINCT ON (code) ${COMPONENT_COLUMNS}
         FROM salary_components
        WHERE tenant_id = $1
          AND valid_from <= $2::date
          AND (valid_to IS NULL OR valid_to >= $2::date)
          ${options.includeInactive ? '' : 'AND active'}
        ORDER BY code, valid_from DESC
     ) latest
     ORDER BY sort_order, code`,
    [tenantId, date],
  );
  return rows.rows.map(toSalaryComponent);
}

@Injectable()
export class SalaryComponentsService {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  /** The effective catalogue (or the whole history's latest per code). */
  async list(
    context: TenantContext,
    onDate?: string,
    includeInactive = false,
  ): Promise<{ items: SalaryComponent[] }> {
    if (onDate !== undefined && onDate !== '' && !isDateString(onDate)) {
      throw new BadRequestException('onDate must be a YYYY-MM-DD date');
    }
    return this.db.withTenant(context.tenantId, async (client) => ({
      items: await loadSalaryComponents(client, context.tenantId, onDate || undefined, {
        includeInactive,
      }),
    }));
  }

  /**
   * A new component.
   *
   * The code is the catalogue key: a second POST of a code that already exists
   * is a 409 that tells the caller to PATCH it, because a change to a
   * component is a new VERSION, not a second component beside the old one.
   */
  async create(context: TenantContext, body: unknown): Promise<SalaryComponent> {
    const input = validateSalaryComponentInput(body, { partial: false });
    const validFrom = readValidFrom(body);
    const active = readActive(body, true);

    return this.db.withTenant(context.tenantId, async (client) => {
      // Seed the starter set first: a formula may legitimately reference a
      // starter code (HRA = round(BASIC * 0.4)).
      const catalogue = await loadSalaryComponents(client, context.tenantId, validFrom);
      const existing = await client.query(
        `SELECT 1 FROM salary_components WHERE tenant_id = $1 AND code = $2 LIMIT 1`,
        [context.tenantId, input.code],
      );
      if (existing.rows.length > 0) {
        throw new ConflictException(
          `salary component "${input.code}" already exists: PATCH it to create a new version`,
        );
      }
      assertValidComponentDag(
        catalogue.map((component) => toComponentDef(toInput(component))),
        toComponentDef(input),
      );

      const inserted = await client.query(
        `INSERT INTO salary_components
           (tenant_id, code, label, kind, source, formula, rounding, prorate, balancing,
            wage_character, exempt_under, export_column, sort_order, active, valid_from, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::date, $16)
         RETURNING ${COMPONENT_COLUMNS}`,
        [
          context.tenantId,
          input.code,
          input.label,
          input.kind,
          input.source,
          input.formula,
          input.rounding,
          input.prorate,
          input.balancing,
          input.character,
          input.exemptUnder,
          input.exportColumn,
          input.sortOrder,
          active,
          validFrom,
          context.userId,
        ],
      );
      const created = toSalaryComponent(inserted.rows[0]);
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'salary_component.created',
        entity: 'salary_component',
        entityId: created.id,
        after: {
          code: created.code,
          label: created.label,
          kind: created.kind,
          source: created.source,
          formula: created.formula,
          rounding: created.rounding,
          prorate: created.prorate,
          balancing: created.balancing,
          character: created.character,
          exemptUnder: created.exemptUnder,
          exportColumn: created.exportColumn,
          sortOrder: created.sortOrder,
          active: created.active,
          validFrom: created.validFrom,
        },
      });
      return created;
    });
  }

  /**
   * A new VERSION of an existing component.
   *
   * The old rows are closed, never edited: `valid_to` is set to the day before
   * the new version starts, and the new row carries the new values with a new
   * id. A PATCH of a code that does not exist is a 404 - a PATCH never invents
   * a component.
   */
  async update(context: TenantContext, codeInput: string, body: unknown): Promise<SalaryComponent> {
    const code = normalizeComponentCode(codeInput);
    const validFrom = readValidFrom(body);

    return this.db.withTenant(context.tenantId, async (client) => {
      // A starter component may be patched before the tenant has ever read
      // the catalogue: seed it first, so the head exists.
      await loadSalaryComponents(client, context.tenantId, validFrom, { includeInactive: true });
      const headRows = await client.query(
        `SELECT ${COMPONENT_COLUMNS} FROM salary_components
          WHERE tenant_id = $1 AND code = $2
          ORDER BY valid_from DESC LIMIT 1`,
        [context.tenantId, code],
      );
      if (headRows.rows.length === 0) {
        throw new NotFoundException(`salary component "${code}" not found`);
      }
      const before = toSalaryComponent(headRows.rows[0]);
      if (validFrom <= before.validFrom) {
        throw new BadRequestException(
          `validFrom must be after the current version's valid_from (${before.validFrom})`,
        );
      }
      const input = validateSalaryComponentInput(body, {
        partial: true,
        currentCode: code,
        current: toInput(before),
      });
      const active = readActive(body, before.active);

      // The graph the new version participates in, on its own date: every
      // other active component, with this code's OLD version replaced by the
      // candidate (a cycle A -> B -> A is refused here).
      const atDate = await loadSalaryComponents(client, context.tenantId, validFrom);
      const others: ComponentDef[] = atDate
        .filter((component) => component.code !== code)
        .map((component) => toComponentDef(toInput(component)));
      assertValidComponentDag(others, toComponentDef(input));

      // Close every version that overlaps the new one. A row that is already
      // closed before the new version starts is HISTORY and is never touched.
      await client.query(
        `UPDATE salary_components
            SET valid_to = ($3::date - 1)
          WHERE tenant_id = $1 AND code = $2
            AND valid_from < $3::date
            AND (valid_to IS NULL OR valid_to >= $3::date)`,
        [context.tenantId, code, validFrom],
      );

      const inserted = await client.query(
        `INSERT INTO salary_components
           (tenant_id, code, label, kind, source, formula, rounding, prorate, balancing,
            wage_character, exempt_under, export_column, sort_order, active, valid_from, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::date, $16)
         RETURNING ${COMPONENT_COLUMNS}`,
        [
          context.tenantId,
          code,
          input.label,
          input.kind,
          input.source,
          input.formula,
          input.rounding,
          input.prorate,
          input.balancing,
          input.character,
          input.exemptUnder,
          input.exportColumn,
          input.sortOrder,
          active,
          validFrom,
          context.userId,
        ],
      );
      const after = toSalaryComponent(inserted.rows[0]);
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'salary_component.versioned',
        entity: 'salary_component',
        entityId: after.id,
        before: {
          id: before.id,
          label: before.label,
          kind: before.kind,
          source: before.source,
          formula: before.formula,
          rounding: before.rounding,
          prorate: before.prorate,
          balancing: before.balancing,
          character: before.character,
          exemptUnder: before.exemptUnder,
          exportColumn: before.exportColumn,
          sortOrder: before.sortOrder,
          active: before.active,
          validFrom: before.validFrom,
          validTo: before.validTo,
        },
        after: {
          id: after.id,
          label: after.label,
          kind: after.kind,
          source: after.source,
          formula: after.formula,
          rounding: after.rounding,
          prorate: after.prorate,
          balancing: after.balancing,
          character: after.character,
          exemptUnder: after.exemptUnder,
          exportColumn: after.exportColumn,
          sortOrder: after.sortOrder,
          active: after.active,
          validFrom: after.validFrom,
          validTo: after.validTo,
        },
      });
      return after;
    });
  }
}
