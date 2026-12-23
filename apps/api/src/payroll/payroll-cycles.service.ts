/**
 * THE COMPANY'S PAYROLL CYCLE, AS HISTORY.
 *
 * `payroll_cycles` is effective-dated: a change is a NEW row that closes the
 * previous one at `effective_from - 1 day`. Nothing is ever deleted - the row
 * a period was generated from must still be readable when the period is
 * audited.
 *
 * THE TENANT CALENDAR FALLBACK
 *
 * `tenants.payroll_calendar` is still written by company creation, and a
 * company may have no `payroll_cycles` row yet (it was created after the
 * migration, or the platform path does not write cycles). The list and the
 * generator therefore fall back to that JSON, marked
 * `source: 'TENANT_CALENDAR_FALLBACK'`, and `POST /v1/payroll/cycles`
 * persists an explicit cycle when the company wants one.
 *
 * WHAT CAN AND CANNOT BE STORED YET
 *
 * `payroll_periods` still carries the legacy UNIQUE (tenant_id, year, month)
 * until a later CONTRACT migration. A transition period and the next anchor
 * period can both START in the same month, and then only the first can be
 * stored: the generator returns both windows, and the generate endpoint
 * reports the second honestly as not stored, with the reason. It never
 * silently rewrites the first period and never drops the window from the
 * answer.
 */
import { BadRequestException, ConflictException, Inject, Injectable } from '@nestjs/common';
import type pg from 'pg';
import { isDateString } from '../common/validation.js';
import { DatabaseService } from '../db/database.service.js';
import { writeAuditLog } from '../audit/audit-log.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import type { PayrollCalendar } from './payroll-calendar.js';
import {
  generatePeriods,
  type EffectiveCycle,
  type GeneratedPeriod,
} from './period-generator.js';

export interface PayrollCycleView {
  id: string | null;
  cycleKind: 'CALENDAR_MONTH' | 'ANCHOR_DAY';
  anchorDay: number | null;
  payDay: number | null;
  attendanceCutoffDay: number | null;
  payrollStartDate: string | null;
  effectiveFrom: string;
  effectiveTo: string | null;
  createdBy?: string | null;
  createdAt?: string | null;
  source: 'PAYROLL_CYCLES' | 'TENANT_CALENDAR_FALLBACK';
}

interface StoredCycle {
  id: string;
  cycleKind: 'CALENDAR_MONTH' | 'ANCHOR_DAY';
  anchorDay: number | null;
  payDay: number | null;
  attendanceCutoffDay: number | null;
  payrollStartDate: string | null;
  effectiveFrom: string;
  effectiveTo: string | null;
  createdBy: string | null;
  createdAt: string;
}

/** A stored cycle plus the shape the generator reads. */
function asEffective(cycle: StoredCycle): EffectiveCycle {
  return {
    id: cycle.id,
    cycleKind: cycle.cycleKind,
    anchorDay: cycle.anchorDay,
    effectiveFrom: cycle.effectiveFrom,
    effectiveTo: cycle.effectiveTo,
  };
}

function dayOrNull(value: unknown, field: string): number | null {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 31) {
    throw new BadRequestException(`${field} must be a whole number between 1 and 31`);
  }
  return n;
}

function dateOrNull(value: unknown, field: string): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (!isDateString(value)) {
    throw new BadRequestException(`${field} must be a YYYY-MM-DD date`);
  }
  return value;
}

/** payroll_cycles columns come back snake_case; bigint day columns as strings. */
function mapRow(row: Record<string, any>): StoredCycle {
  return {
    id: String(row['id']),
    cycleKind: row['cycle_kind'] === 'ANCHOR_DAY' ? 'ANCHOR_DAY' : 'CALENDAR_MONTH',
    anchorDay: row['anchor_day'] === null ? null : Number(row['anchor_day']),
    payDay: row['pay_day'] === null ? null : Number(row['pay_day']),
    attendanceCutoffDay:
      row['attendance_cutoff_day'] === null ? null : Number(row['attendance_cutoff_day']),
    payrollStartDate: row['payroll_start_date'] ?? null,
    effectiveFrom: String(row['effective_from']),
    effectiveTo: row['effective_to'] ?? null,
    createdBy: row['created_by'] ?? null,
    createdAt:
      row['created_at'] instanceof Date ? row['created_at'].toISOString() : String(row['created_at']),
  };
}

