/**
 * First-company operator bootstrap in JWT mode (HTTP + real Postgres).
 *
 * Proves a platform operator with ZERO companies can:
 *   1. complete OAuth callback (exchange/token mocked at the boundary) and
 *      receive the narrow HMAC operator cookie + 302 to /companies (NO tenant
 *      session cookie);
 *   2. read /v1/auth/tenants, /v1/auth/me and /v1/platform/tenants;
 *   3. create the first company (Origin-checked) and list it;
 *   4. exchange the operator cookie via /v1/auth/switch-tenant for a REAL
 *      tenant session cookie and clear the bootstrap cookie;
 *   5. use that tenant session on a TenantGuard route — while the operator
 *      cookie itself NEVER works on a tenant route, and forged/tampered or
 *      non-operator cookies are refused.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import express from 'express';
import pg from 'pg';
import { randomUUID } from 'node:crypto';

process.env.AUTH_MODE = 'jwt';
delete process.env.DEPLOYMENT;
process.env.SESSION_SECRET = 'operator-bootstrap-it-secret-0123456789abcdef';
process.env.COGNITO_DOMAIN = 'https://hrms-test.auth.ap-south-1.amazoncognito.com';
process.env.COGNITO_USER_POOL_ID = 'ap-south-1_TestPool123';
process.env.COGNITO_CLIENT_ID = 'testclient123456789012345';
process.env.COGNITO_ISSUER = 'https://cognito-idp.ap-south-1.amazonaws.com/ap-south-1_TestPool123';
process.env.WEB_APP_URL = 'http://localhost:3001';
process.env.CORS_ORIGINS = 'http://localhost:3001';
delete process.env.COOKIE_DOMAIN;

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const owner = new pg.Client({ connectionString: OWNER_URL });

let app: INestApplication;
let baseUrl = '';
let operatorId = '';
let createdTenantId = '';
const OWNER_SUB = `it-opboot-sub-${randomUUID()}`;

function cookiePairs(res: Response): string[] {
  const raw = (res.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie?.() ?? [];
  return raw.map((line) => line.split(';')[0]!);
}

function cookieValueOf(pairs: string[], name: string): string | null {
  for (const p of pairs) {
    if (p.startsWith(`${name}=`)) return p.slice(name.length + 1);
  }
  return null;
}

beforeAll(async () => {
  await owner.connect();
  const row = await owner.query<{ id: string }>(
    `INSERT INTO platform_operators (cognito_sub, display_name)
     VALUES ($1, 'It Bootstrap Operator') RETURNING id`,
    [OWNER_SUB],
  );
  operatorId = row.rows[0]!.id;

  const { AppModule } = await import('../src/app.module.js');
  app = await NestFactory.create(AppModule, { logger: ['error'], bodyParser: false });
  app.use(express.json({ limit: '2mb' }));
  await app.listen(0);
  const addr = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${addr.port}`;

  const { SessionService } = await import('../src/session/session.service.js');
  const { AuthService } = await import('../src/auth/auth.service.js');
  const sessionSvc = app.get(SessionService) as unknown as Record<string, unknown>;
  sessionSvc['exchangeCode'] = async () => ({ idToken: 'it-stub-id-token' });
  const authSvc = app.get(AuthService) as unknown as Record<string, unknown>;
  authSvc['verifyTokenRaw'] = async () => ({ sub: OWNER_SUB });
}, 90_000);

afterAll(async () => {
  if (createdTenantId) {
    try { await owner.query('SELECT purge_tenant($1)', [createdTenantId]); }
    catch (e) { console.error('cleanup purge_tenant failed', (e as Error).message); }
  }
  if (operatorId) {
    await owner.query('DELETE FROM platform_operators WHERE id = $1', [operatorId]).catch(() => undefined);
  }
  await app?.close();
  await owner.end();
}, 60_000);

describe('operator with zero companies (JWT mode)', () => {
  it('bootstraps via callback cookie, creates first company, and switches to a real tenant session', async () => {
    // 1. Real /config -> OAuth state cookie + state from URL.
    const cfgRes = await fetch(`${baseUrl}/v1/auth/config`, { redirect: 'manual' });
    expect(cfgRes.status).toBe(200);
    const cfg = (await cfgRes.json()) as { authorizationUrl: string };
    const state = new URL(cfg.authorizationUrl).searchParams.get('state');
    expect(state).toBeTruthy();
    const stateCookie = cookieValueOf(cookiePairs(cfgRes), 'hrms_oauth_state');
    expect(stateCookie).toBe(state);

    // 2. Real callback -> 302 to /companies, sets hrms_operator, NOT hrms_session.
    const cb = await fetch(
      `${baseUrl}/v1/auth/callback?code=it-code&state=${encodeURIComponent(state!)}`,
      { headers: { cookie: `hrms_oauth_state=${stateCookie}` }, redirect: 'manual' },
    );
    expect(cb.status).toBe(302);
    expect(cb.headers.get('location')).toBe('http://localhost:3001/companies');
    const cbPairs = cookiePairs(cb);
    const opCookieVal = cookieValueOf(cbPairs, 'hrms_operator');
    expect(opCookieVal).toBeTruthy();
    expect(cookieValueOf(cbPairs, 'hrms_session')).toBeNull();
    const opCookie = `hrms_operator=${opCookieVal}`;

    // 3. Operator endpoints work; tenant endpoints refuse the operator cookie.
    const tRes = await fetch(`${baseUrl}/v1/auth/tenants`, { headers: { cookie: opCookie } });
    expect(tRes.status).toBe(200);
    const tBody = (await tRes.json()) as { operator: boolean; current: string; tenants: unknown[] };
    expect(tBody.operator).toBe(true);
    expect(tBody.current).toBe('');
    expect(tBody.tenants).toEqual([]);

    const meRes = await fetch(`${baseUrl}/v1/auth/me`, { headers: { cookie: opCookie } });
    expect(meRes.status).toBe(200);
    const me = (await meRes.json()) as { tenantId: string; userId: string };
    expect(me.tenantId).toBe('');
    expect(me.userId).toBe(operatorId);

    const pList1 = await fetch(`${baseUrl}/v1/platform/tenants`, { headers: { cookie: opCookie } });
    expect(pList1.status).toBe(200);
    expect(((await pList1.json()) as { items: unknown[] }).items).toEqual([]);

    const tenantRouteRefusal = await fetch(`${baseUrl}/v1/employees?pageSize=1`, {
      headers: { cookie: opCookie },
    });
    expect(tenantRouteRefusal.status).toBe(401);

    // Forged / tampered cookie refused.
    const badVal = `${opCookieVal!.slice(0, -2)}aa`;
    expect(
      (await fetch(`${baseUrl}/v1/auth/tenants`, { headers: { cookie: `hrms_operator=${badVal}` } })).status,
    ).toBe(401);
    expect(
      (await fetch(`${baseUrl}/v1/platform/tenants`, { headers: { cookie: `hrms_operator=${badVal}` } })).status,
    ).toBe(403);

    // Origin enforcement on POST with operator cookie.
    const badOrigin = await fetch(`${baseUrl}/v1/platform/tenants`, {
      method: 'POST',
      headers: { cookie: opCookie, origin: 'https://evil.example', 'content-type': 'application/json' },
      body: JSON.stringify({ name: `it_evil_${Date.now()}`, states: ['MH'] }),
    });
    expect(badOrigin.status).toBe(403);

    // 4. Create first company with allowed Origin.
    const companyName = `it_opboot_${Date.now()}`;
    const createRes = await fetch(`${baseUrl}/v1/platform/tenants`, {
      method: 'POST',
      headers: { cookie: opCookie, origin: 'http://localhost:3001', 'content-type': 'application/json' },
      body: JSON.stringify({
        name: companyName,
        legalEntityName: 'It Opboot Pvt Ltd',
        states: ['MH'],
        payrollStartDate: '2026-04-01',
        cycle: { kind: 'CALENDAR_MONTH' },
      }),
    });
    const createText = await createRes.text();
    expect(createRes.status, createText).toBe(201);
    const created = JSON.parse(createText) as { tenantId?: string; id?: string; tenant?: { id: string } };
    createdTenantId = created.tenantId ?? created.id ?? created.tenant?.id ?? '';
    expect(createdTenantId).toBeTruthy();

    const pList2 = await fetch(`${baseUrl}/v1/platform/tenants`, { headers: { cookie: opCookie } });
    expect(((await pList2.json()) as { items: unknown[] }).items.length).toBeGreaterThanOrEqual(1);

    // 5. Switch exchanges operator cookie for a real tenant session and clears bootstrap cookie.
    const sw = await fetch(`${baseUrl}/v1/auth/switch-tenant`, {
      method: 'POST',
      headers: { cookie: opCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ tenantId: createdTenantId }),
    });
    const swText = await sw.text();
    expect(sw.status, swText).toBe(201);
    const swBody = JSON.parse(swText) as { switched: boolean; tenantId: string; roles: string[] };
    expect(swBody.switched).toBe(true);
    expect(swBody.tenantId).toBe(createdTenantId);
    expect(swBody.roles).toContain('hr.view');

    const swPairs = cookiePairs(sw);
    const sessionVal = cookieValueOf(swPairs, 'hrms_session');
    expect(sessionVal).toBeTruthy();
    const rawSetCookie = (sw.headers as unknown as { getSetCookie: () => string[] }).getSetCookie();
    expect(rawSetCookie.some((l) => l.startsWith('hrms_operator=;') || l.includes('hrms_operator="";'))).toBe(true);

    const sessionCookie = `hrms_session=${sessionVal}`;
    const empOnSession = await fetch(`${baseUrl}/v1/employees?pageSize=1`, {
      headers: { cookie: sessionCookie },
    });
    expect(empOnSession.status).toBe(200);

    // Switching to a company the operator cannot enter is still refused (403).
    const outsider = await owner.query<{ id: string }>(
      `SELECT id FROM tenants WHERE id <> $1 LIMIT 1`,
      [createdTenantId],
    );
    if (outsider.rows[0]) {
      const denied = await fetch(`${baseUrl}/v1/auth/switch-tenant`, {
        method: 'POST',
        headers: { cookie: opCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ tenantId: outsider.rows[0].id }),
      });
      expect(denied.status).toBe(403);
    }
  }, 60_000);
});
