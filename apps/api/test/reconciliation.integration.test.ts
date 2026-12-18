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
let runId: string;

let USER_1: string;
let USER_2: string;

const COMPONENTS = {
  components: [
    { code: 'BASIC', name: 'Basic', kind: 'EARNING', source: 'FIXED', rounding: 'PAISE_HALF_UP', prorate: true, balancing: false, character: 'BASIC', exemptUnder: 'NONE' },
    { code: 'SPECIAL_ALLOWANCE', name: 'Special Allowance', kind: 'EARNING', source: 'FIXED', rounding: 'PAISE_HALF_UP', prorate: true, balancing: false, character: 'SPECIAL_ALLOWANCE', exemptUnder: 'NONE' },
  ],
  monthly: { BASIC: '1500000', SPECIAL_ALLOWANCE: '900000' },
};

async function call(path: string, options: any = {}): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (options.tenantId) headers['x-tenant-id'] = options.tenantId;
  if (options.userId) headers['x-user-id'] = options.userId;
  if (options.roles) headers['x-roles'] = options.roles.join(',');
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  return { status: response.status, json: text.length > 0 ? JSON.parse(text) : null };
}

async function cleanupTenant(tenantId: string) {
  await owner.query('SELECT purge_tenant($1)', [tenantId]);
}

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant('it_rec_a') AS id`)).rows[0].id;
  // This file's own users, derived from the tenant: no two test files claim
  // the same id, so they cannot quietly interfere with each other.
  USER_1 = testUserId(tenantA, 1);
  USER_2 = testUserId(tenantA, 2);
  tenantB = (await owner.query(`SELECT provision_tenant('it_rec_b') AS id`)).rows[0].id;

  const entity = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'IT Pvt Ltd') RETURNING id`, [tenantA])).rows[0].id;
  const location = (await owner.query(`INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1, $2, 'IT Mumbai', 'MH') RETURNING id`, [tenantA, entity])).rows[0].id;
  employeeA = (await owner.query(
    `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags)
     VALUES ($1, 'IT-E1', 'Integration Test Employee', '1990-01-01', 'MALE', '2020-01-01', $2, '{"pf": true, "pfEps": true, "esi": false, "gratuityEligible": true, "bonusDaysWorkedInYear": 240}'::jsonb) RETURNING id`,
    [tenantA, location],
  )).rows[0].id;
  const structure = (await owner.query(`INSERT INTO salary_structures (tenant_id, name, status) VALUES ($1, 'IT Standard', 'PUBLISHED') RETURNING id`, [tenantA])).rows[0].id;
  await owner.query(
    `INSERT INTO employee_salary_versions (tenant_id, employee_id, structure_id, ctc_paisa, components, valid_from)
     VALUES ($1, $2, $3, 2400000, $4::jsonb, '2026-01-01')`,
    [tenantA, employeeA, structure, JSON.stringify(COMPONENTS)],
  );
  for (let day = 1; day <= 30; day++) {
    const date = `2026-11-${String(day).padStart(2, '0')}`;
    const status = day <= 22 ? 'PRESENT' : 'WEEKLY_OFF';
    await owner.query(
      `INSERT INTO attendance_days (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version)
       VALUES ($1, $2, $3, $4, $5, 0, 'test')`,
      [tenantA, employeeA, date, status, status === 'PRESENT' ? 480 : 0],
    );
  }

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.listen(0);
  baseUrl = `http://127.0.0.1:${app.getHttpServer().address().port}`;

  const res = await call('/v1/payroll/runs?sync=true', {
    method: 'POST',
    tenantId: tenantA,
    userId: USER_1,
    roles: ['payroll.run'],
    body: { period: { periodStart: '2026-11-01', periodEnd: '2026-11-30', financialYear: '2026-27' }, employeeIds: [employeeA] },
  });
  expect(res.status).toBe(201);
  runId = res.json.runId;
}, 120_000);

afterAll(async () => {
  await app?.close();
  await cleanupTenant(tenantA);
  await cleanupTenant(tenantB);
  await owner.end();
}, 60_000);

