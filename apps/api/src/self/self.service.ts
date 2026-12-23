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
import { BadRequestException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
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

/** A calendar date on this surface: a day, not a timestamp. */
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
                designation_id, manager_id, statutory_flags,
                father_name, mobile, employment_type, address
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
        // The employee's own details: the father's name, the mobile number,
        // how they are engaged, and the address they gave.
        //
        // The PF account number is NOT here: it is a statutory identifier
        // stored encrypted, and what an employee may see of their own
        // identifiers is a product decision - the same decision the PAN, the
        // UAN and the Aadhaar reference are kept out of.
        fatherName: row.father_name ?? null,
        mobile: row.mobile ?? null,
        employmentType: row.employment_type ?? null,
        address: row.address ?? {},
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
   * The employee's OWN attendance days.
   *
   * Bounded to 62 days: an employee checking their month must not be able to
   * turn the self surface into a bulk export of their own history, and a
   * bounded range keeps the answer small enough to reason about. Dates come
   * back as YYYY-MM-DD - a `date` column through node-pg arrives as a Date at
   * local midnight, and serialising that says "midnight UTC" about a day that
   * is only a day.
   */
  async attendance(context: TenantContext, from?: string, to?: string): Promise<unknown> {
    const employeeId = this.selfEmployee(context);
    const range = this.dayRange(from, to);
    return this.db.withSelf(context.tenantId, employeeId, async (client) => {
      const { rows } = await client.query(
        `SELECT day_date, status, first_in_at, last_out_at, worked_minutes, ot_minutes, lop_weight, locked_at
           FROM attendance_days
          WHERE tenant_id = $1 AND employee_id = $2 AND day_date >= $3 AND day_date <= $4
          ORDER BY day_date`,
        [context.tenantId, employeeId, range.from, range.to],
      );
      await this.auditRead(client, context, 'self.attendance.read', employeeId, rows.length);
      return {
        from: range.from,
        to: range.to,
        items: rows.map((row: any) => ({
          date: this.isoDay(row.day_date),
          status: row.status,
          firstInAt: row.first_in_at ?? null,
          lastOutAt: row.last_out_at ?? null,
          workedMinutes: row.worked_minutes,
          otMinutes: row.ot_minutes,
          lopWeight: String(row.lop_weight),
          locked: row.locked_at !== null,
        })),
      };
    });
  }

  /**
   * The employee's OWN leave balance, by leave type.
   *
   * The balance is the ledger's sum - the same rows payroll reads - and the
   * days still waiting for approval are shown BESIDE it, not inside it: a
   * pending request is not a deduction yet, and a screen that silently
   * subtracted one would disagree with the payroll it feeds.
   */
  async leaveBalances(context: TenantContext): Promise<unknown> {
    const employeeId = this.selfEmployee(context);
    return this.db.withSelf(context.tenantId, employeeId, async (client) => {
      const { rows } = await client.query(
        `SELECT lt.id AS leave_type_id, lt.name,
                COALESCE(sum(ll.qty), 0) AS balance_days
           FROM leave_types lt
           LEFT JOIN leave_ledger ll
             ON ll.tenant_id = lt.tenant_id AND ll.leave_type_id = lt.id AND ll.employee_id = $2
          WHERE lt.tenant_id = $1
          GROUP BY lt.id, lt.name
          ORDER BY lt.name`,
        [context.tenantId, employeeId],
      );
      const pending = await client.query(
        `SELECT leave_type_id, COALESCE(sum(days), 0) AS pending_days
           FROM leave_requests
          WHERE tenant_id = $1 AND employee_id = $2 AND status = 'PENDING'
          GROUP BY leave_type_id`,
        [context.tenantId, employeeId],
      );
      await this.auditRead(client, context, 'self.leave_balances.read', employeeId, rows.length);
      const pendingById = new Map(pending.rows.map((r: any) => [r.leave_type_id, String(r.pending_days)]));
      return {
        items: rows.map((row: any) => ({
          leaveTypeId: row.leave_type_id,
          leaveType: row.name,
          balanceDays: String(row.balance_days),
          pendingDays: pendingById.get(row.leave_type_id) ?? '0',
        })),
      };
    });
  }

  /**
   * The employee's OWN tax declarations: the current one and its history.
   *
   * `current` is the row payroll actually reads (recorded_until is null - the
   * open version), so an employee can see what their TDS is being computed
   * from rather than only what they last typed.
   */
  async tdsDeclarations(context: TenantContext): Promise<unknown> {
    const employeeId = this.selfEmployee(context);
    return this.db.withSelf(context.tenantId, employeeId, async (client) => {
      const { rows } = await client.query(
        `SELECT id, regime, financial_year, hra_monthly_rent_paisa, hra_city, children_count,
                annual_claims, deductions,
                previous_employer_income_paisa, previous_employer_tds_paisa, annual_employer_nps_paisa,
                valid_from, valid_to, recorded_at, recorded_until
           FROM tds_declarations
          WHERE tenant_id = $1 AND employee_id = $2
          ORDER BY financial_year DESC, valid_from DESC`,
        [context.tenantId, employeeId],
      );
      await this.auditRead(client, context, 'self.tds_declarations.read', employeeId, rows.length);
      return {
        items: rows.map((row: any) => ({
          id: row.id,
          regime: row.regime,
          financialYear: row.financial_year,
          hraMonthlyRentPaisa:
            row.hra_monthly_rent_paisa === null ? null : String(row.hra_monthly_rent_paisa),
          hraCity: row.hra_city ?? null,
          childrenCount: row.children_count,
          annualClaims: row.annual_claims,
          deductions: row.deductions,
          previousEmployerIncomePaisa: String(row.previous_employer_income_paisa),
          previousEmployerTdsPaisa: String(row.previous_employer_tds_paisa),
          annualEmployerNpsPaisa: String(row.annual_employer_nps_paisa),
          validFrom: this.isoDay(row.valid_from),
          validTo: row.valid_to ? this.isoDay(row.valid_to) : null,
          recordedAt: row.recorded_at,
          current: row.recorded_until === null,
        })),
      };
    });
  }

  /**
   * The employee requests leave for THEMSELVES.
   *
   * It lands as PENDING: applying is the employee's act, approving is the
   * manager's, and the two never collapse. The rules enforced here are the
   * ones that would otherwise show up as money: the leave type must belong to
   * this tenant, the days must fit inside the dates, and two live requests
   * cannot overlap - double booking would double-count in payroll.
   */
  async createLeaveRequest(
    context: TenantContext,
    input: {
      leaveTypeId?: string;
      startDate?: string;
      endDate?: string;
      days?: string | number;
      reason?: string;
    },
  ): Promise<unknown> {
    const employeeId = this.selfEmployee(context);
    const leaveTypeId = String(input?.leaveTypeId ?? '');
    const startDate = String(input?.startDate ?? '');
    const endDate = String(input?.endDate ?? '');
    if (!UUID_RE.test(leaveTypeId)) throw new BadRequestException('leaveTypeId must be a uuid');
    if (!DATE_RE.test(startDate) || !DATE_RE.test(endDate)) {
      throw new BadRequestException('startDate and endDate must be YYYY-MM-DD');
    }
    const start = new Date(`${startDate}T00:00:00Z`);
    const end = new Date(`${endDate}T00:00:00Z`);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end < start) {
      throw new BadRequestException('endDate must be on or after startDate, and both must be real dates');
    }
    const spanDays = Math.floor((end.getTime() - start.getTime()) / 86_400_000) + 1;
    if (spanDays > 366) throw new BadRequestException('a leave request covers at most 366 days');
    const days =
      input?.days === undefined || input?.days === null || input?.days === ''
        ? spanDays
        : Number(input.days);
    if (!Number.isFinite(days) || days <= 0) throw new BadRequestException('days must be a positive number');
    if (days > spanDays) {
      throw new BadRequestException('days cannot be more than the number of days between startDate and endDate');
    }
    const reason = input?.reason ? String(input.reason).slice(0, 500) : null;

    return this.db.withSelf(context.tenantId, employeeId, async (client) => {
      const type = await client.query(`SELECT id FROM leave_types WHERE tenant_id = $1 AND id = $2`, [
        context.tenantId,
        leaveTypeId,
      ]);
      if (type.rows.length === 0) throw new NotFoundException('that leave type does not exist');
      const overlap = await client.query(
        `SELECT id, status FROM leave_requests
          WHERE tenant_id = $1 AND employee_id = $2
            AND status IN ('PENDING', 'APPROVED')
            AND NOT (end_date < $3 OR start_date > $4)`,
        [context.tenantId, employeeId, startDate, endDate],
      );
      if (overlap.rows.length > 0) {
        throw new BadRequestException(
          'there is already a pending or approved leave request that overlaps these dates',
        );
      }
      const inserted = await client.query(
        `INSERT INTO leave_requests
           (tenant_id, employee_id, leave_type_id, start_date, end_date, days, status, reason, requested_by)
         VALUES ($1, $2, $3, $4, $5, $6, 'PENDING', $7, $8)
         RETURNING id, leave_type_id, start_date, end_date, days, status, reason, created_at`,
        [context.tenantId, employeeId, leaveTypeId, startDate, endDate, days, reason, context.userId],
      );
      const row = inserted.rows[0];
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'leave_request.created',
        entity: 'leave_request',
        entityId: row.id,
        after: { ...row, actorKind: 'EMPLOYEE_SELF' },
      });
      return {
        id: row.id,
        leaveTypeId: row.leave_type_id,
        startDate: this.isoDay(row.start_date),
        endDate: this.isoDay(row.end_date),
        days: String(row.days),
        status: row.status,
        reason: row.reason ?? null,
      };
    });
  }

  /** A self read covers at most 62 days; the default is the current month. */
  private dayRange(from?: string, to?: string): { from: string; to: string } {
    const today = new Date();
    const start = from ?? this.isoDay(today).slice(0, 8) + '01';
    const end = to ?? this.isoDay(today);
    if (!DATE_RE.test(start) || !DATE_RE.test(end)) {
      throw new BadRequestException('from and to must be YYYY-MM-DD');
    }
    const startDate = new Date(`${start}T00:00:00Z`);
    const endDate = new Date(`${end}T00:00:00Z`);
    if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime()) || endDate < startDate) {
      throw new BadRequestException('to must be on or after from, and both must be real dates');
    }
    const spanDays = Math.floor((endDate.getTime() - startDate.getTime()) / 86_400_000) + 1;
    if (spanDays > 62) throw new BadRequestException('a self attendance read covers at most 62 days');
    return { from: start, to: end };
  }

  /** A `date` column as YYYY-MM-DD - never through a timezone. */
  private isoDay(value: unknown): string {
    if (value instanceof Date) {
      const y = value.getFullYear();
      const m = String(value.getMonth() + 1).padStart(2, '0');
      const d = String(value.getDate()).padStart(2, '0');
      return `${y}-${m}-${d}`;
    }
    return String(value ?? '').slice(0, 10);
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
