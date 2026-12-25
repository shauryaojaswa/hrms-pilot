/**
 * THE EMPLOYEE INVITE (design §3.1, "Account provisioning").
 *
 * WHAT THIS SERVICE DOES
 *
 * It mints the one-time credential that lets an employee make their own
 * account, and it is the ONLY thing in the product that can bind an account
 * to an employee without an administrator naming the account.
 *
 * THE RULES, AND WHERE EACH ONE LIVES
 *
 *   one employee, one tenant   the composite foreign key on the row
 *   single use                 the conditional UPDATE that consumes it
 *   expires                    the expiry, checked before anything is written
 *   hashed at rest             `invite-code.ts`
 *   rate limited               the join endpoint, in `join.controller.ts`
 *   audited                    every issue, every redemption, every refusal
 *
 * THE REDEEMER NEVER CHOOSES THE EMPLOYEE
 *
 * The redemption takes a code and an identity, and the employee comes from
 * the INVITE. There is no employee id in the request, so there is nothing to
 * compare and nothing to forget: an employee cannot ask to be bound to a
 * colleague, and cannot ask to be bound to a record of another tenant.
 *
 * THE TENANT COMES FROM THE INVITE
 *
 * A self-signed-up Cognito user has no tenant claim - that is the whole
 * reason the invite exists. So the tenant is read from the invite, through
 * the one sanctioned narrow function (`app_invite_tenant`), and everything
 * else happens inside that tenant's own context, where row-level security
 * decides what is visible.
 *
 * WHAT IT DOES NOT DO
 *
 * It does not create a Cognito account. The account is Cognito's: the
 * employee signs up (or signs in) in the hosted UI, and this service binds
 * the identity that comes back. Enabling self sign-up in a user pool is an
 * OPERATOR DECISION and is written down in the runbook, not done by code.
 */
import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import type pg from 'pg';
import { writeAuditLog } from '../audit/audit-log.js';
import { log } from '../common/logging.js';
import { DatabaseService } from '../db/database.service.js';
import { NotificationConfigurationError } from '../notifications/notification-errors.js';
import {
  NOTIFICATION_TRANSPORT,
  buildNotificationTransport,
  type NotificationTransport,
} from '../notifications/notification-transport.js';
import { requireRoles } from '../tenancy/tenant.guard.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import {
  formatInviteCode,
  generateInviteCode,
  hashInviteCode,
  inviteCodeFingerprint,
  normalizeInviteCode,
} from './invite-code.js';

/**
 * The message a caller gets for an invite that is not usable.
 *
 * ONE message for unknown, expired, already used and revoked. The precise
 * reason is in the audit trail and in the log; the caller is told the truth
 * it needs - "this code will not work" - and is not handed an oracle that
 * says which of the four it was.
 */
export const INVALID_INVITE_MESSAGE =
  'This invite code is not valid. It may have expired, already been used, or been typed wrong. Ask your employer for a new one.';

/** How long an invite lives when the administrator does not say. */
export const DEFAULT_INVITE_HOURS = 24 * 7;

/** The longest an invite may live. An invite that never expires is a key. */
export const MAX_INVITE_HOURS = 24 * 30;

/** The invite states. A closed vocabulary, so a new state cannot be invented. */
export type InviteStatus = 'PENDING' | 'REDEEMED' | 'REVOKED';

/** An invite, as the administrator sees it. The code is never in here. */
export interface InviteView {
  id: string;
  employeeId: string;
  status: InviteStatus;
  issuedBy: string;
  issuedAt: string;
  expiresAt: string;
  redeemedAt: string | null;
  redeemedBy: string | null;
  revokedAt: string | null;
}

/** The issue result: the invite, and the code ONCE. */
export interface IssuedInvite {
  invite: InviteView;
  /** The clear code. It exists here and nowhere else, ever again. */
  code: string;
  /** Present ONLY when the caller asked for email delivery (`sendEmail: true`). */
  emailDelivery?: {
    status: 'SENT' | 'FAILED';
    providerMessageId?: string;
    message?: string;
  };
}

/** What a redemption produces. */
export interface Redemption {
  tenantId: string;
  userId: string;
  employeeId: string;
  roles: string[];
}