/** The cycle described by `tenants.payroll_calendar`, when no row exists. */
function synthesize(calendar: PayrollCalendar): PayrollCycleView {
  const cycle = calendar.cycle ?? null;
  const anchorDay =
    cycle?.kind === 'ANCHOR_DAY' && typeof cycle.anchorDay === 'number' ? cycle.anchorDay : null;
  const payrollStartDate = calendar.payrollStartDate ?? null;
  return {
    id: null,
    cycleKind: anchorDay !== null && anchorDay > 1 ? 'ANCHOR_DAY' : 'CALENDAR_MONTH',
    anchorDay: anchorDay !== null && anchorDay > 1 ? anchorDay : null,
    payDay: null,
    attendanceCutoffDay: null,
    payrollStartDate,
    effectiveFrom: payrollStartDate ?? '2020-01-01',
    effectiveTo: null,
    createdBy: null,
    createdAt: null,
    source: 'TENANT_CALENDAR_FALLBACK',
  };
}

@Injectable()
export class PayrollCyclesService {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  private async loadCycles(client: pg.PoolClient, tenantId: string): Promise<StoredCycle[]> {
    const { rows } = await client.query(
      `SELECT id, cycle_kind, anchor_day, pay_day, attendance_cutoff_day,
              payroll_start_date::text AS payroll_start_date,
              effective_from::text AS effective_from, effective_to::text AS effective_to,
              created_by, created_at
         FROM payroll_cycles
        WHERE tenant_id = $1
        ORDER BY effective_from DESC`,
      [tenantId],
    );
    return rows.map(mapRow);
  }

  private async tenantCalendar(client: pg.PoolClient, tenantId: string): Promise<PayrollCalendar> {
    const { rows } = await client.query<{ payroll_calendar: PayrollCalendar }>(
      `SELECT payroll_calendar FROM tenants WHERE id = $1`,
      [tenantId],
    );
    return rows[0]?.payroll_calendar ?? {};
  }

  /** The cycle versions of this tenant, or the tenant calendar fallback. */
  async listCycles(context: TenantContext): Promise<{ source: string; items: PayrollCycleView[] }> {
    return this.db.withTenant(context.tenantId, async (client) => {
      const cycles = await this.loadCycles(client, context.tenantId);
      if (cycles.length > 0) {
        return {
          source: 'PAYROLL_CYCLES',
          items: cycles.map((cycle) => ({ ...cycle, source: 'PAYROLL_CYCLES' as const })),
        };
      }
      const calendar = await this.tenantCalendar(client, context.tenantId);
      return { source: 'TENANT_CALENDAR_FALLBACK', items: [synthesize(calendar)] };
    });
  }

  /**
   * Persist a new effective-dated cycle version.
   *
   * The previous open row is closed at `effectiveFrom - 1 day` ONLY when the
   * new version starts strictly after it. A backdated version is refused: the
   * periods generated from the old version are the frame of money that has
   * already been computed, and a cycle inserted under them would silently
   * re-label history.
   */
  async createCycle(context: TenantContext, body: unknown): Promise<PayrollCycleView> {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new BadRequestException('body must be an object');
    }
    const raw = body as Record<string, unknown>;
    const cycleKind = raw['cycleKind'];
    if (cycleKind !== 'CALENDAR_MONTH' && cycleKind !== 'ANCHOR_DAY') {
      throw new BadRequestException('cycleKind must be CALENDAR_MONTH or ANCHOR_DAY');
    }
    const anchorDay = dayOrNull(raw['anchorDay'], 'anchorDay');
    if (cycleKind === 'ANCHOR_DAY' && anchorDay === null) {
      throw new BadRequestException('an ANCHOR_DAY cycle needs anchorDay (1..31)');
    }
    const payDay = dayOrNull(raw['payDay'], 'payDay');
    const attendanceCutoffDay = dayOrNull(raw['attendanceCutoffDay'], 'attendanceCutoffDay');
    const payrollStartDate = dateOrNull(raw['payrollStartDate'], 'payrollStartDate');
    if (!isDateString(raw['effectiveFrom'])) {
      throw new BadRequestException('effectiveFrom is required and must be a YYYY-MM-DD date');
    }
    const effectiveFrom = raw['effectiveFrom'];

