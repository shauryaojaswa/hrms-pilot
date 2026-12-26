import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { allocateNetPayWithholdAndRelease, computeMonthlyStatutoryDueDates } from '@hrms/payroll-engine';
import { writeAuditLog } from '../audit/audit-log.js';
import { isUuid } from '../common/validation.js';
import { DatabaseService } from '../db/database.service.js';
import type { TenantContext } from '../tenancy/tenant-context.js';

const DB_REASONS = new Set(['NEW_JOINER_END_OF_MONTH', 'NOTICE_PERIOD_EXIT', 'STATUTORY_PERMITTED_OTHER']);

function digitsPositive(value: unknown, field: string): bigint {
  const s = typeof value === 'bigint' ? value.toString() : value;
  if (typeof s !== 'string' || !/^\d+$/.test(s) || BigInt(s) <= 0n) {
    throw new BadRequestException(`${field} must be a positive integer string of paise`);
  }
  return BigInt(s);
}

function requireIsoDate(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new BadRequestException(`${field} must be a YYYY-MM-DD date`);
  }
  return value;
}

function statutoryWageDueDate(periodStart: string, periodEnd: string): string {
  const items = computeMonthlyStatutoryDueDates({
    periodStartIso: periodStart,
    periodEndIso: periodEnd,
    hasTdsDeduction: false,
    hasPfContribution: false,
    hasEsiContribution: false,
    grossSalaryWagesPayable: true,
  });
  return items.find((i) => i.obligationType === 'WAGES_MONTHLY_PAYMENT')?.dueDateIso ?? periodEnd;
}

const LEDGER_NOTE =
  'Net-pay withhold/release liability ledger only (bank_payment=false). No bank transfer is initiated; CoW s.17 statutory wage due date enforced. Portal/bank validation UNVERIFIED.';

@Injectable()
export class WithholdReleaseService {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  async list(context: TenantContext, employeeId: string): Promise<Record<string, unknown>> {
    if (!isUuid(employeeId)) throw new BadRequestException('employeeId must be a uuid');
    return this.db.withTenant(context.tenantId, async (client) => {
      const rows = await client.query(
        `SELECT id, employee_id, run_id, withheld_paise::text AS withheld_paise,
                released_paise::text AS released_paise,
                (withheld_paise - released_paise)::text AS remaining_paise,
                withhold_reason, statutory_wage_due_date::text AS statutory_wage_due_date,
                legal_exception_reason, created_at::text AS created_at
           FROM salary_withhold_events
          WHERE tenant_id = $1 AND employee_id = $2
          ORDER BY statutory_wage_due_date, created_at, id`,
        [context.tenantId, employeeId],
      );
      const openTotal = rows.rows.reduce((a: bigint, r: any) => a + BigInt(r.remaining_paise), 0n);
      return { employeeId, openBalancePaise: openTotal.toString(), events: rows.rows, note: LEDGER_NOTE };
    });
  }

