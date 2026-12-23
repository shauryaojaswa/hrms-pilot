import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type pg from 'pg';
import { randomUUID } from 'node:crypto';
import { readSheetContents } from '@hrms/importers';
import { assertSpreadsheetSafeText } from '../common/spreadsheet.js';
import { isUuid } from '../common/validation.js';
import { log } from '../common/logging.js';
import { DatabaseService } from '../db/database.service.js';
import { writeAuditLog } from '../audit/audit-log.js';
import { NotificationDispatcher } from '../notifications/notification-dispatcher.js';
import { formatDayRange } from '../notifications/notification-text.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import {
  attendanceKey,
  hundredthsToDecimalString,
  ledgerKey,
  lopWeightFor,
  matchUploadEmployee,
  parseLeaveUploadRows,
  planLeaveUpload,
  uploadDebitKey,
  type ExistingAttendanceDay,
  type UploadEmployee,
  type UploadLeaveType,
} from './leave-upload.js';

function daysBetween(a: string, b: string): number {
  const ms = (s: string) => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10));
  const diff = (ms(b) - ms(a)) / 86400000;
  return diff < 0 ? 0 : Math.round(diff) + 1;
}

/**
 * The note a decision carries.
 *
 * A caller may send it as `note` or as `reason` - both are words a person
 * writes - and the note is stored trimmed. An absent note is an empty
 * string, never "undefined".
 */
function decisionNote(body: any): string {
  const raw = body?.note ?? body?.reason;
  return typeof raw === 'string' ? raw.trim() : '';
}

