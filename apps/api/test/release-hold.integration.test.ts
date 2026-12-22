import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import fs from 'node:fs/promises';
import path from 'node:path';
import { AppModule } from '../src/app.module.js';
import { testUserId } from './test-ids.js';

/**
 * Holding one payslip back while the rest go out.
 *
 * A payslip, once delivered, cannot be undelivered - so the control that
 * matters is BEFORE delivery: publish a selection, keep one back with a
 * reason, let it go later. These tests also pin the rule that makes that
 * safe: a payslip is never delivered twice, and a held one is never
 * delivered at all, not even by a retry.
 */
const OWNER_URL = process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const owner = new pg.Client({ connectionString: OWNER_URL });

let app: INestApplication;
let baseUrl: string;
let tenantA: string;
let tenantB: string;
let USER_1: string;
let lockedRunId: string;
let employeeA: string;
let employeeB: string;

const documentStore = path.join(process.env.TEMP ?? '.', `hrms-hold-store-${process.pid}`);

async function call(path: string, options: any = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (options.tenantId) headers['x-tenant-id'] = options.tenantId;
  if (options.userId) headers['x-user-id'] = options.userId;
  if (options.roles) headers['x-roles'] = options.roles.join(',');
  if (options.key) headers['idempotency-key'] = options.key;
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  return { status: response.status, json: text.length > 0 ? JSON.parse(text) : null };
}

function statementResult(employeeCode: string) {
  return JSON.stringify({
    employeeId: 'ignored',
    employeeCode,
    lines: [
      { code: 'BASIC', name: 'Basic', kind: 'EARNING', amountPaise: '2000000', trace: { rule: 'fixture' } },
    ],
    grossPaise: '2000000',
    employeeDeductionsPaise: '360000',
    netPaise: '1640000',
    employerContributionsPaise: '0',
    lopImpactPaise: '0',
    payableDays: '31',
    lopDays: '0',
    factor: '1',
    statutoryWagesPaise: '2000000',
    paymentWagesPaise: '2000000',
    wageAddBackPaise: '0',
    rulePackVersions: {},
    engineVersion: '1.0.0',
    inputHash: 'in',
    outputHash: 'out',
    exceptions: [],
  });
}

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant('it_hold_a') AS id`)).rows[0].id;
  tenantB = (await owner.query(`SELECT provision_tenant('it_hold_b') AS id`)).rows[0].id;
  USER_1 = testUserId(tenantA, 1);

  const entity = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'Hold Ltd') RETURNING id`, [tenantA])).rows[0].id;
  const location = (await owner.query(`INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'Pune','MH') RETURNING id`, [tenantA, entity])).rows[0].id;
  employeeA = (await owner.query(`INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags) VALUES ($1,'HOLD-1','Hold One','1990-01-01','MALE','2020-01-01',$2,'{}'::jsonb) RETURNING id`, [tenantA, location])).rows[0].id;
  employeeB = (await owner.query(`INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags) VALUES ($1,'HOLD-2','Hold Two','1990-01-01','MALE','2020-01-01',$2,'{}'::jsonb) RETURNING id`, [tenantA, location])).rows[0].id;

  const period = (await owner.query(`INSERT INTO payroll_periods (tenant_id, year, month, start_date, end_date) VALUES ($1,2026,11,'2026-11-01','2026-11-30') RETURNING id`, [tenantA])).rows[0].id;
  lockedRunId = (await owner.query(`INSERT INTO payroll_runs (tenant_id, period_id, entity_id, status, engine_version) VALUES ($1,$2,$3,'LOCKED','test') RETURNING id`, [tenantA, period, entity])).rows[0].id;
  for (const [employeeId, code] of [
    [employeeA, 'HOLD-1'],
    [employeeB, 'HOLD-2'],
  ] as const) {
    await owner.query(
      `INSERT INTO payroll_statements (tenant_id, run_id, employee_id, gross_paisa, deductions_paisa, net_paisa, output_hash, result)
       VALUES ($1,$2,$3,2000000,360000,1640000,'h',$4)`,
      [tenantA, lockedRunId, employeeId, statementResult(code)],
    );
  }

  process.env.DOCUMENT_STORE_PATH = documentStore;

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 60_000);

afterAll(async () => {
  await app?.close();
  await fs.rm(documentStore, { recursive: true, force: true });
  delete process.env.DOCUMENT_STORE_PATH;
  await owner.query('SELECT purge_tenant($1)', [tenantA]).catch(() => undefined);
  await owner.query('SELECT purge_tenant($1)', [tenantB]).catch(() => undefined);
  await owner.end();
}, 60_000);

const release = (body: any, key?: string) =>
  call(`/v1/payroll/runs/${lockedRunId}/release`, {
    method: 'POST',
    tenantId: tenantA,
    userId: USER_1,
    roles: ['payroll.approve'],
    body,
    key,
  });

const status = () =>
  call(`/v1/payroll/runs/${lockedRunId}/release`, { tenantId: tenantA, userId: USER_1, roles: ['payroll.view'] });