    return this.db.withTenant(context.tenantId, async (client) => {
      // Lock this tenant's cycle history for the duration of the change, so
      // two concurrent writes cannot both close the same row.
      const existing = await client.query<{ id: string; effective_from: string; effective_to: string | null }>(
        `SELECT id, effective_from::text AS effective_from, effective_to::text AS effective_to
           FROM payroll_cycles
          WHERE tenant_id = $1
          ORDER BY effective_from DESC
          FOR UPDATE`,
        [context.tenantId],
      );
      const latest = existing.rows[0];
      if (latest && effectiveFrom <= latest.effective_from) {
        throw new ConflictException(
          `a payroll cycle already exists from ${latest.effective_from}` +
            (latest.effective_to ? ` to ${latest.effective_to}` : '') +
            `; a new version must start after it - a backdated cycle would re-label periods already used`,
        );
      }

      // Periods that already start on/after the new version would change frame
      // under runs computed on the old one. Refuse instead of rewriting.
      const used = await client.query<{ n: number; first: string | null }>(
        `SELECT count(*)::int AS n, min(start_date)::text AS first
           FROM payroll_periods
          WHERE tenant_id = $1 AND start_date >= $2::date`,
        [context.tenantId, effectiveFrom],
      );
      if ((used.rows[0]?.n ?? 0) > 0) {
        throw new ConflictException(
          `${used.rows[0]!.n} payroll period(s) already start on or after ${effectiveFrom} ` +
            `(first: ${used.rows[0]!.first}); re-generate or close them before changing the cycle`,
        );
      }

      const inserted = await client.query(
        `INSERT INTO payroll_cycles
           (tenant_id, cycle_kind, anchor_day, pay_day, attendance_cutoff_day,
            payroll_start_date, effective_from, created_by)
         VALUES ($1, $2, $3, $4, $5, $6::date, $7::date, $8)
         RETURNING id, cycle_kind, anchor_day, pay_day, attendance_cutoff_day,
                   payroll_start_date::text AS payroll_start_date,
                   effective_from::text AS effective_from, effective_to::text AS effective_to,
                   created_by, created_at`,
        [
          context.tenantId,
          cycleKind,
          cycleKind === 'ANCHOR_DAY' ? anchorDay : null,
          payDay,
          attendanceCutoffDay,
          payrollStartDate,
          effectiveFrom,
          context.userId,
        ],
      );
      const created = mapRow(inserted.rows[0]!);

      if (latest && latest.effective_to === null) {
        await client.query(
          `UPDATE payroll_cycles
              SET effective_to = $2::date - 1
            WHERE tenant_id = $1 AND id = $3 AND effective_to IS NULL`,
          [context.tenantId, effectiveFrom, latest.id],
        );
      }

      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'payroll.cycle.created',
        entity: 'payroll_cycles',
        entityId: created.id,
        after: {
          cycleKind: created.cycleKind,
          anchorDay: created.anchorDay,
          payDay: created.payDay,
          attendanceCutoffDay: created.attendanceCutoffDay,
          payrollStartDate: created.payrollStartDate,
          effectiveFrom: created.effectiveFrom,
          closedPrevious: latest?.id ?? null,
        },
      });

