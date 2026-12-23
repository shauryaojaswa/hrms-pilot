/**
 * ONE-TIME ENTRIES, WRITTEN AT LAST.
 *
 * The table and the engine's `snapshot.oneTime` existed; only SQL could fill it.
 * These tests prove the API over a real Postgres:
 *
 *   1. an entry is created against an existing period and listed back;
 *   2. an exact duplicate is refused (the engine ADDS entries - a duplicate
 *      pays the money twice), and an Idempotency-Key replays instead;
 *   3. the amount is integer paise, positive;
 *   4. the period must exist, and the employee must be this tenant's;
 *   5. a delete is allowed before a run and refused after one;
 *   6. another tenant sees nothing and cannot delete;
 *   7. every write is audited;
 *   8. hr.view reads but does not write.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import express from 'express';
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
let userA: string;
let userB: string;
let employeeA: string;
let periodA: string;

async function call(
  path: string,
  opts: {
    method?: string;
    body?: unknown;
    tenantId?: string;
    userId?: string;
    roles?: string[];
    headers?: Record<string, string>;
  } = {},
): Promise<{ status: number; json: any }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method: opts.method ?? 'GET',
    headers: {
      'content-type': 'application/json',
      'x-tenant-id': opts.tenantId ?? tenantA,
      'x-user-id': opts.userId ?? userA,
      'x-roles': (opts.roles ?? ['payroll.run', 'payroll.view']).join(','),
      ...(opts.headers ?? {}),
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await response.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, json };
}

function entry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    employeeId: employeeA,
    period: { periodStart: '2026-05-01', periodEnd: '2026-05-31' },
    code: 'BONUS',
    label: 'Annual bonus',
    kind: 'EARNING',
    amountPaisa: '500000',
    wageCharacter: 'STATUTORY_BONUS',
    ...overrides,
  };
}

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_ote_a_${Date.now()}`])).rows[0].id;
  tenantB = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_ote_b_${Date.now()}`])).rows[0].id;
  userA = testUserId(tenantA, 1);
  userB = testUserId(tenantB, 1);
  const entity = (
    await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'OTE Ltd') RETURNING id`, [tenantA])
  ).rows[0].id;
  const location = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1, $2, 'Pune', 'MH') RETURNING id`,
      [tenantA, entity],
    )
  ).rows[0].id;
  employeeA = (
    await owner.query(
      `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id)
       VALUES ($1, 'OTE-1', 'Entry Person', '1990-01-01', 'MALE', '2020-01-01', $2) RETURNING id`,
      [tenantA, location],
    )
  ).rows[0].id;
  periodA = (
    await owner.query(
      `INSERT INTO payroll_periods (tenant_id, year, month, start_date, end_date)
       VALUES ($1, 2026, 5, '2026-05-01', '2026-05-31') RETURNING id`,
      [tenantA],
    )
  ).rows[0].id;

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  app.use(express.json({ limit: '1mb' }));
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 60_000);

afterAll(async () => {
  await app?.close();
  await owner.query('SELECT purge_tenant($1)', [tenantA]).catch(() => undefined);
  await owner.query('SELECT purge_tenant($1)', [tenantB]).catch(() => undefined);
  await owner.end();
}, 60_000);

describe('one-time entries', () => {
  let createdId: string;

  it('creates an entry against an existing period and lists it', async () => {
    const res = await call('/v1/payroll/one-time-entries', { method: 'POST', body: entry() });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    createdId = res.json.id;
    expect(res.json.amountPaisa).toBe('500000');
    expect(res.json.kind).toBe('EARNING');
    expect(res.json.periodId).toBe(periodA);

    const list = await call(`/v1/payroll/one-time-entries?periodId=${periodA}`);
    expect(list.status).toBe(200);
    expect(list.json.items.map((item: any) => item.id)).toContain(createdId);
  });

  it('refuses an exact duplicate, and an Idempotency-Key replays instead', async () => {
    const duplicate = await call('/v1/payroll/one-time-entries', { method: 'POST', body: entry() });
    expect(duplicate.status).toBe(409);
    expect(String(duplicate.json?.message ?? duplicate.json?.error ?? '')).toMatch(/identical/);

    const body = entry({ amountPaisa: '750000' });
    const first = await call('/v1/payroll/one-time-entries', {
      method: 'POST',
      body,
      headers: { 'idempotency-key': 'ote-once' },
    });
    expect(first.status, JSON.stringify(first.json)).toBe(201);
    const replay = await call('/v1/payroll/one-time-entries', {
      method: 'POST',
      body,
      headers: { 'idempotency-key': 'ote-once' },
    });
    expect(replay.status).toBe(201);
    expect(replay.json.id).toBe(first.json.id);
    const rows = await owner.query(
      `SELECT count(*)::int AS c FROM one_time_entries WHERE tenant_id = $1 AND amount_paisa = 750000`,
      [tenantA],
    );
    expect(rows.rows[0].c).toBe(1);
  });

  it('refuses an amount that is not positive integer paise', async () => {
    for (const amountPaisa of ['0', '-100', '12.5', 'abc', 100.5]) {
      const res = await call('/v1/payroll/one-time-entries', {
        method: 'POST',
        body: entry({ amountPaisa }),
      });
      expect(res.status, `amountPaisa=${String(amountPaisa)}`).toBe(400);
    }
  });

  it('refuses a period that does not exist and an employee of another tenant', async () => {
    const noPeriod = await call('/v1/payroll/one-time-entries', {
      method: 'POST',
      body: entry({ period: { periodStart: '2020-01-01', periodEnd: '2020-01-31' } }),
    });
    expect(noPeriod.status).toBe(400);
    expect(String(noPeriod.json?.message ?? '')).toMatch(/no payroll period exists/);

    const otherEmployee = await call('/v1/payroll/one-time-entries', {
      method: 'POST',
      body: entry({ employeeId: '11111111-1111-4111-8111-111111111111' }),
    });
    expect(otherEmployee.status).toBe(404);
  });

  it('deletes before a run and refuses after one', async () => {
    const removable = await call('/v1/payroll/one-time-entries', {
      method: 'POST',
      body: entry({ code: 'ADVANCE', label: 'Advance recovery', kind: 'DEDUCTION', amountPaisa: '100000' }),
    });
    expect(removable.status).toBe(201);
    const deleted = await call(`/v1/payroll/one-time-entries/${removable.json.id}`, { method: 'DELETE' });
    expect(deleted.status, JSON.stringify(deleted.json)).toBe(200);

    // A run for the period freezes the entries into its snapshot.
    const run = await call('/v1/payroll/runs', {
      method: 'POST',
      body: {
        period: { periodStart: '2026-05-01', periodEnd: '2026-05-31', financialYear: '2026-27' },
        employeeIds: [employeeA],
      },
    });
    expect(run.status, JSON.stringify(run.json)).toBe(201);
    const refused = await call(`/v1/payroll/one-time-entries/${createdId}`, { method: 'DELETE' });
    expect(refused.status).toBe(409);
    expect(String(refused.json?.message ?? '')).toMatch(/payroll run already exists/);
  });

  it("is the tenant's own: another tenant sees nothing and cannot delete", async () => {
    const list = await call('/v1/payroll/one-time-entries', {
      tenantId: tenantB,
      userId: userB,
      roles: ['payroll.view'],
    });
    expect(list.status).toBe(200);
    expect(list.json.items).toEqual([]);
    const deleted = await call(`/v1/payroll/one-time-entries/${createdId}`, {
      method: 'DELETE',
      tenantId: tenantB,
      userId: userB,
    });
    expect(deleted.status).toBe(404);
  });

  it('audits every write', async () => {
    const rows = await owner.query(
      `SELECT action FROM audit_log WHERE tenant_id = $1 AND entity = 'one_time_entry' ORDER BY action`,
      [tenantA],
    );
    expect(rows.rows.map((row) => row.action)).toEqual(
      expect.arrayContaining(['one_time_entry.created', 'one_time_entry.deleted']),
    );
  });

  it('lets hr.view read but not write', async () => {
    const list = await call('/v1/payroll/one-time-entries', { roles: ['payroll.view'] });
    expect(list.status).toBe(200);
    const create = await call('/v1/payroll/one-time-entries', {
      method: 'POST',
      roles: ['payroll.view'],
      body: entry({ code: 'VIEWONLY', amountPaisa: '111' }),
    });
    expect(create.status).toBe(403);
  });
});