describe('reconciliation', () => {
  it('identical file produces no differences', async () => {
    const detail = await call(`/v1/payroll/runs/${runId}`, { tenantId: tenantA, userId: USER_1, roles: ['payroll.view', 'payroll.run'] });
    expect(detail.status).toBe(200);
    const stmt = detail.json.statements[0];
    // aggregate lines by component
    const agg: Record<string, bigint> = {};
    for (const l of detail.json.lines) {
      agg[l.component_code] = (agg[l.component_code] ?? 0n) + BigInt(l.amount_paisa);
    }
    const header = ['employee_code', 'gross_paisa', 'net_paisa', ...Object.keys(agg)];
    const row = ['IT-E1', String(stmt.gross_paisa), String(stmt.net_paisa), ...Object.keys(agg).map((c) => String(agg[c]))];
    const csv = header.join(',') + '\n' + row.join(',') + '\n';

    const imp = await call('/v1/reconciliation/imports', { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['payroll.run'], body: { runId, fileName: 'incumbent.csv', csv } });
    expect(imp.status).toBe(201);
    const importId = imp.json.id;

    const cmp = await call(`/v1/reconciliation/imports/${importId}/compare`, { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['payroll.run'] });
    expect([200, 201]).toContain(cmp.status);
    expect(cmp.json.differences).toBe(0);

    const report = await call(`/v1/reconciliation/imports/${importId}/report`, { tenantId: tenantA, userId: USER_1, roles: ['payroll.view'] });
    expect(report.status).toBe(200);
    expect(report.json.differences.length).toBe(0);
  });

  it('one wrong component amount produces one difference with right paise diff', async () => {
    const detail = await call(`/v1/payroll/runs/${runId}`, { tenantId: tenantA, userId: USER_1, roles: ['payroll.view', 'payroll.run'] });
    const stmt = detail.json.statements[0];
    const agg: Record<string, bigint> = {};
    for (const l of detail.json.lines) {
      agg[l.component_code] = (agg[l.component_code] ?? 0n) + BigInt(l.amount_paisa);
    }
    const keys = Object.keys(agg);
    // change first component by +100 paise
    const wrong = { ...agg };
    wrong[keys[0]!] = wrong[keys[0]!]! + 100n;
    const header = ['employee_code', 'gross_paisa', 'net_paisa', ...keys];
    const row = ['IT-E1', String(stmt.gross_paisa), String(stmt.net_paisa), ...keys.map((c) => String(wrong[c]))];
    const csv = header.join(',') + '\n' + row.join(',') + '\n';

    const imp = await call('/v1/reconciliation/imports', { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['payroll.run'], body: { runId, fileName: 'wrong.csv', csv } });
    expect(imp.status).toBe(201);
    const importId = imp.json.id;
    const cmp = await call(`/v1/reconciliation/imports/${importId}/compare`, { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['payroll.run'] });
    expect(cmp.json.differences).toBe(1);
    const report = await call(`/v1/reconciliation/imports/${importId}/report`, { tenantId: tenantA, userId: USER_1, roles: ['payroll.view'] });
    const d = report.json.differences[0];
    expect(BigInt(d.differencePaise)).toBe(-100n); 
  });

  it('employee missing from incumbent produces a difference', async () => {
    const csv = 'employee_code,gross_paisa,net_paisa\nGHOST,0,0\n';
    const imp = await call('/v1/reconciliation/imports', { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['payroll.run'], body: { runId, fileName: 'missing.csv', csv } });
    expect(imp.status).toBe(201);
    const importId = imp.json.id;
    const cmp = await call(`/v1/reconciliation/imports/${importId}/compare`, { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['payroll.run'] });
    expect(cmp.json.differences).toBeGreaterThanOrEqual(1);
  });

  it('tenant cannot see another tenant reconciliation', async () => {
    const csv = 'employee_code,gross_paisa,net_paisa\nIT-E1,0,0\n';
    const imp = await call('/v1/reconciliation/imports', { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['payroll.run'], body: { runId, fileName: 'x.csv', csv } });
    const importId = imp.json.id;
    const r = await call(`/v1/reconciliation/imports/${importId}/report`, { tenantId: tenantB, userId: USER_2, roles: ['payroll.view'] });
    expect([403, 404]).toContain(r.status);
  });

  it('report hash changes when classification changes', async () => {
    const detail = await call(`/v1/payroll/runs/${runId}`, { tenantId: tenantA, userId: USER_1, roles: ['payroll.view', 'payroll.run'] });
    const stmt = detail.json.statements[0];
    const agg: Record<string, bigint> = {};
    for (const l of detail.json.lines) {
      agg[l.component_code] = (agg[l.component_code] ?? 0n) + BigInt(l.amount_paisa);
    }
    const keys = Object.keys(agg);
    const wrong = { ...agg };
    wrong[keys[0]!] = wrong[keys[0]!]! + 50n;
    const header = ['employee_code', 'gross_paisa', 'net_paisa', ...keys];
    const row = ['IT-E1', String(stmt.gross_paisa), String(stmt.net_paisa), ...keys.map((c) => String(wrong[c]))];
    const csv = header.join(',') + '\n' + row.join(',') + '\n';
    const imp = await call('/v1/reconciliation/imports', { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['payroll.run'], body: { runId, fileName: 'h.csv', csv } });
    const importId = imp.json.id;
    await call(`/v1/reconciliation/imports/${importId}/compare`, { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['payroll.run'] });
    const r1 = await call(`/v1/reconciliation/imports/${importId}/report`, { tenantId: tenantA, userId: USER_1, roles: ['payroll.view'] });
    const diffId = r1.json.differences[0].id;
    const h1 = r1.json.reportHash;
    await call(`/v1/reconciliation/differences/${diffId}/classify`, { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['payroll.approve'], body: { classification: 'DATA', note: 'test note' } });
    const r2 = await call(`/v1/reconciliation/imports/${importId}/report`, { tenantId: tenantA, userId: USER_1, roles: ['payroll.view'] });
    expect(r2.json.reportHash).not.toBe(h1);
  });
});