@Injectable()
export class LeaveService {
  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(NotificationDispatcher) private readonly notifications: NotificationDispatcher,
  ) {}

  async listTypes(context: TenantContext): Promise<unknown> {
    return this.db.withTenant(context.tenantId, async (client) => {
      const r = await client.query(`SELECT * FROM leave_types WHERE tenant_id=$1 ORDER BY code`, [context.tenantId]);
      return r.rows;
    });
  }

  async createType(context: TenantContext, body: any): Promise<unknown> {
    if (!body?.code || !body?.name) throw new BadRequestException('code and name required');
    assertSpreadsheetSafeText(body.code, 'code');
    assertSpreadsheetSafeText(body.name, 'name');
    return this.db.withTenant(context.tenantId, async (client) => {
      const r = await client.query(
        `INSERT INTO leave_types (tenant_id, code, name, is_paid, leave_kind, annual_quota, accrual_frequency, carry_forward, max_carry_forward_days, encashable, max_consecutive_days, min_service_days, allow_before_join)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
        [
          context.tenantId,
          body.code,
          body.name,
          body.isPaid !== false,
          body.leaveKind ?? 'EARNED',
          body.annualQuota ?? null,
          body.accrualFrequency ?? 'YEARLY',
          body.carryForward === true,
          body.maxCarryForwardDays ?? 0,
          body.encashable === true,
          body.maxConsecutiveDays ?? null,
          body.minServiceDays ?? 0,
          body.allowBeforeJoin === true,
        ],
      );
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'leave_type.created',
        entity: 'leave_type',
        entityId: r.rows[0]!.id,
        after: r.rows[0],
      });
      return r.rows[0]!;
    });
  }

  async balance(context: TenantContext, employeeId: string, leaveTypeId?: string): Promise<unknown> {
    if (!isUuid(employeeId)) throw new BadRequestException('employeeId must be uuid');
    return this.db.withTenant(context.tenantId, async (client) => {
      const types = leaveTypeId
        ? await client.query(`SELECT * FROM leave_types WHERE tenant_id=$1 AND id=$2`, [context.tenantId, leaveTypeId])
        : await client.query(`SELECT * FROM leave_types WHERE tenant_id=$1`, [context.tenantId]);
      const out: any[] = [];
      for (const t of types.rows) {
        const r = await client.query(
          `SELECT COALESCE(SUM(qty),0) AS bal FROM leave_ledger WHERE tenant_id=$1 AND employee_id=$2 AND leave_type_id=$3`,
          [context.tenantId, employeeId, t.id],
        );
        out.push({ leaveType: t, balanceDays: Number(r.rows[0]!.bal) });
      }
      return out;
    });
  }

  async listRequests(context: TenantContext, employeeId?: string): Promise<unknown> {
    return this.db.withTenant(context.tenantId, async (client) => {
      const params: any[] = [context.tenantId];
      let q = `SELECT * FROM leave_requests WHERE tenant_id=$1`;
      if (employeeId) { q += ` AND employee_id=$2`; params.push(employeeId); }
      q += ` ORDER BY created_at DESC`;
      const r = await client.query(q, params);
      // The note a decision carried - the reason a request was turned down -
      // is kept with the decision in the audit trail, and it is read back
      // here so the person who asked can see WHY.
      const notes = await this.decisionNotes(
        client,
        context.tenantId,
        r.rows.map((row: any) => String(row.id)),
      );
      return r.rows.map((row: any) => ({ ...row, decision_note: notes.get(String(row.id)) ?? null }));
    });
  }

  /**
   * The decision notes of leave requests, read from the audit trail.
   *
   * The leave request table has no note column (a migration would add one);
   * the decision's note is in the SAME hash-chained trail as every other
   * action, which is where the evidence of a decision belongs anyway.
   *
   * The newest row per request wins: a request that was decided twice (it
   * cannot be, but the trail would say so) shows the last decision.
   */
  async decisionNotes(client: pg.PoolClient, tenantId: string, ids: string[]): Promise<Map<string, string>> {
    const notes = new Map<string, string>();
    if (ids.length === 0) return notes;
    const rows = await client.query<{ entity_id: string; decision_note: string | null }>(
      `SELECT entity_id, after->>'decisionNote' AS decision_note
         FROM audit_log
        WHERE tenant_id = $1
          AND entity = 'leave_request'
          AND action IN ('leave.request.approved','leave.request.rejected')
          AND entity_id = ANY($2::text[])
        ORDER BY id DESC`,
      [tenantId, ids],
    );
    for (const row of rows.rows) {
      const id = String(row.entity_id);
      if (notes.has(id)) continue;
      const note = row.decision_note;
      notes.set(id, typeof note === 'string' && note.length > 0 ? note : '');
    }
    return notes;
  }

  async createRequest(context: TenantContext, body: any): Promise<unknown> {
    if (!isUuid(body?.employeeId) || !isUuid(body?.leaveTypeId)) throw new BadRequestException('employeeId/leaveTypeId must be uuid');
    if (!body?.startDate || !body?.endDate) throw new BadRequestException('dates required');
    const days = daysBetween(body.startDate, body.endDate);
    if (days <= 0) throw new BadRequestException('invalid date range');
    // eligibility
    return this.db.withTenant(context.tenantId, async (client) => {
      const emp = await client.query<{ date_of_joining: string }>(
        `SELECT date_of_joining FROM employees WHERE tenant_id=$1 AND id=$2`, [context.tenantId, body.employeeId]);
      if (!emp.rows[0]!) throw new NotFoundException('employee not found');
      // A DRAFT may have no date of joining (0083). Leave service and the
      // join date cannot be judged from a date that does not exist, and
      // `new Date(null)` is 1970 - a wrong answer that looks like one.
      if (emp.rows[0]!.date_of_joining === null) {
        throw new BadRequestException('employee has no date of joining, so leave cannot be judged: record it first');
      }
      const lt = await client.query<any>(`SELECT * FROM leave_types WHERE tenant_id=$1 AND id=$2`, [context.tenantId, body.leaveTypeId]);
      if (!lt.rows[0]!) throw new NotFoundException('leave type not found');
      const type = lt.rows[0]!;
      // service days
      const join = new Date(emp.rows[0]!.date_of_joining);
      const start = new Date(body.startDate);
      const serviceDays = Math.floor((start.getTime() - join.getTime()) / 86400000);
      if (serviceDays < (type.min_service_days ?? 0)) throw new BadRequestException('employee not yet eligible for this leave type');
      if (!type.allow_before_join && body.startDate < emp.rows[0]!.date_of_joining) throw new BadRequestException('leave before join not allowed');
      if (type.max_consecutive_days && days > type.max_consecutive_days) throw new BadRequestException('exceeds max consecutive days');
      // balance check
      const bal = await client.query<{ bal: string }>(
        `SELECT COALESCE(SUM(qty),0) AS bal FROM leave_ledger WHERE tenant_id=$1 AND employee_id=$2 AND leave_type_id=$3`,
        [context.tenantId, body.employeeId, body.leaveTypeId]);
      if (Number(bal.rows[0]!.bal) < days) throw new BadRequestException('insufficient leave balance');
      const r = await client.query(
        `INSERT INTO leave_requests (tenant_id, employee_id, leave_type_id, start_date, end_date, days, reason, requested_by, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'PENDING') RETURNING *`,
        [context.tenantId, body.employeeId, body.leaveTypeId, body.startDate, body.endDate, days, body.reason ?? null, context.userId],
      );
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'leave_request.created',
        entity: 'leave_request',
        entityId: r.rows[0]!.id,
        after: r.rows[0],
      });
      return r.rows[0]!;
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
        const r = await (c as any).query(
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

  async approveRequest(context: TenantContext, id: string, body: any): Promise<unknown> {
    if (!isUuid(id)) throw new BadRequestException('id must be uuid');
    const note = decisionNote(body);
    const decided = await this.db.withTenant(context.tenantId, async (client) => {
      const r = await client.query<any>(`SELECT * FROM leave_requests WHERE tenant_id=$1 AND id=$2 FOR UPDATE`, [context.tenantId, id]);
      const req = r.rows[0]!;
      if (!req) throw new NotFoundException('request not found');
      if (req.status !== 'PENDING') throw new BadRequestException('request not pending');
      if (!(await this.canApprove(context, req.employee_id, client))) throw new ForbiddenException('not allowed to act on this employee');
       if (req.requested_by && req.requested_by === context.userId) throw new BadRequestException('maker-checker: approver must differ from requester');
      // balance recheck
      const bal = await client.query<{ bal: string }>(
        `SELECT COALESCE(SUM(qty),0) AS bal FROM leave_ledger WHERE tenant_id=$1 AND employee_id=$2 AND leave_type_id=$3`,
        [context.tenantId, req.employee_id, req.leave_type_id]);
      if (Number(bal.rows[0]!.bal) < Number(req.days)) throw new BadRequestException('insufficient leave balance');
      // The attendance days the leave covers, read BEFORE anything is written.
      //
      // WHY: a locked day is final - the database refuses to change it - so an
      // approval that tried to write one came back as a 500 from the trigger
      // and the approver was told nothing useful. A locked day is refused here
      // as a 409 that names the dates and points at the regularisation path,
      // which is where a locked day is corrected.
      const existingDays = await client.query<{ day_date: string; locked_at: string | null }>(
        `SELECT day_date, locked_at FROM attendance_days
          WHERE tenant_id=$1 AND employee_id=$2 AND day_date BETWEEN $3::date AND $4::date`,
        [context.tenantId, req.employee_id, req.start_date, req.end_date]);
      const lockedDates = existingDays.rows
        .filter((row) => row.locked_at !== null && row.locked_at !== undefined)
        .map((row) => String(row.day_date));
      if (lockedDates.length > 0) {
        throw new ConflictException(
          `attendance for ${lockedDates.join(', ')} is locked; correct it through ` +
            'POST /v1/attendance/regularizations before approving this leave',
        );
      }
      // write attendance days PAID_LEAVE
      //
      // DO NOTHING, not DO UPDATE: an approval must never overwrite a day the
      // employee actually worked. The old clause set the status to PAID_LEAVE
      // on a day that already had PRESENT and 480 worked minutes - it turned
      // a worked day into a paid-leave day and left the minutes behind, so the
      // sheet said "paid leave" and the payroll paid the full day.
      // A day that is already on the sheet is left exactly as it is, and the
      // decision records which days those were.
      const daysAlreadyOnSheet = existingDays.rows.map((row) => String(row.day_date));
      for (let d = new Date(req.start_date); d <= new Date(req.end_date); d.setUTCDate(d.getUTCDate() + 1)) {
        const dateStr = d.toISOString().slice(0, 10);
        await client.query(
          `INSERT INTO attendance_days (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version, computed_at)
           VALUES ($1,$2,$3,'PAID_LEAVE',0,0,'leave',now())
           ON CONFLICT (tenant_id, employee_id, day_date) DO NOTHING`,
          [context.tenantId, req.employee_id, dateStr],
        );
      }
      // ledger entry
      await client.query(
        `INSERT INTO leave_ledger (tenant_id, employee_id, leave_type_id, day_date, qty, reference_type, reference_id, note)
         VALUES ($1,$2,$3,$4,$5,'LEAVE_TAKEN',$6,$7)`,
        [context.tenantId, req.employee_id, req.leave_type_id, req.start_date, -Number(req.days), req.id, note || null],
      );
      await client.query(
        `UPDATE leave_requests SET status='APPROVED', approved_by=$3, updated_at=now() WHERE tenant_id=$1 AND id=$2`,
        [context.tenantId, id, context.userId],
      );
      const updated = await client.query(`SELECT * FROM leave_requests WHERE tenant_id=$1 AND id=$2`, [context.tenantId, id]);
      // A decision is a decision: it belongs in the SAME hash-chained trail
      // as every other action, written in the SAME transaction as the change
      // it describes. The row says WHO decided and WHY.
      const who = await this.whoAndType(client, context.tenantId, req);
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'leave.request.approved',
        entity: 'leave_request',
        entityId: id,
        before: { status: 'PENDING' },
        after: {
          status: 'APPROVED',
          employeeId: req.employee_id,
          leaveTypeId: req.leave_type_id,
          leaveTypeName: who.leaveTypeName,
          days: Number(req.days),
          startDate: String(req.start_date),
          endDate: String(req.end_date),
          decidedBy: context.userId,
          decisionNote: note || null,
          // The days the sheet already carried and the approval therefore did
          // NOT touch. A decision that silently keeps a worked day as it is
          // has to say so, or the reader assumes the whole range became leave.
          attendanceDaysAlreadyOnSheet: daysAlreadyOnSheet,
        },
      });
      return {
        request: updated.rows[0]!,
        employeeName: who.employeeName,
        leaveTypeName: who.leaveTypeName,
        reason: note || null,
        attendanceDaysAlreadyOnSheet: daysAlreadyOnSheet,
      };
    });
    await this.notifyDecided(context, decided, 'APPROVED');
    return { ...decided.request, attendanceDaysAlreadyOnSheet: decided.attendanceDaysAlreadyOnSheet };
  }

  async rejectRequest(context: TenantContext, id: string, body: any): Promise<unknown> {
    if (!isUuid(id)) throw new BadRequestException('id must be uuid');
    // A rejection without a reason is a decision nobody can act on, so it is
    // refused - not stored, not shown.
    const reason = decisionNote(body);
    if (reason.length === 0) {
      throw new BadRequestException(
        'a reason is required to reject a leave request: say why, in one line',
      );
    }
    const decided = await this.db.withTenant(context.tenantId, async (client) => {
      const existing = await client.query(`SELECT employee_id, status FROM leave_requests WHERE tenant_id=$1 AND id=$2`, [context.tenantId, id]);
      const row = existing.rows[0];
      if (!row) throw new NotFoundException('request not found');
      if (row.status !== 'PENDING') throw new BadRequestException('request not pending');
      if (!(await this.canApprove(context, row.employee_id, client))) throw new ForbiddenException('not allowed to act on this employee');
      const r = await client.query(`UPDATE leave_requests SET status='REJECTED', approved_by=$3, updated_at=now() WHERE tenant_id=$1 AND id=$2 AND status='PENDING' RETURNING *`,
        [context.tenantId, id, context.userId]);
      if (!r.rows[0]!) throw new BadRequestException('request not pending or not found');
      const req = r.rows[0]!;
      const who = await this.whoAndType(client, context.tenantId, req);
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'leave.request.rejected',
        entity: 'leave_request',
        entityId: id,
        before: { status: 'PENDING' },
        after: {
          status: 'REJECTED',
          employeeId: req.employee_id,
          leaveTypeId: req.leave_type_id,
          leaveTypeName: who.leaveTypeName,
          days: Number(req.days),
          startDate: String(req.start_date),
          endDate: String(req.end_date),
          decidedBy: context.userId,
          decisionNote: reason,
        },
      });
      return { request: req, employeeName: who.employeeName, leaveTypeName: who.leaveTypeName, reason };
    });
    await this.notifyDecided(context, decided, 'REJECTED');
    return decided.request;
  }

  /** The employee's name and the leave type's name, for the message. */
  private async whoAndType(
    client: pg.PoolClient,
    tenantId: string,
    request: { employee_id: string; leave_type_id: string },
  ): Promise<{ employeeName: string; leaveTypeName: string }> {
    const who = await client.query<{ full_name: string | null; leave_type_name: string | null }>(
      `SELECT e.full_name, lt.name AS leave_type_name
         FROM employees e
         LEFT JOIN leave_types lt ON lt.tenant_id = e.tenant_id AND lt.id = $3
        WHERE e.tenant_id = $1 AND e.id = $2`,
      [tenantId, request.employee_id, request.leave_type_id],
    );
    return {
      employeeName: who.rows[0]?.full_name ?? 'Your leave',
      leaveTypeName: who.rows[0]?.leave_type_name ?? 'Leave',
    };
  }

  /**
   * Tell the person whose leave was decided - once.
   *
   * The message is queued AFTER the decision is committed, and a failure to
   * queue it never un-decides the leave: the decision is the fact, the
   * message is a courtesy. The dedup key is the request and the decision, so
   * a retry queues nothing new.
   */
  private async notifyDecided(
    context: TenantContext,
    decided: { request: any; employeeName: string; leaveTypeName: string; reason: string | null },
    decision: 'APPROVED' | 'REJECTED',
  ): Promise<void> {
    try {
      const request = decided.request;
      const outcome = await this.notifications.dispatchToEmployee({
        tenantId: context.tenantId,
        employeeId: request.employee_id,
        category: 'LEAVE_DECIDED',
        subjectId: String(request.id),
        event: decision,
        payload: {
          employeeName: decided.employeeName,
          decision,
          leaveTypeName: decided.leaveTypeName,
          days: Number(request.days ?? 0),
          period: formatDayRange(request.start_date, request.end_date),
          reason: decision === 'REJECTED' ? decided.reason : null,
        },
      });
      if (!outcome.queued && outcome.reason) {
        log('info', 'the leave decision was not notified', {
          tenantId: context.tenantId,
          requestId: String(request.id),
          reason: outcome.reason,
        });
      }
    } catch (error) {
      log('warn', 'the leave decision could not be queued as a notification', {
        tenantId: context.tenantId,
        requestId: String(decided.request?.id ?? ''),
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async accrue(context: TenantContext, body: any): Promise<unknown> {
    const freqFilter = body?.frequency;
    const employeeId = body?.employeeId;
    const leaveTypeId = body?.leaveTypeId;
    const asOf = body?.asOfDate ?? new Date().toISOString().slice(0, 10);
    return this.db.withTenant(context.tenantId, async (client) => {
      let typeQuery = `SELECT * FROM leave_types WHERE tenant_id=$1`;
      const params: any[] = [context.tenantId];
      if (leaveTypeId) { typeQuery += ` AND id=$2`; params.push(leaveTypeId); }
      const types = await client.query(typeQuery, params);
      // ORDER BY id: the employees are locked in this order below, and two
      // concurrent accruals that lock them in different orders would deadlock.
      let empQuery = `SELECT id, date_of_joining FROM employees WHERE tenant_id=$1`;
      const eparams: any[] = [context.tenantId];
      if (employeeId) { empQuery += ` AND id=$2`; eparams.push(employeeId); }
      empQuery += ` ORDER BY id`;
      const emps = await client.query(empQuery, eparams);
      let granted = 0;
      // Credits that were NOT made because the same credit already exists.
      // They are counted, not hidden: a caller that asked for an accrual and
      // got nothing has to be able to see that the day was already credited.
      let skipped = 0;
      for (const emp of emps.rows) {
        // LOCK the employee for the rest of the transaction.
        //
        // WHY: the accrual has no unique key to lean on - the ledger row has a
        // NULL reference_id, and the ledger is append-only, so a second call
        // with the same body used to credit the balance a second time. Two
        // concurrent accruals were worse: both saw no row, both inserted.
        // The row lock serialises them, and the existence check below turns
        // the second one into a no-op.
        await client.query(
          `SELECT id FROM employees WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,
          [context.tenantId, emp.id],
        );
        // A DRAFT with no date of joining accrues nothing: its service days
        // are unknown, and 1970 is not an answer.
        if (emp.date_of_joining === null) continue;
        for (const t of types.rows) {
          if (freqFilter && t.accrual_frequency !== freqFilter) continue;
          if (!t.annual_quota) continue;
          const join = new Date(emp.date_of_joining);
          const asof = new Date(asOf);
          const serviceDays = Math.floor((asof.getTime() - join.getTime()) / 86400000);
          if (serviceDays < (t.min_service_days ?? 0)) continue;
          let qty = Number(t.annual_quota);
          if (t.accrual_frequency === 'MONTHLY') qty = qty / 12;
          else if (t.accrual_frequency === 'QUARTERLY') qty = qty / 4;
          if (qty <= 0) continue;
          // Already credited for this employee, this leave type and this day?
          const already = await client.query(
            `SELECT id FROM leave_ledger
              WHERE tenant_id=$1 AND employee_id=$2 AND leave_type_id=$3
                AND day_date=$4::date AND reference_type='ACCRUAL'
              LIMIT 1`,
            [context.tenantId, emp.id, t.id, asOf],
          );
          if (already.rows.length > 0) {
            skipped++;
            continue;
          }
          await client.query(
            `INSERT INTO leave_ledger (tenant_id, employee_id, leave_type_id, day_date, qty, reference_type, reference_id, note)
             VALUES ($1,$2,$3,$4,$5,'ACCRUAL',NULL,$6)`,
            [context.tenantId, emp.id, t.id, asOf, qty, `accrual ${t.accrual_frequency}`],
          );
          granted++;
        }
      }
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'leave.accrued',
        entity: 'leave_accrual',
        entityId: null,
        after: { granted, skipped, frequency: freqFilter ?? null, leaveTypeId: leaveTypeId ?? null, employeeId: employeeId ?? null, asOf },
      });
      return { granted, skipped };
    });
  }

  async carryForward(context: TenantContext, body: any): Promise<unknown> {
    const fromYear = body?.fromYear ?? new Date().getFullYear();
    const toYear = body?.toYear ?? fromYear + 1;
    const cutoff = `${fromYear}-12-31`;
    const nextStart = `${toYear}-01-01`;
    return this.db.withTenant(context.tenantId, async (client) => {
      const types = await client.query(`SELECT * FROM leave_types WHERE tenant_id=$1`, [context.tenantId]);
      // ORDER BY id: the employees are locked in this order below (see accrue).
      const emps = await client.query(`SELECT id FROM employees WHERE tenant_id=$1 ORDER BY id`, [context.tenantId]);
      let processed = 0;
      // Carry-forward credits that were NOT made because the same carry
      // already exists - counted, not hidden.
      let skipped = 0;
      for (const emp of emps.rows) {
        // The employee row is locked for the rest of the transaction: the
        // carry-forward has no unique key to lean on (the ledger row carries a
        // NULL reference_id), so without the lock two runs could both decide
        // that the balance is still there and both credit it.
        await client.query(
          `SELECT id FROM employees WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,
          [context.tenantId, emp.id],
        );
        for (const t of types.rows) {
          if (!t.carry_forward) continue;
          // Already carried forward for this employee and leave type? The
          // credit for a year is made once; a second run must not repeat it.
          const already = await client.query(
            `SELECT id FROM leave_ledger
              WHERE tenant_id=$1 AND employee_id=$2 AND leave_type_id=$3
                AND day_date=$4::date AND reference_type='CARRY_FORWARD'
              LIMIT 1`,
            [context.tenantId, emp.id, t.id, nextStart],
          );
          if (already.rows.length > 0) {
            skipped++;
            continue;
          }
          const bal = await client.query<{ bal: string }>(
            `SELECT COALESCE(SUM(qty),0) AS bal FROM leave_ledger WHERE tenant_id=$1 AND employee_id=$2 AND leave_type_id=$3 AND day_date <= $4::date`,
            [context.tenantId, emp.id, t.id, cutoff]);
          const balance = Number(bal.rows[0]!.bal);
          if (balance <= 0) continue;
          const carry = Math.min(balance, Number(t.max_carry_forward_days ?? 0));
          const lapse = balance - carry;
          if (carry > 0) {
            await client.query(
              `INSERT INTO leave_ledger (tenant_id, employee_id, leave_type_id, day_date, qty, reference_type, reference_id, note)
               VALUES ($1,$2,$3,$4,$5,'CARRY_FORWARD',NULL,$6)`,
              [context.tenantId, emp.id, t.id, nextStart, carry, `carry forward ${fromYear}->${toYear}`],
            );
          }
          if (lapse > 0) {
            await client.query(
              `INSERT INTO leave_ledger (tenant_id, employee_id, leave_type_id, day_date, qty, reference_type, reference_id, note)
               VALUES ($1,$2,$3,$4,$5,'LAPSE',NULL,$6)`,
              [context.tenantId, emp.id, t.id, cutoff, -lapse, `lapse ${fromYear}`],
            );
          }
          processed++;
        }
      }
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'leave.carry_forward',
        entity: 'leave_accrual',
        entityId: null,
        after: { processed, skipped, fromYear, toYear },
      });
      return { processed, skipped };
    });
  }

  async encash(context: TenantContext, body: any): Promise<unknown> {
    if (!isUuid(body?.employeeId) || !isUuid(body?.leaveTypeId)) throw new BadRequestException('employeeId/leaveTypeId must be uuid');
    if (!(body?.days > 0)) throw new BadRequestException('days must be >0');
    const days = Number(body.days);
    const dailyRate = BigInt(body.dailyRatePaisa ?? 0);
    return this.db.withTenant(context.tenantId, async (client) => {
      const bal = await client.query<{ bal: string }>(
        `SELECT COALESCE(SUM(qty),0) AS bal FROM leave_ledger WHERE tenant_id=$1 AND employee_id=$2 AND leave_type_id=$3`,
        [context.tenantId, body.employeeId, body.leaveTypeId]);
      if (Number(bal.rows[0]!.bal) < days) throw new BadRequestException('insufficient leave balance');
      const lt = await client.query<any>(`SELECT encashable FROM leave_types WHERE tenant_id=$1 AND id=$2`, [context.tenantId, body.leaveTypeId]);
      if (!lt.rows[0]!.encashable) throw new BadRequestException('leave type not encashable');
      await client.query(
        `INSERT INTO leave_ledger (tenant_id, employee_id, leave_type_id, day_date, qty, reference_type, reference_id, note)
         VALUES ($1,$2,$3,$4,$5,'ENCASHMENT',NULL,$6)`,
        [context.tenantId, body.employeeId, body.leaveTypeId, new Date().toISOString().slice(0, 10), -days, 'encashment'],
      );
      if (body.periodId && isUuid(body.periodId) && dailyRate > 0n) {
        await client.query(
          `INSERT INTO one_time_entries (tenant_id, employee_id, period_id, code, label, kind, amount_paisa, wage_character)
           VALUES ($1,$2,$3,'LEAVE_ENCASHMENT','Leave encashment','EARNING',$4,'LEAVE_ENCASHMENT')`,
          [context.tenantId, body.employeeId, body.periodId, (dailyRate * BigInt(days)).toString()],
        );
      }
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'leave.encashed',
        entity: 'leave_request',
        entityId: null,
        after: { employeeId: body.employeeId, leaveTypeId: body.leaveTypeId, days, amountPaise: (dailyRate * BigInt(days)).toString() },
      });
      return { days, amountPaisa: (dailyRate * BigInt(days)).toString() };
    });
  }

  /**
   * POST /v1/leave/upload   (hr.write)
   *
   * A leave file, previewed by default and applied with ?commit=true.
   *
   * The file is either JSON `{ rows: [...] }` or a real .xlsx workbook (the
   * same bytes the attendance import accepts). Every row is matched to an
   * employee - code first, then exact name + joining date, then a fuzzy
   * suggestion a human has to confirm - and every date is planned against the
   * append-only ledger and the attendance sheet:
   *
   *   • a date this upload already debited before is ALREADY_APPLIED (a
   *     re-import writes nothing);
   *   • a date with any other attendance row is a CLASH: the row is reported,
   *     the day is never overwritten and no leave is debited for it;
   *   • the rest draws on the running balance in file order; the excess
   *     becomes LWP, and the attendance status costs exactly that LWP
   *     (PAID_LEAVE 0, HALF_DAY 0.5, LOP_LEAVE 1).
   *
   * Nothing is written on a preview except the audit row. A commit writes the
   * ledger debits and the attendance days in ONE transaction, with the batch
   * id on every ledger row.
   */
  async uploadLeave(
    context: TenantContext,
    input: {
      workbook?: Buffer | null;
      body?: any;
      commit?: boolean;
      type?: string | null;
      leaveTypeId?: string | null;
    },
  ): Promise<unknown> {
    const body = input.body;
    const workbook = input.workbook ?? (Buffer.isBuffer(body) ? body : null);
    const records = await this.uploadRecords(workbook, Buffer.isBuffer(body) ? undefined : body);
    if (records.length === 0) {
      throw new BadRequestException(
        'no leave rows found: send { rows: [...] } or an .xlsx workbook with a header row',
      );
    }
    const rows = parseLeaveUploadRows(records);
    const confirmations = this.uploadConfirmations(body?.confirmations);
    const commit = input.commit === true;
    const typeCode = input.type ?? (typeof body?.type === 'string' ? body.type : null);
    const typeId = input.leaveTypeId ?? (typeof body?.leaveTypeId === 'string' ? body.leaveTypeId : null);
    if (typeId !== null && !isUuid(typeId)) throw new BadRequestException('leaveTypeId must be uuid');
    const batchId = randomUUID();

    return this.db.withTenant(context.tenantId, async (client) => {
      const leaveTypes = (
        await client.query<UploadLeaveType>(
          `SELECT id, code, name FROM leave_types WHERE tenant_id=$1 ORDER BY code`,
          [context.tenantId],
        )
      ).rows;
      const employees = (
        await client.query<{
          id: string;
          employee_code: string;
          full_name: string;
          date_of_joining: string | null;
        }>(
          `SELECT id, employee_code, full_name, date_of_joining
             FROM employees WHERE tenant_id=$1 ORDER BY employee_code`,
          [context.tenantId],
        )
      ).rows.map(
        (row): UploadEmployee => ({
          id: row.id,
          employeeCode: row.employee_code,
          fullName: row.full_name,
          dateOfJoining: row.date_of_joining === null ? null : String(row.date_of_joining),
        }),
      );

      // Who this file can touch: matched, suggested or explicitly confirmed.
      const touched = new Set<string>(confirmations.values());
      for (const row of rows) {
        const match = matchUploadEmployee(row, employees);
        if (match.employeeId) touched.add(match.employeeId);
        if (match.suggestedEmployeeId) touched.add(match.suggestedEmployeeId);
      }
      const employeeIds = [...touched].sort();

      if (commit && employeeIds.length > 0) {
        // Serialise with every other ledger writer that locks employees (the
        // accrual does) in the SAME id order: two uploads cannot deadlock and
        // cannot both spend the same balance.
        await client.query(
          `SELECT id FROM employees WHERE tenant_id=$1 AND id = ANY($2::uuid[]) ORDER BY id FOR UPDATE`,
          [context.tenantId, employeeIds],
        );
      }

      const balances = new Map<string, number>();
      if (employeeIds.length > 0) {
        const r = await client.query<{ employee_id: string; leave_type_id: string; bal: string }>(
          `SELECT employee_id, leave_type_id, COALESCE(SUM(qty),0)::text AS bal
             FROM leave_ledger
            WHERE tenant_id=$1 AND employee_id = ANY($2::uuid[])
            GROUP BY employee_id, leave_type_id`,
          [context.tenantId, employeeIds],
        );
        for (const row of r.rows) {
          balances.set(ledgerKey(row.employee_id, row.leave_type_id), Number(row.bal));
        }
      }

      const dates = [
        ...new Set(
          rows.flatMap((row) =>
            row.dates.filter((date) => date.weightHundredths > 0).map((date) => date.date),
          ),
        ),
      ].sort();
      const existingAttendance = new Map<string, ExistingAttendanceDay>();
      const appliedUploadDebits = new Set<string>();
      if (employeeIds.length > 0 && dates.length > 0) {
        const days = await client.query<{
          employee_id: string;
          day_date: string;
          status: string;
          locked_at: string | null;
        }>(
          `SELECT employee_id, day_date, status, locked_at
             FROM attendance_days
            WHERE tenant_id=$1 AND employee_id = ANY($2::uuid[]) AND day_date = ANY($3::date[])`,
          [context.tenantId, employeeIds, dates],
        );
        for (const row of days.rows) {
          existingAttendance.set(attendanceKey(row.employee_id, String(row.day_date)), {
            status: row.status,
            locked: row.locked_at !== null,
          });
        }
        const applied = await client.query<{
          employee_id: string;
          leave_type_id: string;
          day_date: string;
        }>(
          `SELECT employee_id, leave_type_id, day_date
             FROM leave_ledger
            WHERE tenant_id=$1 AND reference_type='LEAVE_UPLOAD'
              AND employee_id = ANY($2::uuid[]) AND day_date = ANY($3::date[])`,
          [context.tenantId, employeeIds, dates],
        );
        for (const row of applied.rows) {
          appliedUploadDebits.add(
            uploadDebitKey(row.employee_id, row.leave_type_id, String(row.day_date)),
          );
        }
      }

      const lockedPeriods = (
        await client.query<{ start_date: string; end_date: string }>(
          `SELECT start_date, end_date FROM payroll_periods WHERE tenant_id=$1 AND status='LOCKED'`,
          [context.tenantId],
        )
      ).rows.map((row) => ({ from: String(row.start_date), to: String(row.end_date) }));

      const plan = planLeaveUpload({
        rows,
        employees,
        leaveTypes,
        defaultLeaveType: { code: typeCode, id: typeId },
        balances,
        existingAttendance,
        appliedUploadDebits,
        lockedPeriods,
        confirmations,
      });

      const committed = { rows: 0, ledgerEntries: 0, attendanceRows: 0, skippedAlreadyApplied: 0 };
      if (commit) {
        for (const row of plan.rows) {
          if (!row.readyToPost || !row.employeeId || !row.leaveTypeId) continue;
          let posted = false;
          for (const date of row.dates) {
            if (date.action !== 'WRITE') continue;
            // Under the lock this can only catch a writer that does not lock;
            // checking anyway keeps a date from ever being debited twice.
            const already = await client.query(
              `SELECT 1 FROM leave_ledger
                WHERE tenant_id=$1 AND employee_id=$2 AND leave_type_id=$3
                  AND day_date=$4::date AND reference_type='LEAVE_UPLOAD'
                LIMIT 1`,
              [context.tenantId, row.employeeId, row.leaveTypeId, date.date],
            );
            if (already.rows.length > 0) {
              committed.skippedAlreadyApplied += 1;
              continue;
            }
            if (date.paidHundredths > 0) {
              await client.query(
                `INSERT INTO leave_ledger (tenant_id, employee_id, leave_type_id, day_date, qty, reference_type, reference_id, note)
                 VALUES ($1,$2,$3,$4,$5,'LEAVE_UPLOAD',$6,$7)`,
                [
                  context.tenantId,
                  row.employeeId,
                  row.leaveTypeId,
                  date.date,
                  hundredthsToDecimalString(-date.paidHundredths),
                  batchId,
                  row.reason.length > 0 ? row.reason.slice(0, 200) : null,
                ],
              );
              committed.ledgerEntries += 1;
              posted = true;
            }
            if (date.attendanceStatus) {
              const inserted = await client.query(
                `INSERT INTO attendance_days (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, lop_weight, computed_version, computed_at)
                 VALUES ($1,$2,$3,$4,0,0,$5,'leave-upload',now())
                 ON CONFLICT (tenant_id, employee_id, day_date) DO NOTHING
                 RETURNING id`,
                [
                  context.tenantId,
                  row.employeeId,
                  date.date,
                  date.attendanceStatus,
                  lopWeightFor(date.attendanceStatus),
                ],
              );
              if (inserted.rows.length > 0) {
                committed.attendanceRows += 1;
                posted = true;
              }
            }
          }
          if (posted) committed.rows += 1;
        }
      }

      // The audit row says what the file DID, by the numbers - never a name,
      // never an employee code: the trail is not a copy of the file.
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: commit ? 'leave.upload_committed' : 'leave.upload_previewed',
        entity: 'leave_upload',
        entityId: batchId,
        after: {
          batchId,
          commit,
          rows: plan.totals.rows,
          ready: plan.totals.ready,
          needsDecision: plan.totals.needsDecision,
          errors: plan.totals.errors,
          readyToPost: plan.totals.readyToPost,
          postedRows: committed.rows,
          ledgerEntries: committed.ledgerEntries,
          attendanceRows: committed.attendanceRows,
          paidDays: plan.totals.paidFromBalanceDays,
          lwpDays: plan.totals.lwpDays,
          clashDays: plan.totals.clashDays,
          alreadyAppliedDays: plan.totals.alreadyAppliedDays,
        },
      });

      return { batchId, mode: commit ? 'COMMIT' : 'PREVIEW', ...plan, committed };
    });
  }

  /** The records of a leave file: an .xlsx workbook or JSON rows. */
  private async uploadRecords(
    workbook: Buffer | null,
    body: any,
  ): Promise<Record<string, unknown>[]> {
    if (workbook && workbook.length > 0) {
      try {
        const contents = await readSheetContents(workbook);
        return contents.records;
      } catch (error) {
        throw new BadRequestException(
          `the workbook could not be read: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    const rows = Array.isArray(body) ? body : body?.rows;
    if (!Array.isArray(rows)) {
      throw new BadRequestException(
        'leave rows are required: send JSON { rows: [...] } or an .xlsx workbook',
      );
    }
    return rows.map((row: unknown, index: number) => {
      if (row === null || typeof row !== 'object' || Array.isArray(row)) {
        throw new BadRequestException(`row ${index + 1} is not an object`);
      }
      return row as Record<string, unknown>;
    });
  }

  /**
   * The confirmations a human sent: `{"3": "<employeeId>"}` or
   * `[{ row: 3, employeeId: "<employeeId>" }]`.
   *
   * A malformed entry is dropped rather than guessed at: a confirmation that
   * is not a tenant employee id cannot confirm anything, and the planner then
   * reports the row as still undecided. The planner re-checks the id against
   * THIS tenant's employees.
   */
  private uploadConfirmations(raw: unknown): Map<number, string> {
    const out = new Map<number, string>();
    if (Array.isArray(raw)) {
      for (const entry of raw as any[]) {
        const rowNumber = Number(entry?.row ?? entry?.rowNumber);
        const employeeId = entry?.employeeId;
        if (Number.isInteger(rowNumber) && rowNumber > 0 && isUuid(employeeId)) {
          out.set(rowNumber, employeeId);
        }
      }
      return out;
    }
    if (raw !== null && typeof raw === 'object') {
      for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        const rowNumber = Number(key.replace(/^row:/i, ''));
        if (Number.isInteger(rowNumber) && rowNumber > 0 && isUuid(value)) {
          out.set(rowNumber, value);
        }
      }
    }
    return out;
  }
}
