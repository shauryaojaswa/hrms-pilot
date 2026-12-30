/**
 * DB integration tests for company-scoped client portal logins on a real
 * Postgres 17 instance (scratch cluster on port 55452 ONLY — refuses any other
 * port so native 5432 can never be touched), real AppModule Nest DI, real
 * RLS-scoped DatabaseService.withTenant transactions and a stateful fake
 * Cognito behind the `invoke` transport seam (no AWS calls).
 *
 * Proves:
 *   - Nest DI resolves ClientPortalUsersService and PlatformService;
 *   - created logins carry custom:tenant_id + custom:roles that resolve via
 *     contextFromClaims to EXACTLY this company and role set (locked tenant);
 *   - users.id === Cognito sub, operator_id NULL, memberships.roles exact;
 *   - HR_EDITOR / PAYROLL_PREPARER / COMPANY_OPERATOR preset permissions;
 *   - duplicate email conflict (DB, Cognito, HTTP 409);
 *   - list excludes master operator users and employee self-service users;
 *   - password reset updates Cognito password and revokes live DB sessions;
 *   - disable calls AdminDisableUser, sets users.status DISABLED, revokes live
 *     sessions, and enable re-enables ACTIVE without losing roles;
 *   - non-operator client identity gets 403 from platform endpoints and from
 *     switch-tenant (never master portal, never another company);
 *   - cross-operator isolation: operator2 cannot create/list/reset/disable in
 *     operator1's company (NotFoundException, zero side effects).
 */
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { NestFactory } from '@nestjs/core';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  type INestApplication,
} from '@nestjs/common';
import express from 'express';
import pg from 'pg';
import { AppModule } from '../src/app.module.js';
import { PlatformService } from '../src/platform/platform.service.js';
import { ClientPortalUsersService } from '../src/platform/client-portal-users.service.js';
import { CognitoAdminError } from '../src/auth/cognito-admin-client.js';
import { contextFromClaims } from '../src/auth/tenant-claims.js';

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@127.0.0.1:55452/hrms';
const APP_URL =
  process.env.APP_DATABASE_URL ?? 'postgres://hrms_app:hrms_app_dev_only@127.0.0.1:55452/hrms';

if (!OWNER_URL.includes(':55452/') || !APP_URL.includes(':55452/')) {
  throw new Error(
    'client-portal-users.integration.test.ts only runs against scratch Postgres on port 55452',
  );
}

process.env.DATABASE_URL = OWNER_URL;
process.env.APP_DATABASE_URL = APP_URL;
process.env.HRMS_IDENTIFIER_ENCRYPTION_KEY = createHash('sha256')
  .update('client-portal-integration-test-identifier-key-seed')
  .digest('hex');
process.env.COGNITO_USER_POOL_ID = 'ap-south-1_TestPool1';
delete process.env.AUTH_MODE; // dev mode locally -> x-operator-sub exercises requireOperator

const POOL_ID = 'ap-south-1_TestPool1';
const VALID_PASSWORD = ['Client', 'Secret', '123', '!'].join('');
const NEW_PASSWORD = ['Rotated', 'Pass', '456', '#'].join('');

interface FakeCognitoUser {
  sub: string;
  username: string;
  attributes: Array<{ Name: string; Value: string }>;
  enabled: boolean;
  password?: string;
  permanent?: boolean;
}

function attr(u: FakeCognitoUser, name: string): string | undefined {
  return u.attributes.find((a) => a.Name === name)?.Value;
}

const owner = new pg.Client({ connectionString: OWNER_URL });

let app: INestApplication;
let service: ClientPortalUsersService;
let baseUrl: string;
let invokeSpy: ReturnType<typeof vi.spyOn>;

const fakeUsers = new Map<string, FakeCognitoUser>(); // keyed by canonical Username (== sub)
const invokeCalls: Array<{ action: string; payload: any }> = [];
let setPasswordCount = 0;
let failPasswordForEmail: string | null = null;

function findFakeUser(usernameOrAlias: unknown): FakeCognitoUser | undefined {
  const key = String(usernameOrAlias ?? '');
  const direct = fakeUsers.get(key);
  if (direct) return direct;
  const lower = key.toLowerCase();
  for (const u of fakeUsers.values()) {
    if ((attr(u, 'email') ?? '').toLowerCase() === lower) return u;
  }
  return undefined;
}

