/**
 * One-time entries: the extra earning or deduction of a month.
 *
 * A bonus, an arrear, a recovery - money that is not part of the salary
 * version. The payroll engine already reads them (`snapshot.oneTime`), and the
 * assembler already joins them to a period, but nothing in the product could
 * WRITE one: the table existed and only SQL could fill it.
 *
 * The rules that keep it honest:
 *
 *   - an entry belongs to a payroll PERIOD that already exists. The period is
 *     the frame a run is computed on; an entry for dates no run knows would
 *     silently pay nobody.
 *   - the amount is integer paise, strictly positive.
 *   - an EXACT duplicate (same employee, period, code and amount) is refused:
 *     the engine ADDS entries, so a retry that slipped through would pay the
 *     money twice. An Idempotency-Key makes a retry safe; without one, a
 *     duplicate is a 409 a person has to look at.
 *   - an entry cannot be deleted once a run exists for its period: the run's
 *     input snapshot is what was paid, and deleting the entry afterwards
 *     would make the record disagree with the money.
 */
import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { readWorkbook, type WorkbookSheet } from '@hrms/importers';
import type pg from 'pg';
import { writeAuditLog } from '../audit/audit-log.js';
import { isUuid } from '../common/validation.js';
import { DatabaseService } from '../db/database.service.js';
import { WAGE_CHARACTERS } from '../employees/employees.validation.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { parseOneTimeSheet } from './one-time-import.js';

const CODE = /^[A-Z][A-Z0-9_]{0,31}$/;
const KINDS = new Set(['EARNING', 'DEDUCTION']);

export interface OneTimeEntryInput {
  employeeId?: unknown;
  periodId?: unknown;
  period?: { periodStart?: unknown; periodEnd?: unknown } | null;
  code?: unknown;
  label?: unknown;
  kind?: unknown;
  amountPaisa?: unknown;
  wageCharacter?: unknown;
  note?: unknown;
}

function readText(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new BadRequestException(`${field} is required`);
  }
  const text = value.trim();
  if (text.length > max) throw new BadRequestException(`${field} must be ${max} characters or fewer`);
  return text;
}

function readAmount(value: unknown): string {
  const text = typeof value === 'bigint' ? value.toString() : typeof value === 'number' ? String(value) : value;
  if (typeof text !== 'string' || !/^\d+$/.test(text)) {
    throw new BadRequestException('amountPaisa must be an integer number of paise (a string of digits)');
  }
  if (BigInt(text) <= 0n) throw new BadRequestException('amountPaisa must be greater than zero');
  return text;
}

function readDate(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new BadRequestException(`${field} must be a YYYY-MM-DD date`);
  }
  return value;
}

