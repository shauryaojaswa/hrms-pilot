import type { DatabaseService } from '../db/database.service.js';


export interface Scope {
  employeeId: string | null;
  entityIds: string[] | null;
}

export async function resolveScope(
  db: DatabaseService,
  tenantId: string,
  userId: string,
  headerEmployeeId?: string,
  headerEntityIds?: string[],
): Promise<Scope> {
  // Header fallback (dev mode convenience).
  let employeeId = headerEmployeeId ?? null;
  let entityIds = headerEntityIds && headerEntityIds.length > 0 ? headerEntityIds : null;

  try {
    const result = await db.withTenant(tenantId, async (client) => {
      return client.query<{ employee_id: string | null; entity_id: string | null; scopes: any }>(
        `SELECT employee_id, entity_id, scopes FROM memberships WHERE tenant_id = $1 AND user_id = $2`,
        [tenantId, userId],
      );
    });
    const row = result.rows[0];
    if (row) {
      if (row.employee_id) employeeId = row.employee_id;
      if (row.entity_id) entityIds = [row.entity_id];
      const s = row.scopes;
      if (s && typeof s === 'object') {
        if (Array.isArray(s.entityIds)) entityIds = s.entityIds;
        if (s.entityId) entityIds = [s.entityId];
        if (s.entities && Array.isArray(s.entities)) entityIds = s.entities;
        if (s.employeeId) employeeId = s.employeeId;
      }
    }
  } catch {
    // ignore - fall back to headers
  }

  return { employeeId, entityIds };
}