async function fakeCognitoInvoke(action: string, payload: any): Promise<any> {
  invokeCalls.push({ action, payload });
  switch (action) {
    case 'AdminGetUser': {
      const u = findFakeUser(payload.Username);
      if (!u) throw new CognitoAdminError('UserNotFoundException', 'User does not exist.');
      return { Username: u.username, Enabled: u.enabled, UserAttributes: u.attributes };
    }
    case 'AdminCreateUser': {
      const email = (payload.UserAttributes as Array<{ Name: string; Value: string }>).find(
        (a) => a.Name === 'email',
      )?.Value;
      if (findFakeUser(payload.Username) || findFakeUser(email)) {
        throw new CognitoAdminError('UsernameExistsException', 'User already exists');
      }
      // Real AWS pool with username_attributes=['email'] generates canonical
      // Username equal to the user's sub UUID.
      const sub = randomUUID();
      const attributes = [...(payload.UserAttributes as Array<{ Name: string; Value: string }>)];
      attributes.push({ Name: 'sub', Value: sub });
      const u: FakeCognitoUser = {
        sub,
        username: sub,
        attributes,
        enabled: true,
      };
      fakeUsers.set(sub, u);
      return { User: { Username: sub, Attributes: attributes, Enabled: true } };
    }
    case 'AdminSetUserPassword': {
      if (failPasswordForEmail && findFakeUser(payload.Username) && attr(findFakeUser(payload.Username)!, 'email') === failPasswordForEmail) {
        failPasswordForEmail = null;
        throw new CognitoAdminError('InvalidPasswordException', 'simulated password failure');
      }
      const u = findFakeUser(payload.Username);
      if (!u) throw new CognitoAdminError('UserNotFoundException', 'User does not exist.');
      u.password = String(payload.Password);
      u.permanent = Boolean(payload.Permanent);
      setPasswordCount += 1;
      return {};
    }
    case 'AdminDisableUser': {
      const u = findFakeUser(payload.Username);
      if (!u) throw new CognitoAdminError('UserNotFoundException', 'User does not exist.');
      u.enabled = false;
      return {};
    }
    case 'AdminEnableUser': {
      const u = findFakeUser(payload.Username);
      if (!u) throw new CognitoAdminError('UserNotFoundException', 'User does not exist.');
      u.enabled = true;
      return {};
    }
    case 'AdminDeleteUser': {
      const u = findFakeUser(payload.Username);
      if (u) fakeUsers.delete(u.username);
      return {};
    }
    default:
      throw new Error(`unexpected fake Cognito action ${action}`);
  }
}

let tenantA: string;
let tenantB: string;
let operator1Id: string;
let operator2Id: string;
let operator1Sub: string;
let operator2Sub: string;
let operator1UserId: string;

const stamp = Date.now();
const ts = `${stamp}-${Math.floor(Math.random() * 1e6)}`;
const emailA = `hr.client.${ts}@clienta.example.com`;
const emailB = `payroll.client.${ts}@clienta.example.com`;

