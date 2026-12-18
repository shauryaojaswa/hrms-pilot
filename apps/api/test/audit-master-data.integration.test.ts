import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { AppModule } from '../src/app.module.js';
import { testUserId } from './test-ids.js';

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';

const owner = new pg.Client({ connectionString: OWNER_URL });

let USER_1: string;

let app: INestApplication;
let baseUrl: string;
let tenantA: string;
let tenantB: string;
let employee: string;

async function call(
  path: string,
  options: { method?: string; tenantId?: string; userId?: string; roles?: string[]; body?: unknown } = {},
): Promise<{ status: number; json: any }> {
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

const components = {
  components: [
    { code: 'BASIC', name: 'Basic', kind: 'EARNING', source: 'FIXED', rounding: 'PAISE_HALF_UP', prorate: true, balancing: false, character: 'BASIC', exemptUnder: 'NONE' },
    { code: 'SPECIAL_ALLOWANCE', name: 'Special allowance', kind: 'EARNING', source: 'FIXED', rounding: 'PAISE_HALF_UP', prorate: true, balancing: false, character: 'SPECIAL_ALLOWANCE', exemptUnder: 'NONE' },
  ],
  monthly: { BASIC: '12000000', SPECIAL_ALLOWANCE: '12000000' },
};

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant('it_auditmd_a') AS id`)).rows[0].id;
  // This file's own users, derived from the tenant: no two test files claim
  // the same id, so they cannot quietly interfere with each other.
  USER_1 = testUserId(tenantA, 1);
  tenantB = (await owner.query(`SELECT provision_tenant('it_auditmd_b') AS id`)).rows[0].id;

  const entity = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'Audit MD Ltd') RETURNING id`, [tenantA])).rows[0].id;
  const location = (await owner.query(`INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1, $2, 'Loc', 'MH') RETURNING id`, [tenantA, entity])).rows[0].id;
  employee = (await owner.query(`INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, status) VALUES ($1, 'E1', 'Emp', '1990-01-01', 'MALE', '2026-05-01', $2, 'ACTIVE') RETURNING id`, [tenantA, location])).rows[0].id;

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 120_000);

afterAll(async () => {
  await owner.query('SELECT purge_tenant($1)', [tenantA]).catch(() => undefined);
  await owner.query('SELECT purge_tenant($1)', [tenantB]).catch(() => undefined);
  await app?.close();
  await owner.end();
}, 60_000);

describe('audit master data', () => {
  it('chain verifies before', async () => {
    const res = await call('/v1/audit/verify', { tenantId: tenantA, userId: USER_1, roles: ['payroll.view'] });
    expect(res.status).toBe(200);
    expect(res.json.ok).toBe(true);
  });

  it('creating a salary version writes one salary.updated row', async () => {
    const before = await call('/v1/audit?entity=employee&entityId=' + employee + '&action=salary.updated&limit=1000', { tenantId: tenantA, userId: USER_1, roles: ['payroll.view'] });
    const beforeCount = before.json.items.length;

    const sv = await call(`/v1/employees/${employee}/salary-versions`, {
      method: 'POST',
      tenantId: tenantA,
      userId: USER_1,
      roles: ['hr.write'],
      body: { ctcPaise: '24000000', components, validFrom: '2026-05-01' },
    });
    expect(sv.status, JSON.stringify(sv.json)).toBe(201);

    const after = await call('/v1/audit?entity=employee&entityId=' + employee + '&action=salary.updated&limit=1000', { tenantId: tenantA, userId: USER_1, roles: ['payroll.view'] });
    expect(after.json.items.length).toBe(beforeCount + 1);
    const row = after.json.items[0];
    expect(row.action).toBe('salary.updated');
    expect(row.entity).toBe('employee');
    expect(row.entityId).toBe(employee);
    expect(row.after.components).toBeDefined();
  });

  it('tenant B cannot see tenant A row', async () => {
    const res = await call('/v1/audit?entity=employee&limit=1000', { tenantId: tenantB, userId: USER_1, roles: ['payroll.view'] });
    expect(res.status).toBe(200);
    expect(res.json.items.every((e: any) => e.action !== 'salary.updated')).toBe(true);
  });

  it('bank account number is masked in audit row', async () => {
    const acct = await call(`/v1/employees/${employee}/bank-accounts`, {
      method: 'POST',
      tenantId: tenantA,
      userId: USER_1,
      roles: ['hr.write'],
      body: { accountHolder: 'Emp', accountNumber: '123456789012', ifsc: 'HDFC0001234', bankName: 'HDFC', isPrimary: true },
    });
    expect(acct.status, JSON.stringify(acct.json)).toBe(201);

    const res = await call('/v1/audit?entity=bank_account&action=bank_account.created&limit=1000', { tenantId: tenantA, userId: USER_1, roles: ['payroll.view'] });
    expect(res.status).toBe(200);
    expect(res.json.items.length).toBeGreaterThan(0);
    const row = res.json.items[0];
    expect(JSON.stringify(row)).not.toContain('123456789012');
    expect(row.after.accountNumberMasked).toBe('****9012');
  });

  it('rejected mutation writes nothing', async () => {
    const before = await call('/v1/audit?limit=1000', { tenantId: tenantA, userId: USER_1, roles: ['payroll.view'] });
    const beforeCount = before.json.items.length;

    const bad = await call(`/v1/employees/${employee}/salary-versions`, {
      method: 'POST',
      tenantId: tenantA,
      userId: USER_1,
      roles: ['hr.write'],
      body: { ctcPaise: 'not-a-number', components, validFrom: '2026-05-02' },
    });
    expect(bad.status).toBe(400);

    const after = await call('/v1/audit?limit=1000', { tenantId: tenantA, userId: USER_1, roles: ['payroll.view'] });
    expect(after.json.items.length).toBe(beforeCount);
  });

  it('a loan records WHO created it', async () => {
    // The loan was the one mutation whose audit row had no actor: the service
    // never received the user id. An audit row that cannot say who did the
    // thing is a record of nothing.
    const res = await call(`/v1/employees/${employee}/loans`, {
      method: 'POST',
      tenantId: tenantA,
      userId: USER_1,
      roles: ['hr.write'],
      body: { principalPaise: '100000', interestRateBps: 1200, instalmentCount: 10, firstDeductionMonth: '2026-06' },
    });
    expect([200, 201]).toContain(res.status);

    const audit = await call('/v1/audit?entity=loan&limit=100', {
      tenantId: tenantA,
      userId: USER_1,
      roles: ['payroll.view'],
    });
    expect(audit.status).toBe(200);
    const row = audit.json.items.find((x: any) => x.action === 'loan.created');
    expect(row, 'the loan must be audited').toBeDefined();
    expect(row.actor).toBe(USER_1);
  });

  it('chain verifies after', async () => {
    const res = await call('/v1/audit/verify', { tenantId: tenantA, userId: USER_1, roles: ['payroll.view'] });
    expect(res.status).toBe(200);
    expect(res.json.ok).toBe(true);
  });
});
