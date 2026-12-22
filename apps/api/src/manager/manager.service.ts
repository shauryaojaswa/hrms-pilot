import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type pg from 'pg';
import { isUuid } from '../common/validation.js';
import { log } from '../common/logging.js';
import { DatabaseService } from '../db/database.service.js';
import { writeAuditLog } from '../audit/audit-log.js';
import { AttendanceService } from '../attendance/attendance.service.js';
import { LeaveService } from '../leave/leave.service.js';
import { NotificationDispatcher } from '../notifications/notification-dispatcher.js';
import { formatDay } from '../notifications/notification-text.js';
import type { TenantContext } from '../tenancy/tenant-context.js';

function monthRange(period: string): { start: string; end: string } {
  const parts = period.split('-').map(Number);
  const y = parts[0] ?? new Date().getFullYear();
  const m = parts[1] ?? 1;
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const mm = String(m).padStart(2, '0');
  return { start: `${y}-${mm}-01`, end: `${y}-${mm}-${String(last).padStart(2, '0')}` };
}

/** The kinds of request a manager decides. */
export type InboxKind = 'leave' | 'regularization';

/**
 * The human name of a kind of request.
 *
 * TWO words, because the screen needs both: the heading of a group of
 * requests (plural) and the name of ONE request (singular). The raw kind
 * ("leave") never reaches a person.
 */
export const INBOX_KIND_LABELS: Record<InboxKind, string> = {
  leave: 'Leave requests',
  regularization: 'Attendance corrections',
};

/** The name of ONE request of a kind, for a sentence about one request. */
export const INBOX_KIND_NAMES: Record<InboxKind, string> = {
  leave: 'leave request',
  regularization: 'attendance correction',
};

/**
 * How many decisions one request may carry.
 *
 * A manager clearing a month of requests is a few dozen, not a few hundred.
 * The bound keeps one request from holding a database transaction (and a
 * payroll month) open for minutes.
 */
export const MAX_BULK_DECISIONS = 50;

/** How long a decision stays visible in "recently decided". */
const RECENT_DAYS = 7;

/** One request waiting for a decision. */
export interface InboxItem {
  kind: InboxKind;
  /** The kind in words: "Leave requests". Never the raw word for a person. */
  kindLabel: string;
  /** The name of ONE request of this kind: "leave request". */
  kindName: string;
  id: string;
  employeeId: string;
  employeeName: string | null;
  employeeCode: string | null;
  /** The leave type's name (a leave request). */
  title: string | null;
  startDate: string | null;
  endDate: string | null;
  /** The single day (an attendance correction). */
  date: string | null;
  days: number | null;
  /** The day status the correction asks for. The screen resolves the word. */
  requestedStatus: string | null;
  /** Why the request was raised. */
  reason: string | null;
  requestedAt: string | null;
  /**
   * Whether deciding this changes what the payroll reads.
   *
   * This is the flag the SECOND confirmation hangs on: an approval that
   * changes what people are paid gets one more look.
   */
  affectsPay: boolean;
  /** Why it does (or does not) affect pay, in words. */
  affectsPayReason: string;
  /** Whether THIS caller may decide it. */
  canDecide: boolean;
  /** Why they may not, when they may not. A disabled control says why. */
  cannotDecideReason: string | null;
}

/** A decision that was made. */
export interface DecidedItem {
  kind: InboxKind;
  kindLabel: string;
  /** The name of ONE request of this kind: "leave request". */
  kindName: string;
  id: string;
  employeeId: string;
  employeeName: string | null;
  employeeCode: string | null;
  decision: 'APPROVE' | 'REJECT';
  affectsPay: boolean;
  /** The note the decision carried, when it carried one. */
  note: string | null;
  decidedAt: string | null;
  /** The day the decision was about (an attendance correction). */
  date: string | null;
  /** The day status the correction asked for. */
  requestedStatus: string | null;
}

