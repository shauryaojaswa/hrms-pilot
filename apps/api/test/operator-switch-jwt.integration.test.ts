/**
 * A company switch in PRODUCTION shape: a real session cookie.
 *
 * The dev-mode suite proves the rules; this one proves the credential itself,
 * because the acceptance criterion is about the cookie: after a switch the
 * PREVIOUS session cookie must stop working, the new one must be bound to the
 * target company, and a company the operator may not enter must be refused.
 *
 * The app is booted with AUTH_MODE=jwt, so the tenant guard, the sign-in
 * surface and the platform surface all take their production path. No Cognito
 * call is made: the session is created through the same SessionService the
 * callback uses, and the cookie is signed exactly as the callback signs it.
 *
 * Every test signs in again: a switch DESTROYS the session it was made from,
 * which is the behaviour under test.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import express from 'express';
import pg from 'pg';

process.env.AUTH_MODE = 'jwt';
process.env.SESSION_SECRET = 'operator-switch-jwt-test-secret-0123456789abcdef';

const { AppModule } = await import('../src/app.module.js');
const { SessionService, SESSION_COOKIE_NAME } = await import('../src/session/session.service.js');

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';

const ROLES = [
  'hr.view',
  'hr.write',
  'payroll.view',
  'payroll.run',
  'payroll.approve',
  'payroll.rules.publish',
  'payroll.export',
  'payroll.bank',
];

const owner = new pg.Client({ connectionString: OWNER_URL });

let app: INestApplication;
let baseUrl: string;
let sessions: InstanceType<typeof SessionService>;
let operatorId: string;
let plainUserId: string;
const tenants: string[] = [];
let companyA: { tenantId: string; userId: string };
let companyB: { tenantId: string; userId: string };
let foreignTenantId: string;

async function call(path: string, options: { method?: string; cookie?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (options.cookie) headers.cookie = `${SESSION_COOKIE_NAME}=${options.cookie}`;
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  let json: any = null;
  try {
    json = text.length > 0 ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  const setCookie = response.headers.get('set-cookie');
  const switched = setCookie ? /hrms_session=([^;]+)/.exec(setCookie)?.[1] ?? null : null;
  return { status: response.status, text, json, cookie: switched };
}

async function operatorCookie(): Promise<string> {
  const rec = await sessions.createSession({ tenantId: companyA.tenantId, userId: companyA.userId, roles: ROLES });
  return sessions.signSessionCookie(rec.id, rec.expiresAt);
}

async function plainCookie(): Promise<string> {
  const rec = await sessions.createSession({
    tenantId: companyA.tenantId,
    userId: plainUserId,
    roles: ['hr.write'],
  });
  return sessions.signSessionCookie(rec.id, rec.expiresAt);
}

beforeAll(async () => {
  await owner.connect();
  const stamp = Date.now();
  operatorId = (
    await owner.query(
      `INSERT INTO platform_operators (cognito_sub, email, display_name)
       VALUES ($1, $2, 'JWT Operator') RETURNING id`,
      [`op-jwt-${stamp}`, `op-jwt-${stamp}@operator.test`],
    )
  ).rows[0].id;

  companyA = {
    tenantId: (await owner.query(`SELECT provision_tenant('it_op_jwt_a') AS id`)).rows[0].id,
    userId: '',
  };
  companyA.userId = (
    await owner.query('SELECT app_operator_bind_tenant($1, $2, $3, $4) AS user_id', [
      operatorId,
      companyA.tenantId,
      ROLES,
      null,
    ])
  ).rows[0].user_id;
  tenants.push(companyA.tenantId);

  foreignTenantId = (await owner.query(`SELECT provision_tenant('it_op_jwt_foreign') AS id`)).rows[0].id;
  tenants.push(foreignTenantId);

  // An ordinary tenant user in company A: not an operator.
  plainUserId = (
    await owner.query(
      `INSERT INTO users (id, tenant_id, email, full_name, status)
       VALUES (gen_random_uuid(), $1, $2, 'Plain User', 'ACTIVE') RETURNING id`,
      [companyA.tenantId, `plain-jwt-${stamp}@plain.test`],
    )
  ).rows[0].id as string;
  await owner.query(
    `INSERT INTO memberships (tenant_id, user_id, roles, scopes) VALUES ($1, $2, $3, '{}'::jsonb)`,
    [companyA.tenantId, plainUserId, ['hr.write']],
  );

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  app.use(express.json({ limit: '1mb' }));
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;
  sessions = app.get(SessionService);
}, 60_000);

afterAll(async () => {
  await app?.close();
  for (const tenantId of tenants) {
    await owner.query('SELECT purge_tenant($1)', [tenantId]).catch(() => undefined);
  }
  await owner.query('DELETE FROM platform_operators WHERE id = $1', [operatorId]).catch(() => undefined);
  await owner.end();
}, 60_000);

describe('a company switch with a real session', () => {
  it('lets an operator session create a second company', async () => {
    const created = await call('/v1/platform/tenants', {
      method: 'POST',
      cookie: await operatorCookie(),
      body: { name: `it_op_jwt_b_${Date.now()}`, states: ['MH'] },
    });
    expect(created.status, created.text).toBe(201);
    companyB = { tenantId: created.json.tenantId, userId: created.json.userId };
    tenants.push(companyB.tenantId);

    const listed = await call('/v1/platform/tenants', { cookie: await operatorCookie() });
    expect(listed.status).toBe(200);
    expect(listed.json.items).toHaveLength(2);
  });

  it('refuses the platform surface for an ordinary tenant session', async () => {
    const res = await call('/v1/platform/tenants', { cookie: await plainCookie() });
    expect(res.status).toBe(403);
  });

  it('re-binds the session: the old cookie stops working and the new one is the target company', async () => {
    const cookieA = await operatorCookie();

    const before = await call('/v1/auth/tenants', { cookie: cookieA });
    expect(before.status).toBe(200);
    expect(before.json.operator).toBe(true);
    expect(before.json.current).toBe(companyA.tenantId);

    const switched = await call('/v1/auth/switch-tenant', {
      method: 'POST',
      cookie: cookieA,
      body: { tenantId: companyB.tenantId },
    });
    expect(switched.status, switched.text).toBe(201);
    expect(switched.json.tenantId).toBe(companyB.tenantId);
    expect(switched.json.userId).toBe(companyB.userId);
    const cookieB = switched.cookie;
    expect(cookieB).toBeTruthy();

    // Replaying the previous cookie fails: the session it named is gone.
    const replay = await call('/v1/auth/me', { cookie: cookieA });
    expect(replay.status).toBe(401);

    // The new cookie is bound to the target company and to THAT company's user.
    const after = await call('/v1/auth/me', { cookie: cookieB! });
    expect(after.status).toBe(200);
    expect(after.json.tenantId).toBe(companyB.tenantId);
    expect(after.json.userId).toBe(companyB.userId);

    const tenantsAfter = await call('/v1/auth/tenants', { cookie: cookieB! });
    expect(tenantsAfter.json.current).toBe(companyB.tenantId);
    expect(tenantsAfter.json.tenants).toHaveLength(2);
  });

  it('refuses a company the operator may not enter, and an ordinary user entirely', async () => {
    const foreign = await call('/v1/auth/switch-tenant', {
      method: 'POST',
      cookie: await operatorCookie(),
      body: { tenantId: foreignTenantId },
    });
    expect(foreign.status).toBe(403);

    const ordinary = await call('/v1/auth/switch-tenant', {
      method: 'POST',
      cookie: await plainCookie(),
      body: { tenantId: companyA.tenantId },
    });
    expect(ordinary.status).toBe(403);
  });

  it('audits the switch in both companies', async () => {
    const inTarget = await owner.query(
      `SELECT count(*)::int AS c FROM audit_log WHERE tenant_id = $1 AND action = 'auth.tenant.switch'`,
      [companyB.tenantId],
    );
    expect(inTarget.rows[0].c).toBeGreaterThanOrEqual(1);
    const inSource = await owner.query(
      `SELECT count(*)::int AS c FROM audit_log WHERE tenant_id = $1 AND action = 'auth.tenant.switch'`,
      [companyA.tenantId],
    );
    expect(inSource.rows[0].c).toBeGreaterThanOrEqual(1);
  });
});