beforeAll(async () => {
  await owner.connect();

  operator1Sub = `op-client-master1-${ts}`;
  operator2Sub = `op-client-master2-${ts}`;

  operator1Id = (
    await owner.query(
      `INSERT INTO platform_operators (cognito_sub, email, display_name, status)
       VALUES ($1, $2, 'Master Operator One', 'ACTIVE') RETURNING id`,
      [operator1Sub, `master1.${ts}@operator.test`],
    )
  ).rows[0].id;

  operator2Id = (
    await owner.query(
      `INSERT INTO platform_operators (cognito_sub, email, display_name, status)
       VALUES ($1, $2, 'Master Operator Two', 'ACTIVE') RETURNING id`,
      [operator2Sub, `master2.${ts}@operator.test`],
    )
  ).rows[0].id;

  tenantA = (await owner.query('SELECT provision_tenant($1) AS id', [`it_client_portal_a_${ts}`])).rows[0].id;
  tenantB = (await owner.query('SELECT provision_tenant($1) AS id', [`it_client_portal_b_${ts}`])).rows[0].id;

  operator1UserId = (
    await owner.query('SELECT app_operator_bind_tenant($1, $2, $3, NULL) AS user_id', [
      operator1Id,
      tenantA,
      ['hr.view', 'hr.write', 'payroll.view', 'payroll.run', 'payroll.approve'],
    ])
  ).rows[0].user_id;

  await owner.query('SELECT app_operator_bind_tenant($1, $2, $3, NULL)', [
    operator2Id,
    tenantB,
    ['hr.view', 'hr.write'],
  ]);

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  app.use(express.json({ limit: '2mb' }));
  await app.init();

  service = app.get(ClientPortalUsersService);
  expect(service).toBeInstanceOf(ClientPortalUsersService);
  expect(app.get(PlatformService)).toBeInstanceOf(PlatformService);

  invokeSpy = vi.spyOn(service, 'invoke').mockImplementation(fakeCognitoInvoke);

  await app.listen(0);
  const address = app.getHttpServer().address() as { port: number };
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 60_000);

afterAll(async () => {
  invokeSpy?.mockRestore();
  await app?.close().catch(() => undefined);
  try {
    for (const id of [tenantA, tenantB]) {
      if (id) await owner.query('SELECT purge_tenant($1)', [id]);
    }
    const opIds = [operator1Id, operator2Id].filter(Boolean);
    if (opIds.length > 0) {
      await owner.query('DELETE FROM operator_tenant_access WHERE operator_id = ANY($1::uuid[])', [opIds]);
      await owner.query('DELETE FROM platform_operators WHERE id = ANY($1::uuid[])', [opIds]);
    }
    const remaining = await owner.query(
      'SELECT count(*)::int AS c FROM tenants WHERE id = ANY($1::uuid[]) OR name LIKE $2',
      [[tenantA, tenantB].filter(Boolean), `it_client_portal_%_${ts}`],
    );
    expect(remaining.rows[0].c).toBe(0);
  } finally {
    await owner.end().catch(() => undefined);
  }
}, 60_000);

describe('ClientPortalUsersService against real Postgres RLS and fake Cognito', () => {
  let hrUserId = '';
  let payrollUserId = '';

  it('creates HR_EDITOR client login locked to tenantA via contextFromClaims, with DB users + membership', async () => {
    const created = await service.createClientLogin(operator1Id, tenantA, {
      email: emailA.toUpperCase(),
      password: VALID_PASSWORD,
      rolePreset: 'HR_EDITOR',
    });
    expect(created.loginId).toBe(emailA.toLowerCase());
    expect(created.password).toBe(VALID_PASSWORD);
    expect(created.tenantId).toBe(tenantA);
    expect(created.roles).toEqual(['hr.view', 'hr.write']);
    expect(created.preset).toBe('HR_EDITOR');
    expect(created.portalUrl).toBe('/login');
    hrUserId = created.userId;

    const cog = fakeUsers.get(hrUserId)!;
    expect(cog).toBeDefined();
    expect(cog.enabled).toBe(true);
    expect(cog.permanent).toBe(true);
    expect(cog.password).toBe(VALID_PASSWORD);
    expect(attr(cog, 'custom:tenant_id')).toBe(tenantA);
    expect(attr(cog, 'custom:roles')).toBe('hr.view,hr.write');
    expect(attr(cog, 'email_verified')).toBe('true');

    // Claims from the fake Cognito token resolve to EXACTLY this company + roles.
    const ctx = contextFromClaims({
      sub: hrUserId,
      'custom:tenant_id': attr(cog, 'custom:tenant_id'),
      'custom:roles': attr(cog, 'custom:roles'),
    });
    expect(ctx).not.toBeNull();
    expect(ctx!.tenantId).toBe(tenantA);
    expect(ctx!.tenantId).not.toBe(tenantB);
    expect(ctx!.userId).toBe(hrUserId);
    expect(ctx!.roles).toEqual(['hr.view', 'hr.write']);
    expect(ctx!.roles).not.toContain('payroll.approve');
    expect(ctx!.roles).not.toContain('payroll.view');

    // Real RLS app-role write landed users.id = sub, operator_id NULL and exact text[] roles.
    const ures = await owner.query('SELECT status, operator_id FROM users WHERE tenant_id = $1 AND id = $2', [tenantA, hrUserId]);
    expect(ures.rows[0]).toEqual({ status: 'ACTIVE', operator_id: null });
    const mres = await owner.query('SELECT roles, employee_id FROM memberships WHERE tenant_id = $1 AND user_id = $2', [tenantA, hrUserId]);
    expect(mres.rows[0].roles).toEqual(['hr.view', 'hr.write']);
    expect(mres.rows[0].employee_id).toBeNull();

    // Audit log has action with NO password and NO email (DPDP rule).
    const audit = await owner.query(
      `SELECT after FROM audit_log WHERE tenant_id = $1 AND action = 'platform.client_login.created' AND entity_id = $2`,
      [tenantA, hrUserId],
    );
    expect(audit.rows.length).toBe(1);
    expect(JSON.stringify(audit.rows[0].after)).not.toContain(VALID_PASSWORD);
    expect(JSON.stringify(audit.rows[0].after)).not.toContain(emailA.toLowerCase());
  });

  it('rejects duplicate email with 409 ConflictException (DB precheck and Cognito precheck)', async () => {
    await expect(
      service.createClientLogin(operator1Id, tenantA, {
        email: emailA.toLowerCase(),
        password: VALID_PASSWORD,
        rolePreset: 'HR_EDITOR',
      }),
    ).rejects.toBeInstanceOf(ConflictException);

    // Case-insensitive email on DB precheck.
    await expect(
      service.createClientLogin(operator1Id, tenantA, {
        email: emailA.toUpperCase(),
        rolePreset: 'HR_EDITOR',
      }),
    ).rejects.toBeInstanceOf(ConflictException);

    // Same email in ANOTHER tenant also conflicts pool-wide via Cognito AdminGetUser.
    await expect(
      service.createClientLogin(operator2Id, tenantB, {
        email: emailA.toLowerCase(),
        rolePreset: 'HR_EDITOR',
      }),
    ).rejects.toBeInstanceOf(ConflictException);

    // Master operator email in tenantA is refused too.
    const opEmailRow = await owner.query('SELECT email FROM platform_operators WHERE id = $1', [operator1Id]);
    await expect(
      service.createClientLogin(operator1Id, tenantA, { email: opEmailRow.rows[0].email, rolePreset: 'HR_EDITOR' }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('creates COMPANY_OPERATOR with auto-generated password and PAYROLL_PREPARER without payroll.approve', async () => {
    const auto = await service.createClientLogin(operator1Id, tenantA, {
      email: `operator.${ts}@clienta.example.com`,
      rolePreset: 'COMPANY_OPERATOR',
    });
    expect(auto.password).not.toBe(VALID_PASSWORD);
    expect(auto.password.length).toBeGreaterThanOrEqual(12);
    expect(auto.password).toMatch(/[a-z]/);
    expect(auto.password).toMatch(/[A-Z]/);
    expect(auto.password).toMatch(/[0-9]/);
    expect(auto.password).toMatch(/[^A-Za-z0-9]/);
    expect(auto.roles).toEqual([
      'hr.view',
      'hr.write',
      'payroll.view',
      'payroll.run',
      'payroll.approve',
      'payroll.export',
    ]);
    expect(auto.roles).not.toContain('payroll.bank');
    expect(fakeUsers.get(auto.userId)!.password).toBe(auto.password);

    // Default (no rolePreset) = PAYROLL_PREPARER: maker, never checker (no payroll.approve).
    const prep = await service.createClientLogin(operator1Id, tenantA, { email: emailB });
    payrollUserId = prep.userId;
    expect(prep.roles).toEqual([
      'hr.view',
      'hr.write',
      'payroll.view',
      'payroll.run',
      'payroll.export',
    ]);
    expect(prep.roles).not.toContain('payroll.approve');
    expect(prep.roles).not.toContain('payroll.bank');

    // Explicit custom role with payroll.bank is refused and creates nothing in DB.
    const beforeCount = Number(
      (await owner.query('SELECT count(*)::int AS c FROM users WHERE tenant_id = $1', [tenantA])).rows[0].c,
    );
    await expect(
      service.createClientLogin(operator1Id, tenantA, {
        email: `bank.${ts}@clienta.example.com`,
        roles: ['hr.view', 'payroll.bank'],
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    const afterCount = Number(
      (await owner.query('SELECT count(*)::int AS c FROM users WHERE tenant_id = $1', [tenantA])).rows[0].c,
    );
    expect(afterCount).toBe(beforeCount);
  });

  it('listClientLogins excludes master operators and employee self-service users', async () => {
    // Insert an employee self-service membership user in tenantA.
    const employeeId = (
      await owner.query(
        `INSERT INTO employees (tenant_id, employee_code, full_name) VALUES ($1, $2, 'Self Service Person') RETURNING id`,
        [tenantA, `E-${ts.slice(-6)}`],
      )
    ).rows[0].id;
    const selfUserId = randomUUID();
    await owner.query(
      `INSERT INTO users (id, tenant_id, email, full_name, status) VALUES ($1, $2, $3, 'Self Service Person', 'ACTIVE')`,
      [selfUserId, tenantA, `self.${ts}@clienta.example.com`],
    );
    await owner.query(
      `INSERT INTO memberships (tenant_id, user_id, employee_id, roles) VALUES ($1, $2, $3, '{}')`,
      [tenantA, selfUserId, employeeId],
    );

    const listed = await service.listClientLogins(operator1Id, tenantA);
    const ids = listed.items.map((i) => i.userId);
    expect(ids).toContain(hrUserId);
    expect(ids).toContain(payrollUserId);
    expect(ids).not.toContain(operator1UserId); // master operator user row
    expect(ids).not.toContain(selfUserId); // employee self-service user row

    const hrItem = listed.items.find((i) => i.userId === hrUserId)!;
    expect(hrItem.email).toBe(emailA.toLowerCase());
    expect(hrItem.roles).toEqual(['hr.view', 'hr.write']);
    expect(JSON.stringify(listed)).not.toContain(VALID_PASSWORD);
    expect(JSON.stringify(listed)).not.toContain('"password":');
  });

  it('compensates AdminDeleteUser when password set fails mid-create (no orphan login)', async () => {
    const failEmail = `compensate.${ts}@clienta.example.com`;
    failPasswordForEmail = failEmail;
    await expect(
      service.createClientLogin(operator1Id, tenantA, {
        email: failEmail,
        password: VALID_PASSWORD,
        rolePreset: 'HR_EDITOR',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(findFakeUser(failEmail)).toBeUndefined(); // Cognito user cleaned up
    const dbRows = await owner.query('SELECT id FROM users WHERE tenant_id = $1 AND lower(email) = lower($2)', [tenantA, failEmail]);
    expect(dbRows.rows).toHaveLength(0); // DB rolled back / never written
  });

  it('resetClientLoginPassword validates input, updates Cognito password and revokes live sessions', async () => {
    // Live session for this client user in DB.
    const sessionId = `sess-cp-reset-${ts}`;
    await owner.query(
      `INSERT INTO app_sessions (session_id, tenant_id, user_id, roles, expires_at)
       VALUES ($1, $2, $3, $4::jsonb, now() + interval '2 hours')`,
      [sessionId, tenantA, hrUserId, JSON.stringify(['hr.view', 'hr.write'])],
    );

    // Short password -> 400 and AdminSetUserPassword NOT called.
    const beforePwCalls = setPasswordCount;
    await expect(
      service.resetClientLoginPassword(operator1Id, tenantA, { userId: hrUserId, password: 'short' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(setPasswordCount).toBe(beforePwCalls);

    // Cannot reset master operator user row or employee user via client login API.
    await expect(
      service.resetClientLoginPassword(operator1Id, tenantA, { userId: operator1UserId, password: NEW_PASSWORD }),
    ).rejects.toBeInstanceOf(NotFoundException);

    const out = await service.resetClientLoginPassword(operator1Id, tenantA, {
      userId: hrUserId,
      password: NEW_PASSWORD,
    });
    expect(out).toEqual({ reset: true, password: NEW_PASSWORD });
    expect(fakeUsers.get(hrUserId)!.password).toBe(NEW_PASSWORD);
    expect(fakeUsers.get(hrUserId)!.permanent).toBe(true);

    const sess = await owner.query('SELECT revoked_at FROM app_sessions WHERE session_id = $1', [sessionId]);
    expect(sess.rows[0].revoked_at).not.toBeNull();
  });

  it('setClientLoginEnabled disables Cognito + DB user + revokes sessions, then re-enables preserving roles', async () => {
    const sessionId = `sess-cp-disable-${ts}`;
    await owner.query(
      `INSERT INTO app_sessions (session_id, tenant_id, user_id, roles, expires_at)
       VALUES ($1, $2, $3, $4::jsonb, now() + interval '2 hours')`,
      [sessionId, tenantA, hrUserId, JSON.stringify(['hr.view', 'hr.write'])],
    );

    await expect(
      service.setClientLoginEnabled(operator1Id, tenantA, { userId: operator1UserId, enabled: false }),
    ).rejects.toBeInstanceOf(NotFoundException);

    const off = await service.setClientLoginEnabled(operator1Id, tenantA, { userId: hrUserId, enabled: false });
    expect(off).toEqual({ userId: hrUserId, enabled: false });
    expect(fakeUsers.get(hrUserId)!.enabled).toBe(false);

    const u = await owner.query('SELECT status FROM users WHERE tenant_id = $1 AND id = $2', [tenantA, hrUserId]);
    expect(u.rows[0].status).toBe('DISABLED');
    const sess = await owner.query('SELECT revoked_at FROM app_sessions WHERE session_id = $1', [sessionId]);
    expect(sess.rows[0].revoked_at).not.toBeNull();
    const listedOff = await service.listClientLogins(operator1Id, tenantA);
    expect(listedOff.items.find((i) => i.userId === hrUserId)?.status).toBe('DISABLED');

    const on = await service.setClientLoginEnabled(operator1Id, tenantA, { userId: hrUserId, enabled: true });
    expect(on).toEqual({ userId: hrUserId, enabled: true });
    expect(fakeUsers.get(hrUserId)!.enabled).toBe(true);
    const u2 = await owner.query('SELECT status FROM users WHERE tenant_id = $1 AND id = $2', [tenantA, hrUserId]);
    expect(u2.rows[0].status).toBe('ACTIVE');
    const m = await owner.query('SELECT roles FROM memberships WHERE tenant_id = $1 AND user_id = $2', [tenantA, hrUserId]);
    expect(m.rows[0].roles).toEqual(['hr.view', 'hr.write']);
  });

  it('cross-operator isolation: operator2 cannot manage client logins in tenantA', async () => {
    const beforeCount = Number(
      (await owner.query('SELECT count(*)::int AS c FROM users WHERE tenant_id = $1', [tenantA])).rows[0].c,
    );
    await expect(
      service.createClientLogin(operator2Id, tenantA, {
        email: `intruder.${ts}@otherco.example.com`,
        password: VALID_PASSWORD,
        rolePreset: 'COMPANY_OPERATOR',
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.listClientLogins(operator2Id, tenantA)).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      service.resetClientLoginPassword(operator2Id, tenantA, { userId: hrUserId, password: NEW_PASSWORD }),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      service.setClientLoginEnabled(operator2Id, tenantA, { userId: hrUserId, enabled: false }),
    ).rejects.toBeInstanceOf(NotFoundException);

    const afterCount = Number(
      (await owner.query('SELECT count(*)::int AS c FROM users WHERE tenant_id = $1', [tenantA])).rows[0].c,
    );
    expect(afterCount).toBe(beforeCount);
    expect(findFakeUser(`intruder.${ts}@otherco.example.com`)).toBeUndefined();
    expect(fakeUsers.get(hrUserId)!.enabled).toBe(true);
    expect(fakeUsers.get(hrUserId)!.password).toBe(NEW_PASSWORD);
  });

  it('HTTP endpoints: operator can manage, non-operator client gets 403 on platform & switch-tenant, 400/409 guards work', async () => {
    const httpEmail = `http.client.${ts}@clienta.example.com`;

    // Unauthenticated -> 403.
    const unauth = await fetch(`${baseUrl}/v1/platform/tenants/${tenantA}/client-logins`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: httpEmail, rolePreset: 'HR_EDITOR' }),
    });
    expect(unauth.status).toBe(403);

    // Operator creates over HTTP (exercises requireOperator, rate limiter, toJsonSafe, service, DB).
    const okRes = await fetch(`${baseUrl}/v1/platform/tenants/${tenantA}/client-logins`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-operator-sub': operator1Sub },
      body: JSON.stringify({ email: httpEmail, password: VALID_PASSWORD, rolePreset: 'HR_EDITOR' }),
    });
    expect(okRes.status).toBe(201);
    const okBody = (await okRes.json()) as any;
    expect(okBody.loginId).toBe(httpEmail);
    expect(okBody.password).toBe(VALID_PASSWORD);
    expect(okBody.roles).toEqual(['hr.view', 'hr.write']);

    // Duplicate over HTTP -> 409.
    const dupRes = await fetch(`${baseUrl}/v1/platform/tenants/${tenantA}/client-logins`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-operator-sub': operator1Sub },
      body: JSON.stringify({ email: httpEmail, rolePreset: 'HR_EDITOR' }),
    });
    expect(dupRes.status).toBe(409);

    // Bad tenant uuid -> 400.
    const badUuid = await fetch(`${baseUrl}/v1/platform/tenants/not-a-uuid/client-logins`, {
      headers: { 'x-operator-sub': operator1Sub },
    });
    expect(badUuid.status).toBe(400);

    // Client identity (sub from Cognito, NOT an operator) cannot call any platform route.
    const clientHeaders = {
      'content-type': 'application/json',
      'x-operator-sub': okBody.userId,
      'x-tenant-id': tenantA,
      'x-user-id': okBody.userId,
      'x-roles': 'hr.view,hr.write',
    };
    expect(
      (
        await fetch(`${baseUrl}/v1/platform/tenants`, { headers: clientHeaders })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${baseUrl}/v1/platform/tenants/${tenantA}/client-logins`, { headers: clientHeaders })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${baseUrl}/v1/platform/tenants/${tenantB}/client-logins`, {
          method: 'POST',
          headers: clientHeaders,
          body: JSON.stringify({ email: `evil.${ts}@x.com`, rolePreset: 'COMPANY_OPERATOR' }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${baseUrl}/v1/platform/tenants/${tenantA}/client-logins/password`, {
          method: 'POST',
          headers: clientHeaders,
          body: JSON.stringify({ userId: hrUserId, password: NEW_PASSWORD }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${baseUrl}/v1/platform/tenants/${tenantA}/client-logins/status`, {
          method: 'POST',
          headers: clientHeaders,
          body: JSON.stringify({ userId: hrUserId, enabled: false }),
        })
      ).status,
    ).toBe(403);

    // Client cannot switch companies (403 from switch-tenant).
    const switchRes = await fetch(`${baseUrl}/v1/auth/switch-tenant`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-tenant-id': tenantA, 'x-user-id': okBody.userId, 'x-roles': 'hr.view,hr.write' },
      body: JSON.stringify({ tenantId: tenantB }),
    });
    expect(switchRes.status).toBe(403);

    // Non-operator `/v1/auth/tenants` for HR_EDITOR reports operator:false with exactly 1 company.
    const tenantsRes = await fetch(`${baseUrl}/v1/auth/tenants`, {
      headers: { 'x-tenant-id': tenantA, 'x-user-id': okBody.userId, 'x-roles': 'hr.view,hr.write' },
    });
    expect(tenantsRes.status).toBe(200);
    const tenantsBody = (await tenantsRes.json()) as any;
    expect(tenantsBody.operator).toBe(false);
    expect(tenantsBody.tenants).toHaveLength(1);
    expect(tenantsBody.tenants[0].tenantId).toBe(tenantA);

    // Pool id check sanity (env actually used in fake calls).
    expect(invokeCalls.some((c) => c.payload?.UserPoolId === POOL_ID)).toBe(true);
  });
});