/** A decision that was refused. */
export interface RefusedDecision {
  kind: InboxKind;
  kindLabel: string;
  /** The name of ONE request of this kind: "leave request". */
  kindName: string;
  id: string;
  employeeName: string | null;
  /** Why it was refused, in words. */
  reason: string;
  /**
   * True when the refusal was about the caller's SCOPE.
   *
   * A scope refusal refuses the WHOLE request: nothing is decided, because a
   * manager may not decide half of somebody else's team.
   */
  scope: boolean;
}

export interface BulkDecisionResult {
  requested: number;
  decided: DecidedItem[];
  refused: RefusedDecision[];
  summary: { approved: number; rejected: number; refused: number };
}

interface PlannedDecision {
  kind: InboxKind;
  id: string;
  decision: 'APPROVE' | 'REJECT';
  reason: string | null;
  employeeId: string;
  employeeName: string | null;
  employeeCode: string | null;
  /** The day the decision is about (an attendance correction). */
  date: string | null;
  /** The day status the correction asked for. */
  requestedStatus: string | null;
}

function refusalMessage(error: unknown): string {
  if (error && typeof error === 'object') {
    const candidate = error as { response?: { message?: unknown }; message?: unknown };
    if (candidate.response && typeof candidate.response.message === 'string') {
      return candidate.response.message;
    }
    if (typeof candidate.message === 'string' && candidate.message.length > 0) {
      return candidate.message;
    }
  }
  return 'The request could not be decided.';
}

