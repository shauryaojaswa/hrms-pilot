/**
 * THE AUDITED ADMIN OVERRIDE (design §3.7 F7, §5(d)).
 *
 * WHAT THIS SERVICE IS
 *
 * One decision, recorded once, with everything an auditor needs to judge it:
 *
 *   who     the authenticated user id - never an email typed into a form;
 *   what    the employee, the gate, the exact requirements and documents
 *           that were missing at that moment (a snapshot, not a live query);
 *   when    the database timestamp, and the audit row it is linked to;
 *   why     a free-text reason with a minimum length;
 *   how long an expiry, and a revocation path.
 *
 * WHAT IT IS NOT
 *
 * An override is an AUTHORISATION DECISION, not a verification (design §2.3).
 * This service writes to ONE table - `onboarding_overrides` - and to the
 * audit log. It has no path to `employee_documents` at all: it cannot mark a
 * document verified, it cannot mark a document present, and it cannot turn
 * "not verified" into anything else. The identity gate stays shut, and the
 * surface says so in words.
 *
 * THE AUDIT ROW AND THE OVERRIDE ROW ARE ONE DECISION
 *
 * They are written in the SAME transaction, so they cannot disagree: there
 * is no state in which an override exists without its audit row, or the
 * other way round. The override row points at the audit row's id, and the
 * database refuses an override whose audit row is not a row of this tenant.
 */
import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type pg from 'pg';
import { writeAuditLog } from '../audit/audit-log.js';
import { DatabaseService } from '../db/database.service.js';
import { requireRoles } from '../tenancy/tenant.guard.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import type { GateOverride } from '../documents/documents.service.js';

/** The gate an override opens. The design names exactly one (design §3.7). */
export const OVERRIDE_GATE = 'DOCUMENTS_INCOMPLETE';

/** The decision an override records. */
export const OVERRIDE_DECISION = 'ALLOW_PAYROLL';

/**
 * The shortest reason that can be stored.
 *
 * "urgent" is not a defensible answer to "why is this employee being paid
 * without an Aadhaar" (design §3.7). The database carries the same rule, so
 * a row that skipped the service could not be written either.
 */
export const MINIMUM_REASON_LENGTH = 10;

/** What an admin sends to grant an override. */
export interface OverrideGrantInput {
  /** WHY. At least ten characters. */
  reason?: unknown;
  /** SCOPE: the payroll period this override is for. Optional. */
  periodId?: unknown;
  /** HOW LONG: when it runs out. Optional. */
  expiresAt?: unknown;
}

@Injectable()
export class OnboardingOverrideService {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  /**
   * The override that is IN FORCE for an employee right now.
   *
   * In force means: not revoked, and not expired. An expired override is a
   * decision that ran out, and a payroll run must not be excused by it.
   *
   * `scope` decides the transaction: `EMPLOYEE` names the employee as well
   * as the tenant, so the policy narrows the read to that employee (design
   * §2.1); `TENANT` is the administrator's view.
   */
  async active(
    context: TenantContext,
    employeeId: string,
    scope: 'TENANT' | 'EMPLOYEE' = 'TENANT',
  ): Promise<GateOverride | null> {
    const sql = `SELECT id, actor_id, reason, created_at, expires_at, revoked_at
                   FROM onboarding_overrides
                  WHERE tenant_id = $1 AND employee_id = $2
                    AND revoked_at IS NULL
                    AND (expires_at IS NULL OR expires_at > now())
                  ORDER BY created_at DESC
                  LIMIT 1`;
    const run = async (client: pg.PoolClient) => {
      const r = await client.query(sql, [context.tenantId, employeeId]);
      return r.rows[0];
    };
    const row =
      scope === 'EMPLOYEE'
        ? await this.db.withSelf(context.tenantId, employeeId, run)
        : await this.db.withTenant(context.tenantId, run);
    if (!row) return null;
    return {
      id: row.id,
      actorId: row.actor_id,
      reason: row.reason,
      grantedAt: new Date(row.created_at).toISOString(),
      expiresAt: row.expires_at ? new Date(row.expires_at).toISOString() : null,
      revokedAt: row.revoked_at ? new Date(row.revoked_at).toISOString() : null,
    };
  }

