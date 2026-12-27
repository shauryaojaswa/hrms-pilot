/**
 * THE AUDITED ADMIN OVERRIDE (design §3.7 F7, §5(d), master prompt B5).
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
 *   who else a SECOND person had to agree, before the decision counted.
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
 *
 * MAKER-CHECKER (master prompt B5: "maker-checker where money is affected")
 *
 * `ALLOW_PAYROLL` is a decision about money: it lets a payroll run that the
 * documents gate would otherwise refuse. So the decision is TWO-PERSON:
 *
 *   the MAKER   asks for the override, with the reason and the snapshot of
 *               what is missing at that moment. Nothing is opened yet.
 *   the CHECKER a DIFFERENT person approves it. Only then does the row in
 *               `onboarding_overrides` exist, and only then does the
 *               processing gate open.
 *
 * The request lives in `maker_checker_requests` - the table the rule packs
 * already use - so the maker-checker rule is the DATABASE's rule and not
 * this service's convention: the table carries
 * `CHECK (approved_by IS NULL OR approved_by <> requested_by)`, and it is
 * behind row-level security like everything else.
 *
 * The requester can never approve their own request. The service refuses it
 * with a message that says why, and the refusal is audited - a control
 * nobody can see is not a control.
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
 * The maker-checker action this module writes into `maker_checker_requests`.
 *
 * The rule packs use `rule_pack.publish`; this is the override's own
 * namespace, so the two never share a row.
 */
export const OVERRIDE_REQUEST_ACTION = 'onboarding.override';

/**
 * The shortest reason that can be stored.
 *
 * "urgent" is not a defensible answer to "why is this employee being paid
 * without an Aadhaar" (design §3.7). The database carries the same rule, so
 * a row that skipped the service could not be written either.
 */
export const MINIMUM_REASON_LENGTH = 10;

/** What an admin sends to ask for an override. */
export interface OverrideGrantInput {
  /** WHY. At least ten characters. */
  reason?: unknown;
  /** SCOPE: the payroll period this override is for. Optional. */
  periodId?: unknown;
  /** HOW LONG: when it runs out. Optional. */
  expiresAt?: unknown;
}

/**
 * The state of the checklist at one moment - the snapshot an override
 * carries, and the snapshot a request carries.
 */
