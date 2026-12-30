import { BadRequestException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type pg from 'pg';
import { DatabaseService } from '../db/database.service.js';
import { writeAuditLog } from '../audit/audit-log.js';
import { invalidateScope } from '../tenancy/scope.js';
import type { TenantContext } from '../tenancy/tenant-context.js';

export interface AdminUserView {
  userId: string;
  email: string | null;
  fullName: string;
  status: string;
  roles: string[];
  employeeId: string | null;
  entityId: string | null;
  createdAt: string;
}

/**
 * The ACCESS facts of a binding - what an auditor needs - and NOT the person's
 * email, phone or name.
 *
 * The audit log is append-only and readable by anyone with the broad
 * `payroll.view` role. A copy of a person's email and phone left in it cannot be
 * withdrawn when they leave, or when they ask for erasure under DPDP - and the
 * access facts are what the audit is FOR.
 */
function accessSnapshot(row: any) {
  if (!row) return null;
  return {
    status: row.status ?? null,
    roles: row.roles ?? [],
    employeeId: row.employee_id ?? null,
    entityId: row.entity_id ?? null,
  };
}

@Injectable()
export class AdminService {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  private async requireAdmin(context: TenantContext): Promise<void> {
    // Tenant administrator in the current role model: a user holding hr.write
    // with NO employee binding and NO entity binding (unrestricted scope).
    // There is no dedicated "tenant admin" role in the product, so this is the
    // honest equivalent.
    if (!context.roles.includes('hr.write')) {
      throw new ForbiddenException('Missing role(s): hr.write');
    }
    if (context.employeeId || (Array.isArray(context.entityIds) && context.entityIds.length > 0)) {
      throw new ForbiddenException('Tenant administration requires an unrestricted scope');
    }
  }

  async listUsers(context: TenantContext): Promise<AdminUserView[]> {
    await this.requireAdmin(context);
    return this.db.withTenant(context.tenantId, async (client) => {
      const { rows } = await client.query<any>(
        `SELECT u.id AS user_id, u.email, u.full_name, u.status, u.created_at,
                m.roles, m.employee_id, m.entity_id
           FROM users u
           LEFT JOIN memberships m ON m.tenant_id = u.tenant_id AND m.user_id = u.id
          WHERE u.tenant_id = $1
          ORDER BY u.created_at`,
        [context.tenantId],
      );
      return rows.map((r) => ({
        userId: r.user_id,
        email: r.email,
        fullName: r.full_name,
        status: r.status,
        roles: Array.isArray(r.roles) ? r.roles : [],
        employeeId: r.employee_id ?? null,
        entityId: r.entity_id ?? null,
        createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
      }));
    });
  }

  async bindUser(context: TenantContext, body: any): Promise<AdminUserView> {
    await this.requireAdmin(context);
    const userId = String(body?.userId ?? '').trim();
    const email = body?.email ? String(body.email).trim() : null;
    const fullName = String(body?.fullName ?? '').trim();
    const roles = Array.isArray(body?.roles) ? body.roles.map((r: any) => String(r)) : [];
    const employeeId = body?.employeeId ? String(body.employeeId) : null;
    const entityId = body?.entityId ? String(body.entityId) : null;
    if (!userId || !fullName || !email) throw new ForbiddenException('userId, fullName and email are required');
    // validate uuid-ish
    if (!/^[0-9a-f-]{36}$/i.test(userId)) throw new ForbiddenException('userId must be a uuid');

    return this.db.withTenant(context.tenantId, async (client) => {
      // The binding must name an employee of THIS tenant.
      //
      // A binding is the self principal: it is what says "this user acts on
      // this employee". A binding that named another tenant's employee would
      // be a cross-tenant link, and the database now refuses to create one
      // (the composite foreign key on memberships, 0055). The check here is
      // the first line of that defence, so the answer is a clear refusal
      // rather than a database error.
      await this.assertEmployeeOfTenant(client, context.tenantId, employeeId);
      await this.assertEntityOfTenant(client, context.tenantId, entityId);
      // before snapshot
      const before = await client.query(`SELECT u.id, u.email, u.full_name, u.status, m.roles, m.employee_id, m.entity_id FROM users u LEFT JOIN memberships m ON m.tenant_id=u.tenant_id AND m.user_id=u.id WHERE u.tenant_id=$1 AND u.id=$2`, [context.tenantId, userId]);
      await client.query(
        `INSERT INTO users (id, tenant_id, email, full_name, status)
         VALUES ($1,$2,$3,$4,'ACTIVE')
         ON CONFLICT (tenant_id, id) DO UPDATE SET email=EXCLUDED.email, full_name=EXCLUDED.full_name`,
        [userId, context.tenantId, email, fullName],
      );
      await client.query(
        `INSERT INTO memberships (tenant_id, user_id, employee_id, entity_id, roles, scopes)
         VALUES ($1,$2,$3,$4,$5,'{}'::jsonb)
         ON CONFLICT (tenant_id, user_id) DO UPDATE
           SET employee_id=EXCLUDED.employee_id, entity_id=EXCLUDED.entity_id, roles=EXCLUDED.roles`,
        [context.tenantId, userId, employeeId, entityId, roles],
      );
      const after = await client.query(`SELECT u.id, u.email, u.full_name, u.status, m.roles, m.employee_id, m.entity_id FROM users u LEFT JOIN memberships m ON m.tenant_id=u.tenant_id AND m.user_id=u.id WHERE u.tenant_id=$1 AND u.id=$2`, [context.tenantId, userId]);
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'admin.user.bind',
        entity: 'user',
        entityId: userId,
        before: accessSnapshot(before.rows[0]),
        after: accessSnapshot(after.rows[0]),
      });
      return {
        userId,
        email,
        fullName,
        status: 'ACTIVE',
        roles,
        employeeId,
        entityId,
        createdAt: new Date().toISOString(),
      };
    });
  }

  async patchUser(context: TenantContext, userId: string, body: any): Promise<AdminUserView> {
    await this.requireAdmin(context);
    return this.db.withTenant(context.tenantId, async (client) => {
      const before = await client.query(`SELECT u.id, u.email, u.full_name, u.status, m.roles, m.employee_id, m.entity_id FROM users u LEFT JOIN memberships m ON m.tenant_id=u.tenant_id AND m.user_id=u.id WHERE u.tenant_id=$1 AND u.id=$2`, [context.tenantId, userId]);
      if (before.rows.length === 0) throw new NotFoundException('user not found');
      const b = before.rows[0];
      const newStatus = body?.status ? String(body.status) : b.status;
      const newRoles = Array.isArray(body?.roles) ? body.roles.map((r: any) => String(r)) : (Array.isArray(b.roles) ? b.roles : []);
      const newEmployeeId = body && Object.prototype.hasOwnProperty.call(body, 'employeeId') ? (body.employeeId ? String(body.employeeId) : null) : b.employee_id;
      const newEntityId = body && Object.prototype.hasOwnProperty.call(body, 'entityId') ? (body.entityId ? String(body.entityId) : null) : b.entity_id;

      // The binding must name an employee of THIS tenant - see bindUser.
      await this.assertEmployeeOfTenant(client, context.tenantId, newEmployeeId);
      await this.assertEntityOfTenant(client, context.tenantId, newEntityId);

      await client.query(`UPDATE users SET status=$3, updated_at=now() WHERE tenant_id=$1 AND id=$2`, [context.tenantId, userId, newStatus]);
      await client.query(
        `UPDATE memberships SET roles=$3, employee_id=$4, entity_id=$5 WHERE tenant_id=$1 AND user_id=$2`,
        [context.tenantId, userId, newRoles, newEmployeeId, newEntityId],
      );

      const after = await client.query(`SELECT u.id, u.email, u.full_name, u.status, m.roles, m.employee_id, m.entity_id FROM users u LEFT JOIN memberships m ON m.tenant_id=u.tenant_id AND m.user_id=u.id WHERE u.tenant_id=$1 AND u.id=$2`, [context.tenantId, userId]);
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'admin.user.update',
        entity: 'user',
        entityId: userId,
        before: accessSnapshot(b),
        after: accessSnapshot(after.rows[0]),
      });

      // revoke sessions if deactivated
      if (newStatus === 'DISABLED') {
        await this.db.withPlatform(async (pc) => {
          await pc.query(`UPDATE app_sessions SET revoked_at = now() WHERE tenant_id=$1 AND user_id=$2 AND revoked_at IS NULL`, [context.tenantId, userId]);
        });
      }
      invalidateScope(context.tenantId, userId);

      const a = after.rows[0];
      return {
        userId,
        email: a.email,
        fullName: a.full_name,
        status: a.status,
        roles: Array.isArray(a.roles) ? a.roles : [],
        employeeId: a.employee_id ?? null,
        entityId: a.entity_id ?? null,
        createdAt: '',
      };
    });
  }

  async deleteUser(context: TenantContext, userId: string): Promise<{ deleted: true }> {
    await this.requireAdmin(context);
    return this.db.withTenant(context.tenantId, async (client) => {
      const before = await client.query(`SELECT u.id, u.email, u.full_name, u.status, m.roles, m.employee_id, m.entity_id FROM users u LEFT JOIN memberships m ON m.tenant_id=u.tenant_id AND m.user_id=u.id WHERE u.tenant_id=$1 AND u.id=$2`, [context.tenantId, userId]);
      if (before.rows.length === 0) throw new NotFoundException('user not found');
      // hard delete the binding (membership), keep the user row for audit trail
      await client.query(`DELETE FROM memberships WHERE tenant_id=$1 AND user_id=$2`, [context.tenantId, userId]);
      await client.query(`UPDATE users SET status='DISABLED', updated_at=now() WHERE tenant_id=$1 AND id=$2`, [context.tenantId, userId]);
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'admin.user.delete',
        entity: 'user',
        entityId: userId,
        before: accessSnapshot(before.rows[0]),
        after: null,
      });
      await this.db.withPlatform(async (pc) => {
        await pc.query(`UPDATE app_sessions SET revoked_at = now() WHERE tenant_id=$1 AND user_id=$2 AND revoked_at IS NULL`, [context.tenantId, userId]);
      });
      invalidateScope(context.tenantId, userId);
      return { deleted: true };
    });
  }

  async getFeatureFlags(context: TenantContext): Promise<Record<string, unknown>> {
    await this.requireAdmin(context);
    return this.db.withTenant(context.tenantId, async (client) => {
      const { rows } = await client.query<{ feature_flags: Record<string, unknown> }>(`SELECT feature_flags FROM tenants WHERE id=$1`, [context.tenantId]);
      return rows[0]?.feature_flags ?? {};
    });
  }

  /**
   * A binding may only name an employee of the caller's own tenant.
   *
   * The binding IS the self principal: it says "this user acts on this
   * employee". A binding that named another tenant's employee would be a
   * cross-tenant link - and the database refuses to create one (the
   * composite foreign key on `memberships`, 0055). This check is the first
   * line of that defence, so the caller gets a clear answer instead of a
   * database error, and the reason is written into the audit trail.
   *
   * The lookup is inside the tenant's own context, so row-level security
   * answers it too: another tenant's employee is simply not there.
   */
  private async assertEmployeeOfTenant(
    client: pg.PoolClient,
    tenantId: string,
    employeeId: string | null,
  ): Promise<void> {
    if (!employeeId) return;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(employeeId)) {
      throw new BadRequestException('employeeId must be a uuid');
    }
    const { rows } = await client.query<{ id: string }>(
      `SELECT id FROM employees WHERE tenant_id = $1 AND id = $2`,
      [tenantId, employeeId],
    );
    if (rows.length === 0) {
      throw new BadRequestException('employeeId is not an employee of this tenant');
    }
  }

  private async assertEntityOfTenant(
    client: pg.PoolClient,
    tenantId: string,
    entityId: string | null,
  ): Promise<void> {
    if (!entityId) return;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(entityId)) {
      throw new BadRequestException('entityId must be a uuid');
    }
    const { rows } = await client.query<{ id: string }>(
      `SELECT id FROM legal_entities WHERE tenant_id = $1 AND id = $2`,
      [tenantId, entityId],
    );
    if (rows.length === 0) {
      throw new BadRequestException('entityId is not a legal entity of this tenant');
    }
  }

  async patchFeatureFlags(context: TenantContext, body: any): Promise<Record<string, unknown>> {
    await this.requireAdmin(context);
    const incoming = (body && typeof body.flags === 'object' && body.flags !== null) ? body.flags : (body && typeof body === 'object' ? body : {});
    return this.db.withTenant(context.tenantId, async (client) => {
      const before = await client.query<{ feature_flags: Record<string, unknown> }>(`SELECT feature_flags FROM tenants WHERE id=$1`, [context.tenantId]);
      const current = before.rows[0]?.feature_flags ?? {};
      const merged = { ...current, ...incoming };
      await client.query(`UPDATE tenants SET feature_flags=$2::jsonb, updated_at=now() WHERE id=$1`, [context.tenantId, JSON.stringify(merged)]);
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'admin.feature_flags.update',
        entity: 'tenant',
        entityId: context.tenantId,
        before: { feature_flags: current },
        after: { feature_flags: merged },
      });
      return merged;
    });
  }

  /**
   * Look up a company an operator may close, and the operator's own sign-in
   * email used to verify their password before closing it.
   *
   * Runs on the owner pool because `operator_tenant_access` and
   * `platform_operators` have forced RLS with no policy for the app role. The
   * operator's access link is part of the WHERE clause: an operator who has
   * no access to this company gets a 404, never a way to close it. The email
   * is returned in memory only — callers must never write it to an audit log.
   */
  async getOperatorTenantForClose(
    operatorId: string,
    tenantId: string,
  ): Promise<{
    tenantId: string;
    tenantName: string;
    status: string;
    operatorEmail: string;
    operatorUserId: string | null;
  }> {
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!uuidRe.test(String(operatorId ?? '')) || !uuidRe.test(String(tenantId ?? ''))) {
      throw new BadRequestException('operatorId and tenantId must be uuids');
    }
    return this.db.withPlatform(async (pc) => {
      const { rows } = await pc.query<{ id: string; name: string; status: string; email: string | null }>(
        `SELECT t.id, t.name, t.status, o.email
           FROM operator_tenant_access a
           JOIN tenants t ON t.id = a.tenant_id
           JOIN platform_operators o ON o.id = a.operator_id AND o.status = 'ACTIVE'
          WHERE a.operator_id = $1 AND a.tenant_id = $2`,
        [operatorId, tenantId],
      );
      const row = rows[0];
      if (!row) throw new NotFoundException('company not found or you do not have access to it');

      const userRes = await pc.query<{ id: string }>(
        `SELECT id FROM users WHERE tenant_id = $1 AND operator_id = $2 LIMIT 1`,
        [tenantId, operatorId],
      );
      if (!row.email || !row.email.trim()) {
        throw new BadRequestException('operator account has no email on file for password verification');
      }
      return {
        tenantId: row.id,
        tenantName: row.name,
        status: row.status,
        operatorEmail: row.email,
        operatorUserId: userRes.rows[0]?.id ?? null,
      };
    });
  }

  /**
   * Close (soft-delete) a company AFTER the caller's password has been verified.
   *
   * Marks `tenants.status = 'CLOSED'` (rows and statutory/payroll history are
   * retained for audit and statutory compliance, never hard-deleted), removes
   * every operator's access link to the company so it disappears from company
   * lists and switchers and `app_operator_tenant_user` refuses it, revokes
   * active sessions bound to the company, and clears `last_tenant_id` pointers.
   * Idempotent when the company is already CLOSED.
   */
  async closeTenantCompany(
    operatorId: string,
    tenantId: string,
  ): Promise<{ closed: true; tenantId: string; status: 'CLOSED'; sessionsRevoked: number; accessLinksRemoved: number }> {
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!uuidRe.test(String(operatorId ?? '')) || !uuidRe.test(String(tenantId ?? ''))) {
      throw new BadRequestException('operatorId and tenantId must be uuids');
    }
    return this.db.withPlatform(async (pc) => {
      const locked = await pc.query<{ name: string; status: string }>(
        `SELECT name, status FROM tenants WHERE id = $1 FOR UPDATE`,
        [tenantId],
      );
      const tenant = locked.rows[0];
      if (!tenant) throw new NotFoundException('company not found');
      if (tenant.status === 'CLOSED') {
        return { closed: true as const, tenantId, status: 'CLOSED' as const, sessionsRevoked: 0, accessLinksRemoved: 0 };
      }

      // Re-check inside the lock that the requesting operator still holds access.
      const access = await pc.query(
        `SELECT 1 FROM operator_tenant_access WHERE operator_id = $1 AND tenant_id = $2`,
        [operatorId, tenantId],
      );
      if (access.rows.length === 0) {
        throw new NotFoundException('company not found or you do not have access to it');
      }

      await pc.query(`UPDATE tenants SET status = 'CLOSED', updated_at = now() WHERE id = $1`, [tenantId]);
      const del = await pc.query(`DELETE FROM operator_tenant_access WHERE tenant_id = $1`, [tenantId]);
      const rc = await pc.query(
        `UPDATE app_sessions SET revoked_at = now() WHERE tenant_id = $1 AND revoked_at IS NULL`,
        [tenantId],
      );
      await pc.query(`UPDATE platform_operators SET last_tenant_id = NULL WHERE last_tenant_id = $1`, [tenantId]);

      return {
        closed: true as const,
        tenantId,
        status: 'CLOSED' as const,
        sessionsRevoked: rc.rowCount ?? 0,
        accessLinksRemoved: del.rowCount ?? 0,
      };
    });
  }

  /**
   * Revoke active sessions for specific users of ONE tenant after a company
   * client login's password is reset or its login is disabled.
   *
   * Runs on the owner pool because `app_sessions` RLS (0022 / 0051) only lets
   * a session row be updated by that very session (`session_id =
   * app_current_session()`), never by a tenant or platform administrator
   * revoking another user's sessions. Both `tenant_id` and the uuid-validated
   * `userIds` are in the WHERE clause, so another tenant's sessions can never
   * be touched.
   */
  async revokeSessionsForTenantUsers(tenantId: string, userIds: string[]): Promise<number> {
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!uuidRe.test(String(tenantId ?? ''))) throw new BadRequestException('tenantId must be a uuid');
    const ids = [...new Set((userIds ?? []).map((id) => String(id)))];
    if (ids.length === 0) return 0;
    if (ids.some((id) => !uuidRe.test(id))) throw new BadRequestException('userIds must be uuids');
    const revoked = await this.db.withPlatform(async (pc) => {
      const res = await pc.query(
        `UPDATE app_sessions SET revoked_at = now()
          WHERE tenant_id = $1 AND user_id = ANY($2::uuid[]) AND revoked_at IS NULL`,
        [tenantId, ids],
      );
      return res.rowCount ?? 0;
    });
    for (const id of ids) invalidateScope(tenantId, id);
    return revoked;
  }
}
