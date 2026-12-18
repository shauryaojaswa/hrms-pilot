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

let USER_1: string;
let USER_2: string;

async function call(path: string, options: any = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (options.tenantId) headers['x-tenant-id'] = options.tenantId;
  if (options.userId) headers['x-user-id'] = options.userId;
  if (options.roles) headers['x-roles'] = options.roles.join(',');
  const response = await fetch(`${baseUrl}${path}`, { method: options.method ?? 'GET', headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) });
  const text = await response.text();
  return { status: response.status, json: text.length > 0 ? JSON.parse(text) : null };
}

async function cleanupTenant(tenantId: string) {
  await owner.query('SELECT purge_tenant($1)', [tenantId]);
}

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant('it_priv_tenant_a') AS id`)).rows[0].id;
  // This file's own users, derived from the tenant: no two test files claim
  // the same id, so they cannot quietly interfere with each other.
  USER_1 = testUserId(tenantA, 1);
  USER_2 = testUserId(tenantA, 2);
  tenantB = (await owner.query(`SELECT provision_tenant('it_priv_tenant_b') AS id`)).rows[0].id;

  const entity = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'P Pvt Ltd') RETURNING id`, [tenantA])).rows[0].id;
  const location = (await owner.query(`INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1, $2, 'P Mumbai', 'MH') RETURNING id`, [tenantA, entity])).rows[0].id;
  employeeA = (await owner.query(`INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags) VALUES ($1, 'P-E1', 'Privacy Emp', '1990-01-01', 'MALE', '2020-01-01', $2, '{}'::jsonb) RETURNING id`, [tenantA, location])).rows[0].id;

  // punches
  await owner.query(`INSERT INTO attendance_punches (tenant_id, employee_id, device_punch_id, punch_type, occurred_at) VALUES ($1,$2,'dp1','IN', now())`, [tenantA, employeeA]);
  await owner.query(`INSERT INTO attendance_punches (tenant_id, employee_id, device_punch_id, punch_type, occurred_at) VALUES ($1,$2,'dp2','OUT', now())`, [tenantA, employeeA]);

  // payroll record (run + statement) to prove retention
  const period = (await owner.query(`INSERT INTO payroll_periods (tenant_id, year, month, start_date, end_date) VALUES ($1, 2026, 11, '2026-11-01', '2026-11-30') RETURNING id`, [tenantA])).rows[0].id;
  const run = (await owner.query(`INSERT INTO payroll_runs (tenant_id, period_id, entity_id, status, engine_version) VALUES ($1,$2,$3,'LOCKED','test') RETURNING id`, [tenantA, period, entity])).rows[0].id;
  await owner.query(`INSERT INTO payroll_statements (tenant_id, run_id, employee_id, gross_paisa, deductions_paisa, net_paisa, output_hash) VALUES ($1,$2,$3,1000,100,900,'h')`, [tenantA, run, employeeA]);

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 60_000);

afterAll(async () => {
  await app?.close();
  await cleanupTenant(tenantA);
  await cleanupTenant(tenantB);
  await owner.end();
}, 60_000);