@Injectable()
export class ManagerService {
  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(LeaveService) private readonly leave: LeaveService,
    @Inject(AttendanceService) private readonly attendance: AttendanceService,
    @Inject(NotificationDispatcher) private readonly notifications: NotificationDispatcher,
  ) {}

  /** Unrestricted = no employee binding and no entity scope (tenant admin). */
  private isUnrestricted(ctx: TenantContext): boolean {
    return !ctx.employeeId && !(ctx.entityIds && ctx.entityIds.length);
  }

  /**
   * Employee ids the caller may act on. null = all (unrestricted).
   *
   * A client may be passed in so that this runs inside a caller's own
   * transaction: `withTenant` is not re-entrant, so a nested call would open
   * a second transaction on a second connection.
   */
  async allowedEmployeeIds(ctx: TenantContext, client?: pg.PoolClient): Promise<string[] | null> {
    if (this.isUnrestricted(ctx)) return null;
    if (ctx.reportIds && ctx.reportIds.length) return ctx.reportIds;
    if (ctx.entityIds && ctx.entityIds.length) {
      const run = async (c: pg.PoolClient) => {
        const r = await c.query<{ id: string }>(
          `SELECT e.id FROM employees e JOIN work_locations w ON w.tenant_id=e.tenant_id AND w.id=e.location_id
           WHERE e.tenant_id=$1 AND w.entity_id = ANY($2::uuid[])`,
          [ctx.tenantId, ctx.entityIds],
        );
        return r.rows.map((x) => x.id);
      };
      if (client) return run(client);
      return this.db.withTenant(ctx.tenantId, run);
    }
    return [];
  }

  async canActOnEmployee(ctx: TenantContext, employeeId: string): Promise<boolean> {
    const allowed = await this.allowedEmployeeIds(ctx);
    if (allowed === null) return true;
    return allowed.includes(employeeId);
  }

  async setReportingLine(ctx: TenantContext, employeeId: string, managerId: string | null): Promise<unknown> {
    if (!isUuid(employeeId)) throw new BadRequestException('employeeId must be uuid');
    if (managerId !== null && managerId !== undefined) {
      if (!isUuid(managerId)) throw new BadRequestException('managerId must be uuid');
      if (managerId === employeeId) throw new BadRequestException('an employee cannot be their own manager');
    }
    const newManager = managerId ?? null;
    // cycle check
    if (newManager) {
      const chain = await this.managerChain(ctx.tenantId, newManager);
      if (chain.includes(employeeId)) throw new BadRequestException('reporting line would create a cycle');
    }
    return this.db.withTenant(ctx.tenantId, async (client) => {
      const exists = await client.query(`SELECT 1 FROM employees WHERE tenant_id=$1 AND id=$2`, [ctx.tenantId, employeeId]);
      if (!exists.rows[0]) throw new NotFoundException('employee not found');
      if (newManager) {
        const mexists = await client.query(`SELECT 1 FROM employees WHERE tenant_id=$1 AND id=$2`, [ctx.tenantId, newManager]);
        if (!mexists.rows[0]) throw new NotFoundException('manager not found');
      }
      const before = await client.query(`SELECT manager_id FROM employees WHERE tenant_id=$1 AND id=$2`, [ctx.tenantId, employeeId]);
      await client.query(`UPDATE employees SET manager_id=$3 WHERE tenant_id=$1 AND id=$2`, [ctx.tenantId, employeeId, newManager]);
      const after = await client.query(`SELECT * FROM employees WHERE tenant_id=$1 AND id=$2`, [ctx.tenantId, employeeId]);
      await writeAuditLog(client, {
        tenantId: ctx.tenantId,
        actorId: ctx.userId,
        action: 'manager.reporting_line.updated',
        entity: 'employee',
        entityId: employeeId,
        before: before.rows[0],
        after: after.rows[0],
      });
      return after.rows[0]!;
    });
  }

  private async managerChain(tenantId: string, startId: string): Promise<string[]> {
    const chain: string[] = [];
    let current: string | null = startId;
    const seen = new Set<string>();
    while (current && !seen.has(current)) {
      seen.add(current);
      chain.push(current);
      const r = await this.db.withTenant(tenantId, async (client) => {
        const q = await client.query<{ manager_id: string | null }>(`SELECT manager_id FROM employees WHERE tenant_id=$1 AND id=$2`, [tenantId, current]);
        return q.rows[0]?.manager_id ?? null;
      });
      current = r;
    }
    return chain;
  }

  async team(ctx: TenantContext, period: string): Promise<unknown> {
    if (!ctx.employeeId) return { isManager: false, reports: [] };
    const reportIds = ctx.reportIds ?? [];
    if (reportIds.length === 0) return { isManager: true, reports: [] };
    const { start, end } = monthRange(period);
    return this.db.withTenant(ctx.tenantId, async (client) => {
      const reports: any[] = [];
      for (const rid of reportIds) {
        const emp = await client.query(`SELECT id, employee_code, full_name FROM employees WHERE tenant_id=$1 AND id=$2`, [ctx.tenantId, rid]);
        const e = emp.rows[0];
        if (!e) continue;
        const att = await client.query<{ status: string; c: string }>(
          `SELECT status, count(*)::text AS c FROM attendance_days WHERE tenant_id=$1 AND employee_id=$2 AND day_date BETWEEN $3 AND $4 GROUP BY status`,
          [ctx.tenantId, rid, start, end],
        );
        const summary: Record<string, number> = {};
        for (const r of att.rows) summary[r.status] = Number(r.c);
        const pendingLeave = await client.query<{ c: string }>(`SELECT count(*)::text AS c FROM leave_requests WHERE tenant_id=$1 AND employee_id=$2 AND status='PENDING'`, [ctx.tenantId, rid]);
        const pendingReg = await client.query<{ c: string }>(`SELECT count(*)::text AS c FROM attendance_regularizations WHERE tenant_id=$1 AND employee_id=$2 AND status='PENDING'`, [ctx.tenantId, rid]);
        reports.push({
          employee: e,
          attendanceSummary: summary,
          pendingItems: Number(pendingLeave.rows[0]?.c ?? 0) + Number(pendingReg.rows[0]?.c ?? 0),
        });
      }
      return { isManager: true, period, reports };
    });
  }

  /**
   * THE INBOX.
   *
   * Everything waiting for this caller's decision, grouped by the kind of
   * request it is, and nothing that is not theirs: the scope is applied in
   * the SQL, not in the screen.
   *
   * Every field a screen needs is here, and every field it does not need is
   * not: the words ("Leave request"), the money flag, whether THIS caller may
   * decide it and why not. The screen never has to guess and never has to
   * invent a state.
   */
  async approvals(ctx: TenantContext): Promise<unknown> {
    const allowed = await this.allowedEmployeeIds(ctx);
    return this.db.withTenant(ctx.tenantId, async (client) => {
      const items: InboxItem[] = [];

      // ── leave requests ──
      const leaveRows = await client.query<any>(
        `SELECT r.id, r.employee_id, r.start_date, r.end_date, r.days, r.reason, r.created_at, r.requested_by,
                e.full_name, e.employee_code,
                lt.name AS leave_type_name, lt.is_paid
           FROM leave_requests r
           JOIN employees e ON e.tenant_id = r.tenant_id AND e.id = r.employee_id
           LEFT JOIN leave_types lt ON lt.tenant_id = r.tenant_id AND lt.id = r.leave_type_id
          WHERE r.tenant_id = $1 AND r.status = 'PENDING'
          ORDER BY r.created_at DESC`,
        [ctx.tenantId],
      );
      for (const row of leaveRows.rows) {
        if (allowed !== null && !allowed.includes(row.employee_id)) continue;
        const paid = row.is_paid === null || row.is_paid === undefined ? true : Boolean(row.is_paid);
        const days = Number(row.days ?? 0);
        items.push({
          kind: 'leave',
          kindLabel: INBOX_KIND_LABELS.leave,
          kindName: INBOX_KIND_NAMES.leave,
          id: row.id,
          employeeId: row.employee_id,
          employeeName: row.full_name ?? null,
          employeeCode: row.employee_code ?? null,
          title: row.leave_type_name ?? null,
          startDate: row.start_date ? String(row.start_date) : null,
          endDate: row.end_date ? String(row.end_date) : null,
          date: null,
          days,
          requestedStatus: null,
          reason: row.reason ?? null,
          requestedAt: row.created_at ? new Date(row.created_at).toISOString() : null,
          affectsPay: paid,
          affectsPayReason: paid
            ? `Paid leave: ${days} day${days === 1 ? '' : 's'} ${days === 1 ? 'is' : 'are'} paid.`
            : 'Unpaid leave: these days are not paid.',
          canDecide: row.requested_by !== ctx.userId,
          cannotDecideReason:
            row.requested_by === ctx.userId
              ? 'You raised this request, so someone else has to decide it.'
              : null,
        });
      }

      // ── attendance corrections ──
      const regularizationRows = await client.query<any>(
        `SELECT r.id, r.employee_id, r.day_date, r.requested_status, r.requested_worked_minutes,
                r.requested_ot_minutes, r.reason, r.requested_at, r.requested_by,
                e.full_name, e.employee_code,
                ad.status AS current_status, ad.worked_minutes AS current_worked_minutes,
                ad.ot_minutes AS current_ot_minutes
           FROM attendance_regularizations r
           JOIN employees e ON e.tenant_id = r.tenant_id AND e.id = r.employee_id
           LEFT JOIN attendance_days ad
                  ON ad.tenant_id = r.tenant_id AND ad.employee_id = r.employee_id AND ad.day_date = r.day_date
          WHERE r.tenant_id = $1 AND r.status = 'PENDING'
          ORDER BY r.requested_at DESC`,
        [ctx.tenantId],
      );
      for (const row of regularizationRows.rows) {
        if (allowed !== null && !allowed.includes(row.employee_id)) continue;
        // The money flag: does approving this change the day the payroll
        // reads? A day that is not there yet is a day the payroll does not
        // read, so writing one changes it too.
        const noDayYet = row.current_status === null || row.current_status === undefined;
        const changesTheDay =
          noDayYet ||
          row.current_status !== row.requested_status ||
          Number(row.current_worked_minutes ?? 0) !== Number(row.requested_worked_minutes ?? 0) ||
          Number(row.current_ot_minutes ?? 0) !== Number(row.requested_ot_minutes ?? 0);
        items.push({
          kind: 'regularization',
          kindLabel: INBOX_KIND_LABELS.regularization,
          kindName: INBOX_KIND_NAMES.regularization,
          id: row.id,
          employeeId: row.employee_id,
          employeeName: row.full_name ?? null,
          employeeCode: row.employee_code ?? null,
          title: null,
          startDate: null,
          endDate: null,
          date: row.day_date ? String(row.day_date) : null,
          days: null,
          requestedStatus: row.requested_status ?? null,
          reason: row.reason ?? null,
          requestedAt: row.requested_at ? new Date(row.requested_at).toISOString() : null,
          affectsPay: changesTheDay,
          affectsPayReason: changesTheDay
            ? 'Approving this changes the day the payroll reads.'
            : 'Approving this does not change the day the payroll reads.',
          canDecide: row.requested_by !== ctx.userId,
          cannotDecideReason:
            row.requested_by === ctx.userId
              ? 'You raised this request, so someone else has to decide it.'
              : null,
        });
      }

      const recentlyDecided = await this.recentlyDecided(ctx, client);
      const counts = {
        pending: items.length,
        leave: items.filter((item) => item.kind === 'leave').length,
        regularization: items.filter((item) => item.kind === 'regularization').length,
        affectsPay: items.filter((item) => item.affectsPay).length,
      };
      return { items, recentlyDecided, counts };
    });
  }

  /**
   * The decisions THIS caller made recently.
   *
   * A rejection carries a reason, and the reason has to stay visible after
   * the request has left the inbox - otherwise the person who asked cannot
   * see why it was turned down.
   *
   * The leave reason lives in the audit trail (the leave request table has
   * no note column); the correction's note is on its own row. Both are read
   * from where they were written.
   */
  private async recentlyDecided(ctx: TenantContext, client: pg.PoolClient): Promise<DecidedItem[]> {
    const out: DecidedItem[] = [];

    const leaveRows = await client.query<any>(
      `SELECT r.id, r.employee_id, r.status, r.updated_at, r.start_date, r.end_date,
              e.full_name, e.employee_code
         FROM leave_requests r
         JOIN employees e ON e.tenant_id = r.tenant_id AND e.id = r.employee_id
        WHERE r.tenant_id = $1 AND r.approved_by = $2
          AND r.status IN ('APPROVED','REJECTED')
          AND r.updated_at > now() - make_interval(days => $3)
        ORDER BY r.updated_at DESC
        LIMIT 20`,
      [ctx.tenantId, ctx.userId, RECENT_DAYS],
    );
    const leaveNotes = await this.leaveDecisionNotes(
      client,
      ctx.tenantId,
      leaveRows.rows.map((row: any) => String(row.id)),
    );
    for (const row of leaveRows.rows) {
      out.push({
        kind: 'leave',
        kindLabel: INBOX_KIND_LABELS.leave,
        kindName: INBOX_KIND_NAMES.leave,
        id: String(row.id),
        employeeId: String(row.employee_id),
        employeeName: row.full_name ?? null,
        employeeCode: row.employee_code ?? null,
        decision: row.status === 'APPROVED' ? 'APPROVE' : 'REJECT',
        affectsPay: true,
        note: leaveNotes.get(String(row.id)) ?? null,
        decidedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
        date: null,
        requestedStatus: null,
      });
    }

    const correctionRows = await client.query<any>(
      `SELECT r.id, r.employee_id, r.status, r.decided_at, r.decision_note, r.day_date, r.requested_status,
              e.full_name, e.employee_code
         FROM attendance_regularizations r
         JOIN employees e ON e.tenant_id = r.tenant_id AND e.id = r.employee_id
        WHERE r.tenant_id = $1 AND r.decided_by = $2
          AND r.status IN ('APPROVED','REJECTED')
          AND r.decided_at > now() - make_interval(days => $3)
        ORDER BY r.decided_at DESC
        LIMIT 20`,
      [ctx.tenantId, ctx.userId, RECENT_DAYS],
    );
    for (const row of correctionRows.rows) {
      out.push({
        kind: 'regularization',
        kindLabel: INBOX_KIND_LABELS.regularization,
        kindName: INBOX_KIND_NAMES.regularization,
        id: String(row.id),
        employeeId: String(row.employee_id),
        employeeName: row.full_name ?? null,
        employeeCode: row.employee_code ?? null,
        decision: row.status === 'APPROVED' ? 'APPROVE' : 'REJECT',
        affectsPay: true,
        note: row.decision_note ?? null,
        decidedAt: row.decided_at ? new Date(row.decided_at).toISOString() : null,
        date: row.day_date ? String(row.day_date) : null,
        requestedStatus: row.requested_status ?? null,
      });
    }

    out.sort((a, b) => (b.decidedAt ?? '').localeCompare(a.decidedAt ?? ''));
    return out.slice(0, 20);
  }

  /** The decision notes of leave requests, read from the audit trail. */
  private async leaveDecisionNotes(
    client: pg.PoolClient,
    tenantId: string,
    ids: string[],
  ): Promise<Map<string, string>> {
    // The leave module owns the leave request, so it owns the note that
    // belongs to it.
    return this.leave.decisionNotes(client, tenantId, ids);
  }

  /**
   * THE BULK DECISION.
   *
   * ONE endpoint decides several requests. It is:
   *
   *   • IDEMPOTENT. The caller sends an `Idempotency-Key`; the same key
   *     with the same body replays the ORIGINAL answer instead of deciding
   *     anything twice, and the same key with a DIFFERENT body is a 409 that
   *     names the mistake. The controller owns that; this method does the
   *     work.
   *   • AUDITED IN THE SAME TRAIL. Every decision writes its row in the same
   *     transaction as the change it describes (in the module that owns the
   *     change), and the bulk action writes one summary row of its own. A
   *     refusal is audited too - a decision that was NOT made is evidence
   *     too.
   *   • SCOPED. A decision the caller's scope does not allow refuses the
   *     WHOLE request with a 403 that names the request and the reason, and
   *     NOTHING is decided: a manager may not decide half of somebody
   *     else's team.
   *   • HONEST ABOUT PARTIAL WORK. A request that cannot be decided (it was
   *     already decided, the balance ran out, the maker-checker rule says
   *     no) is reported by name and reason, and the rest of the batch still
   *     goes through. A partial failure is never shown as a full success.
   */
  async decideBulk(ctx: TenantContext, body: any): Promise<BulkDecisionResult> {
    const decisions = this.parseDecisions(body);

    // ── the gate: scope, state and the maker-checker rule, before anything
    //    is decided ──
    const gate = await this.db.withTenant(ctx.tenantId, async (client) => {
      const allowed = await this.allowedEmployeeIds(ctx, client);
      const scopeRefusals: RefusedDecision[] = [];
      const otherRefusals: RefusedDecision[] = [];
      const plan: PlannedDecision[] = [];

      for (const decision of decisions) {
        const row = await this.loadRequest(client, ctx.tenantId, decision.kind, decision.id);
        if (!row) {
          otherRefusals.push(this.refusal(decision, 'This request does not exist any more.', false));
          continue;
        }
        if (allowed !== null && !allowed.includes(row.employee_id)) {
          scopeRefusals.push(
            this.refusal(
              decision,
              "This request belongs to another manager's team, so you may not decide it.",
              true,
              row,
            ),
          );
          continue;
        }
        if (row.status !== 'PENDING') {
          otherRefusals.push(
            this.refusal(decision, `This request was already ${String(row.status).toLowerCase()}.`, false, row),
          );
          continue;
        }
        if (row.requested_by && row.requested_by === ctx.userId) {
          otherRefusals.push(
            this.refusal(decision, 'You raised this request, so someone else has to decide it.', false, row),
          );
          continue;
        }
        plan.push({
          ...decision,
          employeeId: String(row.employee_id),
          employeeName: row.full_name ?? null,
          employeeCode: row.employee_code ?? null,
          date: row.day_date ? String(row.day_date) : null,
          requestedStatus: row.requested_status ?? null,
        });
      }

      if (scopeRefusals.length > 0) {
        // The refusal is evidence: it is written to the SAME hash-chained
        // trail as every other action, and it commits with the request that
        // was refused.
        await writeAuditLog(client, {
          tenantId: ctx.tenantId,
          actorId: ctx.userId,
          action: 'manager.decision.refused',
          entity: 'manager_decision',
          entityId: null,
          before: null,
          after: {
            requested: decisions.length,
            reason: 'the caller may not decide one or more of these requests',
            refusals: scopeRefusals.map((refusal) => ({
              kind: refusal.kind,
              id: refusal.id,
              reason: refusal.reason,
            })),
          },
        });
      }

      return { scopeRefusals, otherRefusals, plan };
    });

    if (gate.scopeRefusals.length > 0) {
      // Nothing was decided. The refusal is audited (above) and the answer
      // names what was refused and why.
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        message:
          gate.scopeRefusals[0]!.reason +
          (gate.scopeRefusals.length > 1
            ? ` (and ${gate.scopeRefusals.length - 1} other request${gate.scopeRefusals.length > 2 ? 's' : ''})`
            : ''),
        refusals: gate.scopeRefusals,
      });
    }

    // ── the decisions ──
    const decided: DecidedItem[] = [];
    const refused: RefusedDecision[] = [...gate.otherRefusals];
    for (const item of gate.plan) {
      try {
        if (item.kind === 'leave') {
          if (item.decision === 'APPROVE') {
            await this.leave.approveRequest(ctx, item.id, {});
          } else {
            await this.leave.rejectRequest(ctx, item.id, { reason: item.reason });
          }
        } else if (item.decision === 'APPROVE') {
          await this.attendance.approveRegularization(ctx, item.id, item.reason ?? undefined);
        } else {
          await this.attendance.rejectRegularization(ctx, item.id, item.reason ?? undefined);
        }
        decided.push({
          kind: item.kind,
          kindLabel: INBOX_KIND_LABELS[item.kind],
          kindName: INBOX_KIND_NAMES[item.kind],
          id: item.id,
          employeeId: item.employeeId,
          employeeName: item.employeeName,
          employeeCode: item.employeeCode,
          decision: item.decision,
          affectsPay: true,
          note: item.reason,
          decidedAt: new Date().toISOString(),
          date: item.date,
          requestedStatus: item.requestedStatus,
        });
      } catch (error) {
        refused.push(this.refusal(item, refusalMessage(error), false));
      }
    }

    // ── tell the people whose requests were decided ──
    for (const item of decided) {
      await this.notifyDecided(ctx, item);
    }

    // ── the summary row: one action, one entry in the trail ──
    const summary = {
      approved: decided.filter((item) => item.decision === 'APPROVE').length,
      rejected: decided.filter((item) => item.decision === 'REJECT').length,
      refused: refused.length,
    };
    await this.db.withTenant(ctx.tenantId, async (client) => {
      await writeAuditLog(client, {
        tenantId: ctx.tenantId,
        actorId: ctx.userId,
        action: 'manager.decision.bulk',
        entity: 'manager_decision',
        entityId: null,
        before: null,
        after: {
          requested: decisions.length,
          ...summary,
          items: decided.map((item) => ({ kind: item.kind, id: item.id, decision: item.decision })),
          refusals: refused.map((refusal) => ({ kind: refusal.kind, id: refusal.id, reason: refusal.reason })),
        },
      });
    });

    return { requested: decisions.length, decided, refused, summary };
  }

  /** Read the request a decision is about, with the employee's name. */
  private async loadRequest(
    client: pg.PoolClient,
    tenantId: string,
    kind: InboxKind,
    id: string,
  ): Promise<any | null> {
    if (kind === 'leave') {
      const rows = await client.query<any>(
        `SELECT r.id, r.employee_id, r.status, r.requested_by, e.full_name, e.employee_code
           FROM leave_requests r
           JOIN employees e ON e.tenant_id = r.tenant_id AND e.id = r.employee_id
          WHERE r.tenant_id = $1 AND r.id = $2`,
        [tenantId, id],
      );
      return rows.rows[0] ?? null;
    }
    const rows = await client.query<any>(
      `SELECT r.id, r.employee_id, r.status, r.requested_by, r.day_date, r.requested_status,
              e.full_name, e.employee_code
         FROM attendance_regularizations r
         JOIN employees e ON e.tenant_id = r.tenant_id AND e.id = r.employee_id
        WHERE r.tenant_id = $1 AND r.id = $2`,
      [tenantId, id],
    );
    return rows.rows[0] ?? null;
  }

  private refusal(
    decision: { kind: InboxKind; id: string },
    reason: string,
    scope: boolean,
    row?: any,
  ): RefusedDecision {
    return {
      kind: decision.kind,
      kindLabel: INBOX_KIND_LABELS[decision.kind],
      kindName: INBOX_KIND_NAMES[decision.kind],
      id: decision.id,
      employeeName: row?.full_name ?? null,
      reason,
      scope,
    };
  }

  /**
   * Tell the person whose request was decided - once.
   *
   * A decided leave request is told by the leave module itself (it owns the
   * change). A decided attendance correction is told here, because the
   * attendance module is not this lane's and does not know about
   * notifications. The dedup key is the request and the decision, so a
   * message is queued ONCE however many times the decision is produced.
   */
  private async notifyDecided(ctx: TenantContext, item: DecidedItem): Promise<void> {
    if (item.kind !== 'regularization') return;
    try {
      const outcome = await this.notifications.dispatchToEmployee({
        tenantId: ctx.tenantId,
        employeeId: item.employeeId,
        category: 'REGULARIZATION_DECIDED',
        subjectId: item.id,
        event: item.decision === 'APPROVE' ? 'APPROVED' : 'REJECTED',
        payload: {
          employeeName: item.employeeName ?? 'Your attendance correction',
          decision: item.decision === 'APPROVE' ? 'APPROVED' : 'REJECTED',
          date: formatDay(item.date),
          requestedStatus: item.requestedStatus ?? '',
          reason: item.note,
        },
      });
      if (!outcome.queued && outcome.reason) {
        log('info', 'the attendance decision was not notified', {
          tenantId: ctx.tenantId,
          requestId: item.id,
          reason: outcome.reason,
        });
      }
    } catch (error) {
      log('warn', 'the attendance decision could not be queued as a notification', {
        tenantId: ctx.tenantId,
        requestId: item.id,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Read the request list, and refuse what cannot be decided. */
  private parseDecisions(body: any): {
    kind: InboxKind;
    id: string;
    decision: 'APPROVE' | 'REJECT';
    reason: string | null;
  }[] {
    const raw = body?.decisions;
    if (!Array.isArray(raw) || raw.length === 0) {
      throw new BadRequestException('decisions must be a non-empty array');
    }
    if (raw.length > MAX_BULK_DECISIONS) {
      throw new BadRequestException(
        `at most ${MAX_BULK_DECISIONS} decisions can be made in one request`,
      );
    }
    const seen = new Set<string>();
    return raw.map((entry: any, index: number) => {
      const kind = String(entry?.kind ?? '').toLowerCase();
      if (kind !== 'leave' && kind !== 'regularization') {
        throw new BadRequestException(
          `decisions[${index}].kind must be "leave" or "regularization"`,
        );
      }
      const id = String(entry?.id ?? '');
      if (!isUuid(id)) {
        throw new BadRequestException(`decisions[${index}].id must be a uuid`);
      }
      const key = `${kind}:${id}`;
      if (seen.has(key)) {
        throw new BadRequestException(
          `decisions[${index}] is the same request as an earlier one: decide it once`,
        );
      }
      seen.add(key);
      const decision = String(entry?.decision ?? '').toUpperCase();
      if (decision !== 'APPROVE' && decision !== 'REJECT') {
        throw new BadRequestException(
          `decisions[${index}].decision must be "APPROVE" or "REJECT"`,
        );
      }
      const reason = typeof entry?.reason === 'string' ? entry.reason.trim() : '';
      if (decision === 'REJECT' && reason.length === 0) {
        throw new BadRequestException(
          `decisions[${index}] is a rejection: a reason is required`,
        );
      }
      return { kind, id, decision, reason: reason.length > 0 ? reason : null };
    });
  }
}
