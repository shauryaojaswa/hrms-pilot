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
let tenantA: string;
let tenantB: string;
let employeeA: string;

let USER_1: string;
let USER_2: string;

const COMPONENTS = {
  components: [
    { code: 'BASIC', name: 'Basic', kind: 'EARNING', source: 'FIXED', rounding: 'PAISE_HALF_UP', prorate: true, balancing: false, character: 'BASIC', exemptUnder: 'NONE' },
    { code: 'SPECIAL_ALLOWANCE', name: 'Special Allowance', kind: 'EARNING', source: 'FIXED', rounding: 'PAISE_HALF_UP', prorate: true, balancing: false, character: 'SPECIAL_ALLOWANCE', exemptUnder: 'NONE' },
  ],
  monthly: { BASIC: '1500000', SPECIAL_ALLOWANCE: '900000' },
};

async function call(path: string, options: { method?: string; tenantId?: string; userId?: string; roles?: string[]; body?: unknown } = {}): Promise<{ status: number; json: any }> {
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

async function cleanupTenant(tenantId: string): Promise<void> {
  await owner.query('SELECT purge_tenant($1)', [tenantId]);
}

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant('it_cmp_tenant_a') AS id`)).rows[0].id;
  // This file's own users, derived from the tenant: no two test files claim
  // the same id, so they cannot quietly interfere with each other.
  USER_1 = testUserId(tenantA, 1);
  USER_2 = testUserId(tenantA, 2);
  tenantB = (await owner.query(`SELECT provision_tenant('it_cmp_tenant_b') AS id`)).rows[0].id;

  const entity = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'IT Pvt Ltd') RETURNING id`, [tenantA])).rows[0].id;
  const location = (await owner.query(`INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1, $2, 'IT Mumbai', 'MH') RETURNING id`, [tenantA, entity])).rows[0].id;
  employeeA = (await owner.query(`INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags) VALUES ($1, 'IT-E1', 'Integration Test Employee', '1990-01-01', 'MALE', '2020-01-01', $2, '{"pf": true, "pfEps": true, "esi": false, "gratuityEligible": true, "bonusDaysWorkedInYear": 240}'::jsonb) RETURNING id`, [tenantA, location])).rows[0].id;
  const structure = (await owner.query(`INSERT INTO salary_structures (tenant_id, name, status) VALUES ($1, 'IT Standard', 'PUBLISHED') RETURNING id`, [tenantA])).rows[0].id;
  await owner.query(`INSERT INTO employee_salary_versions (tenant_id, employee_id, structure_id, ctc_paisa, components, valid_from) VALUES ($1, $2, $3, 2400000, $4::jsonb, '2026-01-01')`, [tenantA, employeeA, structure, JSON.stringify(COMPONENTS)]);

  for (let day = 1; day <= 30; day++) {
    const date = `2026-11-${String(day).padStart(2, '0')}`;
    const status = day <= 22 ? 'PRESENT' : 'WEEKLY_OFF';
    await owner.query(`INSERT INTO attendance_days (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version) VALUES ($1, $2, $3, $4, $5, 0, 'test')`, [tenantA, employeeA, date, status, status === 'PRESENT' ? 480 : 0]);
  }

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

describe('compliance API', () => {
  it('computes a run', async () => {
    const res = await call('/v1/payroll/runs?sync=true', {
      method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['payroll.run'],
      body: { period: { periodStart: '2026-11-01', periodEnd: '2026-11-30', financialYear: '2026-27' }, employeeIds: [employeeA] },
    });
    expect(res.status).toBe(201);
    expect(res.json.runId).toBeTruthy();
  });

  it('lists calendar items with run amounts', async () => {
    const res = await call('/v1/compliance/calendar?period=2026-11', { tenantId: tenantA, userId: USER_1, roles: ['payroll.view'] });
    expect(res.status).toBe(200);
    const items = res.json.items;
    expect(items.length).toBeGreaterThan(0);
    const pt = items.find((i: any) => i.obligationType === 'PT');
    expect(pt).toBeTruthy();
    expect(Number(pt.amountDuePaise)).toBe(20000);
  });

  it('records a filing and becomes filed', async () => {
    const cal = await call('/v1/compliance/calendar?period=2026-11', { tenantId: tenantA, userId: USER_1, roles: ['payroll.view'] });
    const pt = cal.json.items.find((i: any) => i.obligationType === 'PT');
    const filing = await call(`/v1/compliance/items/${pt.id}/filings`, { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['payroll.view'], body: { filingDate: '2026-12-01', reference: 'CH-1', amountFiledPaise: '20000' } });
    expect(filing.status).toBe(201);
    const cal2 = await call('/v1/compliance/calendar?period=2026-11', { tenantId: tenantA, userId: USER_1, roles: ['payroll.view'] });
    const pt2 = cal2.json.items.find((i: any) => i.obligationType === 'PT');
    expect(pt2.status).toBe('FILED');
  });

  it('records a difference with exact paise', async () => {
    const cal = await call('/v1/compliance/calendar?period=2026-11', { tenantId: tenantA, userId: USER_1, roles: ['payroll.view'] });
    const pt = cal.json.items.find((i: any) => i.obligationType === 'PT');
    const filing = await call(`/v1/compliance/items/${pt.id}/filings`, { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['payroll.view'], body: { filingDate: '2026-12-02', reference: 'CH-2', amountFiledPaise: '19900' } });
    expect(filing.status).toBe(201);
    expect(filing.json.differencePaise).toBe('-100');
    const cal2 = await call('/v1/compliance/calendar?period=2026-11', { tenantId: tenantA, userId: USER_1, roles: ['payroll.view'] });
    const pt2 = cal2.json.items.find((i: any) => i.obligationType === 'PT');
    expect(pt2.status).toBe('FILED_WITH_DIFFERENCE');
    expect(pt2.differencePaise).toBe('-100');
  });

  it('correction adds a record and keeps earlier', async () => {
    const cal = await call('/v1/compliance/calendar?period=2026-11', { tenantId: tenantA, userId: USER_1, roles: ['payroll.view'] });
    const pt = cal.json.items.find((i: any) => i.obligationType === 'PT');
    const before = pt.filings.length;
    await call(`/v1/compliance/items/${pt.id}/filings`, { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['payroll.view'], body: { filingDate: '2026-12-03', reference: 'CH-3', amountFiledPaise: '20000' } });
    const cal2 = await call('/v1/compliance/calendar?period=2026-11', { tenantId: tenantA, userId: USER_1, roles: ['payroll.view'] });
    const pt2 = cal2.json.items.find((i: any) => i.obligationType === 'PT');
    expect(pt2.filings.length).toBe(before + 1);
  });

  it('tenant B cannot see tenant A calendar', async () => {
    const res = await call('/v1/compliance/calendar?period=2026-11', { tenantId: tenantB, userId: USER_2, roles: ['payroll.view'] });
    expect(res.status).toBe(200);
    expect(res.json.items.length).toBe(0);
  });

  it('summary totals', async () => {
    const res = await call('/v1/compliance/summary?period=2026-11', { tenantId: tenantA, userId: USER_1, roles: ['payroll.view'] });
    expect(res.status).toBe(200);
    expect(BigInt(res.json.totalDuePaise)).toBeGreaterThan(0n);
  });
});