  async withhold(context: TenantContext, body: unknown): Promise<Record<string, unknown>> {
    const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const runId = String(b.runId ?? '');
    const employeeId = String(b.employeeId ?? '');
    if (!isUuid(runId) || !isUuid(employeeId)) throw new BadRequestException('runId and employeeId must be uuids');
    const reqPaise = digitsPositive(b.requestedWithholdPaisa, 'requestedWithholdPaisa');
    const reason = String(b.withholdReason ?? '');
    if (!DB_REASONS.has(reason)) {
      throw new BadRequestException({
        code: 'WITHHOLD_REASON_NOT_PERMITTED',
        message: `withholdReason must be one of ${[...DB_REASONS].join(', ')} — discretionary withholding without verified legal authority is refused (CoW s.18 / s.17).`,
      });
    }
    const plannedDate = requireIsoDate(b.plannedDisbursementDateIso, 'plannedDisbursementDateIso');
    const legalApproved = b.legalExceptionApprovedForDelay === true;
    const legalReason = typeof b.legalExceptionReason === 'string' ? b.legalExceptionReason.trim() : '';

    return this.db.withTenant(context.tenantId, async (client) => {
      const run = await client.query<{ period_start: string; period_end: string }>(
        `SELECT p.start_date::text AS period_start, p.end_date::text AS period_end
           FROM payroll_runs r
           JOIN payroll_periods p ON p.tenant_id = r.tenant_id AND p.id = r.period_id
          WHERE r.tenant_id = $1 AND r.id = $2`,
        [context.tenantId, runId],
      );
      const r0 = run.rows[0];
      if (!r0) throw new NotFoundException('payroll run not found');

      const stmt = await client.query<{ net_paisa: string }>(
        `SELECT net_paisa::text AS net_paisa FROM payroll_statements WHERE tenant_id = $1 AND run_id = $2 AND employee_id = $3`,
        [context.tenantId, runId, employeeId],
      );
      if (!stmt.rows[0]) throw new NotFoundException('payroll statement not found for this run/employee');
      const netPaise = BigInt(stmt.rows[0].net_paisa);
      const dueDate = statutoryWageDueDate(r0.period_start, r0.period_end);

      const allocation = allocateNetPayWithholdAndRelease({
        currentPeriodNetPayPaise: netPaise < 0n ? 0n : netPaise,
        requestedNewWithholdPaise: reqPaise,
        withholdReason: reason as 'NEW_JOINER_END_OF_MONTH' | 'NOTICE_PERIOD_EXIT' | 'STATUTORY_PERMITTED_OTHER',
        currentSalaryOnHold: false,
        currentPeriodStatutoryWageDueDateIso: dueDate,
        plannedDisbursementDateIso: plannedDate,
        priorWithheldBalances: [],
        requestedReleases: [],
        legalExceptionApprovedForDelay: legalApproved && legalReason.length > 0,
        legalExceptionReason: legalReason || undefined,
      });

      // Refuse loudly if the CoW s.17 guard or unverified basis blocked the hold —
      // never record a partial hold the operator did not intend.
      if (allocation.withheldFromCurrentNetPaise !== reqPaise) {
        throw new BadRequestException({
          code: 'WITHHOLD_NOT_PERMITTED',
          message: 'Net-pay hold refused by statutory wage due-date / legal basis guard (Code on Wages s.17).',
          warnings: allocation.warnings,
          statutoryWageDueDate: dueDate,
        });
      }

      const inserted = await client.query<{ id: string }>(
        `INSERT INTO salary_withhold_events
           (tenant_id, employee_id, run_id, withheld_paise, withhold_reason, statutory_wage_due_date, legal_exception_reason)
         VALUES ($1,$2,$3,$4::bigint,$5,$6::date,$7)
         ON CONFLICT (tenant_id, run_id, employee_id) DO NOTHING
         RETURNING id`,
        [context.tenantId, employeeId, runId, reqPaise.toString(), reason, dueDate, legalReason || null],
      );
      let eventId = inserted.rows[0]?.id;
      const alreadyExisted = !eventId;
      if (!eventId) {
        const existing = await client.query<{ id: string }>(
          `SELECT id FROM salary_withhold_events WHERE tenant_id = $1 AND run_id = $2 AND employee_id = $3`,
          [context.tenantId, runId, employeeId],
        );
        eventId = existing.rows[0]!.id;
      } else {
        await writeAuditLog(client, {
          tenantId: context.tenantId,
          actorId: context.userId ?? null,
          action: 'payroll.net_pay_withheld',
          entity: 'salary_withhold_event',
          entityId: eventId,
          after: { employeeId, runId, withheldPaise: reqPaise.toString(), withholdReason: reason, statutoryWageDueDate: dueDate, legalExceptionReason: legalReason || null },
        });
      }
      return {
        eventId,
        employeeId,
        runId,
        withheldPaise: reqPaise.toString(),
        statutoryWageDueDate: dueDate,
        alreadyExisted,
        warnings: allocation.warnings,
        verification: { status: 'UNVERIFIED', note: LEDGER_NOTE },
      };
    });
  }

