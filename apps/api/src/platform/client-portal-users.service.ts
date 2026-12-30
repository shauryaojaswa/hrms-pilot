/**
 * Company-scoped client portal logins, managed by a master platform operator.
 *
 * Each client login is an ordinary non-operator Cognito user whose token pins
 * the identity to ONE company:
 *   - `custom:tenant_id` = the company's tenant uuid (contextFromClaims reads
 *     tenantId ONLY from this verified claim);
 *   - `custom:roles`     = comma-separated client-safe roles from a strict
 *     whitelist (never `payroll.bank`, never an operator/admin wildcard);
 *   - `users.operator_id` is NULL and `memberships.employee_id` is NULL, so it
 *     is neither a master operator nor an employee self-service principal.
 *
 * A client therefore signs in at https://hrlance.in/login and lands inside
 * ONLY their company: `switch-tenant` refuses non-operators with 403 and every
 * `/v1/platform/*` route refuses them with 403 (`requireOperator`).
 *
 * Safety rules kept here:
 *   - every call proves the master operator owns `tenantId` through
 *     `AdminService.getOperatorTenantForClose` BEFORE touching Cognito or data;
 *   - all tenant DB reads/writes run inside `this.db.withTenant` (RLS-scoped);
 *     cross-session revocation lives in `AdminService` (the sanctioned owner
 *     path for `app_sessions`, whose RLS only lets a session update itself);
 *   - passwords and emails NEVER appear in audit payloads (DPDP data
 *     minimisation, see `admin.service.ts`) and passwords are never logged;
 *   - a failure after `AdminCreateUser` best-effort deletes the Cognito user so
 *     a half-provisioned login can never be left behind.
 */
