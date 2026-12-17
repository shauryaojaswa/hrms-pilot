/**
 * Regularization integration test (live Postgres).
 *
 * Proves the maker-checker correction flow:
 * - a PENDING regularization never changes the attendance day (and so never
 *   changes what payroll pays);
 * - the requester cannot approve their own request;
 * - a second person approves: the day changes in the same transaction and the
 *   original values are preserved;
 * - a rejection changes nothing;
 * - a reason is mandatory;
 * - a locked day is unlocked and re-locked on approval;
 * - payroll preview before approval pays the old day and after approval pays
 *   the corrected day;
 * - tenant isolation holds.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { AppModule } from '../src/app.module.js';

const OWNER_URL = process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const owner = new pg.Client({ connectionString: OWNER_URL });

let app: INestApplication;
let baseUrl: string;
let tenantA: string;
let tenantB: string;
let employeeA: string;

const USER_1 = '11111111-1111-4111-8111-111111111111'; // maker
const USER_2 = '22222222-2222-4222-8222-222222222222'; // checker

const PERIOD_START = '2026-11-01';
const PERIOD_END = '2026-11-30';
const FINANCIAL_YEAR = '2026-27';

const COMPONENTS = {
  components: [
    { code: 'BASIC', name: 'Basic', kind: 'EARNING', source: 'FIXED', rounding: 'PAISE_HALF_UP', prorate: true, balancing: false, character: 'BASIC', exemptUnder: 'NONE' },
    { code: 'SPECIAL_ALLOWANCE', name: 'Special Allowance', kind: 'EARNING', source: 'FIXED', rounding: 'PAISE_HALF_UP', prorate: true, balancing: false, character: 'SPECIAL_ALLOWANCE', exemptUnder: 'NONE' },
  ],
  monthly: { BASIC: '1500000', SPECIAL_ALLOWANCE: '900000' },
};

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

async function cleanupTenant(tenantId: string): Promise<void> {
  await owner.query('SELECT purge_tenant($1)', [tenantId]);
}

async function seedAttendance(employeeId: string, tenantId: string, opts?: { day1Status?: string; day1Minutes?: number }) {
  const day1Status = opts?.day1Status ?? 'PRESENT';
  const day1Minutes = opts?.day1Minutes ?? 480;
  for (let day = 1; day <= 30; day++) {
    const date = `2026-11-${String(day).padStart(2, '0')}`;
    const isDay1 = day === 1;
    const status = isDay1 ? day1Status : (day <= 22 ? 'PRESENT' : 'WEEKLY_OFF');
    const minutes = isDay1 ? day1Minutes : (status === 'PRESENT' ? 480 : 0);
    await owner.query(
      `INSERT INTO attendance_days
         (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version)
       VALUES ($1, $2, $3, $4, $5, 0, 'test')
       ON CONFLICT (tenant_id, employee_id, day_date) DO UPDATE
         SET status = EXCLUDED.status, worked_minutes = EXCLUDED.worked_minutes, ot_minutes = 0, computed_version = 'test'`,
      [tenantId, employeeId, date, status, minutes],
    );
  }
}

async function getDay(tenantId: string, employeeId: string, date: string) {
  const { rows } = await owner.query(
    `SELECT day_date, status, worked_minutes, ot_minutes, locked_at FROM attendance_days WHERE tenant_id=$1 AND employee_id=$2 AND day_date=$3`,
    [tenantId, employeeId, date],
  );
  return rows[0] ?? null;
}

async function previewNet(): Promise<number> {
  const res = await call('/v1/payroll/preview', {
    method: 'POST',
    tenantId: tenantA,
    userId: USER_1,
    roles: ['payroll.view', 'payroll.run'],
    body: { period: { periodStart: PERIOD_START, periodEnd: PERIOD_END, financialYear: FINANCIAL_YEAR }, employeeIds: [employeeA] },
  });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  const r = res.json.results[0];
  const net = r.netPaise ?? r.net_paisa ?? r.totals?.netPaise ?? r.totals?.net_paisa;
  return Number(net);
}

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant('it_reg_a') AS id`)).rows[0].id;
  tenantB = (await owner.query(`SELECT provision_tenant('it_reg_b') AS id`)).rows[0].id;

  const entity = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'Reg Co') RETURNING id`, [tenantA])).rows[0].id;
  const location = (await owner.query(`INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'Reg MH','MH') RETURNING id`, [tenantA, entity])).rows[0].id;
  employeeA = (await owner.query(
    `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags)
     VALUES ($1,'REG-E1','Regularization Employee','1990-01-01','MALE','2020-01-01',$2,
             '{"pf": true, "pfEps": true, "esi": false, "gratuityEligible": true, "bonusDaysWorkedInYear": 240}'::jsonb)
     RETURNING id`,
    [tenantA, location],
  )).rows[0].id;
  const structure = (await owner.query(`INSERT INTO salary_structures (tenant_id, name, status) VALUES ($1,'Reg Standard','PUBLISHED') RETURNING id`, [tenantA])).rows[0].id;
  await owner.query(
    `INSERT INTO employee_salary_versions (tenant_id, employee_id, structure_id, ctc_paisa, components, valid_from)
     VALUES ($1,$2,$3,2400000,$4::jsonb,'2026-01-01')`,
    [tenantA, employeeA, structure, JSON.stringify(COMPONENTS)],
  );

  // Seed tenant B with an employee so we can prove isolation.
  const entityB = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'Reg B') RETURNING id`, [tenantB])).rows[0].id;
  const locB = (await owner.query(`INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'Reg B MH','MH') RETURNING id`, [tenantB, entityB])).rows[0].id;
  await owner.query(
    `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags)
     VALUES ($1,'REG-B1','Other Tenant','1990-01-01','MALE','2020-01-01',$2,'{}'::jsonb)`,
    [tenantB, locB],
  );

  await seedAttendance(employeeA, tenantA, { day1Status: 'ABSENT', day1Minutes: 0 });

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 120_000);

afterAll(async () => {
  await app?.close();
  if (tenantA) await cleanupTenant(tenantA);
  if (tenantB) await cleanupTenant(tenantB);
  await owner.end();
}, 120_000);

describe('attendance regularization (maker-checker)', () => {
  it('rejects a request with no reason', async () => {
    const res = await call('/v1/attendance/regularizations', {
      method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'],
      body: { employeeId: employeeA, date: '2026-11-02', status: 'PRESENT', workedMinutes: 480, reason: '   ' },
    });
    expect(res.status).toBe(400);
    expect(String(res.json?.message ?? '')).toMatch(/reason/i);
  });

  it('a PENDING request does not change the day and does not change what payroll pays', async () => {
    const beforeDay = await getDay(tenantA, employeeA, '2026-11-01');
    expect(beforeDay.status).toBe('ABSENT');
    expect(Number(beforeDay.worked_minutes)).toBe(0);

    const netBefore = await previewNet();

    const created = await call('/v1/attendance/regularizations', {
      method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'],
      body: { employeeId: employeeA, date: '2026-11-01', status: 'PRESENT', workedMinutes: 480, otMinutes: 0, reason: 'Biometric missed punch' },
    });
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    expect(created.json.status).toBe('PENDING');

    // Day row is unchanged.
    const afterDay = await getDay(tenantA, employeeA, '2026-11-01');
    expect(afterDay.status).toBe('ABSENT');
    expect(Number(afterDay.worked_minutes)).toBe(0);

    // Payroll preview still pays the old (absent) day.
    const netWhilePending = await previewNet();
    expect(netWhilePending).toBe(netBefore);
  });

  it('the requester cannot approve their own request', async () => {
    // find the pending request
    const list = await call(`/v1/attendance/regularizations?employeeId=${employeeA}&status=PENDING`, {
      tenantId: tenantA, userId: USER_1, roles: ['hr.view'],
    });
    expect(list.status).toBe(200);
    const pending = (list.json as any[]).find((r) => r.date === '2026-11-01');
    expect(pending).toBeTruthy();

    const self = await call(`/v1/attendance/regularizations/${pending.id}/approve`, {
      method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'], body: {},
    });
    expect(self.status).toBe(400);
    expect(String(self.json?.message ?? '')).toMatch(/maker-checker|different/i);

    // still pending, day still unchanged
    const day = await getDay(tenantA, employeeA, '2026-11-01');
    expect(day.status).toBe('ABSENT');
  });

  it('a second person approves: the day changes, original is recorded, and payroll pays the corrected day', async () => {
    const netBefore = await previewNet();

    const list = await call(`/v1/attendance/regularizations?employeeId=${employeeA}&status=PENDING`, {
      tenantId: tenantA, userId: USER_2, roles: ['hr.view'],
    });
    const pending = (list.json as any[]).find((r) => r.date === '2026-11-01');
    expect(pending).toBeTruthy();

    const approved = await call(`/v1/attendance/regularizations/${pending.id}/approve`, {
      method: 'POST', tenantId: tenantA, userId: USER_2, roles: ['hr.write'], body: { note: 'Verified with gate log' },
    });
    expect(approved.status, JSON.stringify(approved.json)).toBe(201);
    expect(approved.json.status).toBe('APPROVED');
    expect(approved.json.decidedBy).toBe(USER_2);
    // original values recorded
    expect(approved.json.originalStatus).toBe('ABSENT');
    expect(approved.json.originalWorkedMinutes).toBe(0);
    // new values applied
    expect(approved.json.requestedStatus).toBe('PRESENT');
    expect(approved.json.requestedWorkedMinutes).toBe(480);

    const day = await getDay(tenantA, employeeA, '2026-11-01');
    expect(day.status).toBe('PRESENT');
    expect(Number(day.worked_minutes)).toBe(480);

    // Payroll now pays the corrected day (more than before).
    const netAfter = await previewNet();
    expect(netAfter).toBeGreaterThan(netBefore);

    // Audit log recorded request + approval.
    const audit = await owner.query(
      `SELECT action, entity, entity_id, actor_id, before, after
         FROM audit_log WHERE tenant_id = $1 AND entity = 'attendance_regularization' ORDER BY id`,
      [tenantA],
    );
    const actions = audit.rows.map((r: any) => r.action);
    expect(actions).toContain('attendance.regularization.requested');
    expect(actions).toContain('attendance.regularization.approved');
    const approval = audit.rows.find((r: any) => r.action === 'attendance.regularization.approved');
    expect(approval.actor_id).toBe(USER_2);
    expect(approval.after.approvedBy).toBe(USER_2);
    expect(approval.after.status).toBe('PRESENT');
    expect(approval.before.status).toBe('ABSENT');
  });

  it('a rejection changes nothing', async () => {
    // create a request for day 2
    const before = await getDay(tenantA, employeeA, '2026-11-02');
    const created = await call('/v1/attendance/regularizations', {
      method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'],
      body: { employeeId: employeeA, date: '2026-11-02', status: 'ABSENT', workedMinutes: 0, otMinutes: 0, reason: 'Wrong entry' },
    });
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    const id = created.json.id;

    const rejected = await call(`/v1/attendance/regularizations/${id}/reject`, {
      method: 'POST', tenantId: tenantA, userId: USER_2, roles: ['hr.write'], body: { note: 'Not supported' },
    });
    expect(rejected.status, JSON.stringify(rejected.json)).toBe(201);
    expect(rejected.json.status).toBe('REJECTED');

    const after = await getDay(tenantA, employeeA, '2026-11-02');
    expect(after.status).toBe(before.status);
    expect(Number(after.worked_minutes)).toBe(Number(before.worked_minutes));
  });

  it('unlocks and re-locks a locked day on approval, and records the original', async () => {
    // Lock the whole period (day 3 is PRESENT from seed)
    // first ensure all days exist (they do from seed) and lock
    const lock = await call('/v1/attendance/lock', {
      method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'],
      body: { periodStart: PERIOD_START, periodEnd: PERIOD_END },
    });
    expect(lock.status, JSON.stringify(lock.json)).toBe(201);

    const before = await getDay(tenantA, employeeA, '2026-11-03');
    expect(before.locked_at).not.toBeNull();
    expect(before.status).toBe('PRESENT');

    // direct edit should be rejected by DB trigger
    const direct = await call('/v1/attendance/days', {
      method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'],
      body: { days: [{ employeeId: employeeA, date: '2026-11-03', status: 'ABSENT', workedMinutes: 0, otMinutes: 0 }] },
    });
    expect(direct.status).toBeGreaterThanOrEqual(400);

    // raise regularization
    const created = await call('/v1/attendance/regularizations', {
      method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'],
      body: { employeeId: employeeA, date: '2026-11-03', status: 'HALF_DAY', workedMinutes: 240, otMinutes: 0, reason: 'Left early - approved half day' },
    });
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    expect(created.json.originalLockedAt).not.toBeNull();

    // approve as different user
    const approved = await call(`/v1/attendance/regularizations/${created.json.id}/approve`, {
      method: 'POST', tenantId: tenantA, userId: USER_2, roles: ['hr.write'], body: { note: 'Approved' },
    });
    expect(approved.status, JSON.stringify(approved.json)).toBe(201);
    expect(approved.json.status).toBe('APPROVED');
    expect(approved.json.originalStatus).toBe('PRESENT');
    expect(approved.json.originalWorkedMinutes).toBe(480);
    expect(approved.json.originalLockedAt).not.toBeNull();

    const after = await getDay(tenantA, employeeA, '2026-11-03');
    expect(after.status).toBe('HALF_DAY');
    expect(Number(after.worked_minutes)).toBe(240);
    // re-locked
    expect(after.locked_at).not.toBeNull();
  });

  it('tenant B cannot see tenant A regularizations', async () => {
    const listA = await call(`/v1/attendance/regularizations?employeeId=${employeeA}`, {
      tenantId: tenantA, userId: USER_1, roles: ['hr.view'],
    });
    expect(listA.status).toBe(200);
    expect((listA.json as any[]).length).toBeGreaterThan(0);

    const listB = await call(`/v1/attendance/regularizations?employeeId=${employeeA}`, {
      tenantId: tenantB, userId: USER_2, roles: ['hr.view'],
    });
    expect(listB.status).toBe(200);
    // RLS + employee belongs to A, so B sees nothing
    expect((listB.json as any[]).length).toBe(0);
  });
});