  async release(context: TenantContext, body: unknown): Promise<Record<string, unknown>> {
    const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const releaseRunId = String(b.releaseRunId ?? '');
    const employeeId = String(b.employeeId ?? '');
    if (!isUuid(releaseRunId) || !isUuid(employeeId)) throw new BadRequestException('releaseRunId and employeeId must be uuids');
    const rawReleases = Array.isArray(b.releases) ? b.releases : [];
    if (rawReleases.length === 0 || rawReleases.length > 200) {
      throw new BadRequestException('releases must be a non-empty array of at most 200 items');
    }
    const requestedReleases = rawReleases.map((r: any, i: number) => {
      const eventId = String(r?.eventId ?? '');
      if (!isUuid(eventId)) throw new BadRequestException(`releases[${i}].eventId must be a uuid`);
      return { withholdingEventId: eventId, releasePaise: digitsPositive(r.releasePaisa, `releases[${i}].releasePaisa`) };
    });
    const plannedDate = requireIsoDate(b.plannedDisbursementDateIso, 'plannedDisbursementDateIso');
    const currentSalaryOnHold = b.currentSalaryOnHold === true;

    return this.db.withTenant(context.tenantId, async (client) => {
      const run = await client.query<{ period_start: string; period_end: string }>(
        `SELECT p.start_date::text AS period_start, p.end_date::text AS period_end
           FROM payroll_runs r
           JOIN payroll_periods p ON p.tenant_id = r.tenant_id AND p.id = r.period_id
          WHERE r.tenant_id = $1 AND r.id = $2`,
        [context.tenantId, releaseRunId],
      );
      if (!run.rows[0]) throw new NotFoundException('releaseRunId payroll run not found');

      const events = await client.query<{ id: string; withheld_paise: string; released_paise: string }>(
        `SELECT id, withheld_paise::text AS withheld_paise, released_paise::text AS released_paise
           FROM salary_withhold_events
          WHERE tenant_id = $1 AND employee_id = $2 AND withheld_paise > released_paise
          ORDER BY created_at, id`,
        [context.tenantId, employeeId],
      );
      const periodStart = run.rows[0]!.period_start;
      const periodEnd = run.rows[0]!.period_end;
      const byId = new Map(events.rows.map((e) => [e.id, e]));
      for (const r of requestedReleases) {
        if (!byId.has(r.withholdingEventId)) {
          throw new BadRequestException(`Withholding event ${r.withholdingEventId} not found or already fully released for this employee`);
        }
      }

      const allocation = allocateNetPayWithholdAndRelease({
        currentPeriodNetPayPaise: 0n,
        requestedNewWithholdPaise: 0n,
        withholdReason: 'STATUTORY_PERMITTED_OTHER',
        currentSalaryOnHold,
        currentPeriodStatutoryWageDueDateIso: statutoryWageDueDate(periodStart, periodEnd),
        plannedDisbursementDateIso: plannedDate,
        priorWithheldBalances: events.rows.map((e) => ({
          withholdingEventId: e.id,
          openingWithheldBalancePaise: BigInt(e.withheld_paise) - BigInt(e.released_paise),
          originalWithheldFromPeriodIso: periodStart,
          statutoryWageDueDateIso: plannedDate,
        })),
        requestedReleases,
      });

      const inserted: Array<{ eventId: string; releasedPaise: string; releaseId: string }> = [];
      for (const p of allocation.perEvent) {
        if (p.releasedNowPaise <= 0n) continue;
        // Append-only ledger: idempotent on (tenant_id, release_run_id, event_id).
        // Trigger apply_salary_withhold_release() enforces released_paise ceiling
        // and updates counters under FOR NO KEY UPDATE — concurrent over-release
        // fails with 23514 rather than releasing money twice.
        const res = await client.query<{ id: string; released_paise: string }>(
          `INSERT INTO salary_withhold_releases (tenant_id, event_id, employee_id, release_run_id, released_paise)
           VALUES ($1,$2,$3,$4,$5::bigint)
           ON CONFLICT (tenant_id, release_run_id, event_id) DO NOTHING
           RETURNING id, released_paise::text AS released_paise`,
          [context.tenantId, p.withholdingEventId, employeeId, releaseRunId, p.releasedNowPaise.toString()],
        );
        const row = res.rows[0];
        if (row) {
          inserted.push({ eventId: p.withholdingEventId, releasedPaise: row.released_paise, releaseId: row.id });
          await writeAuditLog(client, {
            tenantId: context.tenantId,
            actorId: context.userId ?? null,
            action: 'payroll.withhold_released',
            entity: 'salary_withhold_event',
            entityId: p.withholdingEventId,
            after: { employeeId, releaseRunId, releasedPaise: row.released_paise },
          });
        }
      }

      return {
        employeeId,
        releaseRunId,
        releases: inserted,
        requestedCount: requestedReleases.length,
        insertedCount: inserted.length,
        warnings: allocation.warnings,
        verification: { status: 'UNVERIFIED', note: LEDGER_NOTE },
      };
    });
  }
}