describe('privacy', () => {
  it('notice history is append-only', async () => {
    const r1 = await call('/v1/privacy/notices', { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'], body: { version: 1, text: 'notice v1', effectiveFrom: '2026-01-01' } });
    expect(r1.status).toBe(201);
    const r2 = await call('/v1/privacy/notices', { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'], body: { version: 2, text: 'notice v2', effectiveFrom: '2026-06-01' } });
    expect(r2.status).toBe(201);
    const list = await call('/v1/privacy/notices', { tenantId: tenantA, userId: USER_1, roles: ['hr.view'] });
    expect(list.json.items.length).toBe(2);
  });

  it('consent records the notice version', async () => {
    const notices = await call('/v1/privacy/notices', { tenantId: tenantA, userId: USER_1, roles: ['hr.view'] });
    const n = notices.json.items[0];
    const c = await call('/v1/privacy/consents', { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'], body: { employeeId: employeeA, purpose: 'payroll processing', noticeId: n.id, noticeVersion: n.version, method: 'web' } });
    expect(c.status).toBe(201);
    expect(c.json.notice_version).toBe(n.version);
  });

  it('withdrawal is recorded, not deleted', async () => {
    const consents = await call(`/v1/privacy/consents?employeeId=${employeeA}`, { tenantId: tenantA, userId: USER_1, roles: ['hr.view'] });
    const c = consents.json.items[0];
    const w = await call('/v1/privacy/consents/withdraw', { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'], body: { consentId: c.id, reason: 'no longer', effect: 'processing stops' } });
    expect(w.status).toBe(201);
    const after = await call(`/v1/privacy/consents?employeeId=${employeeA}`, { tenantId: tenantA, userId: USER_1, roles: ['hr.view'] });
    expect(after.json.items.length).toBe(1); // consent row still there
    expect(after.json.items[0].withdrawal_id).toBeTruthy();
  });

  it('access answer lists what is held', async () => {
    const h = await call(`/v1/privacy/employees/${employeeA}/hold`, { tenantId: tenantA, userId: USER_1, roles: ['hr.view'] });
    expect(h.status).toBe(200);
    expect(h.json.employee.id).toBe(employeeA);
    expect(h.json.punchesCount).toBe(2);
    expect(Array.isArray(h.json.payrollStatements)).toBe(true);
  });

  it('erasure request erases punches but keeps payroll records and says why', async () => {
    const beforePunches = await owner.query(`SELECT count(*)::int AS n FROM attendance_punches WHERE tenant_id = $1 AND employee_id = $2`, [tenantA, employeeA]);
    const beforeStmts = await owner.query(`SELECT count(*)::int AS n FROM payroll_statements WHERE tenant_id = $1 AND employee_id = $2`, [tenantA, employeeA]);
    const req = await call('/v1/privacy/requests', { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'], body: { employeeId: employeeA, requestType: 'ERASURE' } });
    expect(req.status).toBe(201);
    const res = await call(`/v1/privacy/requests/${req.json.id}/resolve`, { method: 'POST', tenantId: tenantA, userId: USER_2, roles: ['hr.write'], body: { status: 'COMPLETED' } });
    expect(res.status).toBe(201);
    expect(res.json.status).toBe('COMPLETED');
    const resolution = res.json.resolution;
    expect(Array.isArray(resolution.erased)).toBe(true);
    expect(resolution.erased.join(' ')).toMatch(/punch/i);
    expect(resolution.kept.join(' ')).toMatch(/payroll/i);
    expect(resolution.reason).toBeTruthy();
    expect(resolution.law).toBeTruthy();
    const afterPunches = await owner.query(`SELECT count(*)::int AS n FROM attendance_punches WHERE tenant_id = $1 AND employee_id = $2`, [tenantA, employeeA]);
    const afterStmts = await owner.query(`SELECT count(*)::int AS n FROM payroll_statements WHERE tenant_id = $1 AND employee_id = $2`, [tenantA, employeeA]);
    expect(afterPunches.rows[0].n).toBe(0);
    expect(afterStmts.rows[0].n).toBe(beforeStmts.rows[0].n);
    expect(beforePunches.rows[0].n).toBe(2);
  });

  it('tenant B cannot see tenant A consents or requests', async () => {
    const c = await call(`/v1/privacy/consents?employeeId=${employeeA}`, { tenantId: tenantB, userId: USER_2, roles: ['hr.view'] });
    // employee doesn't exist in B; should be empty
    expect(c.json.items.length).toBe(0);
    const r = await call('/v1/privacy/requests', { tenantId: tenantB, userId: USER_2, roles: ['hr.view'] });
    expect(r.json.items.length).toBe(0);
  });
});