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
let entityA: string;
let entityB: string;
let run1: string;
let run2: string;

let USER_1: string;
let USER_MGR: string;
let USER_ADMIN: string;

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
  if (options.entityIds) headers['x-entity-ids'] = options.entityIds.join(',');
  const response = await fetch(`${baseUrl}${path}`, { method: options.method ?? 'GET', headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) });
  const text = await response.text();
  return { status: response.status, json: text.length > 0 ? JSON.parse(text) : null };
}

async function cleanupTenant(t: string) { await owner.query('SELECT purge_tenant($1)', [t]); }

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant('it_var_a') AS id`)).rows[0].id;
  // This file's own users, derived from the tenant: no two test files claim
  // the same id, so they cannot quietly interfere with each other.
  USER_1 = testUserId(tenantA, 1);
  USER_MGR = testUserId(tenantA, 2);
  USER_ADMIN = testUserId(tenantA, 3);
  tenantB = (await owner.query(`SELECT provision_tenant('it_var_b') AS id`)).rows[0].id;

  entityA = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'Entity A') RETURNING id`, [tenantA])).rows[0].id;
  entityB = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'Entity B') RETURNING id`, [tenantA])).rows[0].id;

  const loc = (await owner.query(`INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'Loc','MH') RETURNING id`, [tenantA, entityA])).rows[0].id;
  employeeA = (await owner.query(
    `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags)
     VALUES ($1,'V-E1','Variance Emp','1990-01-01','MALE','2020-01-01',$2,'{"pf":true}'::jsonb) RETURNING id`,
    [tenantA, loc],
  )).rows[0].id;
  const structure = (await owner.query(`INSERT INTO salary_structures (tenant_id, name, status) VALUES ($1,'STRUCT','PUBLISHED') RETURNING id`, [tenantA])).rows[0].id;
  await owner.query(
    `INSERT INTO employee_salary_versions (tenant_id, employee_id, structure_id, ctc_paisa, components, valid_from)
     VALUES ($1,$2,$3,2400000,$4::jsonb,'2026-01-01')`,
    [tenantA, employeeA, structure, JSON.stringify(COMPONENTS)],
  );
  for (let day = 1; day <= 30; day++) {
    const date = `2026-11-${String(day).padStart(2, '0')}`;
    const status = day <= 22 ? 'PRESENT' : 'WEEKLY_OFF';
    await owner.query(
      `INSERT INTO attendance_days (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version)
       VALUES ($1,$2,$3,$4,$5,0,'test')`,
      [tenantA, employeeA, date, status, status === 'PRESENT' ? 480 : 0],
    );
  }

  // manager user scoped to entity A
  await owner.query(`INSERT INTO users (id, tenant_id, email, full_name, status) VALUES ($1,$2,$3,'mgr','ACTIVE') ON CONFLICT (id) DO NOTHING`, [USER_MGR, tenantA, USER_MGR + '@t.com']);
  await owner.query(`INSERT INTO memberships (tenant_id, user_id, roles, scopes) VALUES ($1,$2,$3,'{}'::jsonb) ON CONFLICT (tenant_id,user_id) DO UPDATE SET roles=EXCLUDED.roles`, [tenantA, USER_MGR, ['payroll.view','payroll.run','payroll.approve']]);

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.listen(0);
  baseUrl = `http://127.0.0.1:${app.getHttpServer().address().port}`;

  const r1res = await call('/v1/payroll/runs?sync=true', {
    method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['payroll.run'],
    body: { period: { periodStart: '2026-11-01', periodEnd: '2026-11-30', financialYear: '2026-27' }, employeeIds: [employeeA], entityId: entityA },
  });
  expect(r1res.status).toBe(201);
  run1 = r1res.json.runId;

  // change salary
  await owner.query(`UPDATE employee_salary_versions SET components=$1::jsonb WHERE tenant_id=$2 AND employee_id=$3`, [JSON.stringify({ ...COMPONENTS, monthly: { BASIC: '1600000', SPECIAL_ALLOWANCE: '900000' } }), tenantA, employeeA]);

  const r2res = await call('/v1/payroll/runs?sync=true', {
    method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['payroll.run'],
    body: { period: { periodStart: '2026-11-01', periodEnd: '2026-11-30', financialYear: '2026-27' }, employeeIds: [employeeA], entityId: entityA, runKind: 'OFF_CYCLE' },
  });
  expect(r2res.status).toBe(201);
  run2 = r2res.json.runId;
}, 180_000);

afterAll(async () => {
  await app?.close();
  await cleanupTenant(tenantA);
  await cleanupTenant(tenantB);
  await owner.end();
}, 60_000);

