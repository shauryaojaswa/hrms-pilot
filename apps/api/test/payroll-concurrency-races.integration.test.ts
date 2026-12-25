/**
 * Concurrent payroll run creation races against real Postgres (88 migrations,
 * unique indexes payroll_periods_tenant_period_key_uq, payroll_runs_active_uq,
 * payroll_runs_request_hash_uq).
 *
 * Invariants proven under real parallel HTTP requests:
 *   - never a 5xx, never duplicate periods, never two active runs for the same
 *     (tenant, period, entity, run_kind);
 *   - 12 identical-body requests coalesce onto ONE active run and every 2xx
 *     response's runId points to a fully written COMPUTED run (all employee
 *     statements present — never a half-persisted run);
 *   - 12 different-body requests on one brand-new period also leave at most ONE
 *     active run and every 2xx runId has complete statements.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import express from 'express';
import pg from 'pg';
import { AppModule } from '../src/app.module.js';
import { testUserId } from './test-ids.js';

const OWNER_URL = process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const ROLES = 'hr.view,hr.write,payroll.view,payroll.run,payroll.approve';
const ACTIVE_STATUSES = ['COMPUTING', 'COMPUTED', 'PENDING_APPROVAL', 'APPROVED', 'LOCKED'];

let app: INestApplication;
let baseUrl = '';
let owner: pg.Client;
let tenantId = '';
let locationId = '';
const userIds: string[] = [];
const empIds: string[] = [];

async function postRun(userId: string, body: unknown): Promise<{ status: number; json: any; text: string }> {
  const r = await fetch(`${baseUrl}/v1/payroll/runs?sync=true`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-tenant-id': tenantId, 'x-user-id': userId, 'x-roles': ROLES },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: r.status, json, text };
}

async function assertPeriodAndRunsConsistent(periodKey: string, responses: Array<{ status: number; json: any; text: string }>, expectedPeriodRows = 1) {
  for (const r of responses) {
    expect(r.status, `unexpected response ${r.status}: ${r.text.slice(0, 250)}`).toBeLessThan(500);
    expect([201, 409]).toContain(r.status);
  }
  const periods = (await owner.query('SELECT id FROM payroll_periods WHERE tenant_id=$1 AND period_key=$2', [tenantId, periodKey])).rows;
  expect(periods.length).toBe(expectedPeriodRows);
  if (periods.length !== 1) return;
  const periodId = periods[0].id;
  const runs = (await owner.query(
    `SELECT r.id, r.status, r.total_employee_count, r.computed_employee_count, count(s.id)::int AS stmts
       FROM payroll_runs r LEFT JOIN payroll_statements s ON s.tenant_id = r.tenant_id AND s.run_id = r.id
      WHERE r.tenant_id = $1 AND r.period_id = $2 GROUP BY r.id`,
    [tenantId, periodId],
  )).rows;
  const active = runs.filter((r) => ACTIVE_STATUSES.includes(r.status));
  expect(active.length).toBe(1);
  const activeIds = new Set(active.map((r) => r.id));
  for (const r of responses) {
    if (r.status !== 201) continue;
    const rid = r.json.runId;
    expect(activeIds.has(rid), `2xx returned runId ${rid} not in active run set`).toBe(true);
    const row = active.find((x) => x.id === rid);
    expect(row.status).toBe('COMPUTED');
    expect(Number(row.total_employee_count)).toBeGreaterThan(0);
    expect(Number(row.computed_employee_count)).toBe(Number(row.total_employee_count));
    expect(Number(row.stmts)).toBe(Number(row.computed_employee_count));
  }
}

beforeAll(async () => {
  process.env.AUTH_MODE = 'dev';
  owner = new pg.Client({ connectionString: OWNER_URL });
  await owner.connect();
  tenantId = (await owner.query('SELECT provision_tenant($1) AS id', [`it_pcrace_${Date.now()}`])).rows[0].id;
  const eid = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'PCR Synth') RETURNING id`, [tenantId])).rows[0].id;
  locationId = (await owner.query(`INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'Loc','MH') RETURNING id`, [tenantId, eid])).rows[0].id;
  const ts = Date.now();
  for (let i = 0; i < 20; i++) userIds.push(testUserId(tenantId, 100 + i));
  await owner.query(`INSERT INTO users (tenant_id, id, full_name, email) SELECT $1, u::uuid, 'PCR User', 'pcr-' || u || '@example.test' FROM unnest($2::text[]) u`, [tenantId, userIds]);
  await owner.query(`INSERT INTO memberships (tenant_id, user_id, roles) SELECT $1, u::uuid, '{}'::text[] FROM unnest($2::text[]) u`, [tenantId, userIds]);
  void ts;

  for (let i = 1; i <= 6; i++) {
    const id = (await owner.query(
      `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, status, statutory_flags)
       VALUES ($1, $2, 'PCR Emp ' || $2, '1990-01-01', 'MALE', '2022-01-01', $3, 'ACTIVE', '{"pf":false,"esi":false,"ptExempt":true,"lwfExempt":true}'::jsonb) RETURNING id`,
      [tenantId, `PCR-${i}`, locationId],
    )).rows[0].id;
    empIds.push(id);
  }
  const sid = (await owner.query(`INSERT INTO salary_structures (tenant_id, name, status) VALUES ($1,'PCRStruct','PUBLISHED') RETURNING id`, [tenantId])).rows[0].id;
  const comps = { components: [{ code: 'BASIC', name: 'Basic', kind: 'EARNING', source: 'FIXED', rounding: 'PAISE_HALF_UP', prorate: true, balancing: false, character: 'BASIC', exemptUnder: 'NONE' }], monthly: { BASIC: '2000000' } };
  await owner.query(
    `INSERT INTO employee_salary_versions (tenant_id, employee_id, structure_id, ctc_paisa, components, valid_from) SELECT $1, e.id, $2, 24000000, $3::jsonb, '2026-01-01' FROM employees e WHERE e.tenant_id = $1`,
    [tenantId, sid, JSON.stringify(comps)],
  );
  for (const [pStart, pEnd] of [['2027-03-01', '2027-03-31'], ['2027-04-01', '2027-04-30'], ['2027-05-01', '2027-05-31']]) {
    await owner.query(
      `INSERT INTO attendance_days (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version)
       SELECT e.tenant_id, e.id, gs.d::date, 'PRESENT', 480, 0, 'pcr' FROM employees e CROSS JOIN generate_series($2::date, $3::date, '1 day') gs(d) WHERE e.tenant_id = $1`,
      [tenantId, pStart, pEnd],
    );
  }

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  app.use(express.json({ limit: '2mb' }));
  await app.listen(0);
  const addr = app.getHttpServer().address();
  if (typeof addr !== 'object' || !addr) throw new Error('no addr');
  baseUrl = `http://127.0.0.1:${addr.port}`;
}, 90_000);

afterAll(async () => {
  await app?.close();
  if (tenantId) await owner.query('SELECT purge_tenant($1)', [tenantId]).catch(() => undefined);
  await owner?.end();
}, 60_000);

describe('payroll concurrent creation races', () => {
  it('12 identical-body concurrent runs on a fresh period coalesce onto ONE complete COMPUTED run', async () => {
    const body = { period: { periodStart: '2027-03-01', periodEnd: '2027-03-31', financialYear: '2027-28' }, employeeIds: empIds.slice(0, 2), runKind: 'REGULAR' };
    const res = await Promise.all(userIds.slice(0, 12).map((u) => postRun(u, body)));
    await assertPeriodAndRunsConsistent('2027-03-01/2027-03-31', res);
    const runIds = new Set(res.filter((r) => r.status === 201).map((r) => r.json.runId));
    expect(runIds.size).toBe(1);
  }, 90_000);

  it('12 different-body concurrent runs on one fresh period leave exactly 1 active run, 0 five-hundreds, complete statements', async () => {
    const res = await Promise.all(userIds.slice(0, 12).map((u, i) => postRun(u, {
      period: { periodStart: '2027-04-01', periodEnd: '2027-04-30', financialYear: '2027-28' },
      employeeIds: [empIds[i % empIds.length]!],
      runKind: 'REGULAR',
    })));
    await assertPeriodAndRunsConsistent('2027-04-01/2027-04-30', res);
  }, 90_000);

  it('repeated same-body after commit returns the existing run id (idempotent runRequestHash)', async () => {
    const body = { period: { periodStart: '2027-05-01', periodEnd: '2027-05-31', financialYear: '2027-28' }, employeeIds: [empIds[0]!], runKind: 'REGULAR' };
    const r1 = await postRun(userIds[0]!, body);
    expect(r1.status).toBe(201);
    const r2 = await postRun(userIds[1]!, body);
    expect(r2.status).toBe(201);
    expect(r2.json.runId).toBe(r1.json.runId);
  }, 60_000);
});