  /** Every override of one employee, newest first. */
  async list(context: TenantContext, employeeId: string): Promise<any[]> {
    return this.db.withTenant(context.tenantId, async (client) => {
      const r = await client.query(
        `SELECT id, employee_id, gate, decision, reason, missing_snapshot, actor_id, audit_id,
                period_id, expires_at, revoked_at, revoked_by, revocation_reason, created_at
           FROM onboarding_overrides
          WHERE tenant_id = $1 AND employee_id = $2
          ORDER BY created_at DESC`,
        [context.tenantId, employeeId],
      );
      return r.rows.map((row) => this.present(row));
    });
  }

  /**
   * WHO MAY GRANT OR REVOKE AN OVERRIDE.
   *
   * Two roles, because the decision lets a payroll proceed that would
   * otherwise be refused (design §3.7): `hr.write` AND `payroll.run`.
   *
   * And never the employee themselves. The self principal's `selfEmployeeId`
   * must be null on this route: an employee who is missing their own
   * Aadhaar must not be able to say so. The refusal is audited, because a
   * refusal that nobody can see is not a control.
   */
  async assertAuthority(context: TenantContext, entityId: string): Promise<void> {
    if (context.selfEmployeeId !== null || context.actorKind === 'EMPLOYEE_SELF') {
      await this.auditRefusal(context, entityId, 'onboarding.override.granted', 'SELF_PRINCIPAL');
      throw new ForbiddenException(
        'an employee cannot grant their own override: the decision must come from the tenant',
      );
    }
    try {
      requireRoles(context, 'hr.write', 'payroll.run');
    } catch (error) {
      await this.auditRefusal(context, entityId, 'onboarding.override.granted', 'INSUFFICIENT_ROLE');
      throw error;
    }
  }