export interface OverrideSnapshot {
  missing: string[];
  requirements: any[];
  documents: any[];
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
        `SELECT o.id, o.employee_id, o.gate, o.decision, o.reason, o.missing_snapshot, o.actor_id, o.audit_id,
                o.period_id, o.expires_at, o.revoked_at, o.revoked_by, o.revocation_reason, o.created_at,
                actor.full_name AS actor_name, actor.email AS actor_email,
                requester.full_name AS requester_name
           FROM onboarding_overrides o
           LEFT JOIN users actor
             ON actor.tenant_id = o.tenant_id AND actor.id = o.actor_id
           LEFT JOIN users requester
             ON requester.tenant_id = o.tenant_id AND requester.id::text = o.missing_snapshot->>'requestedBy'
          WHERE o.tenant_id = $1 AND o.employee_id = $2
          ORDER BY o.created_at DESC`,
        [context.tenantId, employeeId],
      );
      return r.rows.map((row) => this.present(row));
    });
  }

  /**
   * The override REQUESTS of one employee (or of the whole tenant when no
   * employee is named), newest first.
   *
   * A request is a decision waiting for a second person, so the checker has
   * to be able to FIND it. The list carries the reason and the snapshot the
   * maker saw, because the checker's job is to judge exactly that.
   */
  async listRequests(context: TenantContext, employeeId?: string): Promise<any[]> {
    return this.db.withTenant(context.tenantId, async (client) => {
      const params: unknown[] = [context.tenantId, OVERRIDE_REQUEST_ACTION];
      let sql = `SELECT r.id, r.requested_by, r.status, r.reason, r.payload, r.created_at, r.decided_at, r.approved_by,
                        requester.full_name AS requester_name, decider.full_name AS decider_name
                   FROM maker_checker_requests r
                   LEFT JOIN users requester
                     ON requester.tenant_id = r.tenant_id AND requester.id = r.requested_by
                   LEFT JOIN users decider
                     ON decider.tenant_id = r.tenant_id AND decider.id = r.approved_by
                  WHERE r.tenant_id = $1 AND r.action = $2`;
      if (employeeId) {
        params.push(employeeId);
        sql += ` AND r.payload->>'employeeId' = $${params.length}`;
      }
      sql += ` ORDER BY (r.status = 'PENDING') DESC, r.created_at DESC LIMIT 200`;
      const r = await client.query(sql, params);
      return r.rows.map((row) => this.presentRequest(row));
    });
  }

  /**
   * WHO MAY ASK FOR, APPROVE OR REVOKE AN OVERRIDE.
   *
   * Two roles, because the decision lets a payroll proceed that would
   * otherwise be refused (design §3.7): `hr.write` AND `payroll.run`.
   *
   * And never the employee themselves. The self principal's `selfEmployeeId`
   * must be null on this route: an employee who is missing their own Aadhaar
   * must not be able to say so. The refusal is audited, because a refusal
   * that nobody can see is not a control.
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
   * ASK FOR AN OVERRIDE - the maker's half.
   *
   * Nothing is opened here. The request is written to `maker_checker_requests`
   * with the reason and the snapshot of what is missing at THIS moment, and
   * the audit trail records that somebody asked. A second person has to
   * approve it before the payroll may proceed.
   *
   * The reason is checked FIRST, before anything is written: an override
   * without a reason is not an override, it is a shrug, and a shrug is not
   * something an auditor can check.
   */
  async request(
    context: TenantContext,
    employeeId: string,
    input: OverrideGrantInput,
    snapshot: OverrideSnapshot,
  ): Promise<any> {
    let reason: string;
    try {
      reason = this.reason(input.reason);
    } catch (error) {
      // The refusal is audited: a request that was refused for want of a
      // reason is a fact about the control, not a formatting problem.
      await this.auditRefusal(context, employeeId, 'onboarding.override.requested', 'NO_REASON');
      throw error;
    }
    const periodId = this.periodId(input.periodId);
    const expiresAt = this.expiresAt(input.expiresAt);

    return this.db.withTenant(context.tenantId, async (client) => {
      const employee = await client.query(
        `SELECT id FROM employees WHERE tenant_id = $1 AND id = $2`,
        [context.tenantId, employeeId],
      );
      if (employee.rows.length === 0) throw new NotFoundException('employee not found');

      const payload = {
        employeeId,
        gate: OVERRIDE_GATE,
        decision: OVERRIDE_DECISION,
        reason,
        periodId,
        expiresAt: expiresAt ? expiresAt.toISOString() : null,
        missing: snapshot.missing,
        requirements: snapshot.requirements,
        documents: snapshot.documents,
      };
      const inserted = await client.query(
        `INSERT INTO maker_checker_requests
           (tenant_id, action, payload, requested_by, status, reason)
         VALUES ($1, $2, $3::jsonb, $4, 'PENDING', $5)
         RETURNING id, requested_by, status, reason, payload, created_at, decided_at, approved_by`,
        [context.tenantId, OVERRIDE_REQUEST_ACTION, JSON.stringify(payload), context.userId, reason],
      );
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'onboarding.override.requested',
        entity: 'employee',
        entityId: employeeId,
        after: {
          requestId: inserted.rows[0].id,
          gate: OVERRIDE_GATE,
          decision: OVERRIDE_DECISION,
          reason,
          missing: snapshot.missing,
          periodId,
          expiresAt: expiresAt ? expiresAt.toISOString() : null,
        },
      });
      return this.presentRequest(inserted.rows[0]);
    });
  }

  /**
   * APPROVE AN OVERRIDE - the checker's half.
   *
   * This is the moment the decision is made, and it is made by a person who
   * did NOT ask for it. The service refuses the requester; the database
   * refuses them too.
   *
   * The override row and its audit row are written in the SAME transaction,
   * and the maker-checker request is marked APPROVED in that same
   * transaction: there is no state in which a request is approved and no
   * override exists, or in which an override exists and the request is still
   * pending.
   */
  async approve(
    context: TenantContext,
    employeeId: string,
    requestId: string,
    snapshot: OverrideSnapshot,
  ): Promise<any> {
    await this.assertAuthority(context, employeeId);

    // THE MAKER-CHECKER RULE IS CHECKED FIRST, IN ITS OWN TRANSACTION.
    //
    // The refusal has to SURVIVE the work that follows it: a row written
    // inside the transaction that throws would roll back with it, and a
    // refusal nobody can see is not a control. So the rule is checked here,
    // the refusal is written here, and the decision itself happens below.
    const peek = await this.readRequest(context.tenantId, requestId);
    if (!peek) throw new NotFoundException('override request not found');
    if (peek.status !== 'PENDING') {
      throw new BadRequestException(
        `this request is already ${String(peek.status).toLowerCase()}`,
      );
    }
    if (peek.requested_by === context.userId) {
      await this.auditRefusal(context, employeeId, 'onboarding.override.granted', 'MAKER_IS_CHECKER');
      throw new ForbiddenException(
        'maker-checker: the person who asked for this override cannot approve it themselves',
      );
    }
    if ((peek.payload ?? {}).employeeId !== employeeId) {
      throw new NotFoundException('override request not found');
    }

    return this.db.withTenant(context.tenantId, async (client) => {
      const request = await client.query(
        `SELECT id, requested_by, status, reason, payload, created_at
           FROM maker_checker_requests
          WHERE tenant_id = $1 AND id = $2 AND action = $3
          FOR UPDATE`,
        [context.tenantId, requestId, OVERRIDE_REQUEST_ACTION],
      );
      const row = request.rows[0];
      if (!row) throw new NotFoundException('override request not found');
      if (row.status !== 'PENDING') {
        throw new BadRequestException(`this request is already ${String(row.status).toLowerCase()}`);
      }
      // The same rule again, inside the transaction: two people acted in
      // between the check above and the decision below, and this row is the
      // one that counts.
      if (row.requested_by === context.userId) {
        throw new ForbiddenException(
          'maker-checker: the person who asked for this override cannot approve it themselves',
        );
      }
      const payload = (row.payload ?? {}) as Record<string, unknown>;
      if (payload.employeeId !== employeeId) {
        throw new NotFoundException('override request not found');
      }

      const employee = await client.query(
        `SELECT id FROM employees WHERE tenant_id = $1 AND id = $2`,
        [context.tenantId, employeeId],
      );
      if (employee.rows.length === 0) throw new NotFoundException('employee not found');

      const reason = typeof payload.reason === 'string' ? payload.reason : String(row.reason ?? '');
      const periodId = typeof payload.periodId === 'string' && payload.periodId.length > 0
        ? payload.periodId
        : null;
      const expiresAt =
        typeof payload.expiresAt === 'string' && payload.expiresAt.length > 0
          ? new Date(payload.expiresAt)
          : null;

      const missingSnapshot = {
        // What the MAKER saw, and therefore what the checker judged.
        missing: Array.isArray(payload.missing) ? payload.missing : [],
        requirements: Array.isArray(payload.requirements) ? payload.requirements : [],
        documents: Array.isArray(payload.documents) ? payload.documents : [],
        requestId: row.id,
        requestedBy: row.requested_by,
        requestedAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
        approvedBy: context.userId,
        approvedAt: new Date().toISOString(),
        // What was still missing when the decision was taken. It can differ
        // from the maker's list: a document may have arrived in between, and
        // an auditor is entitled to know that.
        missingAtApproval: snapshot.missing,
      };

      const auditId = await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'onboarding.override.granted',
        entity: 'employee',
        entityId: employeeId,
        after: {
          overrideId: undefined,
          requestId: row.id,
          gate: OVERRIDE_GATE,
          decision: OVERRIDE_DECISION,
          reason,
          missing: missingSnapshot.missing,
          requestedBy: row.requested_by,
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
          JSON.stringify(missingSnapshot),
          context.userId,
          auditId,
          periodId,
          expiresAt ? expiresAt.toISOString() : null,
        ],
      );

      await client.query(
        `UPDATE maker_checker_requests
            SET status = 'APPROVED', approved_by = $3, decided_at = now()
          WHERE tenant_id = $1 AND id = $2`,
        [context.tenantId, requestId, context.userId],
      );

      const names = await this.actorNames(client, context.tenantId, [context.userId, row.requested_by]);

      const granted = this.present({
        ...inserted.rows[0],
        actor_name: names.get(context.userId) ?? null,
        requester_name: names.get(row.requested_by) ?? null,
      });
      return { ...granted, requestedBy: missingSnapshot.requestedBy, requestId: row.id };
    });
  }

  /**
   * REJECT AN OVERRIDE REQUEST - the checker's other half.
   *
   * A rejection is a decision too, so it carries a reason, a name and an
   * audit row. The request row is never deleted: the evidence that somebody
   * asked, and that somebody said no, is the point.
   */
  async reject(
    context: TenantContext,
    employeeId: string,
    requestId: string,
    reasonInput: unknown,
  ): Promise<any> {
    await this.assertAuthority(context, employeeId);
    let reason: string;
    try {
      reason = this.reason(reasonInput);
    } catch (error) {
      await this.auditRefusal(context, employeeId, 'onboarding.override.rejected', 'NO_REASON');
      throw error;
    }
    // The maker-checker rule is checked before the transaction, so the
    // refusal survives the rollback of the work that follows it.
    const peek = await this.readRequest(context.tenantId, requestId);
    if (!peek) throw new NotFoundException('override request not found');
    if (peek.status !== 'PENDING') {
      throw new BadRequestException(
        `this request is already ${String(peek.status).toLowerCase()}`,
      );
    }
    if (peek.requested_by === context.userId) {
      await this.auditRefusal(context, employeeId, 'onboarding.override.rejected', 'MAKER_IS_CHECKER');
      throw new ForbiddenException(
        'maker-checker: the person who asked for this override cannot decide it themselves',
      );
    }
    if ((peek.payload ?? {}).employeeId !== employeeId) {
      throw new NotFoundException('override request not found');
    }
    return this.db.withTenant(context.tenantId, async (client) => {
      const request = await client.query(
        `SELECT id, requested_by, status, reason, payload, created_at
           FROM maker_checker_requests
          WHERE tenant_id = $1 AND id = $2 AND action = $3
          FOR UPDATE`,
        [context.tenantId, requestId, OVERRIDE_REQUEST_ACTION],
      );
      const row = request.rows[0];
      if (!row) throw new NotFoundException('override request not found');
      if (row.status !== 'PENDING') {
        throw new BadRequestException(`this request is already ${String(row.status).toLowerCase()}`);
      }
      if (row.requested_by === context.userId) {
        throw new ForbiddenException(
          'maker-checker: the person who asked for this override cannot decide it themselves',
        );
      }
      const payload = (row.payload ?? {}) as Record<string, unknown>;
      if (payload.employeeId !== employeeId) {
        throw new NotFoundException('override request not found');
      }
      await client.query(
        `UPDATE maker_checker_requests
            SET status = 'REJECTED', approved_by = $3, decided_at = now()
          WHERE tenant_id = $1 AND id = $2`,
        [context.tenantId, requestId, context.userId],
      );
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'onboarding.override.rejected',
        entity: 'employee',
        entityId: employeeId,
        after: { requestId, reason, requestedBy: row.requested_by },
      });
      const updated = await client.query(
        `SELECT id, requested_by, status, reason, payload, created_at, decided_at, approved_by
           FROM maker_checker_requests
          WHERE tenant_id = $1 AND id = $2`,
        [context.tenantId, requestId],
      );
      return this.presentRequest(updated.rows[0]);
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

  // ── the small rules, in one place ────────────────────────────────────────

  /**
   * ONE REQUEST, READ ON ITS OWN.
   *
   * The maker-checker rule is checked BEFORE the decision transaction opens,
   * because a refusal written inside the transaction that throws would roll
   * back with it - and a refusal nobody can see is not a control.
   */
  private async readRequest(
    tenantId: string,
    requestId: string,
  ): Promise<{ id: string; requested_by: string; status: string; payload: any } | null> {
    return this.db.withTenant(tenantId, async (client) => {
      const r = await client.query(
        `SELECT id, requested_by, status, payload
           FROM maker_checker_requests
          WHERE tenant_id = $1 AND id = $2 AND action = $3`,
        [tenantId, requestId, OVERRIDE_REQUEST_ACTION],
      );
      return r.rows[0] ?? null;
    });
  }

  /**
   * The NAME of one user of this tenant, or null.
   *
   * A human surface never prints an id: the audit trail already resolves
   * actor names, and an override that says "granted by 3f2a…" has told the
   * reader nothing they can act on.
   */
  async nameFor(context: TenantContext, userId: string | null | undefined): Promise<string | null> {
    if (!userId) return null;
    return this.db.withTenant(context.tenantId, async (client) => {
      const names = await this.actorNames(client, context.tenantId, [userId]);
      return names.get(userId) ?? null;
    });
  }

  /**
   * The names of the people behind an id.
   *
   * A human surface never prints an id: the audit trail already resolves
   * actor names, and an override that says "granted by 3f2a…" has told the
   * reader nothing they can act on.
   */
  private async actorNames(
    client: pg.PoolClient,
    tenantId: string,
    ids: unknown[],
  ): Promise<Map<string, string>> {
    const wanted = ids.filter((id): id is string => typeof id === 'string' && id.length > 0);
    if (wanted.length === 0) return new Map();
    const r = await client.query<{ id: string; full_name: string | null }>(
      `SELECT id, full_name FROM users WHERE tenant_id = $1 AND id = ANY($2::uuid[])`,
      [tenantId, wanted],
    );
    const names = new Map<string, string>();
    for (const row of r.rows) {
      if (row.full_name) names.set(row.id, row.full_name);
    }
    return names;
  }

  /** The reason, trimmed and checked. */
  private reason(value: unknown): string {
    const reason = typeof value === 'string' ? value.trim() : '';
    if (reason.length < MINIMUM_REASON_LENGTH) {
      throw new BadRequestException(
        `a reason is required, and it must be at least ${MINIMUM_REASON_LENGTH} characters: ` +
          '"who allowed the processing and why" is the whole point of the record',
      );
    }
    return reason;
  }

  /** The period this override is scoped to, when it names one. */
  private periodId(value: unknown): string | null {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
      throw new BadRequestException('periodId must be a uuid');
    }
    return value;
  }

  /** When the override runs out, when it says so. */
  private expiresAt(value: unknown): Date | null {
    if (typeof value !== 'string' || value.length === 0) return null;
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
      throw new BadRequestException('expiresAt must be an ISO-8601 timestamp');
    }
    return date;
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
    const snapshot = (row.missing_snapshot ?? {}) as Record<string, unknown>;
    return {
      id: row.id,
      employeeId: row.employee_id,
      gate: row.gate,
      decision: row.decision,
      reason: row.reason,
      missingSnapshot: row.missing_snapshot,
      // The person who asked for it, when the snapshot carries them: the
      // override was TWO people, and the record says so.
      requestedBy: snapshot.requestedBy ?? null,
      requestedByName: row.requester_name ?? null,
      requestId: snapshot.requestId ?? null,
      actorId: row.actor_id,
      // The NAMES, so a human surface never has to print an id.
      actorName: row.actor_name ?? null,
      auditId: row.audit_id === null ? null : String(row.audit_id),
      periodId: row.period_id ?? null,
      expiresAt: row.expires_at ?? null,
      revokedAt: row.revoked_at ?? null,
      revokedBy: row.revoked_by ?? null,
      revocationReason: row.revocation_reason ?? null,
      createdAt: row.created_at ?? null,
    };
  }

  /** What an override REQUEST looks like on the way out. */
  private presentRequest(row: any): any {
    if (!row) return row;
    const payload = (row.payload ?? {}) as Record<string, unknown>;
    return {
      id: row.id,
      employeeId: payload.employeeId ?? null,
      gate: payload.gate ?? null,
      decision: payload.decision ?? null,
      reason: row.reason ?? null,
      status: row.status,
      requestedBy: row.requested_by,
      requestedByName: row.requester_name ?? null,
      decidedBy: row.approved_by ?? null,
      decidedByName: row.decider_name ?? null,
      createdAt: row.created_at ?? null,
      decidedAt: row.decided_at ?? null,
      missing: Array.isArray(payload.missing) ? payload.missing : [],
      requirements: Array.isArray(payload.requirements) ? payload.requirements : [],
      documents: Array.isArray(payload.documents) ? payload.documents : [],
      periodId: payload.periodId ?? null,
      expiresAt: payload.expiresAt ?? null,
    };
  }
}
