/**
 * Who is calling, and for which tenant.
 *
 * The tenant id is the security principal of the whole system: it decides the
 * row-level-security context, the data an endpoint can see, and the audit
 * trail. It is NEVER taken from a request body.
 *
 * `actorKind` is the second dimension: WHICH KIND of principal this is. The
 * tenant says "which customer"; the principal says "whose record". A tenant
 * user acts ON the tenant's behalf (an administrator, a payroll manager); an
 * employee self acts on their OWN record, and that is a narrowing: one
 * employee, nothing else.
 */
export type ActorKind = 'TENANT_USER' | 'EMPLOYEE_SELF';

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
  /**
   * WHICH KIND of principal this request is.
   *
   * `TENANT_USER` is everybody who is not on the self surface: an
   * administrator, a payroll manager, an HR user. Their reach is decided by
   * their roles and their scope.
   *
   * `EMPLOYEE_SELF` is set by the self principal guard, and only there. It
   * means: this request acts on the caller's OWN employee record and on
   * nothing else.
   */
  actorKind: ActorKind;
  /**
   * The employee this request acts as - set ONLY on the self surface, and
   * only after the guard has proved that the employee belongs to the session's
   * tenant.
   *
   * Null everywhere else. It is NOT the same field as `employeeId`: that one
   * is the manager anchor and is overloaded (a bound employee is also the
   * anchor of their direct reports), which is why the self principal needs a
   * field of its own.
   */
  selfEmployeeId: string | null;
}

declare module 'express' {
  interface Request {
    hrms?: TenantContext;
  }
}

export const TENANT_HEADER = 'x-tenant-id';
export const USER_HEADER = 'x-user-id';
export const ROLE_HEADER = 'x-roles';
