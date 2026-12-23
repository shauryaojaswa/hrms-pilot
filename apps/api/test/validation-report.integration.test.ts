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
let tenantC: string;

let USER_1: string;

const COMPONENTS_OK = {
  components: [
    { code: 'BASIC', name: 'Basic', kind: 'EARNING', source: 'FIXED', rounding: 'PAISE_HALF_UP', prorate: true, balancing: false, character: 'BASIC', exemptUnder: 'NONE' },
    { code: 'SPECIAL_ALLOWANCE', name: 'Special Allowance', kind: 'EARNING', source: 'FIXED', rounding: 'PAISE_HALF_UP', prorate: true, balancing: false, character: 'SPECIAL_ALLOWANCE', exemptUnder: 'NONE' },
  ],
  monthly: { BASIC: '1500000', SPECIAL_ALLOWANCE: '900000' },
};

const COMPONENTS_BAD = {
  components: COMPONENTS_OK.components,
  monthly: { BASIC: '1000000', SPECIAL_ALLOWANCE: '900000' },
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

async function cleanupTenant(tenantId: string): Promise<void> {
  await owner.query('SELECT purge_tenant($1)', [tenantId]);
}

async function seedEmployee(tenantId: string, code: string, opts: { components?: any; attendanceDays?: number; bank?: boolean; tds?: boolean; status?: string } = {}) {
  const entity = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, $2) RETURNING id`, [tenantId, 'IT ' + code])).rows[0].id;
  const location = (await owner.query(`INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1, $2, $3, 'MH') RETURNING id`, [tenantId, entity, 'LOC ' + code])).rows[0].id;
  const employee = (await owner.query(
    `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, status, statutory_flags)
     VALUES ($1, $2, $3, '1990-01-01', 'MALE', '2020-01-01', $4, $5, '{"pf":true}'::jsonb) RETURNING id`,
    [tenantId, code, code, location, opts.status ?? 'ACTIVE'],
  )).rows[0].id;
  const structure = (await owner.query(`INSERT INTO salary_structures (tenant_id, name, status) VALUES ($1, $2, 'PUBLISHED') RETURNING id`, [tenantId, 'STRUCT ' + code])).rows[0].id;
  await owner.query(
    `INSERT INTO employee_salary_versions (tenant_id, employee_id, structure_id, ctc_paisa, components, valid_from)
     VALUES ($1, $2, $3, 2400000, $4::jsonb, '2026-01-01')`,
    [tenantId, employee, structure, JSON.stringify(opts.components ?? COMPONENTS_OK)],
  );
  const days = opts.attendanceDays ?? 30;
  for (let day = 1; day <= days; day++) {
    const date = `2026-11-${String(day).padStart(2, '0')}`;
    const status = day <= 22 ? 'PRESENT' : 'WEEKLY_OFF';
    await owner.query(
      `INSERT INTO attendance_days (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version)
       VALUES ($1, $2, $3, $4, $5, 0, 'test')`,
      [tenantId, employee, date, status, status === 'PRESENT' ? 480 : 0],
    );
  }
  if (opts.bank !== false) {
    await owner.query(
      `INSERT INTO employee_bank_accounts (tenant_id, employee_id, account_number, ifsc, account_holder, is_primary, status, valid_from)
       VALUES ($1, $2, '1234567890', 'HDFC0001234', 'Test', true, 'ACTIVE', '2026-01-01')`,
      [tenantId, employee],
    );
  }
  if (opts.tds !== false) {
    await owner.query(
      `INSERT INTO tds_declarations (tenant_id, employee_id, regime, valid_from, financial_year, children_count, annual_claims, deductions, previous_employer_income_paisa, previous_employer_tds_paisa, annual_employer_nps_paisa)
       VALUES ($1, $2, 'NEW', '2026-04-01', '2026-27', 0, '{}'::jsonb, '{}'::jsonb, 0, 0, 0)`,
      [tenantId, employee],
    );
  }
  return employee;
}

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant('it_vr_tenant_a') AS id`)).rows[0].id;
  // This file's own users, derived from the tenant: no two test files claim
  // the same id, so they cannot quietly interfere with each other.
  USER_1 = testUserId(tenantA, 1);
  tenantB = (await owner.query(`SELECT provision_tenant('it_vr_tenant_b') AS id`)).rows[0].id;

  await seedEmployee(tenantA, 'CLEAN');
  await seedEmployee(tenantA, 'NOSAL', { components: null as any });
  // remove salary version for NOSAL
  // easier: delete salary versions for that employee
  // We'll handle by not inserting? Already inserted; delete:
  await owner.query(`DELETE FROM employee_salary_versions WHERE tenant_id=$1 AND employee_id IN (SELECT id FROM employees WHERE employee_code='NOSAL')`, [tenantA]);

  await seedEmployee(tenantA, 'NOBANK', { bank: false });
  await seedEmployee(tenantA, 'NODTS', { tds: false });
  await seedEmployee(tenantA, 'PARTIAL', { attendanceDays: 10 });
  await seedEmployee(tenantA, 'BADMATH', { components: COMPONENTS_BAD });
  await seedEmployee(tenantA, 'INACTIVE', { status: 'EXITED' });

  // tenant B clean-ish empty
  // tenant C: one clean employee whose whole November sheet is LOCKED, so
  // the summary's lock state can be observed as true.
  tenantC = (await owner.query(`SELECT provision_tenant('it_vr_tenant_c') AS id`)).rows[0].id;
  const lockedEmployee = await seedEmployee(tenantC, 'LOCKED');
  await owner.query(
    `UPDATE attendance_days SET locked_at = now() WHERE tenant_id = $1 AND employee_id = $2`,
    [tenantC, lockedEmployee],
  );

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 120_000);

