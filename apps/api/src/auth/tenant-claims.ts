import type { TenantContext } from '../tenancy/tenant-context.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface CognitoClaims {
  sub?: string;
  'custom:tenant_id'?: string;
  'custom:roles'?: unknown;
  [key: string]: unknown;
}

/**
 * Maps verified Cognito claims to a TenantContext.
 *
 * SECURITY: the tenant id comes ONLY from the verified token's
 * `custom:tenant_id` claim — never from a header or body.
 */
export function contextFromClaims(claims: CognitoClaims): TenantContext | null {
  const tenantId = claims['custom:tenant_id'];
  if (typeof tenantId !== 'string' || !UUID.test(tenantId)) return null;

  const sub = claims.sub;
  if (typeof sub !== 'string' || sub.length === 0) return null;

  const roles = parseRoles(claims['custom:roles']);
  // A verified token names a TENANT USER. It never names a self principal:
  // the employee a request acts on is resolved from the membership, inside
  // the tenant, by the self principal guard.
  return {
    tenantId,
    userId: sub,
    roles,
    employeeId: null,
    entityIds: null,
    actorKind: 'TENANT_USER',
    selfEmployeeId: null,
  };
}

function parseRoles(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (Array.isArray(raw)) {
    return raw.filter((r): r is string => typeof r === 'string');
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed === '') return [];
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (Array.isArray(parsed)) {
          return parsed.filter((r): r is string => typeof r === 'string');
        }
      } catch {
        // fall through to comma-separated handling
      }
    }
    return trimmed
      .split(',')
      .map((r) => r.trim())
      .filter((r) => r.length > 0);
  }
  // malformed claim → ignored
  return [];
}
