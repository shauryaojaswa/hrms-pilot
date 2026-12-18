import { BadRequestException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { DayStatus } from '@hrms/payroll-engine';
import { DatabaseService } from '../db/database.service.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { isDateString, isUuid } from '../common/validation.js';

const DAY_STATUSES: readonly DayStatus[] = [
  'PRESENT','HALF_DAY','ABSENT','WEEKLY_OFF','HOLIDAY','PAID_LEAVE','LOP_LEAVE','ON_DUTY','WFH','MATERNITY',
];

export function isValidDayStatus(v: unknown): v is DayStatus {
  return typeof v === 'string' && (DAY_STATUSES as readonly string[]).includes(v);
}

function saneDate(value: string): boolean {
  if (!isDateString(value)) return false;
  const y = Number(value.slice(0, 4));
  return y >= 1900 && y <= 2100;
}

function isNonNegInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

export interface AttendanceDayRow {
  employeeId: string;
  date: string;
  status: DayStatus;
  workedMinutes: number;
  otMinutes: number;
  firstInAt?: string | null;
  lastOutAt?: string | null;
}

export interface AttendanceDayApi {
  date: string;
  status: DayStatus;
  workedMinutes: number;
  otMinutes: number;
  firstInAt?: string | null;
  lastOutAt?: string | null;
}

export interface AttendanceSummaryApi {
  presentDays: number;
  halfDays: number;
  absentDays: number;
  lopLeaveDays: number;
  paidLeaveDays: number;
  weeklyOffDays: number;
  holidayDays: number;
  onDutyDays: number;
  otMinutes: number;
}

export interface CreateRegularizationRequest {
  employeeId: string;
  date: string;
  status: DayStatus;
  workedMinutes: number;
  otMinutes?: number;
  reason: string;
}

@Injectable()
export class AttendanceService {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  private summaryFromDays(days: { status: DayStatus; otMinutes: number }[]): AttendanceSummaryApi {
    const s: AttendanceSummaryApi = {
      presentDays: 0, halfDays: 0, absentDays: 0, lopLeaveDays: 0,
      paidLeaveDays: 0, weeklyOffDays: 0, holidayDays: 0, onDutyDays: 0, otMinutes: 0,
    };
    for (const d of days) {
      switch (d.status) {
        case 'PRESENT': s.presentDays++; break;
        case 'HALF_DAY': s.halfDays++; break;
        case 'ABSENT': s.absentDays++; break;
        case 'LOP_LEAVE': s.lopLeaveDays++; break;
        case 'PAID_LEAVE': s.paidLeaveDays++; break;
        case 'WEEKLY_OFF': s.weeklyOffDays++; break;
        case 'HOLIDAY': s.holidayDays++; break;
        case 'ON_DUTY':
        case 'WFH':
        case 'MATERNITY':
          s.onDutyDays++; break;
      }
      s.otMinutes += d.otMinutes;
    }
    return s;
  }

  async getSheet(context: TenantContext, employeeId: string, periodStart: string, periodEnd: string) {
    if (!isUuid(employeeId)) throw new BadRequestException('employeeId must be a uuid');
    if (!saneDate(periodStart)) throw new BadRequestException('periodStart must be a YYYY-MM-DD date');
    if (!saneDate(periodEnd)) throw new BadRequestException('periodEnd must be a YYYY-MM-DD date');
    if (periodStart > periodEnd) throw new BadRequestException('periodStart must be <= periodEnd');

    return this.db.withTenant(context.tenantId, async (client) => {
      const { rows } = await client.query<any>(
        `SELECT day_date, status, worked_minutes, ot_minutes, first_in_at, last_out_at
           FROM attendance_days
          WHERE employee_id = $1 AND day_date BETWEEN $2 AND $3
          ORDER BY day_date`,
        [employeeId, periodStart, periodEnd],
      );
      const days: AttendanceDayApi[] = rows.map((r) => ({
        date: String(r.day_date),
        status: r.status as DayStatus,
        workedMinutes: Number(r.worked_minutes ?? 0),
        otMinutes: Number(r.ot_minutes ?? 0),
        firstInAt: r.first_in_at ? new Date(r.first_in_at).toISOString() : null,
        lastOutAt: r.last_out_at ? new Date(r.last_out_at).toISOString() : null,
      }));
      const summary = this.summaryFromDays(days);
      return { days, summary };
    });
  }

  async upsertDays(context: TenantContext, days: AttendanceDayRow[]): Promise<{ written: number }> {
    if (!Array.isArray(days) || days.length === 0) throw new BadRequestException('days must be a non-empty array');
    for (const d of days) {
      if (!isUuid(d.employeeId)) throw new BadRequestException(`invalid employeeId "${d.employeeId}"`);
      if (!saneDate(d.date)) throw new BadRequestException(`invalid date "${d.date}"`);
      if (!isValidDayStatus(d.status)) throw new BadRequestException(`unknown status "${d.status}"`);
      if (!isNonNegInt(d.workedMinutes)) throw new BadRequestException(`workedMinutes must be a non-negative integer (got "${d.workedMinutes}")`);
      if (!isNonNegInt(d.otMinutes)) throw new BadRequestException(`otMinutes must be a non-negative integer (got "${d.otMinutes}")`);
    }
    return this.db.withTenant(context.tenantId, async (client) => {
      let written = 0;
      for (const d of days) {
        await client.query(
          `INSERT INTO attendance_days
             (tenant_id, employee_id, day_date, status, first_in_at, last_out_at, worked_minutes, ot_minutes, computed_version, computed_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'manual',now())
           ON CONFLICT (tenant_id, employee_id, day_date) DO UPDATE SET
             status = EXCLUDED.status,
             first_in_at = EXCLUDED.first_in_at,
             last_out_at = EXCLUDED.last_out_at,
             worked_minutes = EXCLUDED.worked_minutes,
             ot_minutes = EXCLUDED.ot_minutes,
             computed_version = 'manual',
             computed_at = now()`,
          [context.tenantId, d.employeeId, d.date, d.status,
            d.firstInAt ?? null, d.lastOutAt ?? null, d.workedMinutes, d.otMinutes],
        );
        written++;
      }
      return { written };
    });
  }

  async importCsv(context: TenantContext, csv: string): Promise<{ inserted: number; duplicates: number; rejected: number; errors: { row: number; message: string }[] }> {
    const parsed = parseCsvLocal(csv);
    const headers = parsed.headers;
    const records = parsed.records;

    // validate header
    const lower = headers.map((h) => h.toLowerCase());
    if (!lower.includes('employee_code') && !lower.includes('employee code') && !lower.includes('employeecode')) {
      throw new BadRequestException('CSV header must contain employee_code');
    }
    if (!lower.includes('date')) throw new BadRequestException('CSV header must contain date');
    if (!lower.includes('status')) throw new BadRequestException('CSV header must contain status');

    // employee code lookup
    const codeToId = new Map<string, string>();
    const errors: { row: number; message: string }[] = [];
    let inserted = 0;
    let duplicates = 0;
    let rejected = 0;

    // Preload employees
    const codes = new Set<string>();
    for (const rec of records) {
      const c = getField(rec, 'employee_code', 'employee code', 'employeecode');
      if (c) codes.add(c);
    }
    await this.db.withTenant(context.tenantId, async (client) => {
      if (codes.size > 0) {
        const { rows } = await client.query<{ id: string; employee_code: string }>(
          `SELECT id, employee_code FROM employees WHERE employee_code = ANY($1::text[])`,
          [[...codes]],
        );
        for (const r of rows) codeToId.set(r.employee_code, r.id);
      }
    });

    // process rows
    for (let i = 0; i < records.length; i++) {
      const rec = records[i]!;
      const rowNo = i + 2;
      const code = getField(rec, 'employee_code', 'employee code', 'employeecode');
      const date = getField(rec, 'date');
      const statusRaw = getField(rec, 'status');
      if (!code) { errors.push({ row: rowNo, message: 'missing employee_code' }); rejected++; continue; }
      if (!date) { errors.push({ row: rowNo, message: 'missing date' }); rejected++; continue; }
      if (!statusRaw) { errors.push({ row: rowNo, message: 'missing status' }); rejected++; continue; }
      const empId = codeToId.get(code);
      if (!empId) { errors.push({ row: rowNo, message: `unknown employee_code "${code}"` }); rejected++; continue; }
      if (!saneDate(date)) { errors.push({ row: rowNo, message: `invalid date "${date}"` }); rejected++; continue; }
      if (!isValidDayStatus(statusRaw.toUpperCase() as any) && !isValidDayStatus(statusRaw as any)) {
        // try map? statuses must be exact DayStatus; but allow case-insensitive match to allowed
        const upper = statusRaw.toUpperCase();
        if (!(DAY_STATUSES as string[]).includes(upper)) {
          errors.push({ row: rowNo, message: `unknown status "${statusRaw}"` }); rejected++; continue;
        }
      }
      const status = statusRaw.toUpperCase() as DayStatus;
      const workedStr = getField(rec, 'worked_minutes', 'worked minutes', 'workedminutes');
      const otStr = getField(rec, 'ot_minutes', 'ot minutes', 'otminutes');
      const workedMinutes = workedStr === '' ? 0 : Number(workedStr);
      const otMinutes = otStr === '' ? 0 : Number(otStr);
      if (!Number.isInteger(workedMinutes) || workedMinutes < 0) { errors.push({ row: rowNo, message: `invalid worked_minutes "${workedStr}"` }); rejected++; continue; }
      if (!Number.isInteger(otMinutes) || otMinutes < 0) { errors.push({ row: rowNo, message: `invalid ot_minutes "${otStr}"` }); rejected++; continue; }
      const firstIn = getField(rec, 'first_in', 'first in', 'firstin') || null;
      const lastOut = getField(rec, 'last_out', 'last out', 'lastout') || null;

      // insert
      const res = await this.db.withTenant(context.tenantId, async (client) => {
        const r = await client.query<{ id: string }>(
          `INSERT INTO attendance_days
             (tenant_id, employee_id, day_date, status, first_in_at, last_out_at, worked_minutes, ot_minutes, computed_version, computed_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'import',now())
           ON CONFLICT (tenant_id, employee_id, day_date) DO NOTHING
           RETURNING id`,
          [context.tenantId, empId, date, status, firstIn, lastOut, workedMinutes, otMinutes],
        );
        return r.rowCount ?? 0;
      });
      if (res === 0) duplicates++;
      else inserted++;
    }

    return { inserted, duplicates, rejected, errors };
  }

  async getPunches(context: TenantContext, employeeId: string, from: string, to: string) {
    if (!isUuid(employeeId)) throw new BadRequestException('employeeId must be a uuid');
    return this.db.withTenant(context.tenantId, async (client) => {
      const { rows } = await client.query<any>(
        `SELECT id, employee_id, device_id, device_punch_id, punch_type, occurred_at, recorded_at, source, flags
           FROM attendance_punches
          WHERE employee_id = $1 AND occurred_at >= $2 AND occurred_at <= $3
          ORDER BY occurred_at`,
        [employeeId, from, to],
      );
      return rows;
    });
  }

  async lockPeriod(context: TenantContext, periodStart: string, periodEnd: string): Promise<{ locked: number }> {
    if (!saneDate(periodStart)) throw new BadRequestException('periodStart must be a YYYY-MM-DD date');
    if (!saneDate(periodEnd)) throw new BadRequestException('periodEnd must be a YYYY-MM-DD date');
    return this.db.withTenant(context.tenantId, async (client) => {
      // active employees
      const { rows: emps } = await client.query<{ id: string; employee_code: string }>(
        `SELECT id, employee_code FROM employees WHERE status = 'ACTIVE'`,
      );
      const daysInPeriod = countDays(periodStart, periodEnd);
      const missing: string[] = [];
      for (const emp of emps) {
        const { rows: cnt } = await client.query<{ c: string }>(
          `SELECT COUNT(*)::text AS c FROM attendance_days WHERE employee_id = $1 AND day_date BETWEEN $2 AND $3`,
          [emp.id, periodStart, periodEnd],
        );
        if (Number(cnt[0]?.c ?? 0) < daysInPeriod) missing.push(emp.employee_code);
      }
      if (missing.length > 0) {
        throw new BadRequestException(`Cannot lock: missing attendance rows for employees: ${missing.join(', ')}`);
      }
      const { rowCount } = await client.query(
        `UPDATE attendance_days SET locked_at = now() WHERE day_date BETWEEN $1 AND $2 AND locked_at IS NULL`,
        [periodStart, periodEnd],
      );
      return { locked: rowCount ?? 0 };
    });
  }

  // ---------------------------------------------------------------------------
  // Regularizations (maker-checker)
  // ---------------------------------------------------------------------------

  async listRegularizations(
    context: TenantContext,
    filters: { employeeId?: string; status?: string; from?: string; to?: string },
  ) {
    if (filters.employeeId !== undefined && !isUuid(filters.employeeId)) {
      throw new BadRequestException('employeeId must be a uuid');
    }
    if (filters.status !== undefined && !['PENDING', 'APPROVED', 'REJECTED'].includes(filters.status)) {
      throw new BadRequestException('status must be PENDING, APPROVED or REJECTED');
    }
    if (filters.from !== undefined && !saneDate(filters.from)) {
      throw new BadRequestException('from must be a YYYY-MM-DD date');
    }
    if (filters.to !== undefined && !saneDate(filters.to)) {
      throw new BadRequestException('to must be a YYYY-MM-DD date');
    }
    return this.db.withTenant(context.tenantId, async (client) => {
      const conditions: string[] = [];
      const params: unknown[] = [];
      if (filters.employeeId) { params.push(filters.employeeId); conditions.push(`r.employee_id = $${params.length}`); }
      if (filters.status) { params.push(filters.status); conditions.push(`r.status = $${params.length}`); }
      if (filters.from) { params.push(filters.from); conditions.push(`r.day_date >= $${params.length}`); }
      if (filters.to) { params.push(filters.to); conditions.push(`r.day_date <= $${params.length}`); }
      const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      const { rows } = await client.query<any>(
        `SELECT r.id, r.employee_id, e.employee_code, e.full_name, r.day_date,
                r.requested_status, r.requested_worked_minutes, r.requested_ot_minutes,
                r.reason, r.requested_by, r.requested_at,
                r.status, r.decided_by, r.decided_at, r.decision_note,
                r.original_status, r.original_worked_minutes, r.original_ot_minutes,
                r.original_first_in_at, r.original_last_out_at, r.original_locked_at,
                r.applied_at
           FROM attendance_regularizations r
           JOIN employees e ON e.tenant_id = r.tenant_id AND e.id = r.employee_id
          ${where}
          ORDER BY r.requested_at DESC, r.day_date DESC`,
        params,
      );
      return rows.map((r) => this.mapRegularization(r));
    });
  }

  async createRegularization(context: TenantContext, body: CreateRegularizationRequest) {
    if (!isUuid(body.employeeId)) throw new BadRequestException('employeeId must be a uuid');
    if (!saneDate(body.date)) throw new BadRequestException('date must be a YYYY-MM-DD date');
    if (!isValidDayStatus(body.status)) throw new BadRequestException(`unknown status "${body.status}"`);
    if (!isNonNegInt(body.workedMinutes)) throw new BadRequestException('workedMinutes must be a non-negative integer');
    const ot = body.otMinutes ?? 0;
    if (!isNonNegInt(ot)) throw new BadRequestException('otMinutes must be a non-negative integer');
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    if (reason.length === 0) throw new BadRequestException('reason is required');

    return this.db.withTenant(context.tenantId, async (client) => {
      // Ensure employee belongs to tenant (RLS also protects, but give a clear error).
      const emp = await client.query<{ id: string }>(
        `SELECT id FROM employees WHERE id = $1`,
        [body.employeeId],
      );
      if (!emp.rows[0]) throw new NotFoundException('employee not found');

      // Capture original day state at request time (the correction is not a rewrite).
      const day = await client.query<any>(
        `SELECT status, worked_minutes, ot_minutes, first_in_at, last_out_at, locked_at
           FROM attendance_days
          WHERE employee_id = $1 AND day_date = $2`,
        [body.employeeId, body.date],
      );
      const original = day.rows[0] ?? null;

      // Prevent conflicting pending requests for the same employee/day.
      const pending = await client.query<{ id: string }>(
        `SELECT id FROM attendance_regularizations
          WHERE employee_id = $1 AND day_date = $2 AND status = 'PENDING'
          LIMIT 1`,
        [body.employeeId, body.date],
      );
      if (pending.rows[0]) {
        throw new BadRequestException('a pending regularization already exists for this employee and date');
      }

      const inserted = await client.query<{ id: string }>(
        `INSERT INTO attendance_regularizations
           (tenant_id, employee_id, day_date,
            requested_status, requested_worked_minutes, requested_ot_minutes, reason,
            requested_by, status,
            original_status, original_worked_minutes, original_ot_minutes,
            original_first_in_at, original_last_out_at, original_locked_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'PENDING',$9,$10,$11,$12,$13,$14)
         RETURNING id`,
        [
          context.tenantId, body.employeeId, body.date,
          body.status, body.workedMinutes, ot, reason,
          context.userId,
          original?.status ?? null,
          original ? Number(original.worked_minutes ?? 0) : null,
          original ? Number(original.ot_minutes ?? 0) : null,
          original?.first_in_at ?? null,
          original?.last_out_at ?? null,
          original?.locked_at ?? null,
        ],
      );
      const id = inserted.rows[0]!.id;

      await this.audit(client, context, 'attendance.regularization.requested', id, null, {
        employeeId: body.employeeId,
        date: body.date,
        requested: { status: body.status, workedMinutes: body.workedMinutes, otMinutes: ot },
        reason,
        original: original ? {
          status: original.status,
          workedMinutes: Number(original.worked_minutes ?? 0),
          otMinutes: Number(original.ot_minutes ?? 0),
          lockedAt: original.locked_at,
        } : null,
      });

      const { rows } = await client.query<any>(
        `SELECT r.id, r.employee_id, e.employee_code, e.full_name, r.day_date,
                r.requested_status, r.requested_worked_minutes, r.requested_ot_minutes,
                r.reason, r.requested_by, r.requested_at,
                r.status, r.decided_by, r.decided_at, r.decision_note,
                r.original_status, r.original_worked_minutes, r.original_ot_minutes,
                r.original_first_in_at, r.original_last_out_at, r.original_locked_at,
                r.applied_at
           FROM attendance_regularizations r
           JOIN employees e ON e.tenant_id = r.tenant_id AND e.id = r.employee_id
          WHERE r.id = $1`,
        [id],
      );
      return this.mapRegularization(rows[0]);
    });
  }

  private isUnrestricted(ctx: TenantContext): boolean {
    return !ctx.employeeId && !(ctx.entityIds && ctx.entityIds.length);
  }

  private async canApprove(ctx: TenantContext, employeeId: string, client?: any): Promise<boolean> {
    if (this.isUnrestricted(ctx)) return true;
    if (ctx.reportIds && ctx.reportIds.includes(employeeId)) return true;
    if (ctx.entityIds && ctx.entityIds.length) {
      const q = async (c: any) => {
        const r = await c.query(
          `SELECT w.entity_id FROM employees e JOIN work_locations w ON w.tenant_id=e.tenant_id AND w.id=e.location_id WHERE e.tenant_id=$1 AND e.id=$2`,
          [ctx.tenantId, employeeId],
        );
        const eid = r.rows[0]?.entity_id;
        return !!eid && ctx.entityIds!.includes(eid);
      };
      if (client) return q(client);
      return this.db.withTenant(ctx.tenantId, q);
    }
    return false;
  }

  async approveRegularization(context: TenantContext, id: string, decisionNote?: string) {
    if (!isUuid(id)) throw new BadRequestException('id must be a uuid');
    const note = typeof decisionNote === 'string' ? decisionNote.trim() : '';
    return this.db.withTenant(context.tenantId, async (client) => {
      const reqRes = await client.query<any>(
        `SELECT r.id, r.employee_id, r.day_date, r.requested_status, r.requested_worked_minutes,
                r.requested_ot_minutes, r.reason, r.requested_by, r.status,
                r.original_status, r.original_worked_minutes, r.original_ot_minutes,
                r.original_first_in_at, r.original_last_out_at, r.original_locked_at
           FROM attendance_regularizations r
          WHERE r.id = $1
          FOR UPDATE`,
        [id],
      );
      const req = reqRes.rows[0];
      if (!req) throw new NotFoundException('regularization not found');
      if (req.status !== 'PENDING') {
        throw new BadRequestException(`regularization is ${req.status}; only a PENDING request can be approved`);
      }
      if (!(await this.canApprove(context, req.employee_id, client))) {
         throw new ForbiddenException('not allowed to act on this employee');
       }
       if (req.requested_by === context.userId) {
        throw new BadRequestException('Maker-checker: the approver must be a different user from the requester.');
      }

      // Read the current day row (the truth at approval time).
      const dayRes = await client.query<any>(
        `SELECT status, worked_minutes, ot_minutes, first_in_at, last_out_at, locked_at
           FROM attendance_days
          WHERE employee_id = $1 AND day_date = $2
          FOR UPDATE`,
        [req.employee_id, req.day_date],
      );
      const current = dayRes.rows[0] ?? null;
      const wasLocked = current?.locked_at != null;

      // Apply the correction. A locked day may only be unlocked; so unlock first,
      // then write the corrected values and re-lock in the same transaction.
      if (current) {
        if (wasLocked) {
          await client.query(
            `UPDATE attendance_days SET locked_at = NULL
              WHERE employee_id = $1 AND day_date = $2 AND locked_at IS NOT NULL`,
            [req.employee_id, req.day_date],
          );
        }
        await client.query(
          `UPDATE attendance_days
              SET status = $3,
                  worked_minutes = $4,
                  ot_minutes = $5,
                  computed_version = 'regularization',
                  computed_at = now(),
                  locked_at = CASE WHEN $6::boolean THEN now() ELSE locked_at END
            WHERE employee_id = $1 AND day_date = $2`,
          [
            req.employee_id,
            req.day_date,
            req.requested_status,
            Number(req.requested_worked_minutes),
            Number(req.requested_ot_minutes),
            wasLocked,
          ],
        );
      } else {
        // No day row existed; insert the corrected day (not locked).
        await client.query(
          `INSERT INTO attendance_days
             (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version, computed_at)
           VALUES ($1,$2,$3,$4,$5,$6,'regularization',now())`,
          [
            context.tenantId,
            req.employee_id,
            req.day_date,
            req.requested_status,
            Number(req.requested_worked_minutes),
            Number(req.requested_ot_minutes),
          ],
        );
      }

      // Mark the request approved with the original values as they were at application time.
      await client.query(
        `UPDATE attendance_regularizations
            SET status = 'APPROVED',
                decided_by = $2,
                decided_at = now(),
                decision_note = $3,
                original_status = $4,
                original_worked_minutes = $5,
                original_ot_minutes = $6,
                original_first_in_at = $7,
                original_last_out_at = $8,
                original_locked_at = $9,
                applied_at = now()
          WHERE id = $1`,
        [
          id,
          context.userId,
          note || null,
          current?.status ?? req.original_status ?? null,
          current ? Number(current.worked_minutes ?? 0) : (req.original_worked_minutes ?? null),
          current ? Number(current.ot_minutes ?? 0) : (req.original_ot_minutes ?? null),
          current?.first_in_at ?? req.original_first_in_at ?? null,
          current?.last_out_at ?? req.original_last_out_at ?? null,
          current?.locked_at ?? req.original_locked_at ?? null,
        ],
      );

      await this.audit(client, context, 'attendance.regularization.approved', id,
        {
          status: current?.status ?? null,
          workedMinutes: current ? Number(current.worked_minutes ?? 0) : null,
          otMinutes: current ? Number(current.ot_minutes ?? 0) : null,
          lockedAt: current?.locked_at ?? null,
        },
        {
          employeeId: req.employee_id,
          date: String(req.day_date),
          status: req.requested_status,
          workedMinutes: Number(req.requested_worked_minutes),
          otMinutes: Number(req.requested_ot_minutes),
          reason: req.reason,
          requestedBy: req.requested_by,
          approvedBy: context.userId,
          unlockedAndRelocked: wasLocked,
        },
      );

      const { rows } = await client.query<any>(
        `SELECT r.id, r.employee_id, e.employee_code, e.full_name, r.day_date,
                r.requested_status, r.requested_worked_minutes, r.requested_ot_minutes,
                r.reason, r.requested_by, r.requested_at,
                r.status, r.decided_by, r.decided_at, r.decision_note,
                r.original_status, r.original_worked_minutes, r.original_ot_minutes,
                r.original_first_in_at, r.original_last_out_at, r.original_locked_at,
                r.applied_at
           FROM attendance_regularizations r
           JOIN employees e ON e.tenant_id = r.tenant_id AND e.id = r.employee_id
          WHERE r.id = $1`,
        [id],
      );
      return this.mapRegularization(rows[0]);
    });
  }

  async rejectRegularization(context: TenantContext, id: string, decisionNote?: string) {
    if (!isUuid(id)) throw new BadRequestException('id must be a uuid');
    const note = typeof decisionNote === 'string' ? decisionNote.trim() : '';
    return this.db.withTenant(context.tenantId, async (client) => {
      const reqRes = await client.query<any>(
        `SELECT id, employee_id, day_date, requested_status, requested_worked_minutes, requested_ot_minutes,
                reason, requested_by, status
           FROM attendance_regularizations
          WHERE id = $1
          FOR UPDATE`,
        [id],
      );
      const req = reqRes.rows[0];
      if (!req) throw new NotFoundException('regularization not found');
      if (req.status !== 'PENDING') {
        throw new BadRequestException(`regularization is ${req.status}; only a PENDING request can be rejected`);
      }
      if (!(await this.canApprove(context, req.employee_id, client))) {
         throw new ForbiddenException('not allowed to act on this employee');
       }
       if (req.requested_by === context.userId) {
        throw new BadRequestException('Maker-checker: the approver must be a different user from the requester.');
      }

      await client.query(
        `UPDATE attendance_regularizations
            SET status = 'REJECTED', decided_by = $2, decided_at = now(), decision_note = $3
          WHERE id = $1`,
        [id, context.userId, note || null],
      );

      await this.audit(client, context, 'attendance.regularization.rejected', id,
        { status: 'PENDING' },
        {
          employeeId: req.employee_id,
          date: String(req.day_date),
          requested: { status: req.requested_status, workedMinutes: Number(req.requested_worked_minutes), otMinutes: Number(req.requested_ot_minutes) },
          reason: req.reason,
          requestedBy: req.requested_by,
          rejectedBy: context.userId,
          decisionNote: note || null,
        },
      );

      const { rows } = await client.query<any>(
        `SELECT r.id, r.employee_id, e.employee_code, e.full_name, r.day_date,
                r.requested_status, r.requested_worked_minutes, r.requested_ot_minutes,
                r.reason, r.requested_by, r.requested_at,
                r.status, r.decided_by, r.decided_at, r.decision_note,
                r.original_status, r.original_worked_minutes, r.original_ot_minutes,
                r.original_first_in_at, r.original_last_out_at, r.original_locked_at,
                r.applied_at
           FROM attendance_regularizations r
           JOIN employees e ON e.tenant_id = r.tenant_id AND e.id = r.employee_id
          WHERE r.id = $1`,
        [id],
      );
      return this.mapRegularization(rows[0]);
    });
  }

  private mapRegularization(r: any) {
    return {
      id: r.id,
      employeeId: r.employee_id,
      employeeCode: r.employee_code,
      fullName: r.full_name,
      date: String(r.day_date),
      requestedStatus: r.requested_status,
      requestedWorkedMinutes: Number(r.requested_worked_minutes ?? 0),
      requestedOtMinutes: Number(r.requested_ot_minutes ?? 0),
      reason: r.reason,
      requestedBy: r.requested_by,
      requestedAt: r.requested_at,
      status: r.status,
      decidedBy: r.decided_by,
      decidedAt: r.decided_at,
      decisionNote: r.decision_note,
      originalStatus: r.original_status,
      originalWorkedMinutes: r.original_worked_minutes == null ? null : Number(r.original_worked_minutes),
      originalOtMinutes: r.original_ot_minutes == null ? null : Number(r.original_ot_minutes),
      originalFirstInAt: r.original_first_in_at ? new Date(r.original_first_in_at).toISOString() : null,
      originalLastOutAt: r.original_last_out_at ? new Date(r.original_last_out_at).toISOString() : null,
      originalLockedAt: r.original_locked_at ? new Date(r.original_locked_at).toISOString() : null,
      appliedAt: r.applied_at ? new Date(r.applied_at).toISOString() : null,
    };
  }

  private async audit(
    client: any,
    context: TenantContext,
    action: string,
    entityId: string,
    before: Record<string, unknown> | null,
    after: Record<string, unknown>,
  ): Promise<void> {
    await client.query(
      `INSERT INTO audit_log (tenant_id, actor_id, action, entity, entity_id, before, after)
       VALUES ($1, $2, $3, 'attendance_regularization', $4, $5::jsonb, $6::jsonb)`,
      [
        context.tenantId,
        context.userId,
        action,
        entityId,
        before === null ? null : JSON.stringify(before),
        JSON.stringify(after),
      ],
    );
  }
}

function countDays(start: string, end: string): number {
  const s = new Date(`${start}T00:00:00Z`);
  const e = new Date(`${end}T00:00:00Z`);
  return Math.round((e.getTime() - s.getTime()) / 86400000) + 1;
}

function parseCsvLocal(csv: string): { headers: string[]; records: Record<string, string>[] } {
  // robust csv parse
  const rows = parseCsvRaw(csv);
  if (rows.length === 0) return { headers: [], records: [] };
  const headers = rows[0]!.map((h) => h.trim());
  const records = rows.slice(1).map((r) => {
    const rec: Record<string, string> = {};
    headers.forEach((h, idx) => { rec[h] = (r[idx] ?? '').trim(); });
    return rec;
  });
  return { headers, records };
}

function parseCsvRaw(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let atFieldStart = true;
  const input = text.replace(/^\uFEFF/, '');
  let i = 0;
  while (i < input.length) {
    const ch = input[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') { field += '"'; i += 2; continue; }
        inQuotes = false; i++; continue;
      }
      field += ch; i++; continue;
    }
    if (atFieldStart && ch === '"') { inQuotes = true; atFieldStart = false; i++; continue; }
    if (ch === ',') { row.push(field); field = ''; atFieldStart = true; i++; continue; }
    if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; atFieldStart = true; i++; continue; }
    if (ch === '\r') { i++; continue; }
    field += ch; atFieldStart = false; i++;
  }
  if (field !== '' || row.length > 0) { row.push(field); rows.push(row); }
  while (rows.length > 0 && rows[rows.length - 1]!.every((c) => c.trim() === '')) rows.pop();
  return rows;
}

