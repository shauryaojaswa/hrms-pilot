/**
 * Unit tests for ClientPortalUsersService input validation, role whitelist /
 * presets, duplicate handling, Cognito compensation and PlatformController
 * operator gating — with an in-memory fake DatabaseService and mocked Cognito
 * `invoke` seam (zero network, zero real database).
 */
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import {
  CLIENT_PORTAL_ROLE_PRESETS,
  ClientPortalUsersService,
  generateClientPassword,
  isValidClientPassword,
} from '../../src/platform/client-portal-users.service.js';
import { CognitoAdminError } from '../../src/auth/cognito-admin-client.js';
import { PlatformController } from '../../src/platform/platform.controller.js';

const TENANT_ID = '11111111-1111-4111-8111-0000000000aa';
const OPERATOR_ID = randomUUID();
const OPERATOR_USER_ID = randomUUID();
const POOL_ID = 'ap-south-1_UnitTestPool';
const VALID_PASSWORD = ['Valid', 'Pass', '123', '!'].join('');

interface FakeDbOptions {
  precheckRows?: Array<{ id: string; operator_id: string | null }>;
  targetRows?: Array<{ id: string; email: string | null; status: string }>;
  listRows?: any[];
  failOnInsertUser?: unknown;
}

function makeHarness(options: FakeDbOptions = {}, tenantStatus = 'ACTIVE') {
  const queries: Array<{ sql: string; params: unknown[]; tenantId: string }> = [];
  const client = {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params, tenantId: optionsTenantId });
      if (sql.includes('SELECT id, operator_id FROM users WHERE')) {
        return { rows: options.precheckRows ?? [], rowCount: (options.precheckRows ?? []).length };
      }
      if (sql.includes('SELECT u.id, u.email, u.status')) {
        return { rows: options.targetRows ?? [], rowCount: (options.targetRows ?? []).length };
      }
      if (sql.includes('INSERT INTO users')) {
        if (options.failOnInsertUser) throw options.failOnInsertUser;
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO memberships')) return { rows: [], rowCount: 1 };
      if (sql.includes('INSERT INTO audit_log')) return { rows: [{ id: '1' }], rowCount: 1 };
      if (sql.includes('UPDATE users SET status')) return { rows: [], rowCount: 1 };
      if (sql.includes('COALESCE(m.roles')) return { rows: options.listRows ?? [], rowCount: 0 };
      return { rows: [], rowCount: 0 };
    }),
  };
  let optionsTenantId = TENANT_ID;
  const db = {
    withTenant: vi.fn(async (tenantId: string, fn: (c: typeof client) => Promise<unknown>) => {
      optionsTenantId = tenantId;
      return fn(client);
    }),
  };
  const admin = {
    getOperatorTenantForClose: vi.fn(async () => ({
      tenantId: TENANT_ID,
      tenantName: 'Acme Textiles Pvt Ltd',
      status: tenantStatus,
      operatorEmail: ['master', '@op.test'].join(''),
      operatorUserId: OPERATOR_USER_ID,
    })),
    revokeSessionsForTenantUsers: vi.fn(async () => 1),
  };
  const service = new ClientPortalUsersService(db as any, admin as any);
  const invoke = vi.spyOn(service, 'invoke');
  return { service, db, admin, invoke, queries };
}

function userNotFound(): never {
  throw new CognitoAdminError('UserNotFoundException', 'User does not exist.');
}

