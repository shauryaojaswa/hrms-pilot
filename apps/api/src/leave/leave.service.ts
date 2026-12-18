import { BadRequestException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { assertSpreadsheetSafeText } from '../common/spreadsheet.js';
import { isUuid } from '../common/validation.js';
import { DatabaseService } from '../db/database.service.js';
import { writeAuditLog } from '../audit/audit-log.js';
import type { TenantContext } from '../tenancy/tenant-context.js';

function daysBetween(a: string, b: string): number {
  const ms = (s: string) => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10));
  const diff = (ms(b) - ms(a)) / 86400000;
  return diff < 0 ? 0 : Math.round(diff) + 1;
}

@Injectable()
export class LeaveService {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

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
      return r.rows;
    });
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

  async approveRequest(context: TenantContext, id: string, _body: any): Promise<unknown> {
    if (!isUuid(id)) throw new BadRequestException('id must be uuid');
    return this.db.withTenant(context.tenantId, async (client) => {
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
      // write attendance days PAID_LEAVE
      for (let d = new Date(req.start_date); d <= new Date(req.end_date); d.setUTCDate(d.getUTCDate() + 1)) {
        const dateStr = d.toISOString().slice(0, 10);
        await client.query(
          `INSERT INTO attendance_days (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version, computed_at)
           VALUES ($1,$2,$3,'PAID_LEAVE',0,0,'leave',now())
           ON CONFLICT (tenant_id, employee_id, day_date) DO UPDATE SET status='PAID_LEAVE'`,
          [context.tenantId, req.employee_id, dateStr],
        );
      }
      // ledger entry
      await client.query(
        `INSERT INTO leave_ledger (tenant_id, employee_id, leave_type_id, day_date, qty, reference_type, reference_id, note)
         VALUES ($1,$2,$3,$4,$5,'LEAVE_TAKEN',$6,$7)`,
        [context.tenantId, req.employee_id, req.leave_type_id, req.start_date, -Number(req.days), req.id, _body?.note ?? null],
      );
      await client.query(
        `UPDATE leave_requests SET status='APPROVED', approved_by=$3, updated_at=now() WHERE tenant_id=$1 AND id=$2`,
        [context.tenantId, id, context.userId],
      );
      const updated = await client.query(`SELECT * FROM leave_requests WHERE tenant_id=$1 AND id=$2`, [context.tenantId, id]);
      return updated.rows[0]!;
    });
  }

  async rejectRequest(context: TenantContext, id: string, _body: any): Promise<unknown> {
    if (!isUuid(id)) throw new BadRequestException('id must be uuid');
    return this.db.withTenant(context.tenantId, async (client) => {
      const existing = await client.query(`SELECT employee_id, status FROM leave_requests WHERE tenant_id=$1 AND id=$2`, [context.tenantId, id]);
      const row = existing.rows[0];
      if (!row) throw new NotFoundException('request not found');
      if (row.status !== 'PENDING') throw new BadRequestException('request not pending');
      if (!(await this.canApprove(context, row.employee_id, client))) throw new ForbiddenException('not allowed to act on this employee');
      const r = await client.query(`UPDATE leave_requests SET status='REJECTED', approved_by=$3, updated_at=now() WHERE tenant_id=$1 AND id=$2 AND status='PENDING' RETURNING *`,
        [context.tenantId, id, context.userId]);
      if (!r.rows[0]!) throw new BadRequestException('request not pending or not found');
      return r.rows[0]!;
    });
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
      let empQuery = `SELECT id, date_of_joining FROM employees WHERE tenant_id=$1`;
      const eparams: any[] = [context.tenantId];
      if (employeeId) { empQuery += ` AND id=$2`; eparams.push(employeeId); }
      const emps = await client.query(empQuery, eparams);
      let granted = 0;
      for (const emp of emps.rows) {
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
        after: { granted, frequency: freqFilter ?? null, leaveTypeId: leaveTypeId ?? null, employeeId: employeeId ?? null, asOf },
      });
      return { granted };
    });
  }

  async carryForward(context: TenantContext, body: any): Promise<unknown> {
    const fromYear = body?.fromYear ?? new Date().getFullYear();
    const toYear = body?.toYear ?? fromYear + 1;
    const cutoff = `${fromYear}-12-31`;
    const nextStart = `${toYear}-01-01`;
    return this.db.withTenant(context.tenantId, async (client) => {
      const types = await client.query(`SELECT * FROM leave_types WHERE tenant_id=$1`, [context.tenantId]);
      const emps = await client.query(`SELECT id FROM employees WHERE tenant_id=$1`, [context.tenantId]);
      let processed = 0;
      for (const emp of emps.rows) {
        for (const t of types.rows) {
          if (!t.carry_forward) continue;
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
        after: { processed, fromYear, toYear },
      });
      return { processed };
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
}
