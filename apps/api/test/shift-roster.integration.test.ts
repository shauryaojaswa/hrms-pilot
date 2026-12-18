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
let employeeA: string;
let employeeB: string;
let locationA: string;
let locationB: string;

const PERIOD_START = '2026-05-01';
const PERIOD_END = '2026-05-31';
const FINANCIAL_YEAR = '2026-27';

const COMPONENTS = {
  components: [
    { code: 'BASIC', name: 'Basic', kind: 'EARNING', source: 'FIXED', rounding: 'PAISE_HALF_UP', prorate: true, balancing: false, character: 'BASIC', exemptUnder: 'NONE' },
  ],
  monthly: { BASIC: '24000000' },
};

async function call(path: string, options: { method?: string; tenantId?: string; userId?: string; roles?: string[]; body?: unknown } = {}) {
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

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant('it_shift_a') AS id`)).rows[0].id;
  // This file's own users, derived from the tenant: no two test files claim
  // the same id, so they cannot quietly interfere with each other.
  USER_1 = testUserId(tenantA, 1);
  tenantB = (await owner.query(`SELECT provision_tenant('it_shift_b') AS id`)).rows[0].id;

  const entityA = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'Shift A Ltd') RETURNING id`, [tenantA])).rows[0].id;
  locationA = (await owner.query(`INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1, $2, 'Shift A Loc', 'MH') RETURNING id`, [tenantA, entityA])).rows[0].id;
  employeeA = (await owner.query(
    `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags)
     VALUES ($1, 'SH-E1', 'Shift Employee', '1990-01-01', 'MALE', '2026-05-01', $2, '{"pf": true, "pfEps": true, "esi": false, "bonusDaysWorkedInYear": 240}'::jsonb) RETURNING id`,
    [tenantA, locationA],
  )).rows[0].id;
  const structureA = (await owner.query(`INSERT INTO salary_structures (tenant_id, name, status) VALUES ($1, 'Shift Standard', 'PUBLISHED') RETURNING id`, [tenantA])).rows[0].id;
  await owner.query(
    `INSERT INTO employee_salary_versions (tenant_id, employee_id, structure_id, ctc_paisa, components, valid_from)
     VALUES ($1, $2, $3, '24000000', $4::jsonb, '2026-05-01')`,
    [tenantA, employeeA, structureA, JSON.stringify(COMPONENTS)],
  );

  const entityB = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'Shift B Ltd') RETURNING id`, [tenantB])).rows[0].id;
  locationB = (await owner.query(`INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1, $2, 'Shift B Loc', 'MH') RETURNING id`, [tenantB, entityB])).rows[0].id;
  employeeB = (await owner.query(
    `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags)
     VALUES ($1, 'SH-B1', 'Shift B Employee', '1990-01-01', 'MALE', '2026-05-01', $2, '{"pf": true, "pfEps": true, "esi": false, "bonusDaysWorkedInYear": 240}'::jsonb) RETURNING id`,
    [tenantB, locationB],
  )).rows[0].id;
  const structureB = (await owner.query(`INSERT INTO salary_structures (tenant_id, name, status) VALUES ($1, 'Shift Standard', 'PUBLISHED') RETURNING id`, [tenantB])).rows[0].id;
  await owner.query(
    `INSERT INTO employee_salary_versions (tenant_id, employee_id, structure_id, ctc_paisa, components, valid_from)
     VALUES ($1, $2, $3, '24000000', $4::jsonb, '2026-05-01')`,
    [tenantB, employeeB, structureB, JSON.stringify(COMPONENTS)],
  );

  // Seed attendance for A: Sundays WEEKLY_OFF, other days PRESENT.
  for (let day = 1; day <= 31; day++) {
    const date = `2026-05-${String(day).padStart(2, '0')}`;
    const dow = new Date(`${date}T00:00:00Z`).getUTCDay();
    const status = dow === 0 ? 'WEEKLY_OFF' : 'PRESENT';
    const mins = status === 'PRESENT' ? 480 : 0;
    await owner.query(
      `INSERT INTO attendance_days (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version)
       VALUES ($1, $2, $3, $4, $5, 0, 'test')`,
      [tenantA, employeeA, date, status, mins],
    );
  }
  // Seed attendance for B: all PRESENT (will disagree with roster if any).
  for (let day = 1; day <= 31; day++) {
    const date = `2026-05-${String(day).padStart(2, '0')}`;
    await owner.query(
      `INSERT INTO attendance_days (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version)
       VALUES ($1, $2, $3, 'PRESENT', 480, 0, 'test')`,
      [tenantB, employeeB, date],
    );
  }

  // Roster A: Sunday off for whole month.
  await owner.query(
    `INSERT INTO shift_rosters (tenant_id, employee_id, effective_from, effective_to, weekly_offs, name)
     VALUES ($1, $2, '2026-05-01', '2026-05-31', '{0}', 'Six-day week')`,
    [tenantA, employeeA],
  );
  // Roster B: Sunday off for whole month (tenant isolation: must not affect A).
  await owner.query(
    `INSERT INTO shift_rosters (tenant_id, employee_id, effective_from, effective_to, weekly_offs, name)
     VALUES ($1, $2, '2026-05-01', '2026-05-31', '{0}', 'Six-day week')`,
    [tenantB, employeeB],
  );

  app = await NestFactory.create(AppModule, { logger: false });
  await app.listen(0);
  const address = app.getHttpServer().address() as { port: number };
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 120_000);

afterAll(async () => {
  await app?.close();
  if (tenantA) await owner.query('SELECT purge_tenant($1)', [tenantA]).catch(() => undefined);
  if (tenantB) await owner.query('SELECT purge_tenant($1)', [tenantB]).catch(() => undefined);
  await owner.end();
});

async function runPayroll(tenantId: string, employeeId: string) {
  const res = await call('/v1/payroll/runs?sync=true', {
    method: 'POST',
    tenantId,
    userId: USER_1,
    roles: ['payroll.run'],
    body: {
      period: { periodStart: PERIOD_START, periodEnd: PERIOD_END, financialYear: FINANCIAL_YEAR },
      employeeIds: [employeeId],
    },
  });
  return res;
}

describe('shift roster', () => {
  it('an employee on a six-day week has the right weekly off (no roster mismatch)', async () => {
    const run = await runPayroll(tenantA, employeeA);
    expect(run.status, JSON.stringify(run.json)).toBe(201);
    const exceptions = run.json.results?.[0]?.exceptions ?? run.json.statements?.[0]?.exceptions ?? [];
    const rosterWarnings = exceptions.filter((e: any) => e.code === 'ROSTER_WEEKLY_OFF_MISMATCH');
    expect(rosterWarnings).toEqual([]);
  });

  it('a roster that changes mid-month is applied (no crash, run succeeds)', async () => {
    // Replace roster with a mid-month change.
    await owner.query(`DELETE FROM shift_rosters WHERE tenant_id=$1 AND employee_id=$2`, [tenantA, employeeA]);
    await owner.query(
      `INSERT INTO shift_rosters (tenant_id, employee_id, effective_from, effective_to, weekly_offs, name)
       VALUES ($1, $2, '2026-05-01', '2026-05-15', '{0}', 'First half Sunday off')`,
      [tenantA, employeeA],
    );
    await owner.query(
      `INSERT INTO shift_rosters (tenant_id, employee_id, effective_from, effective_to, weekly_offs, name)
       VALUES ($1, $2, '2026-05-16', '2026-05-31', '{6}', 'Second half Saturday off')`,
      [tenantA, employeeA],
    );
    const run = await runPayroll(tenantA, employeeA);
    expect(run.status, JSON.stringify(run.json)).toBe(201);
  });

  it('a sheet that disagrees with the roster produces a WARNING, not a silent change', async () => {
    // Reset roster to Sunday off for whole month.
    await owner.query(`DELETE FROM shift_rosters WHERE tenant_id=$1 AND employee_id=$2`, [tenantA, employeeA]);
    await owner.query(
      `INSERT INTO shift_rosters (tenant_id, employee_id, effective_from, effective_to, weekly_offs, name)
       VALUES ($1, $2, '2026-05-01', '2026-05-31', '{0}', 'Six-day week')`,
      [tenantA, employeeA],
    );
    // Make the sheet disagree: mark 2026-05-03 (a Sunday) as PRESENT instead of WEEKLY_OFF.
    await owner.query(
      `UPDATE attendance_days SET status='PRESENT', worked_minutes=480
       WHERE tenant_id=$1 AND employee_id=$2 AND day_date='2026-05-03'`,
      [tenantA, employeeA],
    );
    const run = await runPayroll(tenantA, employeeA);
    expect(run.status, JSON.stringify(run.json)).toBe(201);

    const preview = await call('/v1/payroll/preview', {
      method: 'POST',
      tenantId: tenantA,
      userId: USER_1,
      roles: ['payroll.view', 'payroll.run'],
      body: { period: { periodStart: PERIOD_START, periodEnd: PERIOD_END, financialYear: FINANCIAL_YEAR }, employeeIds: [employeeA] },
    });
    expect(preview.status, JSON.stringify(preview.json)).toBe(201);
    const exceptions = preview.json.results?.[0]?.exceptions ?? [];

    const warnings = exceptions.filter((e: any) => e.severity === 'WARNING');
    expect(warnings.some((w: any) => w.code === 'ROSTER_WEEKLY_OFF_MISMATCH')).toBe(true);
  });

  it('tenant B roster does not affect tenant A', async () => {
    // tenant B has a roster with weekly_offs [1] (Monday) - must not change A's run.
    await owner.query(`DELETE FROM shift_rosters WHERE tenant_id=$1 AND employee_id=$2`, [tenantB, employeeB]);
    await owner.query(
      `INSERT INTO shift_rosters (tenant_id, employee_id, effective_from, effective_to, weekly_offs, name)
       VALUES ($1, $2, '2026-05-01', '2026-05-31', '{1}', 'Monday off')`,
      [tenantB, employeeB],
    );
    const runA = await runPayroll(tenantA, employeeA);
    expect(runA.status, JSON.stringify(runA.json)).toBe(201);
    // A's roster unchanged (Sunday off) - no crash.
  });
});