/** Why a redemption was refused. Recorded in the audit trail. */
export type RedemptionRefusal =
  | 'UNKNOWN_CODE'
  | 'ALREADY_USED'
  | 'EXPIRED'
  | 'REVOKED'
  | 'NO_EMAIL_ON_FILE'
  | 'EMAIL_MISMATCH'
  | 'ALREADY_BOUND_ELSEWHERE'
  | 'ALREADY_A_TENANT_MEMBER'
  | 'EMPLOYEE_NOT_FOUND';

interface Refusal {
  ok: false;
  reason: RedemptionRefusal;
}

interface Success {
  ok: true;
  redemption: Redemption;
}

/** The employee's account, as the administrator sees it. */
export interface EmployeeAccountView {
  employeeId: string;
  boundUserId: string | null;
  boundEmail: string | null;
  boundAt: string | null;
  /** The invites, newest first. */
  invites: InviteView[];
  /** How many invites are still redeemable. */
  outstanding: number;
}

@Injectable()
export class InvitesService {
  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Optional() @Inject(NOTIFICATION_TRANSPORT) private readonly mailer?: NotificationTransport,
  ) {}

  // ── the administrator's side ────────────────────────────────────────────

  /**
   * Mint an invite for one employee.
   *
   * The code is returned ONCE. It is never written to a column, a log, an
   * audit row or an error message, and there is no way to ask the product
   * for it again - which is the point: an administrator who has not delivered
   * it mints a new one.
   */
  async issue(
    context: TenantContext,
    employeeId: string,
    input: { expiresInHours?: unknown; sendEmail?: unknown } = {},
  ): Promise<IssuedInvite> {
    this.assertTenantAdministrator(context);

    if (input.sendEmail !== undefined && typeof input.sendEmail !== 'boolean') {
      throw new BadRequestException('sendEmail must be a boolean');
    }

    const hours = this.expiryHours(input.expiresInHours);
    const code = generateInviteCode();
    const normalized = normalizeInviteCode(code)!;
    const codeHash = hashInviteCode(normalized);
    const expiresAt = new Date(Date.now() + hours * 60 * 60 * 1000).toISOString();

    const issued = await this.db.withTenant(context.tenantId, async (client) => {
      const employee = await client.query<{ id: string; email: string | null }>(
        `SELECT id, email FROM employees WHERE tenant_id = $1 AND id = $2`,
        [context.tenantId, employeeId],
      );
      if (employee.rows.length === 0) throw new NotFoundException('employee not found');
      const employeeRow = employee.rows[0]!;
      if (!employeeRow.email || employeeRow.email.trim().length === 0) {
        throw new BadRequestException(
          'This employee has no email address on file. An invite is redeemed by an account, ' +
            'and the account has to be reachable at an address the employer controls.',
        );
      }
      const employeeEmail = employeeRow.email.trim();

      const inserted = await client.query(
        `INSERT INTO employee_invites
           (tenant_id, employee_id, code_hash, status, issued_by, expires_at)
         VALUES ($1, $2, $3, 'PENDING', $4, $5)
         RETURNING id, employee_id, status, issued_by, expires_at, redeemed_at, redeemed_by,
                   revoked_at, created_at`,
        [context.tenantId, employeeId, codeHash, context.userId, expiresAt],
      );
      const invite = this.present(inserted.rows[0]!);

      // The audit row names the employee, the issuer and the expiry. It does
      // NOT name the code: the audit trail is a place a credential must never
      // reach, and it cannot be withdrawn when the person leaves.
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'employee_invite.issued',
        entity: 'employee_invite',
        entityId: invite.id,
        after: { employeeId, issuedBy: context.userId, expiresAt },
      });

      return { invite, code: formatInviteCode(normalized), employeeEmail };
    });

    const { invite, code: issuedCode, employeeEmail } = issued;
    if (input.sendEmail !== true) {
      // Default behaviour is byte-for-byte what it always was: the invite and
      // the code, with no emailDelivery key at all.
      return { invite, code: issuedCode };
    }

    // The transaction is COMMITTED before any network I/O happens: an SMTP
    // timeout must never hold a database transaction (or row locks) open.
    const transport = this.mailer ?? buildNotificationTransport();
    const webBase = String(process.env.WEB_APP_URL ?? '').trim().replace(/\/+$/, '');
    const subject = 'Your employee sign-in invite';
    const bodyLines = [
      'Hello,',
      '',
      'An invitation has been issued for you to sign in to your employer\'s hrlance portal.',
      '',
      `Your invite code is: ${issuedCode}`,
      '',
      'How to sign in:',
      `1. Open the hrlance sign-in page${webBase !== '' ? ` (${webBase}/login)` : ''}.`,
      '2. Choose "Have an invite code?" and enter the invite code above.',
      '3. Sign up with your work email address (the email address this invitation was sent to).',
      '',
      `This invite expires on ${invite.expiresAt}.`,
      'This code can be used once. Do not share it with anyone else.',
    ];

    let emailDelivery: NonNullable<IssuedInvite['emailDelivery']>;
    try {
      const sent = await transport.send({
        id: invite.id,
        channel: 'EMAIL',
        recipient: employeeEmail,
        subject,
        body: bodyLines.join('\n'),
        template: 'employee_invite',
      });
      emailDelivery = {
        status: 'SENT',
        ...(sent && typeof sent.providerMessageId === 'string' && sent.providerMessageId.length > 0
          ? { providerMessageId: sent.providerMessageId }
          : {}),
      };
    } catch (error) {
      const fallback =
        'Email delivery failed; download the invite code and share it directly.';
      const reason =
        error instanceof NotificationConfigurationError
          ? // Even a configuration reason is guarded: a credential never leaves
            // this method inside an error string.
            error.message.includes(issuedCode)
            ? fallback
            : error.message
          : fallback;
      emailDelivery = { status: 'FAILED', message: reason };
    }

    // Best-effort audit of the delivery attempt, in its own tiny transaction.
    // Only the outcome status is recorded - never the code, body or error text.
    try {
      await this.db.withTenant(context.tenantId, async (client) => {
        await writeAuditLog(client, {
          tenantId: context.tenantId,
          actorId: context.userId,
          action: 'employee_invite.email_delivery',
          entity: 'employee_invite',
          entityId: invite.id,
          after: { status: emailDelivery.status },
        });
      });
    } catch (auditError) {
      log('warn', 'employee invite email delivery audit could not be written', {
        tenantId: context.tenantId,
        inviteId: invite.id,
        status: emailDelivery.status,
        errorName: auditError instanceof Error ? auditError.name : 'unknown',
      });
    }

    return { invite, code: issuedCode, emailDelivery };
  }

  /** Every invite of one employee, newest first. */
  async list(context: TenantContext, employeeId: string): Promise<InviteView[]> {
    requireRoles(context, 'hr.view');
    return this.db.withTenant(context.tenantId, async (client) => {
      const r = await client.query(
        `SELECT id, employee_id, status, issued_by, expires_at, redeemed_at, redeemed_by,
                revoked_at, created_at
           FROM employee_invites
          WHERE tenant_id = $1 AND employee_id = $2
          ORDER BY created_at DESC`,
        [context.tenantId, employeeId],
      );
      return r.rows.map((row) => this.present(row));
    });
  }

  /**
   * The employee's account, as the administrator sees it: is it bound, to
   * whom, and what invites are outstanding.
   *
   * This is what makes "verified on the admin side" visible: the account, the
   * documents, the identity state and the override, all in one place.
   */
  async account(context: TenantContext, employeeId: string): Promise<EmployeeAccountView> {
    requireRoles(context, 'hr.view');
    return this.db.withTenant(context.tenantId, async (client) => {
      const membership = await client.query<{
        user_id: string;
        email: string | null;
        created_at: Date;
      }>(
        `SELECT m.user_id, u.email, m.created_at
           FROM memberships m
           JOIN users u ON u.tenant_id = m.tenant_id AND u.id = m.user_id
          WHERE m.tenant_id = $1 AND m.employee_id = $2
          ORDER BY m.created_at
          LIMIT 1`,
        [context.tenantId, employeeId],
      );
      const invites = await client.query(
        `SELECT id, employee_id, status, issued_by, expires_at, redeemed_at, redeemed_by,
                revoked_at, created_at
           FROM employee_invites
          WHERE tenant_id = $1 AND employee_id = $2
          ORDER BY created_at DESC`,
        [context.tenantId, employeeId],
      );
      const views = invites.rows.map((row) => this.present(row));
      const now = Date.now();
      return {
        employeeId,
        boundUserId: membership.rows[0]?.user_id ?? null,
        boundEmail: membership.rows[0]?.email ?? null,
        boundAt: membership.rows[0]?.created_at ? new Date(membership.rows[0].created_at).toISOString() : null,
        invites: views,
        outstanding: views.filter(
          (v) => v.status === 'PENDING' && new Date(v.expiresAt).getTime() > now,
        ).length,
      };
    });
  }

  /**
   * Revoke an outstanding invite.
   *
   * A revocation is a decision, so it carries a reason and a name, and the
   * row keeps the evidence: an invite that was revoked cannot be un-revoked
   * (the database refuses it).
   */
  async revoke(
    context: TenantContext,
    employeeId: string,
    inviteId: string,
    reason: string,
  ): Promise<InviteView> {
    this.assertTenantAdministrator(context);
    const text = String(reason ?? '').trim();
    if (text.length < 10) {
      throw new BadRequestException(
        'a revocation needs a reason, and it must be at least 10 characters: ' +
          '"why was this access withdrawn" is the whole point of the record',
      );
    }
    return this.db.withTenant(context.tenantId, async (client) => {
      const revoked = await client.query(
        `UPDATE employee_invites
            SET status = 'REVOKED', revoked_at = now(), revoked_by = $4, revocation_reason = $5
          WHERE tenant_id = $1 AND id = $2 AND employee_id = $3 AND status = 'PENDING'
          RETURNING id, employee_id, status, issued_by, expires_at, redeemed_at, redeemed_by,
                    revoked_at, created_at`,
        [context.tenantId, inviteId, employeeId, context.userId, text],
      );
      if (revoked.rows.length === 0) {
        throw new NotFoundException('invite not found, or it was already used or revoked');
      }
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'employee_invite.revoked',
        entity: 'employee_invite',
        entityId: inviteId,
        after: { employeeId, reason: text, revokedAt: new Date().toISOString() },
      });
      return this.present(revoked.rows[0]);
    });
  }

  // ── the employee's side ─────────────────────────────────────────────────

  /**
   * The tenant that owns an invite, given the hash of a code.
   *
   * This is the credential exchange, and it is deliberately narrow: it
   * answers "which tenant" and nothing else. It goes through the one
   * sanctioned function (`app_invite_tenant`), because the caller does not
   * know the tenant yet - that is the question - and the function is
   * SECURITY DEFINER so it can see across the boundary it is answering.
   */
  async tenantForCode(code: string): Promise<string | null> {
    const normalized = normalizeInviteCode(code);
    if (!normalized) return null;
    return this.tenantForCodeHash(hashInviteCode(normalized));
  }

  /**
   * The same, for a hash that is already computed.
   *
   * WHY THE IDENTITY CONTEXT (AND NO TENANT CONTEXT)
   *
   * This is the credential exchange, and it has the same shape as the one the
   * session store does with `app_session_tenant`: the caller does not know
   * the tenant yet - that IS the question - so the tenant is asked for
   * through a narrow SECURITY DEFINER function, and the transaction carries
   * no tenant context at all. Row-level security therefore hides everything
   * else: the one row this reads is the one the function names, and the
   * function answers with a tenant id and nothing else.
   *
   * (The tenancy lint reports this call as an advisory: `withIdentity()`
   * outside the session store is unusual. It is correct here, and the
   * function it calls is the reason - see `app_invite_tenant` in 0064.)
   */
  async tenantForCodeHash(codeHash: string): Promise<string | null> {
    const { rows } = await this.db.withIdentity({}, (client) =>
      client.query<{ tenant_id: string | null }>(
        `SELECT app_invite_tenant($1) AS tenant_id`,
        [codeHash],
      ),
    );
    return rows[0]?.tenant_id ?? null;
  }

  /**
   * Is the invite still redeemable?
   *
   * Checked BEFORE the employee is sent to the identity provider, so an
   * expired or used code is refused while the person is still on the page,
   * and not after a round trip to Cognito.
   */
  async checkRedeemable(tenantId: string, codeHash: string): Promise<{ ok: boolean; reason?: RedemptionRefusal }> {
    return this.db.withTenant(tenantId, async (client) => {
      const r = await client.query<{ status: string; expires_at: Date }>(
        `SELECT status, expires_at FROM employee_invites WHERE tenant_id = $1 AND code_hash = $2`,
        [tenantId, codeHash],
      );
      if (r.rows.length === 0) return { ok: false, reason: 'UNKNOWN_CODE' as const };
      const row = r.rows[0]!;
      if (row.status === 'REDEEMED') return { ok: false, reason: 'ALREADY_USED' as const };
      if (row.status === 'REVOKED') return { ok: false, reason: 'REVOKED' as const };
      if (new Date(row.expires_at).getTime() <= Date.now()) {
        return { ok: false, reason: 'EXPIRED' as const };
      }
      return { ok: true };
    });
  }

  /**
   * Redeem an invite: bind an identity to the employee the invite names.
   *
   * The identity comes from the identity provider and is NOT chosen by the
   * caller beyond "this is my account". The employee comes from the invite.
   *
   * Every refusal is audited in the tenant's own chain; every refusal is
   * also logged with a FINGERPRINT of the code, never the code itself.
   */
  async redeem(input: { codeHash: string; userId: string; email: string | null }): Promise<Redemption> {
    const tenantId = await this.tenantForCodeHash(input.codeHash);
    if (!tenantId) {
      this.logRefusal('UNKNOWN_CODE', input.codeHash);
      throw new BadRequestException(INVALID_INVITE_MESSAGE);
    }

    const outcome = await this.db.withTenant(tenantId, async (client): Promise<Success | Refusal> => {
      const invite = await client.query<{
        id: string;
        employee_id: string;
        status: string;
        expires_at: Date;
      }>(
        `SELECT id, employee_id, status, expires_at
           FROM employee_invites
          WHERE tenant_id = $1 AND code_hash = $2`,
        [tenantId, input.codeHash],
      );
      if (invite.rows.length === 0) return { ok: false, reason: 'UNKNOWN_CODE' };
      const row = invite.rows[0]!;
      if (row.status === 'REDEEMED') return { ok: false, reason: 'ALREADY_USED' };
      if (row.status === 'REVOKED') return { ok: false, reason: 'REVOKED' };
      if (new Date(row.expires_at).getTime() <= Date.now()) return { ok: false, reason: 'EXPIRED' };

      const employee = await client.query<{ id: string; full_name: string; email: string | null }>(
        `SELECT id, full_name, email FROM employees WHERE tenant_id = $1 AND id = $2`,
        [tenantId, row.employee_id],
      );
      if (employee.rows.length === 0) return { ok: false, reason: 'EMPLOYEE_NOT_FOUND' };
      const employeeRow = employee.rows[0]!;
      const employeeEmail = normalizeEmail(employeeRow.email);
      if (!employeeEmail) return { ok: false, reason: 'NO_EMAIL_ON_FILE' };

      // The account has to BE the account the invite was addressed to.
      // Without this, a code that leaked to the wrong person would create a
      // perfectly valid account for the wrong email address.
      if (!input.email || normalizeEmail(input.email) !== employeeEmail) {
        return { ok: false, reason: 'EMAIL_MISMATCH' };
      }

      // The redeemer must not already be somebody else's employee - in this
      // tenant or in any other. The narrow function answers with employee ids
      // and nothing else.
      const bound = await client.query<{ employee_id: string | null }>(
        `SELECT app_user_employees($1) AS employee_id`,
        [input.userId],
      );
      const boundElsewhere = bound.rows
        .map((b) => b.employee_id)
        .filter((id): id is string => Boolean(id) && id !== row.employee_id);
      if (boundElsewhere.length > 0) return { ok: false, reason: 'ALREADY_BOUND_ELSEWHERE' };

      // A membership that exists but names no employee is a TENANT USER -
      // an administrator, say. Binding it to an employee would quietly
      // change what that account is, so it is refused.
      const membership = await client.query<{ employee_id: string | null }>(
        `SELECT employee_id FROM memberships WHERE tenant_id = $1 AND user_id = $2`,
        [tenantId, input.userId],
      );
      if (membership.rows.length > 0) {
        const boundEmployee = membership.rows[0]!.employee_id;
        if (!boundEmployee) return { ok: false, reason: 'ALREADY_A_TENANT_MEMBER' };
        if (boundEmployee !== row.employee_id) return { ok: false, reason: 'ALREADY_BOUND_ELSEWHERE' };
      }

      // The account row. The employee is the same person, so the employer's
      // own name for them is the name on the account.
      try {
        await client.query(
          `INSERT INTO users (id, tenant_id, email, full_name, status)
           VALUES ($1, $2, $3, $4, 'ACTIVE')
           ON CONFLICT (tenant_id, id) DO UPDATE
             SET email = EXCLUDED.email, full_name = EXCLUDED.full_name, status = 'ACTIVE'`,
          [input.userId, tenantId, employeeRow.email, employeeRow.full_name],
        );
      } catch (error) {
        if ((error as { code?: string })?.code === '23505') {
          // Another account in this tenant already holds that email address.
          return { ok: false, reason: 'ALREADY_A_TENANT_MEMBER' };
        }
        throw error;
      }

      // THE BINDING. The employee comes from the invite; the roles are empty
      // because an employee is not an administrator.
      await client.query(
        `INSERT INTO memberships (tenant_id, user_id, employee_id, roles)
         VALUES ($1, $2, $3, '{}')
         ON CONFLICT (tenant_id, user_id) DO NOTHING`,
        [tenantId, input.userId, row.employee_id],
      );

      // The invite is consumed: single use, decided by the database. Two
      // redemptions racing for the same code cannot both win.
      const consumed = await client.query(
        `UPDATE employee_invites
            SET status = 'REDEEMED', redeemed_at = now(), redeemed_by = $3
          WHERE tenant_id = $1 AND id = $2 AND status = 'PENDING' AND redeemed_at IS NULL
          RETURNING id`,
        [tenantId, row.id, input.userId],
      );
      if (consumed.rows.length === 0) return { ok: false, reason: 'ALREADY_USED' };

      await writeAuditLog(client, {
        tenantId,
        actorId: input.userId,
        action: 'employee_invite.redeemed',
        entity: 'employee_invite',
        entityId: row.id,
        after: { employeeId: row.employee_id, redeemedBy: input.userId },
      });

      return {
        ok: true,
        redemption: {
          tenantId,
          userId: input.userId,
          employeeId: row.employee_id,
          roles: [],
        },
      };
    });

    if (!outcome.ok) {
      await this.auditRefusal(tenantId, input.userId, outcome.reason);
      this.logRefusal(outcome.reason, input.codeHash);
      if (outcome.reason === 'EMAIL_MISMATCH') {
        throw new ForbiddenException(
          'This invite was issued for a different email address. Sign in with the address your employer used.',
        );
      }
      if (outcome.reason === 'ALREADY_BOUND_ELSEWHERE') {
        throw new ForbiddenException(
          'This account is already linked to another employee. Ask your employer to unlink it first.',
        );
      }
      if (outcome.reason === 'ALREADY_A_TENANT_MEMBER') {
        throw new ForbiddenException(
          'This account is already a member of this employer. Ask your administrator to link it to you.',
        );
      }
      throw new BadRequestException(INVALID_INVITE_MESSAGE);
    }
    return outcome.redemption;
  }

  // ── the switch ──────────────────────────────────────────────────────────

  /**
   * A redemption ATTEMPT, recorded.
   *
   * Every attempt against a KNOWN invite is written into that tenant's
   * audit chain - accepted or refused. An attempt with a code that names no
   * invite cannot be attributed to a tenant, and a tenant's chain is the
   * only place this product keeps a record, so that attempt goes to the
   * application log with a FINGERPRINT and nowhere else.
   */
  async auditAttempt(tenantId: string, outcome: string, actorId: string | null = null): Promise<void> {
    try {
      await this.db.withTenant(tenantId, async (client) => {
        await writeAuditLog(client, {
          tenantId,
          actorId,
          action: 'employee_invite.redeem.attempted',
          entity: 'employee_invite',
          entityId: null,
          after: { outcome },
        });
      });
    } catch {
      // Best effort, exactly like every other refusal audit in this system:
      // an audit that could not be written must not turn into a 500.
    }
  }

  /**
   * Is self sign-up enabled for this tenant?
   *
   * The tenant's own switch, read from its feature flags. It is the PRODUCT's
   * switch: whether the IDENTITY PROVIDER lets a person create an account is
   * an operator's decision about their own user pool, and the product cannot
   * see it (and must not go and look - see the runbook).
   */
  async selfSignUpEnabled(tenantId: string): Promise<boolean> {
    return this.db.withTenant(tenantId, async (client) => {
      const r = await client.query<{ feature_flags: Record<string, unknown> | null }>(
        `SELECT feature_flags FROM tenants WHERE id = $1`,
        [tenantId],
      );
      const value = r.rows[0]?.feature_flags?.['employee_self_signup'];
      if (value === undefined || value === null) return true;
      const text = String(value).toLowerCase();
      return !(text === 'off' || text === 'false' || text === 'disabled' || text === 'no');
    });
  }

  // ── helpers ─────────────────────────────────────────────────────────────

  /**
   * WHO MAY MINT AN ACCOUNT CREDENTIAL.
   *
   * The same rule the tenant administration uses (admin.service.ts): the
   * role `hr.write` AND an unrestricted scope - no employee binding and no
   * entity binding. An employee-bound or entity-bound account may not mint
   * credentials, because an account credential is a grant of access to a
   * person's own record, and that is a tenant-wide decision.
   */
  private assertTenantAdministrator(context: TenantContext): void {
    if (!context.roles.includes('hr.write')) {
      throw new ForbiddenException('Missing role(s): hr.write');
    }
    if (context.employeeId || (Array.isArray(context.entityIds) && context.entityIds.length > 0)) {
      throw new ForbiddenException(
        'Issuing an account invite requires an unrestricted scope: an employee-bound or entity-bound ' +
          'account may not mint credentials.',
      );
    }
  }

  /** The expiry, bounded. */
  private expiryHours(requested: unknown): number {
    if (requested === undefined || requested === null) return DEFAULT_INVITE_HOURS;
    const hours = Number(requested);
    if (!Number.isInteger(hours) || hours <= 0) {
      throw new BadRequestException('expiresInHours must be a whole number of hours');
    }
    return Math.min(hours, MAX_INVITE_HOURS);
  }

  /**
   * A refusal, recorded.
   *
   * The audit row is written in the tenant's own chain, in its own
   * transaction: the transaction that refuses throws, and a row written
   * inside it would roll back with it.
   */
  private async auditRefusal(tenantId: string, userId: string, reason: RedemptionRefusal): Promise<void> {
    try {
      await this.db.withTenant(tenantId, async (client) => {
        await writeAuditLog(client, {
          tenantId,
          actorId: userId,
          action: 'ACCESS_DENIED:employee_invite.redeemed',
          entity: 'employee_invite',
          entityId: null,
          after: { reason },
        });
      });
    } catch {
      // Best effort, exactly like every other refusal audit in this system: a
      // refusal must not turn into a 500 because the audit could not be
      // written.
    }
  }

  /**
   * A refusal, logged.
   *
   * The code is never logged - not even hashed, because the hash is what the
   * narrow tenant lookup takes. A fingerprint says "the same code was tried
   * again" and is not enough to try it.
   */
  private logRefusal(reason: RedemptionRefusal, codeHash: string): void {
    log('warn', 'employee invite redemption refused', {
      reason,
      fingerprint: inviteCodeFingerprint(codeHash),
    });
  }

  /** What an invite row looks like on the way out. The code is not in it. */
  private present(row: any): InviteView {
    return {
      id: row.id,
      employeeId: row.employee_id,
      status: row.status,
      issuedBy: row.issued_by,
      issuedAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
      expiresAt: row.expires_at instanceof Date ? row.expires_at.toISOString() : String(row.expires_at),
      redeemedAt: row.redeemed_at ? new Date(row.redeemed_at).toISOString() : null,
      redeemedBy: row.redeemed_by ?? null,
      revokedAt: row.revoked_at ? new Date(row.revoked_at).toISOString() : null,
    };
  }
}

/** The comparison form of an email address. */
function normalizeEmail(value: string | null | undefined): string | null {
  const text = String(value ?? '').trim().toLowerCase();
  return text.length === 0 ? null : text;
}

/** The type of the transaction helper, for the tests. */
export type InviteTransaction = (client: pg.PoolClient) => Promise<unknown>;