const deliveryOf = (json: any, employeeId: string) => json.deliveries.find((d: any) => d.employee_id === employeeId);

describe('holding a payslip back', () => {
  it('publishes a selection and leaves the rest unsent', async () => {
    const res = await release({ channel: 'FILE', employeeIds: [employeeA] });
    expect(res.status).toBe(201);
    expect(res.json.deliveries).toHaveLength(2);
    expect(deliveryOf(res.json, employeeA).status).toBe('SENT');
    expect(deliveryOf(res.json, employeeB).status).toBe('PENDING');

    // A partial publish does not finish the release: the run stays LOCKED so
    // the rest can follow.
    const run = await owner.query(`SELECT status FROM payroll_runs WHERE tenant_id=$1 AND id=$2`, [tenantA, lockedRunId]);
    expect(run.rows[0].status).toBe('LOCKED');
  });

  it('refuses a selection that names an employee with no statement', async () => {
    const res = await release({ channel: 'FILE', employeeIds: ['11111111-1111-1111-1111-111111111111'] });
    expect(res.status).toBe(400);
    expect(String(res.json?.message ?? '')).toContain('no statement');
  });

  it('holds one back with a reason, and a release then skips it', async () => {
    const held = await call(`/v1/payroll/runs/${lockedRunId}/release/deliveries/${deliveryOf((await status()).json, employeeB).id}/hold`, {
      method: 'POST',
      tenantId: tenantA,
      userId: USER_1,
      roles: ['payroll.approve'],
      body: { reason: 'address under correction' },
    });
    expect(held.status).toBe(201);
    const b = deliveryOf(held.json, employeeB);
    expect(b.held).toBe(true);
    expect(b.held_reason).toBe('address under correction');
    expect(b.held_by).toBe(USER_1);

    // A full release must not send the held one.
    const again = await release({ channel: 'FILE' });
    expect(again.status).toBe(201);
    expect(deliveryOf(again.json, employeeB).status).toBe('PENDING');
    expect(deliveryOf(again.json, employeeA).status).toBe('SENT');
  });

  it('a held payslip refuses even a targeted retry', async () => {
    const b = deliveryOf((await status()).json, employeeB);
    const res = await call(`/v1/payroll/runs/${lockedRunId}/release/deliveries/${b.id}/retry`, {
      method: 'POST',
      tenantId: tenantA,
      userId: USER_1,
      roles: ['payroll.approve'],
    });
    expect(res.status).toBe(400);
    expect(String(res.json?.message ?? '')).toContain('held');
  });

  it('cannot hold a payslip that has already been delivered', async () => {
    const a = deliveryOf((await status()).json, employeeA);
    const res = await call(`/v1/payroll/runs/${lockedRunId}/release/deliveries/${a.id}/hold`, {
      method: 'POST',
      tenantId: tenantA,
      userId: USER_1,
      roles: ['payroll.approve'],
      body: { reason: 'too late' },
    });
    expect(res.status).toBe(400);
    expect(String(res.json?.message ?? '')).toContain('cannot be held');
  });

  it('unholds it, and the next release sends it - once', async () => {
    const b = deliveryOf((await status()).json, employeeB);
    const unheld = await call(`/v1/payroll/runs/${lockedRunId}/release/deliveries/${b.id}/unhold`, {
      method: 'POST',
      tenantId: tenantA,
      userId: USER_1,
      roles: ['payroll.approve'],
    });
    expect(unheld.status).toBe(201);
    expect(deliveryOf(unheld.json, employeeB).held).toBe(false);

    const done = await release({ channel: 'FILE' });
    expect(done.status).toBe(201);
    expect(deliveryOf(done.json, employeeB).status).toBe('SENT');
    // The release is complete now: the run is PUBLISHED, and a published run
    // is never released again - which is what "a payslip is delivered once"
    // means at the run level.
    const run = await owner.query(`SELECT status FROM payroll_runs WHERE tenant_id=$1 AND id=$2`, [tenantA, lockedRunId]);
    expect(run.rows[0].status).toBe('PUBLISHED');
    const again = await release({ channel: 'FILE' });
    expect(again.status).toBe(400);
  });

  it('never delivers the same payslip twice', async () => {
    const res = await status();
    expect(res.json.summary.sent).toBe(2);
    expect(res.json.deliveries.every((d: any) => d.status === 'SENT')).toBe(true);
    const rows = await owner.query(
      `SELECT count(*)::int AS n FROM payroll_release_deliveries WHERE tenant_id=$1 AND run_id=$2`,
      [tenantA, lockedRunId],
    );
    expect(rows.rows[0].n).toBe(2);
  });

  it("a hold is refused for another tenant's delivery", async () => {
    const res = await call(`/v1/payroll/runs/${lockedRunId}/release/deliveries/22222222-2222-2222-2222-222222222222/hold`, {
      method: 'POST',
      tenantId: tenantB,
      userId: USER_1,
      roles: ['payroll.approve'],
      body: { reason: 'not mine' },
    });
    expect(res.status).toBe(404);
  });
});
