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
  tenantA = (await owner.query(`SELECT provision_tenant('it_lv_tenant_a') AS id`)).rows[0].id;
  // This file's own users, derived from the tenant: no two test files claim
  // the same id, so they cannot quietly interfere with each other.
  USER_1 = testUserId(tenantA, 1);
  USER_2 = testUserId(tenantA, 2);
  tenantB = (await owner.query(`SELECT provision_tenant('it_lv_tenant_b') AS id`)).rows[0].id;
  const entity = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'LV') RETURNING id`, [tenantA])).rows[0].id;
  const location = (await owner.query(`INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'LV Mumbai','MH') RETURNING id`, [tenantA, entity])).rows[0].id;
  employeeA = (await owner.query(`INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id) VALUES ($1,'LV-E1','Leave Emp','1990-01-01','MALE','2026-01-01',$2) RETURNING id`, [tenantA, location])).rows[0].id;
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

describe('leave API', () => {
  let typeId: string;
  it('creates a leave type', async () => {
    const res = await call('/v1/leave/types', { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'], body: { code: 'CL', name: 'Casual Leave', leaveKind: 'CASUAL', annualQuota: 12, accrualFrequency: 'MONTHLY', carryForward: false, maxCarryForwardDays: 0, encashable: false, minServiceDays: 30 } });
    expect(res.status).toBe(201);
    typeId = res.json.id;
  });
  it('accrual grants days', async () => {
    const res = await call('/v1/leave/accrual', { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'], body: { employeeId: employeeA, leaveTypeId: typeId, frequency: 'MONTHLY', asOfDate: '2026-02-15' } });
    expect(res.status).toBe(201);
    expect(res.json.granted).toBe(1);
    const bal = await call(`/v1/leave/balance?employeeId=${employeeA}&leaveTypeId=${typeId}`, { tenantId: tenantA, userId: USER_1, roles: ['hr.view'] });
    expect(bal.json[0].balanceDays).toBeCloseTo(1, 5);
  });
  it('balance cannot be edited (append-only): direct update rejected', async () => {
    // leave_ledger has trigger reject_mutation
    let err: any;
    try { await owner.query(`UPDATE leave_ledger SET qty=999 WHERE tenant_id=$1`, [tenantA]); } catch (e) { err = e; }
    expect(err).toBeTruthy();
  });
  it('taking leave beyond balance refused', async () => {
    const res = await call('/v1/leave/requests', { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'], body: { employeeId: employeeA, leaveTypeId: typeId, startDate: '2026-03-01', endDate: '2026-03-10' } });
    expect(res.status).toBe(400);
  });
  it('request + approve makes PAID_LEAVE and paid', async () => {
    // grant more
    await call('/v1/leave/accrual', { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'], body: { employeeId: employeeA, leaveTypeId: typeId, frequency: 'MONTHLY', asOfDate: '2026-02-15' } });
    const req = await call('/v1/leave/requests', { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'], body: { employeeId: employeeA, leaveTypeId: typeId, startDate: '2026-03-02', endDate: '2026-03-02' } });
    expect(req.status).toBe(201);
    const approve = await call(`/v1/leave/requests/${req.json.id}/approve`, { method: 'POST', tenantId: tenantA, userId: USER_2, roles: ['hr.write'], body: {} });
    expect(approve.status).toBe(201);
    expect(approve.json.status).toBe('APPROVED');
    const row = await owner.query(`SELECT status FROM attendance_days WHERE tenant_id=$1 AND employee_id=$2 AND day_date='2026-03-02'`, [tenantA, employeeA]);
    expect(row.rows[0].status).toBe('PAID_LEAVE');
  });
  it('tenant B cannot see tenant A leave', async () => {
    const res = await call('/v1/leave/types', { tenantId: tenantB, userId: USER_2, roles: ['hr.view'] });
    expect(res.status).toBe(200);
    expect((res.json.items ?? res.json ?? []).length).toBe(0);
  });
  it('carry-forward lapses excess', async () => {
    const t2 = await call('/v1/leave/types', { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'], body: { code: 'EL', name: 'Earned', leaveKind: 'EARNED', annualQuota: 10, accrualFrequency: 'YEARLY', carryForward: true, maxCarryForwardDays: 5, encashable: true } });
    const tid = t2.json.id;
    // grant 10
    await call('/v1/leave/accrual', { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'], body: { employeeId: employeeA, leaveTypeId: tid, frequency: 'YEARLY', asOfDate: '2026-06-01' } });
    const cf = await call('/v1/leave/carry-forward', { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'], body: { fromYear: 2026, toYear: 2027 } });
    expect(cf.status).toBe(201);
  });
  it('carry-forward is not repeated for the same year', async () => {
    const cf = await call('/v1/leave/carry-forward', { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'], body: { fromYear: 2026, toYear: 2027 } });
    expect(cf.status).toBe(201);
    // The first run already carried five days into 2027-01-01; the second
    // run must count that carry as skipped, not credit it a second time.
    expect(cf.json.skipped).toBeGreaterThanOrEqual(1);
    expect(cf.json.processed).toBe(0);
    const carried = await owner.query(
      `SELECT COALESCE(SUM(qty), 0) AS qty FROM leave_ledger
        WHERE tenant_id=$1 AND employee_id=$2 AND day_date='2027-01-01' AND reference_type='CARRY_FORWARD'`,
      [tenantA, employeeA],
    );
    expect(Number(carried.rows[0].qty)).toBe(5);
  });
  it('accrual is idempotent for the same day', async () => {
    const body = { employeeId: employeeA, leaveTypeId: typeId, frequency: 'MONTHLY', asOfDate: '2026-07-15' };
    const first = await call('/v1/leave/accrual', { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'], body });
    expect(first.status).toBe(201);
    expect(first.json.granted).toBe(1);
    expect(first.json.skipped).toBe(0);
    const second = await call('/v1/leave/accrual', { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'], body });
    expect(second.status).toBe(201);
    expect(second.json.granted).toBe(0);
    expect(second.json.skipped).toBe(1);
    const bal = await call(`/v1/leave/balance?employeeId=${employeeA}&leaveTypeId=${typeId}`, { tenantId: tenantA, userId: USER_1, roles: ['hr.view'] });
    expect(bal.json[0].balanceDays).toBeCloseTo(1, 5);
  });
  it('approval keeps a day the employee actually worked', async () => {
    await call('/v1/leave/accrual', { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'], body: { employeeId: employeeA, leaveTypeId: typeId, frequency: 'MONTHLY', asOfDate: '2026-07-16' } });
    await owner.query(
      `INSERT INTO attendance_days (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version)
       VALUES ($1, $2, '2026-07-20', 'PRESENT', 480, 0, 'test')`,
      [tenantA, employeeA],
    );
    const req = await call('/v1/leave/requests', { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'], body: { employeeId: employeeA, leaveTypeId: typeId, startDate: '2026-07-20', endDate: '2026-07-21' } });
    expect(req.status).toBe(201);
    const approve = await call(`/v1/leave/requests/${req.json.id}/approve`, { method: 'POST', tenantId: tenantA, userId: USER_2, roles: ['hr.write'], body: {} });
    expect(approve.status, JSON.stringify(approve.json)).toBe(201);
    expect(approve.json.attendanceDaysAlreadyOnSheet).toContain('2026-07-20');
    const rows = await owner.query(
      `SELECT day_date, status, worked_minutes FROM attendance_days
        WHERE tenant_id=$1 AND employee_id=$2 AND day_date BETWEEN '2026-07-20' AND '2026-07-21'
        ORDER BY day_date`,
      [tenantA, employeeA],
    );
    expect(rows.rows).toEqual([
      { day_date: '2026-07-20', status: 'PRESENT', worked_minutes: 480 },
      { day_date: '2026-07-21', status: 'PAID_LEAVE', worked_minutes: 0 },
    ]);
  });
  it('approval refuses a locked day, names the regularisation path, and writes nothing', async () => {
    await call('/v1/leave/accrual', { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'], body: { employeeId: employeeA, leaveTypeId: typeId, frequency: 'MONTHLY', asOfDate: '2026-07-17' } });
    await owner.query(
      `INSERT INTO attendance_days (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version, locked_at)
       VALUES ($1, $2, '2026-07-22', 'PRESENT', 480, 0, 'test', now())`,
      [tenantA, employeeA],
    );
    const req = await call('/v1/leave/requests', { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'], body: { employeeId: employeeA, leaveTypeId: typeId, startDate: '2026-07-22', endDate: '2026-07-22' } });
    expect(req.status).toBe(201);
    const approve = await call(`/v1/leave/requests/${req.json.id}/approve`, { method: 'POST', tenantId: tenantA, userId: USER_2, roles: ['hr.write'], body: {} });
    expect(approve.status, JSON.stringify(approve.json)).toBe(409);
    const message = String(approve.json?.message ?? approve.json?.error ?? '');
    expect(message).toMatch(/locked/);
    expect(message).toMatch(/regularizations/);
    const day = await owner.query(`SELECT status, worked_minutes FROM attendance_days WHERE tenant_id=$1 AND employee_id=$2 AND day_date='2026-07-22'`, [tenantA, employeeA]);
    expect(day.rows[0]).toEqual({ status: 'PRESENT', worked_minutes: 480 });
    const request = await owner.query(`SELECT status FROM leave_requests WHERE tenant_id=$1 AND id=$2`, [tenantA, req.json.id]);
    expect(request.rows[0].status).toBe('PENDING');
    const ledger = await owner.query(`SELECT COALESCE(SUM(qty), 0) AS qty FROM leave_ledger WHERE tenant_id=$1 AND employee_id=$2 AND leave_type_id=$3`, [tenantA, employeeA, typeId]);
    expect(Number(ledger.rows[0].qty)).toBeCloseTo(1, 5);
  });
  it('encashment pays out', async () => {
    // find earned type
    const types: any = await call('/v1/leave/types', { tenantId: tenantA, userId: USER_1, roles: ['hr.view'] });
    const et = types.json.find((t: any) => t.code === 'EL');
    const res = await call('/v1/leave/encashments', { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'], body: { employeeId: employeeA, leaveTypeId: et.id, days: 2, dailyRatePaisa: 100000 } });
    expect(res.status).toBe(201);
  });
});