@Injectable()
export class OneTimeEntriesService {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  async create(
    context: TenantContext,
    input: OneTimeEntryInput,
  ): Promise<Record<string, unknown>> {
    if (!isUuid(input.employeeId)) throw new BadRequestException('employeeId must be a uuid');
    const code = readText(input.code, 'code', 32).toUpperCase();
    if (!CODE.test(code)) {
      throw new BadRequestException('code must start with a letter and hold letters, digits or underscores');
    }
    const label = readText(input.label, 'label', 120);
    const kind = String(input.kind ?? '').toUpperCase();
    if (!KINDS.has(kind)) throw new BadRequestException('kind must be EARNING or DEDUCTION');
    const amountPaise = readAmount(input.amountPaisa);
    let wageCharacter: string | null = null;
    if (input.wageCharacter !== undefined && input.wageCharacter !== null && input.wageCharacter !== '') {
      const character = String(input.wageCharacter).toUpperCase();
      if (!WAGE_CHARACTERS.has(character)) {
        throw new BadRequestException('wageCharacter is not a wage character');
      }
      wageCharacter = character;
    }
    const note =
      input.note === undefined || input.note === null ? null : String(input.note).slice(0, 500);

    return this.db.withTenant(context.tenantId, async (client) => {
      // FOR UPDATE serialises concurrent creates for the same employee: two
      // identical requests racing past the duplicate SELECT below used to insert
      // two rows (money paid twice) when no Idempotency-Key was sent. The row
      // lock makes the second transaction wait, then its duplicate SELECT sees
      // the committed row and returns 409.
      const employee = await client.query(`SELECT id FROM employees WHERE tenant_id = $1 AND id = $2 FOR UPDATE`, [
        context.tenantId,
        input.employeeId,
      ]);
      if (employee.rows.length === 0) throw new NotFoundException('employee not found');

      const periodId = await this.resolvePeriod(client, context.tenantId, input);

      // The engine ADDS entries: an exact duplicate is money twice.
      const duplicate = await client.query(
        `SELECT id FROM one_time_entries
          WHERE tenant_id = $1 AND employee_id = $2 AND period_id = $3
            AND code = $4 AND kind = $5 AND amount_paisa = $6::bigint`,
        [context.tenantId, input.employeeId, periodId, code, kind, amountPaise],
      );
      if (duplicate.rows.length > 0) {
        throw new ConflictException(
          'an identical one-time entry already exists for this employee and period; use an Idempotency-Key for retries, or change the amount',
        );
      }

      const inserted = await client.query(
        `INSERT INTO one_time_entries
           (tenant_id, employee_id, period_id, code, label, kind, amount_paisa, wage_character, note, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7::bigint,$8,$9,$10)
         RETURNING id, employee_id, period_id, code, label, kind, amount_paisa, wage_character, note, created_at`,
        [
          context.tenantId,
          input.employeeId,
          periodId,
          code,
          label,
          kind,
          amountPaise,
          wageCharacter,
          note,
          context.userId,
        ],
      );
      const entry = inserted.rows[0]!;
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'one_time_entry.created',
        entity: 'one_time_entry',
        entityId: entry.id,
        after: {
          employeeId: entry.employee_id,
          periodId: entry.period_id,
          code: entry.code,
          kind: entry.kind,
          amountPaise: String(entry.amount_paisa),
        },
      });
      return shape(entry);
    });
  }

  async list(
    context: TenantContext,
    query: { periodId?: string; employeeId?: string },
  ): Promise<Record<string, unknown>[]> {
    return this.db.withTenant(context.tenantId, async (client) => {
      const params: unknown[] = [context.tenantId];
      let sql = `SELECT id, employee_id, period_id, code, label, kind, amount_paisa, wage_character, note, created_at
                   FROM one_time_entries WHERE tenant_id = $1`;
      if (query.periodId !== undefined) {
        if (!isUuid(query.periodId)) throw new BadRequestException('periodId must be a uuid');
        params.push(query.periodId);
        sql += ` AND period_id = $${params.length}`;
      }
      if (query.employeeId !== undefined) {
        if (!isUuid(query.employeeId)) throw new BadRequestException('employeeId must be a uuid');
        params.push(query.employeeId);
        sql += ` AND employee_id = $${params.length}`;
      }
      sql += ' ORDER BY created_at DESC';
      const rows = await client.query(sql, params);
      return rows.rows.map(shape);
    });
  }

  async remove(context: TenantContext, id: string): Promise<{ id: string; deleted: true }> {
    if (!isUuid(id)) throw new BadRequestException('id must be a uuid');
    return this.db.withTenant(context.tenantId, async (client) => {
      const entry = await client.query<{ id: string; employee_id: string; period_id: string; code: string }>(
        `SELECT id, employee_id, period_id, code FROM one_time_entries WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [context.tenantId, id],
      );
      if (entry.rows.length === 0) throw new NotFoundException('one-time entry not found');
      const row = entry.rows[0]!;
      // A run freezes the entries into its input snapshot: after one exists,
      // the entry is part of what was paid and cannot be removed.
      const runs = await client.query(
        `SELECT count(*)::int AS c FROM payroll_runs WHERE tenant_id = $1 AND period_id = $2`,
        [context.tenantId, row.period_id],
      );
      if (runs.rows[0]!.c > 0) {
        throw new ConflictException(
          'a payroll run already exists for this entry’s period, so the entry is part of what was computed and cannot be deleted',
        );
      }
      await client.query(`DELETE FROM one_time_entries WHERE tenant_id = $1 AND id = $2`, [
        context.tenantId,
        id,
      ]);
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'one_time_entry.deleted',
        entity: 'one_time_entry',
        entityId: id,
        before: { employeeId: row.employee_id, periodId: row.period_id, code: row.code },
      });
      return { id, deleted: true as const };
    });
  }

  /**
   * The period an entry belongs to: by id, or by its exact dates.
   *
   * Never created here. A period is created by a payroll run (or a migration),
   * and an entry against dates no run knows would pay nobody.
   */
  private async resolvePeriod(
    client: pg.PoolClient,
    tenantId: string,
    input: OneTimeEntryInput,
  ): Promise<string> {
    if (input.periodId !== undefined && input.periodId !== null) {
      if (!isUuid(input.periodId)) throw new BadRequestException('periodId must be a uuid');
      const row = await client.query(`SELECT id FROM payroll_periods WHERE tenant_id = $1 AND id = $2`, [
        tenantId,
        input.periodId,
      ]);
      if (row.rows.length === 0) throw new NotFoundException('payroll period not found');
      return input.periodId;
    }
    if (input.period && typeof input.period === 'object') {
      const start = readDate(input.period.periodStart, 'period.periodStart');
      const end = readDate(input.period.periodEnd, 'period.periodEnd');
      const row = await client.query<{ id: string }>(
        `SELECT id FROM payroll_periods WHERE tenant_id = $1 AND start_date = $2::date AND end_date = $3::date`,
        [tenantId, start, end],
      );
      if (row.rows.length === 0) {
        throw new BadRequestException(
          `no payroll period exists for ${start}..${end}: create it with a payroll run first`,
        );
      }
      return row.rows[0]!.id;
    }
    throw new BadRequestException('periodId or period { periodStart, periodEnd } is required');
  }

  /**
   * Upload one-time entries from an `.xlsx` sheet — PREVIEW or COMMIT.
   *
   * Stateless by design: the workbook is never stored and preview writes NO
   * business rows. Commit re-parses the uploaded bytes on the server (never
   * trusting amounts a browser sent back) and calls `create` per item outside
   * any batch transaction, so one bad row never rolls back good ones.
   *
   * Idempotent by content: an exact existing entry (same employee, period,
   * code, kind and amount) is reported `ALREADY_EXISTS` and never written a
   * second time. Two identical entries in ONE file never pay twice: the second
   * is marked `DUPLICATE_IN_FILE` at planning time and never attempted.
   */
  async importEntries(
    context: TenantContext,
    workbook: Buffer,
    opts: {
      periodId?: string;
      periodStart?: string;
      periodEnd?: string;
      commit: boolean;
      sheet?: string;
      defaultKind?: 'EARNING' | 'DEDUCTION';
      defaultWageCharacter?: string;
    },
  ): Promise<Record<string, unknown>> {
    if (!Buffer.isBuffer(workbook) || workbook.length === 0) {
      throw new BadRequestException('an .xlsx workbook is required');
    }
    if (workbook.length > 5 * 1024 * 1024) {
      throw new BadRequestException('workbook must be 5 MB or smaller');
    }
    const fileSha256 = createHash('sha256').update(workbook).digest('hex');
    let sheets: WorkbookSheet[];
    try {
      sheets = await readWorkbook(workbook);
    } catch (error) {
      throw new BadRequestException(
        `the workbook could not be read: ${error instanceof Error ? error.message : 'invalid xlsx'}`,
      );
    }

    const candidates = opts.sheet ? sheets.filter((s) => s.name === opts.sheet) : sheets;
    if (opts.sheet && candidates.length === 0) {
      throw new BadRequestException('the named sheet is not in this workbook');
    }
    let parsed: ReturnType<typeof parseOneTimeSheet> | null = null;
    let chosenSheet = '';
    for (const s of candidates) {
      const p = parseOneTimeSheet(s, {
        defaultKind: opts.defaultKind,
        defaultWageCharacter: opts.defaultWageCharacter,
      });
      if (p.headerRow > 0) {
        parsed = p;
        chosenSheet = s.name;
        break;
      }
    }
    if (!parsed) {
      throw new BadRequestException(
        'no sheet has a recognised one-time header (employee code plus Incentive/Advance columns, or Entry code and Amount)',
      );
    }
    if (parsed.items.length > 1000) {
      throw new BadRequestException('an one-time upload is bounded at 1,000 employee rows per file');
    }
    const parsedSafe = parsed;

    interface PlannedItem {
      code: string;
      label: string;
      kind: 'EARNING' | 'DEDUCTION';
      amountPaisa: string;
      wageCharacter: string | null;
      note: string | null;
      outcome: string;
      entryId?: string | null;
    }
    interface PlanRow {
      row: number;
      employeeCode: string;
      employeeId: string | null;
      outcome: 'READY' | 'REJECT';
      errors: Array<{ code: string; column: string | null; message: string }>;
      items: PlannedItem[];
    }

    const plan = await this.db.withTenant(context.tenantId, async (client) => {
      const periodId = await this.resolvePeriod(client, context.tenantId, {
        periodId: opts.periodId ?? null,
        period: opts.periodStart ? { periodStart: opts.periodStart, periodEnd: opts.periodEnd } : null,
      });
      const employees = await client.query<{ id: string; employee_code: string }>(
        `SELECT id, employee_code FROM employees WHERE tenant_id = $1`,
        [context.tenantId],
      );
      const empByCode = new Map(employees.rows.map((e) => [e.employee_code, e.id]));
      const existing = await client.query<{
        employee_id: string;
        code: string;
        kind: string;
        amount_paisa: string;
      }>(
        `SELECT employee_id, code, kind, amount_paisa::text FROM one_time_entries
          WHERE tenant_id = $1 AND period_id = $2`,
        [context.tenantId, periodId],
      );
      const existingKeys = new Set(
        existing.rows.map((e) => `${e.employee_id}|${e.code}|${e.kind}|${String(e.amount_paisa)}`),
      );

      const rows: PlanRow[] = [];
      const seenInFile = new Set<string>();
      for (const pr of parsedSafe.items) {
        const employeeId = empByCode.get(pr.employeeCode) ?? null;
        const errors = [...pr.errors];
        if (!employeeId && !errors.some((e) => e.code === 'CODE_MISSING')) {
          errors.push({
            code: 'EMPLOYEE_NOT_FOUND',
            column: 'employee code',
            message: 'No employee in this company carries this code; nothing was created.',
          });
        }
        const items: PlannedItem[] = [];
        if (employeeId && errors.length === 0) {
          for (const item of pr.items) {
            const key = `${employeeId}|${item.code}|${item.kind}|${item.amountPaisa}`;
            let outcome: string = 'CREATE';
            if (seenInFile.has(key)) {
              outcome = 'DUPLICATE_IN_FILE';
            } else {
              seenInFile.add(key);
              if (existingKeys.has(key)) outcome = 'ALREADY_EXISTS';
            }
            items.push({ ...item, outcome, entryId: null });
          }
        }
        rows.push({
          row: pr.row,
          employeeCode: pr.employeeCode,
          employeeId,
          outcome: errors.length > 0 ? 'REJECT' : 'READY',
          errors,
          items,
        });
      }
      return { periodId, rows, skippedBlankRows: parsedSafe.skippedBlankRows };
    });

    const { periodId, rows, skippedBlankRows } = plan;
    let created = 0;
    let alreadyExists = 0;
    let failed = 0;

    const plannedCreate = rows.reduce(
      (acc, r) => acc + r.items.filter((i) => i.outcome === 'CREATE').length,
      0,
    );
    const duplicateInFileCount = rows.reduce(
      (acc, r) => acc + r.items.filter((i) => i.outcome === 'DUPLICATE_IN_FILE').length,
      0,
    );

    if (opts.commit) {
      // Outside any batch transaction: create() opens its own withTenant per item.
      for (const r of rows) {
        if (r.outcome === 'REJECT' || !r.employeeId) continue;
        for (const item of r.items) {
          if (item.outcome === 'ALREADY_EXISTS' || item.outcome === 'DUPLICATE_IN_FILE') {
            if (item.outcome === 'ALREADY_EXISTS') alreadyExists += 1;
            continue;
          }
          try {
            const made = (await this.create(context, {
              employeeId: r.employeeId,
              periodId,
              code: item.code,
              label: item.label,
              kind: item.kind,
              amountPaisa: item.amountPaisa,
              ...(item.wageCharacter ? { wageCharacter: item.wageCharacter } : {}),
              ...(item.note ? { note: item.note } : {}),
            })) as { id?: string };
            item.outcome = 'CREATED';
            item.entryId = made.id ?? null;
            created += 1;
          } catch (error) {
            if (error instanceof ConflictException) {
              item.outcome = 'ALREADY_EXISTS';
              alreadyExists += 1;
            } else {
              item.outcome = 'REJECTED';
              failed += 1;
            }
          }
        }
      }
    } else {
      for (const r of rows) {
        for (const item of r.items) {
          if (item.outcome === 'ALREADY_EXISTS') alreadyExists += 1;
        }
      }
    }

    const counts = {
      rows: rows.length,
      rowsRejected: rows.filter((r) => r.outcome === 'REJECT').length,
      plannedCreate,
      entriesCreated: created,
      entriesAlreadyExists: alreadyExists,
      duplicateInFile: duplicateInFileCount,
      entriesFailed: failed,
      skippedBlankRows,
    };

    await this.db.withTenant(context.tenantId, async (client) => {
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: opts.commit ? 'one_time_entries.import_committed' : 'one_time_entries.import_previewed',
        entity: 'payroll_period',
        entityId: periodId,
        after: {
          periodId,
          fileSha256,
          sheet: chosenSheet,
          rows: rows.length,
          created: opts.commit ? created : 0,
          plannedCreate,
          alreadyExists: counts.entriesAlreadyExists,
          duplicateInFile: duplicateInFileCount,
          failed: counts.entriesFailed,
          skippedBlankRows: counts.skippedBlankRows,
        },
      });
    });

    return {
      status: opts.commit ? 'COMMITTED' : 'PREVIEWED',
      periodId,
      sheet: { name: chosenSheet, headerRow: parsedSafe.headerRow },
      fileSha256,
      counts,
      rows,
    };
  }
}

function shape(row: any): Record<string, unknown> {
  return {
    id: row.id,
    employeeId: row.employee_id,
    periodId: row.period_id,
    code: row.code,
    label: row.label,
    kind: row.kind,
    amountPaisa: String(row.amount_paisa),
    wageCharacter: row.wage_character,
    note: row.note,
    createdAt: row.created_at,
  };
}
