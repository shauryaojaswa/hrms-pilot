import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { AppModule } from '../src/app.module.js';
import { testUserId } from './test-ids.js';

const OWNER_URL = process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const owner = new pg.Client({ connectionString: OWNER_URL });

let app: INestApplication;
let baseUrl: string;
let tenantA: string;
let tenantB: string;
let employeeA: string;
let employeeB: string;

let ADMIN_A: string;
let NONADMIN_A: string;
let BOUND_USER: string;

async function call(path: string, options: any = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (options.tenantId) headers['x-tenant-id'] = options.tenantId;
  if (options.userId) headers['x-user-id'] = options.userId;
  if (options.roles) headers['x-roles'] = options.roles.join(',');
  const res = await fetch(`${baseUrl}${path}`, { method: options.method ?? 'GET', headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) });
  const text = await res.text();
  return { status: res.status, json: text.length ? JSON.parse(text) : null };
}

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant('it_admin_a') AS id`)).rows[0].id;
  tenantB = (await owner.query(`SELECT provision_tenant('it_admin_b') AS id`)).rows[0].id;

  ADMIN_A = testUserId(tenantA, 1);
  NONADMIN_A = testUserId(tenantA, 2);
  BOUND_USER = testUserId(tenantA, 3);

  // legal entity + locations + employees
  const entityA = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'Entity A') RETURNING id`, [tenantA])).rows[0].id;
  const locA = (await owner.query(`INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'LocA','MH') RETURNING id`, [tenantA, entityA])).rows[0].id;
  employeeA = (await owner.query(`INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags) VALUES ($1,'E-A','Emp A','1990-01-01','MALE','2020-01-01',$2,'{}'::jsonb) RETURNING id`, [tenantA, locA])).rows[0].id;
  employeeB = (await owner.query(`INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags) VALUES ($1,'E-B','Emp B','1990-01-01','MALE','2020-01-01',$2,'{}'::jsonb) RETURNING id`, [tenantA, locA])).rows[0].id;

  // admin user unrestricted
  await owner.query(`INSERT INTO users (id, tenant_id, email, full_name, status) VALUES ($1,$2,$3,'admin','ACTIVE') ON CONFLICT (id) DO NOTHING`, [ADMIN_A, tenantA, ADMIN_A + '@test.com']);
  await owner.query(`INSERT INTO memberships (tenant_id, user_id, roles, scopes) VALUES ($1,$2,$3,'{}'::jsonb) ON CONFLICT (tenant_id,user_id) DO UPDATE SET roles=EXCLUDED.roles`, [tenantA, ADMIN_A, ['hr.view','hr.write']]);

  // non-admin user (employee-bound, hr.view only)
  await owner.query(`INSERT INTO users (id, tenant_id, email, full_name, status) VALUES ($1,$2,$3,'nonadmin','ACTIVE') ON CONFLICT (id) DO NOTHING`, [NONADMIN_A, tenantA, NONADMIN_A + '@test.com']);
  await owner.query(`INSERT INTO memberships (tenant_id, user_id, employee_id, roles, scopes) VALUES ($1,$2,$3,$4,'{}'::jsonb) ON CONFLICT (tenant_id,user_id) DO UPDATE SET employee_id=EXCLUDED.employee_id, roles=EXCLUDED.roles`, [tenantA, NONADMIN_A, employeeA, ['hr.view']]);

  // tenant B admin
  const ADMIN_B = testUserId(tenantB, 1);
  await owner.query(`INSERT INTO users (id, tenant_id, email, full_name, status) VALUES ($1,$2,$3,'adminb','ACTIVE') ON CONFLICT (id) DO NOTHING`, [ADMIN_B, tenantB, ADMIN_B + '@test.com']);
  await owner.query(`INSERT INTO memberships (tenant_id, user_id, roles, scopes) VALUES ($1,$2,$3,'{}'::jsonb) ON CONFLICT (tenant_id,user_id) DO UPDATE SET roles=EXCLUDED.roles`, [tenantB, ADMIN_B, ['hr.view','hr.write']]);

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.listen(0);
  baseUrl = `http://127.0.0.1:${app.getHttpServer().address().port}`;
}, 60000);

afterAll(async () => {
  await app?.close();
  await owner.query('SELECT purge_tenant($1)', [tenantA]);
  await owner.query('SELECT purge_tenant($1)', [tenantB]);
  await owner.end();
}, 60000);