      return { ...created, source: 'PAYROLL_CYCLES' as const };
    });
  }

  /** The stored periods, ordered by start date, optionally filtered by range or month. */
  async listPeriods(
    context: TenantContext,
    filters: { from?: string; to?: string; month?: string } = {},
  ): Promise<{ items: unknown[] }> {
    const conditions = ['tenant_id = $1'];
    const params: unknown[] = [context.tenantId];
    if (filters.from !== undefined) {
      if (!isDateString(filters.from)) throw new BadRequestException('from must be a YYYY-MM-DD date');
      params.push(filters.from);
      conditions.push(`end_date >= $${params.length}::date`);
    }
    if (filters.to !== undefined) {
      if (!isDateString(filters.to)) throw new BadRequestException('to must be a YYYY-MM-DD date');
      params.push(filters.to);
      conditions.push(`start_date <= $${params.length}::date`);
    }
    if (filters.month !== undefined) {
      if (!/^\d{4}-\d{2}$/.test(filters.month)) {
        throw new BadRequestException('month must be YYYY-MM');
      }
      params.push(`${filters.month}-01`);
      conditions.push(`start_date >= $${params.length}::date`);
      conditions.push(`start_date < ($${params.length}::date + interval '1 month')`);
    }
    return this.db.withTenant(context.tenantId, async (client) => {
      const { rows } = await client.query(
        `SELECT id, period_key, label, start_date::text AS start_date, end_date::text AS end_date,
                status, year, month, cycle_id
           FROM payroll_periods
          WHERE ${conditions.join(' AND ')}
          ORDER BY start_date, period_key`,
        params,
      );
      return {
        items: rows.map((row) => ({
          id: row['id'],
          periodKey: row['period_key'],
          label: row['label'],
          startDate: row['start_date'],
          endDate: row['end_date'],
          status: row['status'],
          year: row['year'],
          month: row['month'],
          cycleId: row['cycle_id'],
        })),
      };
    });
  }

  /**
   * Generate the windows of [from, to] from the effective cycle and store the
   * ones the legacy (tenant_id, year, month) unique still allows.
   *
   * The response is the FULL generated list - each window says whether it was
   * stored, and a window the legacy constraint blocked carries its reason. It
   * is never silently dropped and the stored period is never rewritten.
   */
  async generatePeriods(
    context: TenantContext,
    body: unknown,
  ): Promise<{
    from: string;
    to: string;
    periods: (GeneratedPeriod & { id: string | null; stored: boolean; skippedReason?: string })[];
    storedCount: number;
    skippedCount: number;
  }> {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new BadRequestException('body must be an object');
    }
    const raw = body as Record<string, unknown>;
    if (!isDateString(raw['from']) || !isDateString(raw['to'])) {
      throw new BadRequestException('from and to are required YYYY-MM-DD dates');
    }
    const from = raw['from'];
    const to = raw['to'];
    if (from > to) throw new BadRequestException('from must be on or before to');

    return this.db.withTenant(context.tenantId, async (client) => {
      const cycles = await this.loadCycles(client, context.tenantId);
      const calendar = await this.tenantCalendar(client, context.tenantId);

      let effective: EffectiveCycle[];
      let payrollStartDate: string | null;
      if (cycles.length > 0) {
        // Oldest first, so the generator can walk the history.
        const oldestFirst = [...cycles].reverse();
        effective = oldestFirst.map(asEffective);
        payrollStartDate =
          oldestFirst.find((cycle) => cycle.payrollStartDate !== null)?.payrollStartDate ?? null;
      } else {
        // No stored cycle yet: the tenant calendar is the company's answer.
        const fallback = synthesize(calendar);
        payrollStartDate = fallback.payrollStartDate;
        effective = [
          {
            id: null,
            cycleKind: fallback.cycleKind,
            anchorDay: fallback.anchorDay,
            effectiveFrom: fallback.effectiveFrom,
            effectiveTo: null,
          },
        ];
      }

      const windows = generatePeriods(effective, { from, to }, payrollStartDate);

      const periods: (GeneratedPeriod & {
        id: string | null;
        stored: boolean;
        skippedReason?: string;
      })[] = [];
      let storedCount = 0;
      let skippedCount = 0;

      for (const window of windows) {
        const stored = await client.query<{ id: string }>(
          `SELECT id FROM payroll_periods WHERE tenant_id = $1 AND period_key = $2`,
          [context.tenantId, window.periodKey],
        );
        if (stored.rows.length > 0) {
          periods.push({ ...window, id: stored.rows[0]!.id, stored: true });
          storedCount += 1;
          continue;
        }

        // The legacy month unique: report it, never work around it by
        // rewriting the period that holds the month.
        const monthRow = await client.query<{
          id: string;
          start_date: string;
          end_date: string;
          period_key: string | null;
        }>(
          `SELECT id, start_date::text AS start_date, end_date::text AS end_date, period_key
             FROM payroll_periods
            WHERE tenant_id = $1 AND year = $2 AND month = $3`,
          [context.tenantId, window.year, window.month],
        );
        const holder = monthRow.rows[0];
        if (
          holder &&
          holder.period_key === null &&
          holder.start_date === window.periodStart &&
          holder.end_date === window.periodEnd
        ) {
          // A legacy row for exactly this window: give it its identity.
          await client.query(
            `UPDATE payroll_periods SET period_key = $3
              WHERE tenant_id = $1 AND id = $2 AND period_key IS NULL`,
            [context.tenantId, holder.id, window.periodKey],
          );
          periods.push({ ...window, id: holder.id, stored: true });
          storedCount += 1;
          continue;
        }
        if (holder && holder.period_key !== window.periodKey) {
          skippedCount += 1;
          periods.push({
            ...window,
            id: null,
            stored: false,
            skippedReason:
              `the legacy (year, month) unique for ${window.year}-${String(window.month).padStart(2, '0')} ` +
              `is held by ${holder.start_date}..${holder.end_date}; it is dropped in the later contract migration`,
          });
          continue;
        }

        // ON CONFLICT (tenant_id, period_key) needs the unique index built in
        // 0088; a savepoint keeps a legacy-constraint race from aborting the
        // whole generation.
        await client.query('SAVEPOINT generate_period');
        try {
          const inserted = await client.query<{ id: string }>(
            `INSERT INTO payroll_periods
               (tenant_id, year, month, start_date, end_date, period_key, label, cycle_id)
             VALUES ($1, $2, $3, $4::date, $5::date, $6, $7, $8)
             ON CONFLICT (tenant_id, period_key) DO NOTHING
             RETURNING id`,
            [
              context.tenantId,
              window.year,
              window.month,
              window.periodStart,
              window.periodEnd,
              window.periodKey,
              window.label,
              window.cycleId,
            ],
          );
          await client.query('RELEASE SAVEPOINT generate_period');
          if (inserted.rows.length > 0) {
            periods.push({ ...window, id: inserted.rows[0]!.id, stored: true });
            storedCount += 1;
          } else {
            // Another transaction stored this period_key between the read
            // and the insert: it exists, which is all the caller asked.
            const again = await client.query<{ id: string }>(
              `SELECT id FROM payroll_periods WHERE tenant_id = $1 AND period_key = $2`,
              [context.tenantId, window.periodKey],
            );
            periods.push({ ...window, id: again.rows[0]?.id ?? null, stored: true });
            storedCount += 1;
          }
        } catch (error) {
          await client.query('ROLLBACK TO SAVEPOINT generate_period');
          const code = (error as { code?: string }).code;
          if (code !== '23505') throw error;
          skippedCount += 1;
          periods.push({
            ...window,
            id: null,
            stored: false,
            skippedReason:
              'a concurrent write holds the legacy (year, month) unique for this window; ' +
              'it is dropped in the later contract migration',
          });
        }
      }

      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'payroll.cycles_periods_generated',
        entity: 'payroll_periods',
        after: {
          from,
          to,
          generated: windows.length,
          stored: storedCount,
          skipped: skippedCount,
          source: cycles.length > 0 ? 'PAYROLL_CYCLES' : 'TENANT_CALENDAR_FALLBACK',
        },
      });

      return { from, to, periods, storedCount, skippedCount };
    });
  }
}
