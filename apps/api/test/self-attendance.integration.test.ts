import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { AppModule } from '../src/app.module.js';
import { testUserId } from './test-ids.js';

/**
 * The self surface's own attendance, leave and tax reads - and asking for
 * leave.
 *
 * What matters here is what CANNOT happen: an employee sees only their own
 * rows even when they ask for someone else's, a read is bounded, and a leave
 * request cannot double-book the dates payroll will later prorate against.
 */
const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';

const owner = new pg.Client({ connectionString: OWNER_URL });

let app: INestApplication;
let baseUrl: string;
let tenantId: string;
let USER_SELF: string;
let USER_OTHER: string;
let USER_UNBOUND: string;
let employeeA: string;
let employeeB: string;
let leaveType: string;

async function call(path: string, opts: any = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (opts.tenantId) headers['x-tenant-id'] = opts.tenantId;
  if (opts.userId) headers['x-user-id'] = opts.userId;
  if (opts.roles) headers['x-roles'] = (opts.roles ?? []).join(',');
  if (opts.key) headers['idempotency-key'] = opts.key;
  const res = await fetch(`${baseUrl}${path}`, {
    method: opts.method ?? 'GET',
    headers,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

beforeAll(async () => {
  await owner.connect();
  tenantId = (await owner.query(`SELECT provision_tenant('it_self_attendance') AS id`)).rows[0].id;
  // This file's own users, derived from the tenant: no two test files claim
  // the same id, so they cannot quietly interfere with each other.
  USER_SELF = testUserId(tenantId, 1);
  USER_OTHER = testUserId(tenantId, 2);
  USER_UNBOUND = testUserId(tenantId, 3);

  const entity = (
    await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'IT') RETURNING id`, [tenantId])
  ).rows[0].id;
  const location = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'Mumbai','MH') RETURNING id`,
      [tenantId, entity],
    )
  ).rows[0].id;

  employeeA = (
    await owner.query(
      `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags)
       VALUES ($1,'SA-A','Employee A','1990-01-01','MALE','2020-01-01',$2,'{}'::jsonb) RETURNING id`,
      [tenantId, location],
    )
  ).rows[0].id;
  employeeB = (
    await owner.query(
      `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags)
       VALUES ($1,'SA-B','Employee B','1990-01-01','MALE','2020-01-01',$2,'{}'::jsonb) RETURNING id`,
      [tenantId, location],
    )
  ).rows[0].id;

  await owner.query(`INSERT INTO users (tenant_id, id, full_name, email) VALUES ($1,$2,'Self A','sa@test.com')`, [
    tenantId,
    USER_SELF,
  ]);
  await owner.query(`INSERT INTO memberships (tenant_id, user_id, employee_id, roles) VALUES ($1,$2,$3,$4)`, [
    tenantId,
    USER_SELF,
    employeeA,
    [],
  ]);
  await owner.query(`INSERT INTO users (tenant_id, id, full_name, email) VALUES ($1,$2,'Self B','sb@test.com')`, [
    tenantId,
    USER_OTHER,
  ]);
  await owner.query(`INSERT INTO memberships (tenant_id, user_id, employee_id, roles) VALUES ($1,$2,$3,$4)`, [
    tenantId,
    USER_OTHER,
    employeeB,
    [],
  ]);
  await owner.query(`INSERT INTO users (tenant_id, id, full_name, email) VALUES ($1,$2,'No Body','nb@test.com')`, [
    tenantId,
    USER_UNBOUND,
  ]);
  await owner.query(`INSERT INTO memberships (tenant_id, user_id, roles) VALUES ($1,$2,$3)`, [
    tenantId,
    USER_UNBOUND,
    [],
  ]);

  // Attendance: two days for A (one present, one half-day LOP) and one for B.
  await owner.query(
    `INSERT INTO attendance_days (tenant_id, employee_id, day_date, status, worked_minutes, lop_weight, computed_version)
     VALUES ($1,$2,'2026-11-02','PRESENT',480,0,'test'),
            ($1,$2,'2026-11-03','HALF_DAY',240,0.5,'test'),
            ($1,$3,'2026-11-02','PRESENT',480,0,'test')`,
    [tenantId, employeeA, employeeB],
  );

  // Leave: one type, a ledger balance for both employees, and a PENDING
  // request for A over 2026-12-10..2026-12-11.
  leaveType = (
    await owner.query(`INSERT INTO leave_types (tenant_id, name, code) VALUES ($1,'Earned','EL') RETURNING id`, [tenantId])
  ).rows[0].id;
  await owner.query(
    `INSERT INTO leave_ledger (tenant_id, employee_id, leave_type_id, day_date, qty, reference_type)
     VALUES ($1,$2,$3,'2026-04-01',12,'ACCRUAL'), ($1,$4,$3,'2026-04-01',5,'ACCRUAL')`,
    [tenantId, employeeA, leaveType, employeeB],
  );
  await owner.query(
    `INSERT INTO leave_requests (tenant_id, employee_id, leave_type_id, start_date, end_date, days, status, reason)
     VALUES ($1,$2,$3,'2026-12-10','2026-12-11',2,'PENDING','family function')`,
    [tenantId, employeeA, leaveType],
  );

  // Tax declarations: one open and one superseded for A, one for B.
  await owner.query(
    `INSERT INTO tds_declarations
       (tenant_id, employee_id, regime, financial_year, valid_from, valid_to, hra_monthly_rent_paisa, recorded_at, recorded_until)
     VALUES ($1,$2,'NEW','2026-27','2026-04-01',NULL,1500000,now(),NULL),
            ($1,$2,'OLD','2025-26','2025-04-01',NULL,NULL,now()-interval '1 year',now()),
            ($1,$3,'NEW','2026-27','2026-04-01',NULL,NULL,now(),NULL)`,
    [tenantId, employeeA, employeeB],
  );

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 60_000);

afterAll(async () => {
  await app?.close();
  await owner.query('SELECT purge_tenant($1)', [tenantId]).catch(() => undefined);
  await owner.end();
}, 60_000);

describe('self attendance, leave and tax', () => {
  it("returns only the caller's own attendance days", async () => {
    const r = await call('/v1/self/attendance?from=2026-11-01&to=2026-11-30', {
      tenantId,
      userId: USER_SELF,
      roles: [],
    });
    expect(r.status).toBe(200);
    expect(r.json.items.length).toBe(2);
    expect(r.json.items.map((i: any) => i.date)).toEqual(['2026-11-02', '2026-11-03']);
    expect(r.json.items[0].status).toBe('PRESENT');
    expect(r.json.items[1].lopWeight).toBe('0.50');
  });

  it('an employeeId in the query string changes nothing', async () => {
    const r = await call(`/v1/self/attendance?from=2026-11-01&to=2026-11-30&employeeId=${employeeB}`, {
      tenantId,
      userId: USER_SELF,
      roles: [],
    });
    expect(r.status).toBe(200);
    // The other employee has one day on 2026-11-02; the caller must still see
    // exactly their own two rows.
    expect(r.json.items.length).toBe(2);
    expect(r.json.items.map((i: any) => i.date)).toEqual(['2026-11-02', '2026-11-03']);
  });

  it('bounds the range it will answer for', async () => {
    const wide = await call('/v1/self/attendance?from=2026-01-01&to=2026-12-31', {
      tenantId,
      userId: USER_SELF,
      roles: [],
    });
    expect(wide.status).toBe(400);
    const bad = await call('/v1/self/attendance?from=13-13-2026', { tenantId, userId: USER_SELF, roles: [] });
    expect(bad.status).toBe(400);
  });

  it('reads the leave balance from the ledger and keeps pending days separate', async () => {
    const r = await call('/v1/self/leave-balances', { tenantId, userId: USER_SELF, roles: [] });
    expect(r.status).toBe(200);
    const earned = r.json.items.find((i: any) => i.leaveType === 'Earned');
    expect(earned.balanceDays).toBe('12.00');
    expect(earned.pendingDays).toBe('2.00');
  });

  it("shows only the caller's tax declarations, and which one payroll reads", async () => {
    const r = await call('/v1/self/tds-declarations', { tenantId, userId: USER_SELF, roles: [] });
    expect(r.status).toBe(200);
    expect(r.json.items.length).toBe(2);
    const open = r.json.items.filter((i: any) => i.current);
    expect(open.length).toBe(1);
    expect(open[0].financialYear).toBe('2026-27');
    expect(open[0].hraMonthlyRentPaisa).toBe('1500000');
  });

  it('lets an employee request leave for themselves', async () => {
    const r = await call('/v1/self/leave-requests', {
      method: 'POST',
      tenantId,
      userId: USER_SELF,
      roles: [],
      body: { leaveTypeId: leaveType, startDate: '2026-12-21', endDate: '2026-12-22', reason: 'travel' },
    });
    expect(r.status).toBe(201);
    expect(r.json.status).toBe('PENDING');
    expect(r.json.days).toBe('2.00');
    expect(r.json.startDate).toBe('2026-12-21');
  });

  it('refuses a request that overlaps a live one', async () => {
    const r = await call('/v1/self/leave-requests', {
      method: 'POST',
      tenantId,
      userId: USER_SELF,
      roles: [],
      body: { leaveTypeId: leaveType, startDate: '2026-12-11', endDate: '2026-12-15' },
    });
    expect(r.status).toBe(400);
    expect(String(r.json?.message ?? '')).toContain('overlap');
  });

  it('refuses days that do not fit the dates, and an unknown leave type', async () => {
    const days = await call('/v1/self/leave-requests', {
      method: 'POST',
      tenantId,
      userId: USER_SELF,
      roles: [],
      body: { leaveTypeId: leaveType, startDate: '2026-12-24', endDate: '2026-12-25', days: 5 },
    });
    expect(days.status).toBe(400);
    const type = await call('/v1/self/leave-requests', {
      method: 'POST',
      tenantId,
      userId: USER_SELF,
      roles: [],
      body: { leaveTypeId: '11111111-1111-1111-1111-111111111111', startDate: '2026-12-24', endDate: '2026-12-25' },
    });
    expect(type.status).toBe(404);
  });

  it('a retried request with the same key does not ask for leave twice', async () => {
    const key = `it-self-leave-${Date.now()}`;
    const body = { leaveTypeId: leaveType, startDate: '2027-01-05', endDate: '2027-01-06', reason: 'travel' };
    const first = await call('/v1/self/leave-requests', {
      method: 'POST',
      tenantId,
      userId: USER_SELF,
      roles: [],
      body,
      key,
    });
    const second = await call('/v1/self/leave-requests', {
      method: 'POST',
      tenantId,
      userId: USER_SELF,
      roles: [],
      body,
      key,
    });
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.json.id).toBe(first.json.id);
    const count = await owner.query(
      `SELECT count(*)::int AS n FROM leave_requests WHERE tenant_id = $1 AND start_date = '2027-01-05'`,
      [tenantId],
    );
    expect(count.rows[0].n).toBe(1);
  });

  it('ignores an employeeId in the body - the employee is the session', async () => {
    // The whole point of the self surface: a caller must not be able to NAME
    // someone else. This body does, and the request is still created for the
    // caller - employee A, never employee B.
    const r = await call('/v1/self/leave-requests', {
      method: 'POST',
      tenantId,
      userId: USER_SELF,
      roles: [],
      body: {
        leaveTypeId: leaveType,
        startDate: '2027-03-01',
        endDate: '2027-03-02',
        employeeId: employeeB,
        employee_id: employeeB,
      },
    });
    expect(r.status).toBe(201);
    const saved = await owner.query(
      `SELECT employee_id FROM leave_requests WHERE tenant_id = $1 AND id = $2`,
      [tenantId, r.json.id],
    );
    expect(saved.rows[0].employee_id).toBe(employeeA);
  });

  it('a session with no employee binding is refused on every self route', async () => {
    for (const path of [
      '/v1/self/attendance',
      '/v1/self/leave-balances',
      '/v1/self/tds-declarations',
    ]) {
      const r = await call(path, { tenantId, userId: USER_UNBOUND, roles: [] });
      expect(r.status).toBe(403);
    }
    const write = await call('/v1/self/leave-requests', {
      method: 'POST',
      tenantId,
      userId: USER_UNBOUND,
      roles: [],
      body: { leaveTypeId: leaveType, startDate: '2027-02-01', endDate: '2027-02-02' },
    });
    expect(write.status).toBe(403);
  });
});