describe('tenant admin', () => {
  it('non-admin is refused on every route', async () => {
    for (const path of ['/v1/admin/users', '/v1/admin/feature-flags']) {
      const r = await call(path, { tenantId: tenantA, userId: NONADMIN_A, roles: ['hr.view'] });
      expect(r.status).toBe(403);
    }
    const r2 = await call('/v1/admin/users', { method: 'POST', tenantId: tenantA, userId: NONADMIN_A, roles: ['hr.view'], body: { userId: BOUND_USER, fullName: 'x', roles: ['hr.view'] } });
    expect(r2.status).toBe(403);
    const r3 = await call(`/v1/admin/users/${BOUND_USER}`, { method: 'PATCH', tenantId: tenantA, userId: NONADMIN_A, roles: ['hr.view'], body: { status: 'DISABLED' } });
    expect(r3.status).toBe(403);
    const r4 = await call(`/v1/admin/users/${BOUND_USER}`, { method: 'DELETE', tenantId: tenantA, userId: NONADMIN_A, roles: ['hr.view'] });
    expect(r4.status).toBe(403);
    const r5 = await call('/v1/admin/feature-flags', { method: 'PATCH', tenantId: tenantA, userId: NONADMIN_A, roles: ['hr.view'], body: { flags: { bank_payment: true } } });
    expect(r5.status).toBe(403);
  });

  it('admin can list users', async () => {
    const r = await call('/v1/admin/users', { tenantId: tenantA, userId: ADMIN_A, roles: ['hr.view','hr.write'] });
    expect(r.status).toBe(200);
    expect(Array.isArray(r.json)).toBe(true);
  });

  it('bind user gives exact roles and scope', async () => {
    const r = await call('/v1/admin/users', { method: 'POST', tenantId: tenantA, userId: ADMIN_A, roles: ['hr.view','hr.write'], body: { userId: BOUND_USER, email: BOUND_USER + '@test.com', fullName: 'Bound', roles: ['hr.view'], employeeId: employeeA } });
    expect([200, 201]).toContain(r.status);
    // verify membership
    const m = await owner.query(`SELECT roles, employee_id, entity_id FROM memberships WHERE tenant_id=$1 AND user_id=$2`, [tenantA, BOUND_USER]);
    expect(m.rows[0].roles).toEqual(['hr.view']);
    expect(m.rows[0].employee_id).toBe(employeeA);
    expect(m.rows[0].entity_id).toBeNull();
  });

  it('bound user reads only own employee record', async () => {
    const ok = await call(`/v1/employees/${employeeA}`, { tenantId: tenantA, userId: BOUND_USER, roles: [] });
    expect([200, 404]).toContain(ok.status);
    const no = await call(`/v1/employees/${employeeB}`, { tenantId: tenantA, userId: BOUND_USER, roles: [] });
    expect([403, 404]).toContain(no.status);
  });

  it('deactivating user revokes sessions', async () => {
    // create a session row for bound user via owner
    const sid = 'sess-' + BOUND_USER;
    await owner.query(`INSERT INTO app_sessions (session_id, tenant_id, user_id, roles, expires_at) VALUES ($1,$2,$3,$4::jsonb, now() + interval '1 hour')`, [sid, tenantA, BOUND_USER, JSON.stringify(['hr.view'])]);
    const r = await call(`/v1/admin/users/${BOUND_USER}`, { method: 'PATCH', tenantId: tenantA, userId: ADMIN_A, roles: ['hr.view','hr.write'], body: { status: 'DISABLED' } });
    expect(r.status).toBe(200);
    const s = await owner.query(`SELECT revoked_at FROM app_sessions WHERE session_id=$1`, [sid]);
    expect(s.rows[0].revoked_at).not.toBeNull();
  });

  it('tenant B cannot see tenant A users', async () => {
    const ADMIN_B = testUserId(tenantB, 1);
    const r = await call('/v1/admin/users', { tenantId: tenantB, userId: ADMIN_B, roles: ['hr.view','hr.write'] });
    expect(r.status).toBe(200);
    const ids = (r.json as any[]).map((u) => u.userId);
    expect(ids).not.toContain(BOUND_USER);
    expect(ids).not.toContain(ADMIN_A);
  });

  it('access changes are audited', async () => {
    const c = await owner.query(`SELECT count(*)::int AS c FROM audit_log WHERE tenant_id=$1 AND action LIKE 'admin.%'`, [tenantA]);
    expect(c.rows[0].c).toBeGreaterThan(0);
  });

  it('feature flags read/write', async () => {
    const g = await call('/v1/admin/feature-flags', { tenantId: tenantA, userId: ADMIN_A, roles: ['hr.view','hr.write'] });
    expect(g.status).toBe(200);
    const p = await call('/v1/admin/feature-flags', { method: 'PATCH', tenantId: tenantA, userId: ADMIN_A, roles: ['hr.view','hr.write'], body: { flags: { bank_payment: true } } });
    expect(p.status).toBe(200);
    expect((p.json as any).bank_payment).toBe(true);
  });
});
