import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { isUuid } from '../common/validation.js';
import { DatabaseService } from '../db/database.service.js';
import { writeAuditLog } from '../audit/audit-log.js';
import type { TenantContext } from '../tenancy/tenant-context.js';

function monthRange(period: string): { start: string; end: string } {
  const parts = period.split('-').map(Number);
  const y = parts[0] ?? new Date().getFullYear();
  const m = parts[1] ?? 1;
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const mm = String(m).padStart(2, '0');
  return { start: `${y}-${mm}-01`, end: `${y}-${mm}-${String(last).padStart(2, '0')}` };
}

@Injectable()
export class ManagerService {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  /** Unrestricted = no employee binding and no entity scope (tenant admin). */
  private isUnrestricted(ctx: TenantContext): boolean {
    return !ctx.employeeId && !(ctx.entityIds && ctx.entityIds.length);
  }

  /** Employee ids the caller may act on. null = all (unrestricted). */
  async allowedEmployeeIds(ctx: TenantContext): Promise<string[] | null> {
    if (this.isUnrestricted(ctx)) return null;
    if (ctx.reportIds && ctx.reportIds.length) return ctx.reportIds;
    if (ctx.entityIds && ctx.entityIds.length) {
      return this.db.withTenant(ctx.tenantId, async (client) => {
        const r = await client.query<{ id: string }>(
          `SELECT e.id FROM employees e JOIN work_locations w ON w.tenant_id=e.tenant_id AND w.id=e.location_id
           WHERE e.tenant_id=$1 AND w.entity_id = ANY($2::uuid[])`,
          [ctx.tenantId, ctx.entityIds],
        );
        return r.rows.map((x) => x.id);
      });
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

  async approvals(ctx: TenantContext): Promise<unknown> {
    const allowed = await this.allowedEmployeeIds(ctx);
    return this.db.withTenant(ctx.tenantId, async (client) => {
      const items: any[] = [];
      // leave requests
      const lr = await client.query(`SELECT * FROM leave_requests WHERE tenant_id=$1 AND status='PENDING' ORDER BY created_at DESC`, [ctx.tenantId]);
      for (const r of lr.rows) {
        if (allowed !== null && !allowed.includes(r.employee_id)) continue;
        const emp = await client.query(`SELECT full_name, employee_code FROM employees WHERE tenant_id=$1 AND id=$2`, [ctx.tenantId, r.employee_id]);
        items.push({
          kind: 'leave',
          id: r.id,
          employeeId: r.employee_id,
          employeeName: emp.rows[0]?.full_name ?? null,
          employeeCode: emp.rows[0]?.employee_code ?? null,
          startDate: r.start_date,
          endDate: r.end_date,
          days: r.days,
          reason: r.reason,
          createdAt: r.created_at,
          actPath: `/v1/leave/requests/${r.id}/approve`,
        });
      }
      // regularizations
      const rr = await client.query(`SELECT * FROM attendance_regularizations WHERE tenant_id=$1 AND status='PENDING' ORDER BY requested_at DESC`, [ctx.tenantId]);
      for (const r of rr.rows) {
        if (allowed !== null && !allowed.includes(r.employee_id)) continue;
        const emp = await client.query(`SELECT full_name, employee_code FROM employees WHERE tenant_id=$1 AND id=$2`, [ctx.tenantId, r.employee_id]);
        items.push({
          kind: 'regularization',
          id: r.id,
          employeeId: r.employee_id,
          employeeName: emp.rows[0]?.full_name ?? null,
          employeeCode: emp.rows[0]?.employee_code ?? null,
          date: r.day_date,
          requestedStatus: r.requested_status,
          reason: r.reason,
          createdAt: r.created_at,
          actPath: `/v1/attendance/regularizations/${r.id}/approve`,
        });
      }
      return { items };
    });
  }
}