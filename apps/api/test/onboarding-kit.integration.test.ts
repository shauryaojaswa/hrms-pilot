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
let USER_ADMIN_A: string;
let USER_ADMIN_B: string;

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
  tenantA = (await owner.query(`SELECT provision_tenant('it_onboard_a') AS id`)).rows[0].id;
  tenantB = (await owner.query(`SELECT provision_tenant('it_onboard_b') AS id`)).rows[0].id;
  USER_ADMIN_A = testUserId(tenantA, 1);
  USER_ADMIN_B = testUserId(tenantB, 1);

  for (const [uid, tid] of [[USER_ADMIN_A, tenantA], [USER_ADMIN_B, tenantB]]) {
    await owner.query(`INSERT INTO users (id, tenant_id, email, full_name, status) VALUES ($1,$2,$3,'admin','ACTIVE') ON CONFLICT (id) DO NOTHING`, [uid, tid, uid + '@test.com']);
    await owner.query(`INSERT INTO memberships (tenant_id, user_id, roles, scopes) VALUES ($1,$2,$3,'{}'::jsonb) ON CONFLICT (tenant_id,user_id) DO UPDATE SET roles=EXCLUDED.roles`, [tid, uid, ['hr.write']]);
  }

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

const TEMPLATE = {
  name: 'T1',
  legalEntities: [{ name: 'Entity 1' }],
  workLocations: [{ name: 'Loc 1', entityName: 'Entity 1', stateCode: 'MH' }],
  departments: [{ name: 'Engineering' }],
  designations: [{ name: 'Engineer' }],
  salaryStructures: [{ name: 'Default', components: [{ code: 'BASIC', label: 'Basic', kind: 'EARNING' }] }],
  leaveTypes: [{ code: 'CL', name: 'Casual', isPaid: true, annualQuota: 12, carryForward: false }],
  shifts: [{ name: 'General', locationName: 'Loc 1', startTime: '09:00', endTime: '18:00', crossesMidnight: false }],
  holidays: [{ name: 'Republic Day', locationName: 'Loc 1', date: '2026-01-26' }],
  statutoryRegistrations: [{ entityName: 'Entity 1', type: 'PF', number: 'PF123' }],
  users: [],
  featureFlags: { bank_payment: false },
};

describe('onboarding kit', () => {
  it('creates setup and counts say so', async () => {
    const r = await call('/v1/onboarding/templates', { method: 'POST', tenantId: tenantA, userId: USER_ADMIN_A, roles: ['hr.write'], body: TEMPLATE });
    expect(r.status).toBe(201);
    const apply = await call('/v1/onboarding/apply', { method: 'POST', tenantId: tenantA, userId: USER_ADMIN_A, roles: ['hr.write'], body: { template: TEMPLATE } });
    expect(apply.status).toBe(201);
    expect(apply.json.created.legalEntities).toBe(1);
    expect(apply.json.created.workLocations).toBe(1);
    expect(apply.json.created.leaveTypes).toBe(1);
    expect(apply.json.refused).toBe(0);
  });

  it('applying twice creates nothing second time (skipped)', async () => {
    const apply2 = await call('/v1/onboarding/apply', { method: 'POST', tenantId: tenantA, userId: USER_ADMIN_A, roles: ['hr.write'], body: { template: TEMPLATE } });
    expect(apply2.status).toBe(201);
    expect(apply2.json.created.legalEntities).toBe(0);
    expect(apply2.json.skipped.legalEntities).toBe(1);
  });

  it('bad item produces row-level error and good items land', async () => {
    const tpl = { ...TEMPLATE, name: 'T2', legalEntities: [{ name: 'Entity 2' }], workLocations: [{ name: 'Loc 2', entityName: 'Entity 2', stateCode: 'MH' }], statutoryRegistrations: [{ entityName: 'Missing Entity', type: 'PF', number: 'X' }] };
    const apply = await call('/v1/onboarding/apply', { method: 'POST', tenantId: tenantA, userId: USER_ADMIN_A, roles: ['hr.write'], body: { template: tpl } });
    expect(apply.status).toBe(201);
    expect(apply.json.errors.length).toBeGreaterThan(0);
    expect(apply.json.errors[0].item).toContain('Missing Entity');
    // good items land
    expect(apply.json.created.legalEntities).toBe(1);
  });

  it('unknown key is refused', async () => {
    const tpl = { ...TEMPLATE, name: 'T3', fooBar: 1 };
    const apply = await call('/v1/onboarding/apply', { method: 'POST', tenantId: tenantA, userId: USER_ADMIN_A, roles: ['hr.write'], body: { template: tpl } });
    expect(apply.status).toBe(201);
    expect(apply.json.errors.some((e: any) => e.item.includes('fooBar'))).toBe(true);
  });

  it('tenant A template cannot touch tenant B', async () => {
    // save template in A
    await call('/v1/onboarding/templates', { method: 'POST', tenantId: tenantA, userId: USER_ADMIN_A, roles: ['hr.write'], body: TEMPLATE });
    const listB = await call('/v1/onboarding/templates', { tenantId: tenantB, userId: USER_ADMIN_B, roles: ['hr.write'] });
    expect(listB.status).toBe(200);
    expect(listB.json.length).toBe(0);
  });

  it('users bound get exactly roles/scopes', async () => {
    const uid = testUserId(tenantA, 9);
    const tpl = { ...TEMPLATE, name: 'T4', users: [{ userId: uid, email: uid + '@test.com', fullName: 'U', roles: ['hr.view'] }] };
    const apply = await call('/v1/onboarding/apply', { method: 'POST', tenantId: tenantA, userId: USER_ADMIN_A, roles: ['hr.write'], body: { template: tpl } });
    expect(apply.status).toBe(201);
    expect(apply.json.created.users).toBe(1);
    // verify membership
    const m = await owner.query(`SELECT roles, employee_id, entity_id FROM memberships WHERE tenant_id=$1 AND user_id=$2`, [tenantA, uid]);
    expect(m.rows[0].roles).toEqual(['hr.view']);
    expect(m.rows[0].employee_id).toBeNull();
    expect(m.rows[0].entity_id).toBeNull();
  });

  it('every change audited', async () => {
    const cnt = await owner.query(`SELECT count(*)::int AS c FROM audit_log WHERE tenant_id=$1 AND action LIKE 'onboarding.%'`, [tenantA]);
    expect(cnt.rows[0].c).toBeGreaterThan(0);
  });
});