import {
  BadRequestException,
  ConflictException,
  HttpException,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { DatabaseService } from '../db/database.service.js';
import { AdminService } from '../admin/admin.service.js';
import { writeAuditLog } from '../audit/audit-log.js';
import {
  createCognitoAdminClient,
  CognitoAdminError,
  type CognitoInvoke,
} from '../auth/cognito-admin-client.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const PASSWORD_POLICY_MESSAGE =
  'Password must be at least 12 characters with uppercase, lowercase, number and symbol';

/** Roles a client login may EVER hold — excludes `payroll.bank` and `payroll.rules.publish`. */
export const CLIENT_PORTAL_ALLOWED_ROLES: readonly string[] = [
  'hr.view',
  'hr.write',
  'payroll.view',
  'payroll.run',
  'payroll.approve',
  'payroll.export',
];

export const CLIENT_PORTAL_ROLE_PRESETS = {
  HR_EDITOR: ['hr.view', 'hr.write'],
  PAYROLL_PREPARER: [
    'hr.view',
    'hr.write',
    'payroll.view',
    'payroll.run',
    'payroll.export',
  ],
  COMPANY_OPERATOR: [
    'hr.view',
    'hr.write',
    'payroll.view',
    'payroll.run',
    'payroll.approve',
    'payroll.export',
  ],
} as const;

export type ClientRolePreset = keyof typeof CLIENT_PORTAL_ROLE_PRESETS;

export function isValidClientPassword(password: unknown): password is string {
  return (
    typeof password === 'string' &&
    password.length >= 12 &&
    password.length <= 256 &&
    /[a-z]/.test(password) &&
    /[A-Z]/.test(password) &&
    /[0-9]/.test(password) &&
    /[^A-Za-z0-9]/.test(password)
  );
}

/**
 * Generate a 18-char strong random password from an unambiguous alphabet and
 * guarantee at least two characters of each Cognito-required class.
 */
export function generateClientPassword(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%';
  for (;;) {
    const candidate = Array.from(randomBytes(18), (b) => alphabet[b % alphabet.length]).join('');
    if (
      (candidate.match(/[a-z]/g) ?? []).length >= 2 &&
      (candidate.match(/[A-Z]/g) ?? []).length >= 2 &&
      (candidate.match(/[0-9]/g) ?? []).length >= 2 &&
      (candidate.match(/[^A-Za-z0-9]/g) ?? []).length >= 2
    ) {
      return candidate;
    }
  }
}

interface TargetUserRow {
  id: string;
  email: string | null;
  status: string;
}

@Injectable()
export class ClientPortalUsersService {
  private defaultInvoke: CognitoInvoke | null = null;

  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(AdminService) private readonly admin: AdminService,
  ) {}

  /** Overridable transport seam for tests (spied on without touching AWS). */
  public async invoke(action: string, payload: Record<string, unknown>): Promise<any> {
    if (!this.defaultInvoke) this.defaultInvoke = createCognitoAdminClient();
    return this.defaultInvoke(action, payload);
  }

  private poolId(): string {
    const poolId = (process.env.COGNITO_USER_POOL_ID ?? '').trim();
    if (!poolId) {
      throw new ServiceUnavailableException(
        'Client portal logins are unavailable: Cognito user pool is not configured',
      );
    }
    return poolId;
  }

  /** Operator must have access to this company; writes require tenant ACTIVE. */
  private async requireCompany(operatorId: string, tenantId: string, write: boolean) {
    const target = await this.admin.getOperatorTenantForClose(operatorId, tenantId);
    if (write && target.status !== 'ACTIVE') {
      throw new ConflictException('Client logins can only be managed for an ACTIVE company');
    }
    return target;
  }

  private mapCognitoFailure(error: unknown, fallbackMessage: string): never {
    if (error instanceof HttpException) throw error;
    const code = (error as { code?: string } | null)?.code;
    if (code === 'UsernameExistsException') {
      throw new ConflictException('This Login ID email already exists — choose another');
    }
    if (code === 'InvalidPasswordException') {
      throw new BadRequestException(PASSWORD_POLICY_MESSAGE);
    }
    if (code === 'InvalidParameterException') {
      throw new BadRequestException('The identity provider rejected the login details');
    }
    if (code === 'UserNotFoundException') {
      throw new NotFoundException('client login not found in the identity provider');
    }
    if (error instanceof CognitoAdminError || code) {
      throw new ServiceUnavailableException(fallbackMessage);
    }
    throw error;
  }

  private async findTargetClientUser(tenantId: string, userId: string): Promise<TargetUserRow> {
    const { rows } = await this.db.withTenant(tenantId, async (client) => {
      return client.query<TargetUserRow>(
        `SELECT u.id, u.email, u.status
           FROM users u
           JOIN memberships m ON m.tenant_id = u.tenant_id AND m.user_id = u.id
          WHERE u.tenant_id = $1 AND u.id = $2
            AND u.operator_id IS NULL AND m.employee_id IS NULL`,
        [tenantId, userId],
      );
    });
    const row = rows[0];
    if (!row) throw new NotFoundException('client login not found in this company');
    return row;
  }

  async createClientLogin(
    operatorId: string,
    tenantId: string,
    body: unknown,
  ): Promise<{
    loginId: string;
    password: string;
    tenantId: string;
    tenantName: string;
    userId: string;
    roles: string[];
    preset: string;
    portalUrl: string;
  }> {
    const target = await this.requireCompany(operatorId, tenantId, true);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new BadRequestException('body must be an object');
    }
    const input = body as Record<string, unknown>;

    const rawEmail = input.email !== undefined ? input.email : input.loginId;
    const email = typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';
    if (email.length === 0 || email.length > 200 || !EMAIL_RE.test(email)) {
      throw new BadRequestException('Login ID must be a valid email address');
    }

    let fullName = email.slice(0, email.indexOf('@')).slice(0, 120) || 'Client';
    if (input.fullName !== undefined && input.fullName !== null) {
      if (typeof input.fullName !== 'string') {
        throw new BadRequestException('fullName must be a string');
      }
      const trimmed = input.fullName.trim();
      if (trimmed.length > 120) {
        throw new BadRequestException('fullName must be 120 characters or fewer');
      }
      if (trimmed.length > 0) fullName = trimmed;
    }

    let password: string;
    if (input.password === undefined || input.password === null || input.password === '') {
      password = generateClientPassword();
    } else if (isValidClientPassword(input.password)) {
      password = input.password;
    } else {
      throw new BadRequestException(PASSWORD_POLICY_MESSAGE);
    }

    let rolePreset: ClientRolePreset | undefined;
    if (
      input.rolePreset !== undefined &&
      input.rolePreset !== null &&
      input.rolePreset !== ''
    ) {
      const candidate = String(input.rolePreset);
      if (!Object.prototype.hasOwnProperty.call(CLIENT_PORTAL_ROLE_PRESETS, candidate)) {
        throw new BadRequestException(
          'rolePreset must be HR_EDITOR, PAYROLL_PREPARER or COMPANY_OPERATOR',
        );
      }
      rolePreset = candidate as ClientRolePreset;
    }

    let roles: string[];
    if (input.roles !== undefined && input.roles !== null) {
      if (!Array.isArray(input.roles) || input.roles.length === 0) {
        throw new BadRequestException('roles must be a non-empty array of allowed client roles');
      }
      for (const role of input.roles) {
        if (typeof role !== 'string' || !CLIENT_PORTAL_ALLOWED_ROLES.includes(role)) {
          throw new BadRequestException(
            'Only client-safe HR and payroll roles are allowed (payroll.bank and unknown roles are refused)',
          );
        }
      }
      roles = [...new Set(input.roles)];
    } else if (rolePreset) {
      roles = [...CLIENT_PORTAL_ROLE_PRESETS[rolePreset]];
    } else {
      roles = [...CLIENT_PORTAL_ROLE_PRESETS.PAYROLL_PREPARER];
    }

    const poolId = this.poolId();

    // 1. Local tenant uniqueness precheck (case-insensitive email index).
    await this.db.withTenant(tenantId, async (client) => {
      const { rows } = await client.query<{ id: string; operator_id: string | null }>(
        `SELECT id, operator_id FROM users WHERE tenant_id = $1 AND lower(email) = lower($2) LIMIT 1`,
        [tenantId, email],
      );
      const existing = rows[0];
      if (existing?.operator_id) {
        throw new ConflictException(
          'This Login ID email belongs to a master operator account and cannot be a client login',
        );
      }
      if (existing) {
        throw new ConflictException(
          'A user with this Login ID email already exists in this company',
        );
      }
      return undefined;
    });

    // 2. Pool-wide uniqueness precheck (Cognito enforces pool-wide email alias uniqueness).
    try {
      await this.invoke('AdminGetUser', { UserPoolId: poolId, Username: email });
      throw new ConflictException(
        'This Login ID email is already used by an existing portal login — choose a unique email ID',
      );
    } catch (error) {
      if (error instanceof ConflictException) throw error;
      const code = (error as { code?: string } | null)?.code;
      if (code !== 'UserNotFoundException') {
        throw new ServiceUnavailableException(
          'Could not verify Login ID availability with the identity provider — try again',
        );
      }
    }

    // 3. Create the Cognito user with tenant + role claims baked into attributes.
    let result: any;
    try {
      result = await this.invoke('AdminCreateUser', {
        UserPoolId: poolId,
        Username: email,
        MessageAction: 'SUPPRESS',
        UserAttributes: [
          { Name: 'email', Value: email },
          { Name: 'email_verified', Value: 'true' },
          { Name: 'custom:tenant_id', Value: tenantId },
          { Name: 'custom:roles', Value: roles.join(',') },
          { Name: 'name', Value: fullName },
        ],
      });
    } catch (error) {
      this.mapCognitoFailure(error, 'Could not create the client login in the identity provider');
    }

    const attrs: Array<{ Name?: string; Value?: string }> = Array.isArray(result?.User?.Attributes)
      ? result.User.Attributes
      : [];
    const sub = attrs.find((a) => a?.Name === 'sub' && typeof a.Value === 'string')?.Value ?? '';
    // In a username_attributes=['email'] pool, User.Username is the canonical
    // Cognito username (equals sub for local AdminCreateUser users). Admin APIs
    // accept the canonical Username; email also works as a sign-in attribute.
    const canonicalUsername =
      typeof result?.User?.Username === 'string' && result.User.Username.length > 0
        ? result.User.Username
        : sub || email;

    if (!sub || !UUID.test(sub)) {
      try {
        await this.invoke('AdminDeleteUser', { UserPoolId: poolId, Username: canonicalUsername });
      } catch {
        // best-effort cleanup only
      }
      throw new ServiceUnavailableException('Identity provider did not return a valid user identifier');
    }

    try {
      // 4. Permanent password -> CONFIRMED status -> Hosted UI login works immediately.
      await this.invoke('AdminSetUserPassword', {
        UserPoolId: poolId,
        Username: canonicalUsername,
        Password: password,
        Permanent: true,
      });

      // 5. Tenant user row (id = Cognito sub, matching contextFromClaims userId) + membership.
      await this.db.withTenant(tenantId, async (client) => {
        await client.query(
          `INSERT INTO users (id, tenant_id, email, full_name, status, operator_id)
           VALUES ($1,$2,$3,$4,'ACTIVE',NULL)
           ON CONFLICT (id) DO NOTHING`,
          [sub, tenantId, email, fullName],
        );
        await client.query(
          `INSERT INTO memberships (tenant_id, user_id, roles, scopes)
           VALUES ($1,$2,$3,'{}'::jsonb)
           ON CONFLICT (tenant_id, user_id) DO UPDATE SET roles = EXCLUDED.roles`,
          [tenantId, sub, roles],
        );
        await writeAuditLog(client, {
          tenantId,
          actorId: target.operatorUserId,
          action: 'platform.client_login.created',
          entity: 'user',
          entityId: sub,
          after: { userId: sub, roles },
        });
        return undefined;
      });
    } catch (error) {
      // Compensate for the Cognito user we just created so no orphan/broken login remains.
      try {
        await this.invoke('AdminDeleteUser', { UserPoolId: poolId, Username: canonicalUsername });
      } catch {
        // best-effort cleanup only
      }
      const pgCode = (error as { code?: string } | null)?.code;
      if (pgCode === '23505') {
        throw new ConflictException(
          'A user with this Login ID email already exists in this company',
        );
      }
      this.mapCognitoFailure(error, 'Could not finish setting up the client login');
    }

    return {
      loginId: email,
      password,
      tenantId,
      tenantName: target.tenantName,
      userId: sub,
      roles,
      preset: rolePreset ?? 'CUSTOM',
      portalUrl: '/login',
    };
  }

  async listClientLogins(operatorId: string, tenantId: string): Promise<{
    items: Array<{
      userId: string;
      email: string | null;
      fullName: string;
      status: string;
      roles: string[];
      createdAt: unknown;
    }>;
  }> {
    await this.requireCompany(operatorId, tenantId, false);

    return this.db.withTenant(tenantId, async (client) => {
      const { rows } = await client.query<{
        id: string;
        email: string | null;
        full_name: string;
        status: string;
        created_at: unknown;
        roles: unknown;
      }>(
        `SELECT u.id, u.email, u.full_name, u.status, u.created_at, COALESCE(m.roles, '{}') AS roles
           FROM users u
           JOIN memberships m ON m.tenant_id = u.tenant_id AND m.user_id = u.id
          WHERE u.tenant_id = $1 AND u.operator_id IS NULL AND m.employee_id IS NULL AND u.email IS NOT NULL
          ORDER BY u.created_at DESC`,
        [tenantId],
      );
      return {
        items: rows.map((r) => ({
          userId: r.id,
          email: r.email,
          fullName: r.full_name,
          status: r.status,
          roles: Array.isArray(r.roles) ? r.roles : [],
          createdAt: r.created_at,
        })),
      };
    });
  }

  async resetClientLoginPassword(
    operatorId: string,
    tenantId: string,
    body: unknown,
  ): Promise<{ reset: true; password: string }> {
    const target = await this.requireCompany(operatorId, tenantId, true);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new BadRequestException('body must be an object');
    }
    const input = body as Record<string, unknown>;
    const userId = typeof input.userId === 'string' ? input.userId.trim() : '';
    if (!UUID.test(userId)) throw new BadRequestException('userId must be a uuid');

    let password: string;
    if (input.password === undefined || input.password === null || input.password === '') {
      password = generateClientPassword();
    } else if (isValidClientPassword(input.password)) {
      password = input.password;
    } else {
      throw new BadRequestException(PASSWORD_POLICY_MESSAGE);
    }

    // Prove this userId is a client login of THIS tenant before touching Cognito.
    await this.findTargetClientUser(tenantId, userId);
    const poolId = this.poolId();

    try {
      await this.invoke('AdminSetUserPassword', {
        UserPoolId: poolId,
        Username: userId,
        Password: password,
        Permanent: true,
      });
    } catch (error) {
      this.mapCognitoFailure(error, 'Could not reset the client login password');
    }

    await this.db.withTenant(tenantId, async (client) => {
      await writeAuditLog(client, {
        tenantId,
        actorId: target.operatorUserId,
        action: 'platform.client_login.password_reset',
        entity: 'user',
        entityId: userId,
        after: { userId },
      });
      return undefined;
    });
    // Sessions minted under the old password must not outlive a reset.
    await this.admin.revokeSessionsForTenantUsers(tenantId, [userId]);

    return { reset: true, password };
  }

  async setClientLoginEnabled(
    operatorId: string,
    tenantId: string,
    body: unknown,
  ): Promise<{ userId: string; enabled: boolean }> {
    const target = await this.requireCompany(operatorId, tenantId, true);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new BadRequestException('body must be an object');
    }
    const input = body as Record<string, unknown>;
    if (typeof input.enabled !== 'boolean') {
      throw new BadRequestException('enabled must be a boolean');
    }
    const enabled = input.enabled;
    const userId = typeof input.userId === 'string' ? input.userId.trim() : '';
    if (!UUID.test(userId)) throw new BadRequestException('userId must be a uuid');

    await this.findTargetClientUser(tenantId, userId);
    const poolId = this.poolId();

    try {
      await this.invoke(enabled ? 'AdminEnableUser' : 'AdminDisableUser', {
        UserPoolId: poolId,
        Username: userId,
      });
    } catch (error) {
      this.mapCognitoFailure(
        error,
        enabled ? 'Could not enable the client login' : 'Could not disable the client login',
      );
    }

    await this.db.withTenant(tenantId, async (client) => {
      await client.query(
        `UPDATE users SET status=$3, updated_at=now() WHERE tenant_id=$1 AND id=$2`,
        [tenantId, userId, enabled ? 'ACTIVE' : 'DISABLED'],
      );
      await writeAuditLog(client, {
        tenantId,
        actorId: target.operatorUserId,
        action: 'platform.client_login.status_changed',
        entity: 'user',
        entityId: userId,
        after: { userId, enabled },
      });
      return undefined;
    });

    if (!enabled) {
      // Immediate lockout of already-issued browser sessions too, not just future logins.
      await this.admin.revokeSessionsForTenantUsers(tenantId, [userId]);
    }

    return { userId, enabled };
  }
}