afterAll(async () => {
  await app?.close();
  await cleanupTenant(tenantA);
  await cleanupTenant(tenantB);
  await cleanupTenant(tenantC);
  await owner.end();
}, 60_000);

describe('validation report', () => {
  it('employee without salary version is BLOCKER', async () => {
    const r = await call('/v1/validation/report?period=2026-11', { tenantId: tenantA, userId: USER_1, roles: ['payroll.view'] });
    expect(r.status).toBe(200);
    const f = r.json.findings.find((x: any) => x.employeeCode === 'NOSAL');
    expect(f.severity).toBe('BLOCKER');
    expect(f.code).toBe('NO_SALARY_VERSION');
  });

  it('employee without bank account is BLOCKER', async () => {
    const r = await call('/v1/validation/report?period=2026-11', { tenantId: tenantA, userId: USER_1, roles: ['payroll.view'] });
    const f = r.json.findings.find((x: any) => x.employeeCode === 'NOBANK' && x.code === 'NO_PRIMARY_BANK_ACCOUNT');
    expect(f.severity).toBe('BLOCKER');
  });

  it('employee without TDS declaration is WARNING not blocker', async () => {
    const r = await call('/v1/validation/report?period=2026-11', { tenantId: tenantA, userId: USER_1, roles: ['payroll.view'] });
    const f = r.json.findings.find((x: any) => x.employeeCode === 'NODTS');
    expect(f.severity).toBe('WARNING');
    expect(f.code).toBe('TDS_INPUT_MISSING');
    const blockers = r.json.findings.filter((x: any) => x.employeeCode === 'NODTS' && x.severity === 'BLOCKER');
    expect(blockers.length).toBe(0);
  });

  it('sheet not covering days in service is BLOCKER', async () => {
    const r = await call('/v1/validation/report?period=2026-11', { tenantId: tenantA, userId: USER_1, roles: ['payroll.view'] });
    const f = r.json.findings.find((x: any) => x.employeeCode === 'PARTIAL');
    expect(f.severity).toBe('BLOCKER');
  });

  it('components mismatch is WARNING', async () => {
    const r = await call('/v1/validation/report?period=2026-11', { tenantId: tenantA, userId: USER_1, roles: ['payroll.view'] });
    const f = r.json.findings.find((x: any) => x.employeeCode === 'BADMATH');
    expect(f.severity).toBe('WARNING');
    expect(f.code).toBe('COMPONENTS_MISMATCH');
  });

  it('clean employee reports nothing', async () => {
    const r = await call('/v1/validation/report?period=2026-11', { tenantId: tenantA, userId: USER_1, roles: ['payroll.view'] });
    const cleanFindings = r.json.findings.filter((x: any) => x.employeeCode === 'CLEAN');
    expect(cleanFindings.length).toBe(0);
  });

  it('report is tenant-scoped', async () => {
    const r = await call('/v1/validation/report?period=2026-11', { tenantId: tenantB, userId: USER_1, roles: ['payroll.view'] });
    expect(r.status).toBe(200);
    expect(r.json.findings.length).toBe(0);
    expect(r.json.summary.employeeCount).toBe(0);
  });

  it('reports whether the attendance sheet is locked, in the summary and not as a finding', async () => {
    // tenant A has an employee with a partial, unlocked sheet.
    const open = await call('/v1/validation/report?period=2026-11', { tenantId: tenantA, userId: USER_1, roles: ['payroll.view'] });
    expect(open.status).toBe(200);
    expect(open.json.summary.attendanceLocked).toBe(false);
    expect(
      open.json.findings.some((f: any) => /LOCK/i.test(String(f.code))),
      'the lock state must not add a finding (yet)',
    ).toBe(false);

    // tenant C's only employee has every day of November locked.
    const locked = await call('/v1/validation/report?period=2026-11', { tenantId: tenantC, userId: USER_1, roles: ['payroll.view'] });
    expect(locked.status).toBe(200);
    expect(locked.json.summary.attendanceLocked).toBe(true);
    // tenant B has no employees: nothing to be locked.
    const empty = await call('/v1/validation/report?period=2026-11', { tenantId: tenantB, userId: USER_1, roles: ['payroll.view'] });
    expect(empty.status).toBe(200);
    expect(empty.json.summary.attendanceLocked).toBe(false);
  });

  it('stored report kept; second run does not change earlier one', async () => {
    const r1 = await call('/v1/validation/report?period=2026-11', { tenantId: tenantA, userId: USER_1, roles: ['payroll.view'] });
    const firstId = r1.json.reportId;
    const firstFindings = JSON.stringify(r1.json.findings);
    await call('/v1/validation/report?period=2026-11', { tenantId: tenantA, userId: USER_1, roles: ['payroll.view'] });
    const hist = await call('/v1/validation/reports', { tenantId: tenantA, userId: USER_1, roles: ['payroll.view'] });
    const first = hist.json.find((x: any) => x.id === firstId);
    expect(first).toBeTruthy();
    const firstCodes = first.findings.map((f: any) => f.code).sort();
    const runCodes = JSON.parse(firstFindings).map((f: any) => f.code).sort();
    expect(firstCodes).toEqual(runCodes);
  });
});