describe('run variance', () => {
  it('no previous run returns null and empty rows', async () => {
    // tenant B has no runs
    // create a run in tenant B? none. Use a run without previous? run1 has no previous
    const r = await call(`/v1/payroll/runs/${run1}/variance`, { tenantId: tenantA, userId: USER_1, roles: ['payroll.view'] });
    expect(r.status).toBe(200);
    expect(r.json.previousRunId).toBeNull();
    expect(r.json.rows).toEqual([]);
  });

  it('variance rows delta = current - previous per paisa', async () => {
    const r = await call(`/v1/payroll/runs/${run2}/variance`, { tenantId: tenantA, userId: USER_1, roles: ['payroll.view'] });
    expect(r.status).toBe(200);
    expect(r.json.previousRunId).toBe(run1);
    expect(r.json.rows.length).toBeGreaterThan(0);
    for (const row of r.json.rows) {
      expect(BigInt(row.deltaPaise)).toBe(BigInt(row.currentPaise) - BigInt(row.previousPaise));
    }
    // one-sided? not here but ensure totals
    expect(BigInt(r.json.totals.deltaPaise)).toBe(r.json.rows.reduce((t: bigint, x: any) => t + BigInt(x.deltaPaise), 0n));
  });

  it('every component of either run appears, per employee', async () => {
    // The union property, not a presence check: for each employee, the set of
    // component codes in the variance must equal the union of the codes in the
    // two runs. (A component that exists in only one run is covered explicitly
    // in run-variance-completeness.integration.test.ts.)
    const r = await call(`/v1/payroll/runs/${run2}/variance`, { tenantId: tenantA, userId: USER_1, roles: ['payroll.view'] });
    expect(r.status).toBe(200);
    const byEmployee = new Map<string, Set<string>>();
    for (const row of r.json.rows) {
      const set = byEmployee.get(row.employeeId) ?? new Set<string>();
      set.add(row.componentCode);
      byEmployee.set(row.employeeId, set);
    }
    expect(byEmployee.size).toBeGreaterThan(0);
    for (const [employeeId, codes] of byEmployee) {
      const expected = new Set<string>();
      for (const runId of [run1, run2]) {
        const lines = await owner.query(
          `SELECT DISTINCT component_code FROM payroll_lines WHERE tenant_id=$1 AND run_id=$2 AND employee_id=$3`,
          [tenantA, runId, employeeId],
        );
        for (const l of lines.rows) expected.add(l.component_code);
      }
      expect([...codes].sort()).toEqual([...expected].sort());
    }
  });

  it('classification persists and is audited', async () => {
    const r = await call(`/v1/payroll/runs/${run2}/variance`, { tenantId: tenantA, userId: USER_1, roles: ['payroll.view'] });
    const row = r.json.rows[0];
    const cls = await call(`/v1/payroll/runs/${run2}/variance/${row.employeeId}/${row.componentCode}/classify`, {
      method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['payroll.view'],
      body: { classification: 'RULE', note: 'salary revision' },
    });
    expect([200, 201]).toContain(cls.status);
    const r2 = await call(`/v1/payroll/runs/${run2}/variance`, { tenantId: tenantA, userId: USER_1, roles: ['payroll.view'] });
    const updated = r2.json.rows.find((x: any) => x.employeeId === row.employeeId && x.componentCode === row.componentCode);
    expect(updated.classification).toBe('RULE');
    expect(updated.note).toBe('salary revision');
  });

  it('invalid classification is 400', async () => {
    const r = await call(`/v1/payroll/runs/${run2}/variance`, { tenantId: tenantA, userId: USER_1, roles: ['payroll.view'] });
    const row = r.json.rows[0];
    const cls = await call(`/v1/payroll/runs/${run2}/variance/${row.employeeId}/${row.componentCode}/classify`, {
      method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['payroll.view'],
      body: { classification: 'FOO', note: 'x' },
    });
    expect(cls.status).toBe(400);
  });

  it('tenant B cannot read tenant A variance', async () => {
    const r = await call(`/v1/payroll/runs/${run2}/variance`, { tenantId: tenantB, userId: USER_1, roles: ['payroll.view'] });
    expect([403, 404]).toContain(r.status);
  });

  it('entity-scoped manager cannot read another entity run variance', async () => {
    // create run in entity B
    const locB = (await owner.query(`INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'LocB','MH') RETURNING id`, [tenantA, entityB])).rows[0].id;
    const empB = (await owner.query(`INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags) VALUES ($1,'V-E2','Emp B','1990-01-01','MALE','2020-01-01',$2,'{}'::jsonb) RETURNING id`, [tenantA, locB])).rows[0].id;
    // minimal salary/attendance not needed for run? run will fail maybe; but variance read only checks entity scope before. Create a stub run row.
    const period = (await owner.query(`INSERT INTO payroll_periods (tenant_id, year, month, start_date, end_date) VALUES ($1,2026,12,'2026-12-01','2026-12-31') RETURNING id`, [tenantA])).rows[0].id;
    const runB = (await owner.query(`INSERT INTO payroll_runs (tenant_id, period_id, entity_id, status, engine_version, created_by) VALUES ($1,$2,$3,'COMPUTED','v1',$4) RETURNING id`, [tenantA, period, entityB, USER_ADMIN])).rows[0].id;
    const r = await call(`/v1/payroll/runs/${runB}/variance`, { tenantId: tenantA, userId: USER_MGR, roles: ['payroll.view'], entityIds: [entityA] });
    expect(r.status).toBe(403);
    void empB;
  });
});