export function summarizeAttendanceDays(days: { status: DayStatus; otMinutes: number }[]): {
  presentDays: number; halfDays: number; absentDays: number; lopLeaveDays: number;
  paidLeaveDays: number; weeklyOffDays: number; holidayDays: number; onDutyDays: number; otMinutes: number;
} {
  const s = { presentDays: 0, halfDays: 0, absentDays: 0, lopLeaveDays: 0, paidLeaveDays: 0, weeklyOffDays: 0, holidayDays: 0, onDutyDays: 0, otMinutes: 0 };
  for (const d of days) {
    switch (d.status) {
      case 'PRESENT': s.presentDays++; break;
      case 'HALF_DAY': s.halfDays++; break;
      case 'ABSENT': s.absentDays++; break;
      case 'LOP_LEAVE': s.lopLeaveDays++; break;
      case 'PAID_LEAVE': s.paidLeaveDays++; break;
      case 'WEEKLY_OFF': s.weeklyOffDays++; break;
      case 'HOLIDAY': s.holidayDays++; break;
      case 'ON_DUTY': case 'WFH': case 'MATERNITY': s.onDutyDays++; break;
    }
    s.otMinutes += d.otMinutes;
  }
  return s;
}

function getField(rec: Record<string, string>, ...names: string[]): string {
  for (const n of names) {
    const key = Object.keys(rec).find((k) => k.toLowerCase().replace(/[\s_]/g, '') === n.toLowerCase().replace(/[\s_]/g, ''));
    if (key && rec[key] !== undefined && rec[key] !== '') return rec[key]!;
  }
  return '';
}
