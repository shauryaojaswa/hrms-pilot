import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { AppModule } from '../src/app.module.js';
import { clearScopeCache } from '../src/tenancy/scope.js';
import { testUserId } from './test-ids.js';

const OWNER_URL = process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const owner = new pg.Client({ connectionString: OWNER_URL });

let app: INestApplication;
let baseUrl: string;
let tenantA: string;
let tenantB: string;
let employeeA: string;
let employeeB: string;
let entityA: string;
let entityB: string;
let runA: string;
let runB: string;

let USER_SELF: string;
let USER_MGR: string;
let USER_ADMIN: string;

async function call(path: string, options: any = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (options.tenantId) headers['x-tenant-id'] = options.tenantId;
  if (options.userId) headers['x-user-id'] = options.userId;
  if (options.roles) headers['x-roles'] = options.roles.join(',');
  if (options.employeeId) headers['x-employee-id'] = options.employeeId;
  if (options.entityIds) headers['x-entity-ids'] = options.entityIds.join(',');
  const res = await fetch(`${baseUrl}${path}`, { method: options.method ?? 'GET', headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) });
  const text = await res.text();
  return { status: res.status, json: text.length ? JSON.parse(text) : null };
}

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant('it_access_a') AS id`)).rows[0].id;
  // This file's own users, derived from the tenant: no two test files claim
  // the same id, so they cannot quietly interfere with each other.
  USER_SELF = testUserId(tenantA, 1);
  USER_MGR = testUserId(tenantA, 2);
  USER_ADMIN = testUserId(tenantA, 3);
  tenantB = (await owner.query(`SELECT provision_tenant('it_access_b') AS id`)).rows[0].id;

  // entities
  entityA = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'Entity A') RETURNING id`, [tenantA])).rows[0].id;
  entityB = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'Entity B') RETURNING id`, [tenantA])).rows[0].id;

  const locA = (await owner.query(`INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'LocA','MH') RETURNING id`, [tenantA, entityA])).rows[0].id;
  const locB = (await owner.query(`INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'LocB','MH') RETURNING id`, [tenantA, entityB])).rows[0].id;

  employeeA = (await owner.query(`INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags) VALUES ($1,'E-A','Emp A','1990-01-01','MALE','2020-01-01',$2,'{}'::jsonb) RETURNING id`, [tenantA, locA])).rows[0].id;
  employeeB = (await owner.query(`INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags) VALUES ($1,'E-B','Emp B','1990-01-01','MALE','2020-01-01',$2,'{}'::jsonb) RETURNING id`, [tenantA, locB])).rows[0].id;

  // users + memberships: the scope comes from the membership, never from a
  // header - the header is a development convenience only.
  for (const [uid, eid, ent] of [[USER_SELF, employeeA, null], [USER_MGR, null, entityA]] as any) {
    await owner.query(`INSERT INTO users (id, tenant_id, email, full_name, status) VALUES ($1,$2,$3,'u','ACTIVE') ON CONFLICT (id) DO NOTHING`, [uid, tenantA, uid + '@test.com']);
    await owner.query(
      `INSERT INTO memberships (tenant_id, user_id, employee_id, entity_id, roles, scopes)
       VALUES ($1,$2,$3,$4,$5,'{}'::jsonb)
       ON CONFLICT (tenant_id,user_id) DO UPDATE
         SET employee_id = EXCLUDED.employee_id, entity_id = EXCLUDED.entity_id, roles = EXCLUDED.roles`,
      [tenantA, uid, eid, ent, uid === USER_SELF ? ['hr.view'] : ['payroll.view', 'payroll.run', 'payroll.approve']],
    );
  }
  await owner.query(`INSERT INTO users (id, tenant_id, email, full_name, status) VALUES ($1,$2,$3,'admin','ACTIVE') ON CONFLICT (id) DO NOTHING`, [USER_ADMIN, tenantA, USER_ADMIN + '@test.com']);
  await owner.query(`INSERT INTO memberships (tenant_id, user_id, roles, scopes) VALUES ($1,$2,$3,'{}'::jsonb) ON CONFLICT (tenant_id,user_id) DO UPDATE SET roles=EXCLUDED.roles`, [tenantA, USER_ADMIN, ['hr.view','hr.write','payroll.view','payroll.run','payroll.approve']]);

  // payroll run in entity A and B
  const period = (await owner.query(`INSERT INTO payroll_periods (tenant_id, year, month, start_date, end_date) VALUES ($1,2026,10,'2026-10-01','2026-10-31') RETURNING id`, [tenantA])).rows[0].id;
  runA = (await owner.query(`INSERT INTO payroll_runs (tenant_id, period_id, entity_id, status, engine_version, created_by) VALUES ($1,$2,$3,'COMPUTED','v1',$4) RETURNING id`, [tenantA, period, entityA, USER_ADMIN])).rows[0].id;
  runB = (await owner.query(`INSERT INTO payroll_runs (tenant_id, period_id, entity_id, status, engine_version, created_by) VALUES ($1,$2,$3,'COMPUTED','v1',$4) RETURNING id`, [tenantA, period, entityB, USER_ADMIN])).rows[0].id;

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

describe('access scope', () => {
  it('self reads own salary versions', async () => {
    const r = await call(`/v1/employees/${employeeA}/salary-versions`, { tenantId: tenantA, userId: USER_SELF, roles: [] });
    expect(r.status).toBe(200);
  });
  it('self refused other employee salary versions', async () => {
    const r = await call(`/v1/employees/${employeeB}/salary-versions`, { tenantId: tenantA, userId: USER_SELF, roles: [] });
    expect(r.status).toBe(403);
  });
  it('manager A lists only entity A runs', async () => {
    const r = await call(`/v1/payroll/runs`, { tenantId: tenantA, userId: USER_MGR, roles: ['payroll.view'] });
    // entity scope via membership
    expect(r.status).toBe(200);
  });
  it('manager A lists only entity A runs, never entity B', async () => {
    const r = await call(`/v1/payroll/runs`, { tenantId: tenantA, userId: USER_MGR, roles: ['payroll.view'] });
    expect(r.status).toBe(200);
    const ids = (r.json.items ?? []).map((x: any) => x.runId);
    expect(ids).toContain(runA);
    expect(ids).not.toContain(runB);
  });
  it('tenant B cannot reach tenant A', async () => {
    const r = await call(`/v1/payroll/runs`, { tenantId: tenantB, userId: USER_ADMIN, roles: ['payroll.view'] });
    expect(r.status).toBe(200);
    expect((r.json.items ?? []).length).toBe(0);
  });

  it('a free-form scopes bag cannot widen an employee binding to another employee', async () => {
    // The self service bound USER_SELF to employeeA. A scopes bag naming
    // employeeB must not turn "read my own payslips" into "read someone else's".
    await owner.query(
      `UPDATE memberships SET scopes = $4::jsonb WHERE tenant_id = $1 AND user_id = $2 AND employee_id = $3`,
      [tenantA, USER_SELF, employeeA, JSON.stringify({ employeeId: employeeB })],
    );
    clearScopeCache();
    try {
      const own = await call(`/v1/employees/${employeeA}/salary-versions`, { tenantId: tenantA, userId: USER_SELF, roles: [] });
      expect(own.status).toBe(200);
      const other = await call(`/v1/employees/${employeeB}/salary-versions`, { tenantId: tenantA, userId: USER_SELF, roles: [] });
      expect(other.status).toBe(403);
    } finally {
      await owner.query(
        `UPDATE memberships SET scopes = '{}'::jsonb WHERE tenant_id = $1 AND user_id = $2`,
        [tenantA, USER_SELF],
      );
      clearScopeCache();
    }
  });

  it('a free-form scopes bag cannot widen the legal entities a manager may run payroll for', async () => {
    // USER_MGR's membership is bound to entityA. Every shape the old code
    // honoured (entityIds / entities / entityId) now points at entityB.
    await owner.query(
      `UPDATE memberships SET scopes = $3::jsonb WHERE tenant_id = $1 AND user_id = $2`,
      [tenantA, USER_MGR, JSON.stringify({ entityIds: [entityB], entities: [entityB], entityId: entityB })],
    );
    clearScopeCache();
    try {
      const r = await call(`/v1/payroll/runs`, { tenantId: tenantA, userId: USER_MGR, roles: ['payroll.view'] });
      expect(r.status).toBe(200);
      const ids = (r.json.items ?? []).map((x: any) => x.runId);
      expect(ids).toContain(runA);
      expect(ids).not.toContain(runB);
    } finally {
      await owner.query(
        `UPDATE memberships SET scopes = '{}'::jsonb WHERE tenant_id = $1 AND user_id = $2`,
        [tenantA, USER_MGR],
      );
      clearScopeCache();
    }
  });
});