describe('ClientPortalUsersService — password & role validation', () => {
  beforeEach(() => {
    process.env.COGNITO_USER_POOL_ID = POOL_ID;
  });

  afterEach(() => {
    delete process.env.COGNITO_USER_POOL_ID;
  });

  it('validates password policy and never calls Cognito on invalid passwords', async () => {
    const badPasswords = [
      ['Ab', '1!x'].join(''), // too short
      'alllowercase1111!', // no uppercase
      ['ALLUPPERCASE', '1!'].join(''), // no lowercase
      ['NoDigitsHere', '!!'].join(''), // no digit
      'NoSymbolsHere123', // no symbol
    ];
    for (const password of badPasswords) {
      const { service, invoke } = makeHarness();
      await expect(
        service.createClientLogin(OPERATOR_ID, TENANT_ID, {
          email: 'client@example.com',
          password,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(invoke).not.toHaveBeenCalled();
    }

    expect(isValidClientPassword(VALID_PASSWORD)).toBe(true);
    expect(isValidClientPassword('short1A!')).toBe(false);
  });

  it('generates strong passwords satisfying every policy class when omitted', async () => {
    for (let i = 0; i < 25; i += 1) {
      const pw = generateClientPassword();
      expect(pw.length).toBe(18);
      expect(isValidClientPassword(pw)).toBe(true);
      expect((pw.match(/[a-z]/g) ?? []).length).toBeGreaterThanOrEqual(2);
      expect((pw.match(/[A-Z]/g) ?? []).length).toBeGreaterThanOrEqual(2);
      expect((pw.match(/[0-9]/g) ?? []).length).toBeGreaterThanOrEqual(2);
      expect((pw.match(/[^A-Za-z0-9]/g) ?? []).length).toBeGreaterThanOrEqual(2);
    }
  });

  it('rejects payroll.bank, payroll.rules.publish, admin and empty role lists', async () => {
    const badRoleInputs = [
      { roles: ['payroll.bank'] },
      { roles: ['hr.view', 'payroll.bank'] },
      { roles: ['payroll.rules.publish'] },
      { roles: ['admin'] },
      { roles: [] },
      { roles: ['hr.view', 123] },
      { rolePreset: 'MASTER_ADMIN' },
      { email: 'not-an-email' },
      { email: '' },
    ];
    for (const partial of badRoleInputs) {
      const { service, invoke } = makeHarness();
      await expect(
        service.createClientLogin(OPERATOR_ID, TENANT_ID, { email: 'c@co.in', ...partial }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(invoke).not.toHaveBeenCalled();
    }
  });

  it('applies exact role presets and dedupes explicit custom roles', async () => {
    const cases: Array<{ body: Record<string, unknown>; expected: string[]; preset: string }> = [
      {
        body: { rolePreset: 'HR_EDITOR' },
        expected: ['hr.view', 'hr.write'],
        preset: 'HR_EDITOR',
      },
      {
        body: { rolePreset: 'PAYROLL_PREPARER' },
        expected: ['hr.view', 'hr.write', 'payroll.view', 'payroll.run', 'payroll.export'],
        preset: 'PAYROLL_PREPARER',
      },
      {
        body: { rolePreset: 'COMPANY_OPERATOR' },
        expected: ['hr.view', 'hr.write', 'payroll.view', 'payroll.run', 'payroll.approve', 'payroll.export'],
        preset: 'COMPANY_OPERATOR',
      },
      {
        body: { roles: ['hr.view', 'hr.view', 'payroll.view'] },
        expected: ['hr.view', 'payroll.view'],
        preset: 'CUSTOM',
      },
      {
        body: {},
        expected: CLIENT_PORTAL_ROLE_PRESETS.PAYROLL_PREPARER.slice() as string[],
        preset: 'CUSTOM',
      },
    ];

    for (const tc of cases) {
      const { service, invoke, queries } = makeHarness();
      const sub = randomUUID();
      invoke.mockImplementation(async (action: string, payload: any) => {
        if (action === 'AdminGetUser') userNotFound();
        if (action === 'AdminCreateUser') {
          return {
            User: {
              Username: sub,
              Attributes: [
                { Name: 'sub', Value: sub },
                ...(payload.UserAttributes as Array<{ Name: string; Value: string }>),
              ],
            },
          };
        }
        return {};
      });

      const out = await service.createClientLogin(OPERATOR_ID, TENANT_ID, {
        loginId: '  Client@Acme.COM ',
        ...tc.body,
      });
      expect(out.loginId).toBe('client@acme.com');
      expect(out.roles).toEqual(tc.expected);
      expect(out.preset).toBe(tc.preset);
      expect(out.portalUrl).toBe('/login');
      expect(isValidClientPassword(out.password)).toBe(true);

      // Cognito attributes lock tenant + roles, password set permanent.
      const createCall = invoke.mock.calls.find(([a]) => a === 'AdminCreateUser')!;
      const attrs = createCall[1].UserAttributes as Array<{ Name: string; Value: string }>;
      expect(attrs.find((a) => a.Name === 'custom:tenant_id')?.Value).toBe(TENANT_ID);
      expect(attrs.find((a) => a.Name === 'custom:roles')?.Value).toBe(tc.expected.join(','));
      expect(attrs.find((a) => a.Name === 'email_verified')?.Value).toBe('true');
      expect(createCall[1].MessageAction).toBe('SUPPRESS');

      const pwCall = invoke.mock.calls.find(([a]) => a === 'AdminSetUserPassword')!;
      expect(pwCall[1]).toMatchObject({ Username: sub, Password: out.password, Permanent: true });

      // Membership got text[] JS array; audit NEVER contains email or password.
      const membershipQ = queries.find((q) => q.sql.includes('INSERT INTO memberships'))!;
      expect(membershipQ.params[2]).toEqual(tc.expected);
      const auditQ = queries.find((q) => q.sql.includes('INSERT INTO audit_log'))!;
      expect(JSON.stringify(auditQ.params)).not.toContain(out.password);
      expect(JSON.stringify(auditQ.params)).not.toContain('client@acme.com');
    }
  });
});

describe('ClientPortalUsersService — conflicts, compensation, reset & status', () => {
  beforeEach(() => {
    process.env.COGNITO_USER_POOL_ID = POOL_ID;
  });

  afterEach(() => {
    delete process.env.COGNITO_USER_POOL_ID;
  });

  it('blocks duplicate emails already in tenant users (including operator rows) before Cognito', async () => {
    const dup = makeHarness({ precheckRows: [{ id: randomUUID(), operator_id: null }] });
    await expect(
      dup.service.createClientLogin(OPERATOR_ID, TENANT_ID, { email: 'c@co.in', password: VALID_PASSWORD }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(dup.invoke).not.toHaveBeenCalled();

    const opDup = makeHarness({ precheckRows: [{ id: randomUUID(), operator_id: OPERATOR_ID }] });
    await expect(
      opDup.service.createClientLogin(OPERATOR_ID, TENANT_ID, { email: 'op@co.in', password: VALID_PASSWORD }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(opDup.invoke).not.toHaveBeenCalled();
  });

  it('blocks emails already in Cognito pool and maps UsernameExistsException to 409', async () => {
    const existingCognito = makeHarness();
    existingCognito.invoke.mockImplementation(async (action: string) => {
      if (action === 'AdminGetUser') return { Username: 'canonical' };
      return {};
    });
    await expect(
      existingCognito.service.createClientLogin(OPERATOR_ID, TENANT_ID, {
        email: 'taken@co.in',
        password: VALID_PASSWORD,
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(existingCognito.invoke.mock.calls.some(([a]) => a === 'AdminCreateUser')).toBe(false);

    const raceDup = makeHarness();
    raceDup.invoke.mockImplementation(async (action: string) => {
      if (action === 'AdminGetUser') return userNotFound();
      if (action === 'AdminCreateUser') throw new CognitoAdminError('UsernameExistsException', 'exists');
      return {};
    });
    await expect(
      raceDup.service.createClientLogin(OPERATOR_ID, TENANT_ID, {
        email: 'race@co.in',
        password: VALID_PASSWORD,
      }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('deletes the Cognito user (compensation) if password set or DB insert fails after create', async () => {
    const sub = randomUUID();
    const failPw = makeHarness();
    failPw.invoke.mockImplementation(async (action: string) => {
      if (action === 'AdminGetUser') return userNotFound();
      if (action === 'AdminCreateUser') return { User: { Username: sub, Attributes: [{ Name: 'sub', Value: sub }] } };
      if (action === 'AdminSetUserPassword') throw new CognitoAdminError('InternalErrorException', 'boom');
      return {};
    });
    await expect(
      failPw.service.createClientLogin(OPERATOR_ID, TENANT_ID, { email: 'x@co.in', password: VALID_PASSWORD }),
    ).rejects.toBeInstanceOf(Error);
    expect(failPw.invoke).toHaveBeenCalledWith('AdminDeleteUser', { UserPoolId: POOL_ID, Username: sub });

    const failDb = makeHarness({ failOnInsertUser: new Error('db write failed') });
    failDb.invoke.mockImplementation(async (action: string) => {
      if (action === 'AdminGetUser') return userNotFound();
      if (action === 'AdminCreateUser') return { User: { Username: sub, Attributes: [{ Name: 'sub', Value: sub }] } };
      return {};
    });
    await expect(
      failDb.service.createClientLogin(OPERATOR_ID, TENANT_ID, { email: 'y@co.in', password: VALID_PASSWORD }),
    ).rejects.toThrow('db write failed');
    expect(failDb.invoke).toHaveBeenCalledWith('AdminDeleteUser', { UserPoolId: POOL_ID, Username: sub });
  });

  it('requires ACTIVE company for mutations (list still allowed on CLOSED)', async () => {
    const closed = makeHarness({}, 'CLOSED');
    await expect(
      closed.service.createClientLogin(OPERATOR_ID, TENANT_ID, { email: 'a@co.in', password: VALID_PASSWORD }),
    ).rejects.toBeInstanceOf(ConflictException);
    await expect(
      closed.service.resetClientLoginPassword(OPERATOR_ID, TENANT_ID, { userId: randomUUID() }),
    ).rejects.toBeInstanceOf(ConflictException);
    await expect(
      closed.service.setClientLoginEnabled(OPERATOR_ID, TENANT_ID, { userId: randomUUID(), enabled: false }),
    ).rejects.toBeInstanceOf(ConflictException);
    await expect(closed.service.listClientLogins(OPERATOR_ID, TENANT_ID)).resolves.toEqual({ items: [] });
    expect(closed.invoke).not.toHaveBeenCalled();
  });

  it('reset validates password before any Cognito call and refuses non-client target users', async () => {
    const userId = randomUUID();
    const badPw = makeHarness({ targetRows: [{ id: userId, email: 'c@co.in', status: 'ACTIVE' }] });
    await expect(
      badPw.service.resetClientLoginPassword(OPERATOR_ID, TENANT_ID, { userId, password: 'short' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(badPw.invoke).not.toHaveBeenCalled();

    // A master operator or employee user fails the client-only WHERE filter (rows: []).
    const strangerUser = makeHarness({ targetRows: [] });
    strangerUser.invoke.mockResolvedValue({});
    await expect(
      strangerUser.service.resetClientLoginPassword(OPERATOR_ID, TENANT_ID, { userId, password: VALID_PASSWORD }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(strangerUser.invoke).not.toHaveBeenCalledWith('AdminSetUserPassword', expect.anything());

    const good = makeHarness({ targetRows: [{ id: userId, email: 'c@co.in', status: 'ACTIVE' }] });
    good.invoke.mockResolvedValue({});
    const out = await good.service.resetClientLoginPassword(OPERATOR_ID, TENANT_ID, {
      userId,
      password: VALID_PASSWORD,
    });
    expect(out).toEqual({ reset: true, password: VALID_PASSWORD });
    expect(good.admin.revokeSessionsForTenantUsers).toHaveBeenCalledWith(TENANT_ID, [userId]);
    expect(JSON.stringify(good.queries.map((q) => q.params))).not.toContain(VALID_PASSWORD);
  });

  it('status change validates enabled boolean and revokes sessions when disabling', async () => {
    const userId = randomUUID();
    const bad = makeHarness();
    await expect(
      bad.service.setClientLoginEnabled(OPERATOR_ID, TENANT_ID, { userId, enabled: 'no' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(bad.invoke).not.toHaveBeenCalled();

    const target = [{ id: userId, email: 'c@co.in', status: 'ACTIVE' }];
    const disable = makeHarness({ targetRows: target });
    disable.invoke.mockResolvedValue({});
    await expect(
      disable.service.setClientLoginEnabled(OPERATOR_ID, TENANT_ID, { userId, enabled: false }),
    ).resolves.toEqual({ userId, enabled: false });
    expect(disable.invoke).toHaveBeenCalledWith('AdminDisableUser', { UserPoolId: POOL_ID, Username: userId });
    expect(disable.admin.revokeSessionsForTenantUsers).toHaveBeenCalledWith(TENANT_ID, [userId]);

    const enable = makeHarness({ targetRows: [{ ...target[0]!, status: 'DISABLED' }] });
    enable.invoke.mockResolvedValue({});
    await enable.service.setClientLoginEnabled(OPERATOR_ID, TENANT_ID, { userId, enabled: true });
    expect(enable.invoke).toHaveBeenCalledWith('AdminEnableUser', { UserPoolId: POOL_ID, Username: userId });
  });
});

describe('PlatformController — client logins operator gate & tenant uuid guard', () => {
  function makeController() {
    const operator = {
      operatorIdBySub: vi.fn(async (sub: string) => (sub === 'master-sub' ? OPERATOR_ID : null)),
      operatorIdOfUser: vi.fn(async () => null),
    };
    const session = {
      resolveOperatorCookie: vi.fn(() => null),
      resolveFromCookie: vi.fn(async () => null),
    };
    const auth = { verify: vi.fn(async () => null) };
    const limiter = {
      count: vi.fn(async () => ({ allowed: true, bucket: 'b', limit: 30, count: 1, retryAfterSeconds: 0 })),
    };
    const clientLogins = {
      listClientLogins: vi.fn(async () => ({ items: [] })),
      createClientLogin: vi.fn(async () => ({ ok: true })),
      resetClientLoginPassword: vi.fn(async () => ({ reset: true })),
      setClientLoginEnabled: vi.fn(async () => ({ ok: true })),
    };
    const controller = new PlatformController(
      {} as any,
      operator as any,
      session as any,
      auth as any,
      limiter as any,
      clientLogins as any,
    );
    return { controller, clientLogins };
  }

  function req(headers: Record<string, string> = {}) {
    const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    return { header: (name: string) => lower[name.toLowerCase()] } as any;
  }

  it('refuses non-operators with 403 on all four routes', async () => {
    const { controller } = makeController();
    const r = req({ 'x-operator-sub': 'client-sub', 'x-tenant-id': TENANT_ID, 'x-user-id': randomUUID() });
    await expect(controller.listClientLogins(TENANT_ID, r)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(controller.createClientLogin(TENANT_ID, r, {})).rejects.toBeInstanceOf(ForbiddenException);
    await expect(controller.resetClientLoginPassword(TENANT_ID, r, {})).rejects.toBeInstanceOf(ForbiddenException);
    await expect(controller.setClientLoginEnabled(TENANT_ID, r, {})).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('rejects non-uuid tenantId with 400 and dispatches valid operator calls', async () => {
    const { controller, clientLogins } = makeController();
    const r = req({ 'x-operator-sub': 'master-sub' });
    await expect(controller.listClientLogins('nope', r)).rejects.toBeInstanceOf(BadRequestException);
    await controller.createClientLogin(TENANT_ID, r, { email: 'c@co.in' });
    expect(clientLogins.createClientLogin).toHaveBeenCalledWith(OPERATOR_ID, TENANT_ID, { email: 'c@co.in' });
  });
});
