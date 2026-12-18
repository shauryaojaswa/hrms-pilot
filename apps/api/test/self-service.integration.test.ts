import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { AppModule } from '../src/app.module.js';
import { testUserId } from './test-ids.js';

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';

const owner = new pg.Client({ connectionString: OWNER_URL });

let app: INestApplication;
let baseUrl: string;
let tenantId: string;
let USER_SELF: string;
let USER_ADMIN: string;
let employeeA: string;
let employeeB: string;
let runId: string;

async function call(path: string, opts: any = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (opts.tenantId) headers['x-tenant-id'] = opts.tenantId;
  if (opts.userId) headers['x-user-id'] = opts.userId;
  if (opts.roles) headers['x-roles'] = opts.roles.join(',');
  const res = await fetch(`${baseUrl}${path}`, { method: opts.method ?? 'GET', headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

async function cleanupTenant(t: string) {
  await owner.query('SELECT purge_tenant($1)', [t]);
}

beforeAll(async () => {
  await owner.connect();
  tenantId = (await owner.query(`SELECT provision_tenant('it_self_service') AS id`)).rows[0].id;
  // This file's own users, derived from the tenant: no two test files claim
  // the same id, so they cannot quietly interfere with each other.
  USER_SELF = testUserId(tenantId, 1);
  USER_ADMIN = testUserId(tenantId, 2);

  const entity = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'IT') RETURNING id`, [tenantId])).rows[0].id;
  const location = (await owner.query(`INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'Mumbai','MH') RETURNING id`, [tenantId, entity])).rows[0].id;

  employeeA = (await owner.query(`INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags) VALUES ($1,'E-A','Employee A','1990-01-01','MALE','2020-01-01',$2,'{}'::jsonb) RETURNING id`, [tenantId, location])).rows[0].id;
  employeeB = (await owner.query(`INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags) VALUES ($1,'E-B','Employee B','1990-01-01','MALE','2020-01-01',$2,'{}'::jsonb) RETURNING id`, [tenantId, location])).rows[0].id;

  await owner.query(`INSERT INTO users (tenant_id, id, full_name, email) VALUES ($1,$2,'Self User','self@test.com')`, [tenantId, USER_SELF]);
  await owner.query(`INSERT INTO memberships (tenant_id, user_id, employee_id, roles) VALUES ($1,$2,$3,$4)`, [tenantId, USER_SELF, employeeA, []]);

  await owner.query(`INSERT INTO users (tenant_id, id, full_name, email) VALUES ($1,$2,'Admin User','admin@test.com')`, [tenantId, USER_ADMIN]);
  await owner.query(`INSERT INTO memberships (tenant_id, user_id, roles) VALUES ($1,$2,$3)`, [tenantId, USER_ADMIN, ['hr.view','payroll.view']]);

  // payroll period + run + statements for both employees
  const period = (await owner.query(`INSERT INTO payroll_periods (tenant_id, year, month, start_date, end_date) VALUES ($1,2026,11,'2026-11-01','2026-11-30') RETURNING id`, [tenantId])).rows[0].id;
  runId = (await owner.query(`INSERT INTO payroll_runs (tenant_id, period_id, entity_id, status, engine_version) VALUES ($1,$2,$3,'COMPUTED','test') RETURNING id`, [tenantId, period, entity])).rows[0].id;
  await owner.query(`INSERT INTO payroll_statements (tenant_id, run_id, employee_id, gross_paisa, deductions_paisa, net_paisa, output_hash) VALUES ($1,$2,$3,100000,10000,90000,'h')`, [tenantId, runId, employeeA]);
  await owner.query(`INSERT INTO payroll_statements (tenant_id, run_id, employee_id, gross_paisa, deductions_paisa, net_paisa, output_hash) VALUES ($1,$2,$3,200000,20000,180000,'h')`, [tenantId, runId, employeeB]);

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 60000);

afterAll(async () => {
  await app?.close();
  await cleanupTenant(tenantId);
  await owner.end();
}, 60000);

describe('self-service', () => {
  it('self-bound user gets own record from /me', async () => {
    const r = await call('/v1/employees/me', { tenantId, userId: USER_SELF, roles: [] });
    expect(r.status).toBe(200);
    expect(r.json.id).toBe(employeeA);
  });

  it('unbound admin is refused by /me', async () => {
    const r = await call('/v1/employees/me', { tenantId, userId: USER_ADMIN, roles: [] });
    expect(r.status).toBe(403);
  });

  it('self-bound user refused reading other employee', async () => {
    const r = await call(`/v1/employees/${employeeB}`, { tenantId, userId: USER_SELF, roles: [] });
    expect(r.status).toBe(403);
  });

  it('self-bound user refused payslip of other', async () => {
    const r = await call(`/v1/payroll/payslips/${employeeB}`, { tenantId, userId: USER_SELF, roles: [] });
    expect(r.status).toBe(403);
  });

  it('self-bound user refused attendance of other', async () => {
    const r = await call(`/v1/attendance/sheet?employeeId=${employeeB}`, { tenantId, userId: USER_SELF, roles: [] });
    expect(r.status).toBe(403);
  });

  it('self-bound user refused leave balance of other', async () => {
    const r = await call(`/v1/leave/balance?employeeId=${employeeB}`, { tenantId, userId: USER_SELF, roles: [] });
    expect(r.status).toBe(403);
  });

  it('self-bound user refused salary versions of other', async () => {
    const r = await call(`/v1/employees/${employeeB}/salary-versions`, { tenantId, userId: USER_SELF, roles: [] });
    expect(r.status).toBe(403);
  });

  it('payslip list contains only caller own runs', async () => {
    const r = await call('/v1/payroll/payslips', { tenantId, userId: USER_SELF, roles: [] });
    expect(r.status).toBe(200);
    expect(r.json.items.length).toBe(1);
    expect(r.json.items[0].runId).toBe(runId);
  });

  it('payslip list for other employee refused', async () => {
    const r = await call(`/v1/payroll/payslips?employeeId=${employeeB}`, { tenantId, userId: USER_SELF, roles: [] });
    expect(r.status).toBe(403);
  });
});
