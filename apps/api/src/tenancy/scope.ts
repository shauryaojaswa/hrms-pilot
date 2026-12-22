import type { DatabaseService } from '../db/database.service.js';

export interface Scope {
  employeeId: string | null;
  entityIds: string[] | null;
  /** Direct reports of the bound employee (employees.manager_id = employeeId). */
  reportIds: string[] | null;
}

/**
 * How long a resolved scope is trusted before it is read again.
 *
 * The scope is a binding that changes rarely (an employee is bound to a user,
 * a manager to a legal entity), and it used to cost a database round trip on
 * EVERY request - which is a third of the database work of a plain read once
 * the rate limiter's counter is counted too.
 *
 * The window is the price: a binding change takes up to five seconds to take
 * effect. That is strictly better than the caveat the product already carries
 * (roles are frozen for the life of an eight-hour session), and it is the same
 * pattern the rule-pack cache uses.
 */
const CACHE_TTL_MS = 5_000;

const cache = new Map<string, { scope: Scope; expiresAt: number }>();

export interface ResolveScopeOptions {
  /** The dev-mode headers, which are the identity in development only. */
  headerEmployeeId?: string;
  headerEntityIds?: string[];
  /**
   * Whether the headers may be used when the database has no binding.
   *
   * TRUE only in dev mode, where the headers ARE the verified identity.
   * In jwt mode a header is whatever the caller typed, and a scope that falls
   * back to it would let anyone ask for anyone else's employee id.
   */
  allowHeaderFallback: boolean;
}

/**
 * The caller's scope: which employee they are, or which legal entities they
 * may run payroll for. NULL on both means "unrestricted", which is what a
 * tenant administrator has.
 */
export async function resolveScope(
  db: DatabaseService,
  tenantId: string,
  userId: string,
  options: ResolveScopeOptions,
): Promise<Scope> {
  const fromHeaders = (): Scope => ({
    employeeId: options.headerEmployeeId ?? null,
    entityIds:
      options.headerEntityIds && options.headerEntityIds.length > 0 ? options.headerEntityIds : null,
    reportIds: null,
  });

  const key = `${tenantId}|${userId}`;
  const cached = cache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    // A cached binding with no employee and no entity is a real answer
    // (unrestricted); only the dev-mode headers are layered on top of it.
    if (options.allowHeaderFallback && !cached.scope.employeeId && !cached.scope.entityIds) {
      return fromHeaders();
    }
    return cached.scope;
  }

  let scope: Scope = { employeeId: null, entityIds: null, reportIds: null };
  try {
    const resolved = await db.withTenant(tenantId, async (client) => {
      // The binding comes from the membership COLUMNS, and from nowhere else.
      //
      // `memberships.scopes` is a free-form jsonb bag (notification
      // preferences live under its `notifications` key). It has no foreign
      // key, no check constraint and, until this fix, was read here as an
      // override: `{"employeeId": "<any uuid>"}` switched the caller's
      // employee anchor (and therefore their direct reports), and
      // `{"entityIds": [...]}` widened which legal entities they could run
      // payroll for. Nothing in the product writes those keys, but a bag
      // that CAN name any row is not a binding. The self surface already
      // refuses to read it; this function now does too.
      const result = await client.query<{ employee_id: string | null; entity_id: string | null }>(
        `SELECT employee_id, entity_id FROM memberships WHERE tenant_id = $1 AND user_id = $2`,
        [tenantId, userId],
      );
      const row = result.rows[0];
      const employeeId: string | null = row?.employee_id ?? null;
      const entityIds: string[] | null = row?.entity_id ? [row.entity_id] : null;
      let reportIds: string[] | null = null;
      if (employeeId) {
        const r = await client.query<{ id: string }>(
          `SELECT id FROM employees WHERE tenant_id = $1 AND manager_id = $2`,
          [tenantId, employeeId],
        );
        reportIds = r.rows.map((x) => x.id);
      }
      return { employeeId, entityIds, reportIds };
    });
    scope = { employeeId: resolved.employeeId, entityIds: resolved.entityIds, reportIds: resolved.reportIds };
    cache.set(key, { scope, expiresAt: Date.now() + CACHE_TTL_MS });
  } catch (error) {
    // FAIL CLOSED. The old code swallowed this and fell back to the headers -
    // and in jwt mode the headers are empty, so a transient database error
    // turned a self-service user into an unrestricted administrator for the
    // duration of that request. The identity check cannot answer, so the
    // request does not proceed.
    throw error;
  }

  if (options.allowHeaderFallback && !scope.employeeId && !scope.entityIds) {
    return fromHeaders();
  }
  return scope;
}

/** Drop a cached scope, so a binding change takes effect immediately. */
export function invalidateScope(tenantId: string, userId: string): void {
  cache.delete(`${tenantId}|${userId}`);
}

/** Test seam: forget everything. */
export function clearScopeCache(): void {
  cache.clear();
}
