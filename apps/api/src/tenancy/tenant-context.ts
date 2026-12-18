/**
 * Who is calling, and for which tenant.
 *
 * The tenant id is the security principal of the whole system: it decides the
 * row-level-security context, the data an endpoint can see, and the audit
 * trail. It is NEVER taken from a request body.
 */
export interface TenantContext {
  tenantId: string;
  userId: string;
  roles: string[];
  /** Bound employee id for self-service (null/undefined = not self-bound). */
  employeeId?: string | null;
  /** Bound legal-entity ids for payroll scope (null/undefined = unrestricted/admin). */
  entityIds?: string[] | null;
  /** Direct reports of the bound employee (manager scope). */
  reportIds?: string[] | null;
}

declare module 'express' {
  interface Request {
    hrms?: TenantContext;
  }
}

export const TENANT_HEADER = 'x-tenant-id';
export const USER_HEADER = 'x-user-id';
export const ROLE_HEADER = 'x-roles';
