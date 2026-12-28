/**
 * Money-mutation concurrency guards (found by the live money-integrity oracle suite).
 *
 *  - lock(): 5 parallel locks of an APPROVED run used to return TWO 201s and
 *    write two 'payroll.run.locked' audit rows (SELECT was unlocked, UPDATE had
 *    no rowCount check). Exactly one may win; the rest get 400 and no audit.
 *  - approve(): same unlocked SELECT pattern -> serialised with FOR UPDATE and
 *    exactly one of 5 parallel approvals may win and audit.
 *  - one-time entries: 5 parallel identical creates (no Idempotency-Key) used to
 *    insert TWO rows (double bonus). The employee row lock serialises the
 *    duplicate check -> exactly one 201, four 409, one row in the database.
 */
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
let tenant: string;
let userA: string;
let userB: string;
let entityId: string;
let locationId: string;
let employeeId: string;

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
  let json: any = null;
  try { json = text.length > 0 ? JSON.parse(text) : null; } catch { json = null; }
  return { status: response.status, json };
}

async function periodFor(year: number, month: number): Promise<string> {
  const start = `${year}-${String(month).padStart(2, '0')}-01`;
  const endDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const end = `${year}-${String(month).padStart(2, '0')}-${String(endDay).padStart(2, '0')}`;
  const r = await owner.query(
    `INSERT INTO payroll_periods (tenant_id, year, month, start_date, end_date)
     VALUES ($1,$2,$3,$4,$5) RETURNING id`,
    [tenant, year, month, start, end],
  );
  return r.rows[0].id as string;
}

beforeAll(async () => {
  await owner.connect();
  tenant = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_money_conc_${Date.now()}`])).rows[0].id;
  userA = testUserId(tenant, 1);
  userB = testUserId(tenant, 2);
  entityId = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'Money Concurrency Co') RETURNING id`, [tenant])).rows[0].id;
  locationId = (await owner.query(`INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'Hubballi','KA') RETURNING id`, [tenant, entityId])).rows[0].id;
  employeeId = (await owner.query(
    `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id)
     VALUES ($1,'MC-01','Conc Person','1992-03-04','FEMALE','2021-01-01',$2) RETURNING id`,
    [tenant, locationId],
  )).rows[0].id;

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.listen(0);
  baseUrl = `http://127.0.0.1:${app.getHttpServer().address().port}`;
}, 60_000);

afterAll(async () => {
  await app?.close();
  await owner.query('SELECT purge_tenant($1)', [tenant]).catch(() => undefined);
  await owner.end();
}, 60_000);

describe('money-mutation concurrency', () => {
  it('five parallel locks of an APPROVED run: exactly one 201, four 400, one audit row', async () => {
    const periodId = await periodFor(2026, 9);
    const runId = (await owner.query(
      `INSERT INTO payroll_runs (tenant_id, period_id, entity_id, status, engine_version, created_by)
       VALUES ($1,$2,$3,'APPROVED','test',$4) RETURNING id`,
      [tenant, periodId, entityId, userA],
    )).rows[0].id as string;

    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        call(`/v1/payroll/runs/${runId}/lock`, { method: 'POST', tenantId: tenant, userId: userA, roles: ['payroll.approve'], body: {} }),
      ),
    );
    const wins = results.filter((r) => r.status < 300);
    expect(wins).toHaveLength(1);
    expect(results.filter((r) => r.status === 400)).toHaveLength(4);

    const run = (await owner.query(`SELECT status FROM payroll_runs WHERE tenant_id=$1 AND id=$2`, [tenant, runId])).rows[0];
    expect(run.status).toBe('LOCKED');
    const audits = await owner.query(
      `SELECT count(*)::int AS c FROM audit_log WHERE tenant_id=$1 AND action='payroll.run.locked' AND entity_id=$2`,
      [tenant, runId],
    );
    expect(audits.rows[0].c).toBe(1);
  }, 60_000);

  it('five parallel approvals of a COMPUTED run by a second user: exactly one 201, one audit row', async () => {
    const periodId = await periodFor(2026, 10);
    const runId = (await owner.query(
      `INSERT INTO payroll_runs (tenant_id, period_id, entity_id, status, engine_version, created_by)
       VALUES ($1,$2,$3,'COMPUTED','test',$4) RETURNING id`,
      [tenant, periodId, entityId, userA],
    )).rows[0].id as string;

    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        call(`/v1/payroll/runs/${runId}/approve`, { method: 'POST', tenantId: tenant, userId: userB, roles: ['payroll.approve'], body: {} }),
      ),
    );
    const wins = results.filter((r) => r.status < 300);
    expect(wins).toHaveLength(1);
    expect(results.filter((r) => r.status === 400)).toHaveLength(4);

    const run = (await owner.query(`SELECT status FROM payroll_runs WHERE tenant_id=$1 AND id=$2`, [tenant, runId])).rows[0];
    expect(run.status).toBe('APPROVED');
    const audits = await owner.query(
      `SELECT count(*)::int AS c FROM audit_log WHERE tenant_id=$1 AND action='payroll.run.approved' AND entity_id=$2`,
      [tenant, runId],
    );
    expect(audits.rows[0].c).toBe(1);
  }, 60_000);

  it('five parallel identical one-time entries (no Idempotency-Key): exactly one row, one 201, four 409', async () => {
    await periodFor(2026, 11);
    const body = {
      employeeId,
      period: { periodStart: '2026-11-01', periodEnd: '2026-11-30' },
      code: 'FESTIVAL_BONUS',
      label: 'Festival bonus',
      kind: 'EARNING',
      amountPaisa: '500000',
      wageCharacter: 'VARIABLE_PAY',
    };
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        call('/v1/payroll/one-time-entries', { method: 'POST', tenantId: tenant, userId: userA, roles: ['payroll.run'], body }),
      ),
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(4);

    const rows = await owner.query(
      `SELECT count(*)::int AS c FROM one_time_entries WHERE tenant_id=$1 AND employee_id=$2 AND code='FESTIVAL_BONUS'`,
      [tenant, employeeId],
    );
    expect(rows.rows[0].c).toBe(1);
  }, 60_000);
});
