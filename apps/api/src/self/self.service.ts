/**
 * The self principal: WHO is this caller, and whose record is this request
 * about?
 *
 * TWO KINDS OF CALLER
 *
 *   * A TENANT USER acts on the tenant's behalf. Their reach is a WIDENING
 *     set: the legal entities they may run payroll for, the direct reports
 *     they may read. It is decided by their roles, per route.
 *
 *   * An EMPLOYEE SELF acts on their OWN record. Their reach is a NARROWING
 *     constraint: exactly one employee, and no set membership. A set of things
 *     you may reach cannot express it, which is why this is a different KIND
 *     of principal and not another member of the scope set.
 *
 * WHY THE EMPLOYEE IS RESOLVED HERE, AND NOT FROM THE SCOPE
 *
 * `resolveScope()` (tenancy/scope.ts) caches a binding for five seconds. It
 * is a WIDENING hint - "this user is bound to this employee, and this
 * employee's direct reports" - and it is deliberately allowed to be stale:
 * a rebind through the product invalidates the cache, a rebind by SQL does
 * not.
 *
 * A stale employee id is not a harmless hint here. It is the name of ANOTHER
 * PERSON'S RECORD. So the self principal resolves the binding FRESH, from
 * the membership, inside the tenant's own context, and refuses anything that
 * is not a row of this tenant.
 *
 * The scope's `memberships.scopes` jsonb is NOT consulted: it is a free-form
 * bag that can name any employee id, it is not covered by any foreign key,
 * and nothing in the product writes an employee id into it.
 */
import { ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type pg from 'pg';
import { DatabaseService } from '../db/database.service.js';
import { writeAuditLog } from '../audit/audit-log.js';
import type { TenantContext } from '../tenancy/tenant-context.js';

/** The employee a self request acts on. */
export interface SelfPrincipal {
  tenantId: string;
  userId: string;
  employeeId: string;
}

/**
 * WHY a self request was refused.
 *
 * `NO_BINDING`            the session's user has no employee binding at all.
 * `CROSS_TENANT_BINDING`  the binding names an employee of ANOTHER tenant -
 *                          a cross-tenant link, which is refused, not
 *                          followed.
 * `DANGLING_BINDING`      the binding names an employee that does not exist.
 */
export type SelfRefusal = 'NO_BINDING' | 'CROSS_TENANT_BINDING' | 'DANGLING_BINDING';

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

@Injectable()
export class SelfService {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  /**
   * WHICH EMPLOYEE IS THIS CALLER?
   *
   * The chain, read from the schema and not guessed:
   *
   *     app_sessions (tenant_id, user_id)
   *        -> memberships (tenant_id, user_id) -> employee_id
   *           -> employees (tenant_id, id)
   *
   * The session names a tenant and a user; the MEMBERSHIP is what binds that
   * user to an employee; the employee is a row of the tenant.
   *
   * Deny by default: no binding, a binding that crosses a tenant, or a
   * binding that names nothing - all three are a refusal, and there is no
   * default-allow path.
   */
  async resolvePrincipal(context: TenantContext): Promise<SelfPrincipal> {
    const resolved = await this.db.withTenant(context.tenantId, async (client) => {
      const membership = await client.query<{ employee_id: string | null }>(
        `SELECT employee_id
           FROM memberships
          WHERE tenant_id = $1 AND user_id = $2`,
        [context.tenantId, context.userId],
      );
      const employeeId = membership.rows[0]?.employee_id ?? null;
      if (employeeId === null) {
        return { employeeId: null as string | null, refusal: 'NO_BINDING' as SelfRefusal };
      }

      // The employee must be a row of THIS tenant. The read happens inside the
      // tenant's context, so row-level security answers the same question:
      // another tenant's employee is simply not there.
      const employee = await client.query<{ id: string }>(
        `SELECT id FROM employees WHERE tenant_id = $1 AND id = $2`,
        [context.tenantId, employeeId],
      );
      if (employee.rows.length > 0) {
        return { employeeId, refusal: null as SelfRefusal | null };
      }

      // It is not a row of this tenant. Which is it: another tenant's
      // employee, or an employee that no longer exists? The one sanctioned
      // question - `app_employee_tenant()` (0055) - answers it without
      // revealing anything but a tenant id.
      const owner = await client.query<{ tenant_id: string | null }>(
        `SELECT app_employee_tenant($1) AS tenant_id`,
        [employeeId],
      );
      const ownerTenant = owner.rows[0]?.tenant_id ?? null;
      return {
        employeeId: null as string | null,
        refusal: (ownerTenant === null ? 'DANGLING_BINDING' : 'CROSS_TENANT_BINDING') as SelfRefusal,
      };
    });

    if (resolved.employeeId === null) {
      await this.auditRefusal(context, resolved.refusal ?? 'NO_BINDING');
      throw new ForbiddenException('this session is not bound to an employee of this tenant');
    }
    return {
      tenantId: context.tenantId,
      userId: context.userId,
      employeeId: resolved.employeeId,
    };
  }

  /**
   * The employee's OWN record.
   *
   * The statutory identifiers (PAN, UAN, ESIC, Aadhaar) are deliberately NOT
   * returned. They are stored encrypted, and the self surface is not the place
   * to start handing them out: what an employee may see of their own
   * identifiers is a product decision, and the document vault (the next piece
   * of this work) is where that decision belongs.
   */
  async profile(context: TenantContext): Promise<unknown> {
    const employeeId = this.selfEmployee(context);
    return this.db.withSelf(context.tenantId, employeeId, async (client) => {
      // The WHERE clause says which row; the POLICY says which rows are
      // visible at all. Both say the same thing, and that is the point: a
      // service bug that dropped the WHERE clause would still see one row.
      const { rows } = await client.query(
        `SELECT id, employee_code, full_name, email, date_of_birth, gender,
                date_of_joining, date_of_exit, status, location_id, department_id,
                designation_id, manager_id, statutory_flags
           FROM employees
          WHERE tenant_id = $1 AND id = $2`,
        [context.tenantId, employeeId],
      );
      if (rows.length === 0) throw new NotFoundException('employee not found');
      await this.auditRead(client, context, 'self.profile.read', employeeId, 1);
      const row = rows[0];
      return {
        id: row.id,
        employeeCode: row.employee_code,
        fullName: row.full_name,
        email: row.email ?? null,
        dateOfBirth: row.date_of_birth,
        gender: row.gender,
        dateOfJoining: row.date_of_joining,
        dateOfExit: row.date_of_exit ?? null,
        status: row.status,
        locationId: row.location_id,
        departmentId: row.department_id ?? null,
        designationId: row.designation_id ?? null,
        managerId: row.manager_id ?? null,
        statutoryFlags: row.statutory_flags ?? {},
      };
    });
  }

  /** The employee's OWN salary versions. Money is bigint paise, as a string. */
  async salaryVersions(context: TenantContext): Promise<unknown> {
    const employeeId = this.selfEmployee(context);
    return this.db.withSelf(context.tenantId, employeeId, async (client) => {
      const { rows } = await client.query(
        `SELECT id, structure_id, ctc_paisa, components, valid_from, valid_to, recorded_at
           FROM employee_salary_versions
          WHERE tenant_id = $1 AND employee_id = $2
          ORDER BY valid_from DESC`,
        [context.tenantId, employeeId],
      );
      await this.auditRead(client, context, 'self.salary_versions.read', employeeId, rows.length);
      return {
        items: rows.map((row: any) => ({
          id: row.id,
          structureId: row.structure_id,
          ctcPaise: String(row.ctc_paisa),
          components: row.components,
          validFrom: row.valid_from,
          validTo: row.valid_to ?? null,
          recordedAt: row.recorded_at instanceof Date ? row.recorded_at.toISOString() : row.recorded_at,
        })),
      };
    });
  }

  /** The employee's OWN payslips. */
  async payslips(context: TenantContext): Promise<unknown> {
    const employeeId = this.selfEmployee(context);
    return this.db.withSelf(context.tenantId, employeeId, async (client) => {
      const { rows } = await client.query(
        `SELECT s.run_id, p.year, p.month, s.gross_paisa, s.deductions_paisa, s.net_paisa
           FROM payroll_statements s
           JOIN payroll_runs r ON r.tenant_id = s.tenant_id AND r.id = s.run_id
           JOIN payroll_periods p ON p.tenant_id = r.tenant_id AND p.id = r.period_id
          WHERE s.tenant_id = $1 AND s.employee_id = $2
          ORDER BY p.year DESC, p.month DESC, r.created_at DESC`,
        [context.tenantId, employeeId],
      );
      await this.auditRead(client, context, 'self.payslips.read', employeeId, rows.length);
      return {
        items: rows.map((row: any) => ({
          runId: row.run_id,
          year: row.year,
          month: row.month,
          label: `${MONTHS[row.month - 1]} ${row.year}`,
          grossPaisa: String(row.gross_paisa),
          deductionsPaisa: String(row.deductions_paisa),
          netPaisa: String(row.net_paisa),
        })),
      };
    });
  }

  /** The employee's OWN leave requests. */
  async leaveRequests(context: TenantContext): Promise<unknown> {
    const employeeId = this.selfEmployee(context);
    return this.db.withSelf(context.tenantId, employeeId, async (client) => {
      const { rows } = await client.query(
        `SELECT lr.id, lr.leave_type_id, lt.name AS leave_type, lr.start_date, lr.end_date,
                lr.days, lr.status, lr.reason, lr.created_at
           FROM leave_requests lr
           LEFT JOIN leave_types lt ON lt.tenant_id = lr.tenant_id AND lt.id = lr.leave_type_id
          WHERE lr.tenant_id = $1 AND lr.employee_id = $2
          ORDER BY lr.start_date DESC`,
        [context.tenantId, employeeId],
      );
      await this.auditRead(client, context, 'self.leave_requests.read', employeeId, rows.length);
      return {
        items: rows.map((row: any) => ({
          id: row.id,
          leaveTypeId: row.leave_type_id,
          leaveType: row.leave_type ?? null,
          startDate: row.start_date,
          endDate: row.end_date,
          days: row.days,
          status: row.status,
          reason: row.reason ?? null,
          createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
        })),
      };
    });
  }

  /**
   * The employee this request acts as.
   *
   * The guard has already resolved and proved it; this is the assertion that
   * a service can never be reached with an unresolved principal.
   */
  private selfEmployee(context: TenantContext): string {
    const employeeId = context.selfEmployeeId;
    if (!employeeId) {
      throw new ForbiddenException('this session is not bound to an employee of this tenant');
    }
    return employeeId;
  }

  /**
   * A self-service READ is an access by a DIFFERENT KIND of principal, so it
   * goes into the same hash-chained audit trail as everything else - there is
   * one chain in this system and it is `audit_log`.
   *
   * What is recorded is the ACCESS FACT: who, which principal kind, which
   * employee, how many rows. Not the contents - the same rule the admin
   * service follows when it keeps a person's email out of the audit trail,
   * because an audit row cannot be withdrawn when the person leaves.
   */
  private async auditRead(
    client: pg.PoolClient,
    context: TenantContext,
    action: string,
    employeeId: string,
    count: number,
  ): Promise<void> {
    await writeAuditLog(client, {
      tenantId: context.tenantId,
      actorId: context.userId,
      action,
      entity: 'employee',
      entityId: employeeId,
      after: { actorKind: 'EMPLOYEE_SELF', count },
    });
  }

  /**
   * A REFUSAL is recorded too, in its own transaction: the refusal throws,
   * and a row written inside the transaction that throws would be rolled back
   * with it.
   *
   * The employee id is NOT written: a binding that crosses a tenant boundary
   * names ANOTHER tenant's row, and that id does not belong in this tenant's
   * audit trail.
   */
  private async auditRefusal(context: TenantContext, reason: SelfRefusal): Promise<void> {
    try {
      await this.db.withTenant(context.tenantId, async (client) => {
        await writeAuditLog(client, {
          tenantId: context.tenantId,
          actorId: context.userId,
          action: 'ACCESS_DENIED:self.principal',
          entity: 'employee',
          entityId: null,
          after: { reason },
        });
      });
    } catch {
      // Best effort, exactly like the payroll's refusal audit: a refusal must
      // not turn into a 500 because the audit could not be written.
    }
  }
}
