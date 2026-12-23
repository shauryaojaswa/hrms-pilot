/**
 * The platform operator's doors.
 *
 * A platform operator is ONE human who may enter MANY companies (tenants).
 * Nothing here ever reads a tenant's rows directly: the two registry tables
 * (0074) are reachable only through the SECURITY DEFINER functions this
 * service calls, and every call answers one narrow question - which operator
 * is this subject, which companies may it enter, which tenant user row does
 * it land in.
 *
 * The tenant side of the product is untouched: an operator enters a company
 * as an ordinary tenant user, with a membership, roles and scope, and inside
 * that company row-level security decides exactly as it does for everybody
 * else.
 */
import { Inject, Injectable } from '@nestjs/common';
import type pg from 'pg';
import { DatabaseService } from '../db/database.service.js';

/** One company an operator may enter. */
export interface OperatorTenant {
  tenantId: string;
  tenantName: string;
  /** The roles the operator holds in that company (the grant). */
  roles: string[];
  /** The tenant user row the operator lands in; null until it is bound. */
  userId: string | null;
  headcount: number;
  lastRunStatus: string | null;
  lastRunAt: string | null;
  createdAt: string;
}

interface OperatorTenantRow {
  tenant_id: string;
  tenant_name: string;
  roles: string[] | null;
  user_id: string | null;
  headcount: string | number | null;
  last_run_status: string | null;
  last_run_at: Date | string | null;
  created_at: Date | string;
}

function toIso(value: Date | string | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

@Injectable()
export class OperatorService {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  /**
   * One door call, on the app pool, with NO tenant context: the registry is
   * not tenant data, and the function it calls is the only thing that may see
   * it.
   */
  private async door<T>(sql: string, params: unknown[]): Promise<T[]> {
    return this.db.withIdentity({}, async (client: pg.PoolClient) => {
      const { rows } = await client.query(sql, params);
      return rows as T[];
    });
  }

  /** Which operator is this VERIFIED Cognito subject? Null when it is not one. */
  async operatorIdBySub(sub: string): Promise<string | null> {
    if (typeof sub !== 'string' || sub.trim().length === 0) return null;
    const rows = await this.door<{ id: string | null }>(
      'SELECT app_operator_by_sub($1) AS id',
      [sub.trim()],
    );
    return rows[0]?.id ?? null;
  }

  /** Is this tenant user row an operator's? Answers for ONE tenant user. */
  async operatorIdOfUser(tenantId: string, userId: string): Promise<string | null> {
    const rows = await this.door<{ id: string | null }>(
      'SELECT app_operator_of_user($1, $2) AS id',
      [tenantId, userId],
    );
    return rows[0]?.id ?? null;
  }

  /** The companies this operator may enter, with headcount and last run. */
  async listTenants(operatorId: string): Promise<OperatorTenant[]> {
    const rows = await this.door<OperatorTenantRow>(
      `SELECT tenant_id, tenant_name, roles, user_id, headcount, last_run_status, last_run_at, created_at
         FROM app_operator_tenants($1)`,
      [operatorId],
    );
    return rows.map((row) => ({
      tenantId: row.tenant_id,
      tenantName: row.tenant_name,
      roles: Array.isArray(row.roles) ? row.roles.map(String) : [],
      userId: row.user_id ?? null,
      headcount: Number(row.headcount ?? 0),
      lastRunStatus: row.last_run_status ?? null,
      lastRunAt: toIso(row.last_run_at),
      createdAt: toIso(row.created_at) ?? new Date(0).toISOString(),
    }));
  }

  /**
   * The tenant user row an operator lands in when it enters one company.
   * Null means "this operator may not enter that tenant" - the caller must
   * refuse, never fall back to another company.
   */
  async tenantUserId(operatorId: string, tenantId: string): Promise<string | null> {
    const rows = await this.door<{ id: string | null }>(
      'SELECT app_operator_tenant_user($1, $2) AS id',
      [operatorId, tenantId],
    );
    return rows[0]?.id ?? null;
  }

  /** Where the operator landed last, if that company is still one it may enter. */
  async lastTenantId(operatorId: string): Promise<string | null> {
    const rows = await this.door<{ id: string | null }>(
      'SELECT app_operator_last_tenant($1) AS id',
      [operatorId],
    );
    return rows[0]?.id ?? null;
  }

  async setLastTenant(operatorId: string, tenantId: string): Promise<void> {
    await this.door<{ app_operator_set_last_tenant: void }>(
      'SELECT app_operator_set_last_tenant($1, $2)',
      [operatorId, tenantId],
    );
  }

  /**
   * Bind an operator to a company: the door creates (or refreshes) the tenant
   * user row, its membership and the access row, and returns the user id.
   *
   * It takes the caller's client so it can run inside the new tenant's own
   * transaction - the binding and the audit row that describes it commit
   * together.
   */
  async bindTenant(
    client: pg.PoolClient,
    operatorId: string,
    tenantId: string,
    roles: string[],
    createdBy: string | null,
  ): Promise<string> {
    const { rows } = await client.query<{ user_id: string }>(
      'SELECT app_operator_bind_tenant($1, $2, $3, $4) AS user_id',
      [operatorId, tenantId, roles, createdBy],
    );
    const userId = rows[0]?.user_id;
    if (!userId) throw new Error('the operator could not be bound to the tenant');
    return userId;
  }

  /**
   * The roles a tenant user actually holds, read INSIDE that tenant. The
   * session is built from these - never from a request body and never from
   * the grant record alone, because a membership is what the tenant's own
   * row-level security and scope resolution read.
   */
  async rolesOfTenantUser(tenantId: string, userId: string): Promise<string[] | null> {
    return this.db.withTenant(tenantId, async (client: pg.PoolClient) => {
      const { rows } = await client.query<{ roles: string[] | null }>(
        'SELECT roles FROM memberships WHERE tenant_id = $1 AND user_id = $2',
        [tenantId, userId],
      );
      const row = rows[0];
      if (!row) return null;
      return Array.isArray(row.roles) ? row.roles.map(String) : [];
    });
  }

  /**
   * Which company an operator signs in to: the one the token names if it may
   * enter it, otherwise the last one it used, otherwise the first.
   */
  async chooseTenant(
    operatorId: string,
    preferredTenantId?: string | null,
  ): Promise<{ tenantId: string; userId: string; roles: string[] } | null> {
    const tenants = await this.listTenants(operatorId);
    const usable = tenants.filter((tenant) => tenant.userId !== null);
    if (usable.length === 0) return null;
    const order = [preferredTenantId ?? null, await this.lastTenantId(operatorId), null];
    for (const wanted of order) {
      const match = wanted ? usable.find((tenant) => tenant.tenantId === wanted) : undefined;
      if (match) return this.resolve(match);
    }
    return this.resolve(usable[0]!);
  }

  private async resolve(
    tenant: OperatorTenant,
  ): Promise<{ tenantId: string; userId: string; roles: string[] } | null> {
    if (!tenant.userId) return null;
    const roles = await this.rolesOfTenantUser(tenant.tenantId, tenant.userId);
    if (roles === null) return null;
    return { tenantId: tenant.tenantId, userId: tenant.userId, roles };
  }
}