  /**
   * Grant an override.
   *
   * The reason is checked FIRST, before anything is written: an override
   * without a reason is not an override, it is a shrug, and a shrug is not
   * something an auditor can check.
   *
   * The employee must exist in THIS tenant: the query runs inside the
   * tenant's own context, so another tenant's employee is simply not there.
   */
  async grant(
    context: TenantContext,
    employeeId: string,
    input: OverrideGrantInput,
    snapshot: { missing: string[]; requirements: any[]; documents: any[] },
  ): Promise<any> {
    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    if (reason.length < MINIMUM_REASON_LENGTH) {
      await this.auditRefusal(context, employeeId, 'onboarding.override.granted', 'NO_REASON');
      throw new BadRequestException(
        `a reason is required, and it must be at least ${MINIMUM_REASON_LENGTH} characters: ` +
          '"who allowed the processing and why" is the whole point of the record',
      );
    }
    const periodId = typeof input.periodId === 'string' && input.periodId.length > 0 ? input.periodId : null;
    const expiresAt =
      typeof input.expiresAt === 'string' && input.expiresAt.length > 0
        ? new Date(input.expiresAt)
        : null;
    if (expiresAt !== null && Number.isNaN(expiresAt.getTime())) {
      throw new BadRequestException('expiresAt must be an ISO-8601 timestamp');
    }

    return this.db.withTenant(context.tenantId, async (client) => {
      const employee = await client.query(
        `SELECT id FROM employees WHERE tenant_id = $1 AND id = $2`,
        [context.tenantId, employeeId],
      );
      if (employee.rows.length === 0) throw new NotFoundException('employee not found');

      // The audit row and the override row are written in the SAME
      // transaction. The override points at the audit row it belongs to.
      const auditId = await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'onboarding.override.granted',
        entity: 'employee',
        entityId: employeeId,
        after: {
          gate: OVERRIDE_GATE,
          decision: OVERRIDE_DECISION,
          reason,
          missing: snapshot.missing,
          periodId,
          expiresAt: expiresAt ? expiresAt.toISOString() : null,
        },
      });

      const inserted = await client.query(
        `INSERT INTO onboarding_overrides
           (tenant_id, employee_id, gate, decision, reason, missing_snapshot, actor_id, audit_id, period_id, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10)
         RETURNING id, employee_id, gate, decision, reason, missing_snapshot, actor_id, audit_id,
                   period_id, expires_at, revoked_at, revoked_by, revocation_reason, created_at`,
        [
          context.tenantId,
          employeeId,
          OVERRIDE_GATE,
          OVERRIDE_DECISION,
          reason,
          JSON.stringify({
            missing: snapshot.missing,
            requirements: snapshot.requirements,
            documents: snapshot.documents,
          }),
          context.userId,
          auditId,
          periodId,
          expiresAt ? expiresAt.toISOString() : null,
        ],
      );
      return this.present(inserted.rows[0]);
    });
  }

  /**
   * Revoke an override.
   *
   * A revocation is the opposite of a grant: it is a decision too, so it
   * carries a reason, a name and an audit row. The row itself is never
   * edited beyond that - the database refuses any other change (0060).
   *
   * The override must belong to the employee in the path: a route that names
   * an employee and an override must not be able to revoke one that belongs
   * to somebody else.
   */
  async revoke(
    context: TenantContext,
    employeeId: string,
    overrideId: string,
    reason: string,
  ): Promise<any> {
    const text = String(reason ?? '').trim();
    if (text.length < MINIMUM_REASON_LENGTH) {
      await this.auditRefusal(context, employeeId, 'onboarding.override.revoked', 'NO_REASON');
      throw new BadRequestException(
        `a revocation needs a reason too, and it must be at least ${MINIMUM_REASON_LENGTH} characters`,
      );
    }
    return this.db.withTenant(context.tenantId, async (client) => {
      const revoked = await client.query(
        `UPDATE onboarding_overrides
            SET revoked_at = now(), revoked_by = $4, revocation_reason = $5
          WHERE tenant_id = $1 AND id = $2 AND employee_id = $3 AND revoked_at IS NULL
          RETURNING id, employee_id, gate, decision, reason, missing_snapshot, actor_id, audit_id,
                    period_id, expires_at, revoked_at, revoked_by, revocation_reason, created_at`,
        [context.tenantId, overrideId, employeeId, context.userId, text],
      );
      if (revoked.rows.length === 0) {
        throw new NotFoundException('override not found, or it was already revoked');
      }
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'onboarding.override.revoked',
        entity: 'employee',
        entityId: revoked.rows[0].employee_id,
        after: {
          overrideId,
          reason: text,
          revokedAt: new Date(revoked.rows[0].revoked_at).toISOString(),
        },
      });
      return this.present(revoked.rows[0]);
    });
  }

  /**
   * A refusal is recorded too, in its own transaction: the refusal throws,
   * and a row written inside the transaction that throws would roll back
   * with it.
   *
   * The employee id is written, because an override refusal is about THAT
   * employee - unlike the self principal's refusal, which is about a binding
   * that names another tenant's row.
   */
  private async auditRefusal(
    context: TenantContext,
    entityId: string,
    action: string,
    reason: string,
  ): Promise<void> {
    try {
      await this.db.withTenant(context.tenantId, async (client) => {
        await writeAuditLog(client, {
          tenantId: context.tenantId,
          actorId: context.userId,
          action: `ACCESS_DENIED:${action}`,
          entity: 'employee',
          entityId,
          after: { reason },
        });
      });
    } catch {
      // Best effort, exactly like the payroll's refusal audit: a refusal
      // must not turn into a 500 because the audit could not be written.
    }
  }

  /** What an override row looks like on the way out. */
  private present(row: any): any {
    if (!row) return row;
    return {
      id: row.id,
      employeeId: row.employee_id,
      gate: row.gate,
      decision: row.decision,
      reason: row.reason,
      missingSnapshot: row.missing_snapshot,
      actorId: row.actor_id,
      auditId: row.audit_id === null ? null : String(row.audit_id),
      periodId: row.period_id ?? null,
      expiresAt: row.expires_at ?? null,
      revokedAt: row.revoked_at ?? null,
      revokedBy: row.revoked_by ?? null,
      revocationReason: row.revocation_reason ?? null,
      createdAt: row.created_at ?? null,
    };
  }
}
