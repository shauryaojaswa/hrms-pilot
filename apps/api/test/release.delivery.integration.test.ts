/**
 * The release endpoint, when the deployment cannot deliver.
 *
 * The defect this file is about: an EMAIL release with no mail server was
 * answered with a FILE release, the FILE release wrote to a Windows
 * directory inside a Linux container, on an ephemeral disk, and the API
 * answered 201 with every delivery marked SENT. The employee received
 * nothing and nobody was told.
 *
 * What is proved here, at the API boundary:
 *
 *   - a channel that cannot deliver is REFUSED, loudly, before anything is
 *     written: the release is not recorded and the run is not published;
 *   - a channel that does not exist is a bad request, not a silent no-op;
 *   - a delivery that failed is distinguishable from a delivery that
 *     succeeded, in the response itself.
 */
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import fs from 'node:fs/promises';
import path from 'node:path';
import { AppModule } from '../src/app.module.js';
import { testUserId } from './test-ids.js';

const OWNER_URL = process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const owner = new pg.Client({ connectionString: OWNER_URL });

let app: INestApplication;
let baseUrl: string;
let tenantId: string;
let userId: string;
/** One period for the whole file: a period is unique per tenant and month. */
let periodId: string;

const documentRoot = path.join(process.env.TEMP ?? '.', `hrms-delivery-store-${process.pid}`);

async function call(path_: string, options: any = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (options.tenantId) headers['x-tenant-id'] = options.tenantId;
  if (options.userId) headers['x-user-id'] = options.userId;
  if (options.roles) headers['x-roles'] = options.roles.join(',');
  const response = await fetch(`${baseUrl}${path_}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  return { status: response.status, json: text.length > 0 ? JSON.parse(text) : null };
}

/** A LOCKED run with one computed payslip, so a release has something to deliver. */
async function lockedRun(employeeCode: string): Promise<{ runId: string; employeeId: string }> {
  const entity = (
    await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,$2) RETURNING id`, [
      tenantId,
      `${employeeCode} Ltd`,
    ])
  ).rows[0].id;
  const location = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,$3,'MH') RETURNING id`,
      [tenantId, entity, `Pune ${employeeCode}`],
    )
  ).rows[0].id;
  const employeeId = (
    await owner.query(
      `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags, email)
       VALUES ($1,$2,'Deliverable Employee','1990-01-01','MALE','2020-01-01',$3,'{}'::jsonb,'employee@example.com') RETURNING id`,
      [tenantId, employeeCode, location],
    )
  ).rows[0].id;
  const runId = (
    await owner.query(
      `INSERT INTO payroll_runs (tenant_id, period_id, entity_id, status, engine_version) VALUES ($1,$2,$3,'LOCKED','test') RETURNING id`,
      [tenantId, periodId, entity],
    )
  ).rows[0].id;
  await owner.query(
    `INSERT INTO payroll_statements (tenant_id, run_id, employee_id, gross_paisa, deductions_paisa, net_paisa, output_hash, result)
     VALUES ($1,$2,$3,2000000,360000,1640000,'h',$4)`,
    [
      tenantId,
      runId,
      employeeId,
      JSON.stringify({
        employeeId: 'ignored',
        employeeCode,
        lines: [{ code: 'BASIC', name: 'Basic', kind: 'EARNING', amountPaise: '2000000', trace: { rule: 'fixture' } }],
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
      }),
    ],
  );
  return { runId, employeeId };
}

const previousHost = process.env.SMTP_HOST;
const previousBucket = process.env.S3_BUCKET;
const previousStore = process.env.DOCUMENT_STORE_PATH;

beforeAll(async () => {
  await owner.connect();
  tenantId = (await owner.query(`SELECT provision_tenant('it_rel_delivery') AS id`)).rows[0].id;
  userId = testUserId(tenantId, 1);
  periodId = (
    await owner.query(
      `INSERT INTO payroll_periods (tenant_id, year, month, start_date, end_date) VALUES ($1,2026,10,'2026-10-01','2026-10-31') RETURNING id`,
      [tenantId],
    )
  ).rows[0].id;

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 60000);

afterAll(async () => {
  await app?.close();
  await fs.rm(documentRoot, { recursive: true, force: true });
  await owner.query('SELECT purge_tenant($1)', [tenantId]);
  await owner.end();
}, 60000);

beforeEach(() => {
  delete process.env.SMTP_HOST;
  delete process.env.S3_BUCKET;
  delete process.env.DOCUMENT_STORE_PATH;
});

afterEach(() => {
  if (previousHost === undefined) delete process.env.SMTP_HOST;
  else process.env.SMTP_HOST = previousHost;
  if (previousBucket === undefined) delete process.env.S3_BUCKET;
  else process.env.S3_BUCKET = previousBucket;
  if (previousStore === undefined) delete process.env.DOCUMENT_STORE_PATH;
  else process.env.DOCUMENT_STORE_PATH = previousStore;
});

describe('a release the deployment cannot deliver', () => {
  it('refuses a mail release when there is no mail server, and delivers nothing', async () => {
    const { runId } = await lockedRun('DEL-E1');

    const res = await call(`/v1/payroll/runs/${runId}/release`, {
      method: 'POST',
      tenantId,
      userId,
      roles: ['payroll.approve'],
      body: { channel: 'EMAIL' },
    });

    // The refusal is loud and it is a server-side problem, not a caller
    // mistake: 503, with the configuration that is missing.
    expect(res.status).toBe(503);
    expect(String(res.json?.message ?? res.json?.error ?? '')).toMatch(/SMTP_HOST/);

    // Nothing was released. There is no release to report on, and the run is
    // still LOCKED - it was never published, so it can still be released
    // once the deployment is fixed.
    const status = await call(`/v1/payroll/runs/${runId}/release`, {
      tenantId,
      userId,
      roles: ['payroll.view'],
    });
    expect(status.status).toBe(404);

    const run = (await owner.query(`SELECT status FROM payroll_runs WHERE tenant_id=$1 AND id=$2`, [tenantId, runId])).rows[0];
    expect(run.status).toBe('LOCKED');

    const deliveries = await owner.query(
      `SELECT count(*)::int AS n FROM payroll_release_deliveries WHERE tenant_id=$1 AND run_id=$2`,
      [tenantId, runId],
    );
    expect(deliveries.rows[0].n).toBe(0);
  });

  it('refuses a bucket release when there is no bucket', async () => {
    const { runId } = await lockedRun('DEL-E2');

    const res = await call(`/v1/payroll/runs/${runId}/release`, {
      method: 'POST',
      tenantId,
      userId,
      roles: ['payroll.approve'],
      body: { channel: 'S3' },
    });

    expect(res.status).toBe(503);
    expect(String(res.json?.message ?? res.json?.error ?? '')).toMatch(/S3_BUCKET/);
  });

  it('refuses a file release when there is no document store', async () => {
    const { runId } = await lockedRun('DEL-E3');

    const res = await call(`/v1/payroll/runs/${runId}/release`, {
      method: 'POST',
      tenantId,
      userId,
      roles: ['payroll.approve'],
      body: { channel: 'FILE' },
    });

    expect(res.status).toBe(503);
    expect(String(res.json?.message ?? res.json?.error ?? '')).toMatch(/DOCUMENT_STORE_PATH/);
  });

  it('answers a channel that does not exist with a bad request', async () => {
    const { runId } = await lockedRun('DEL-E4');

    const res = await call(`/v1/payroll/runs/${runId}/release`, {
      method: 'POST',
      tenantId,
      userId,
      roles: ['payroll.approve'],
      body: { channel: 'TELEPATHY' },
    });

    // A channel that does not exist is the caller's mistake, not a broken
    // deployment - and it is NOT the no-op channel.
    expect(res.status).toBe(400);
    expect(String(res.json?.message ?? res.json?.error ?? '')).toMatch(/TELEPATHY/);
  });
});

describe('a delivery that succeeded and a delivery that failed', () => {
  it('tells them apart in the response', async () => {
    const good = await lockedRun('DEL-E5');
    process.env.DOCUMENT_STORE_PATH = documentRoot;

    const ok = await call(`/v1/payroll/runs/${good.runId}/release`, {
      method: 'POST',
      tenantId,
      userId,
      roles: ['payroll.approve'],
      body: { channel: 'FILE' },
    });

    expect(ok.status).toBe(201);
    expect(ok.json.deliveries).toHaveLength(1);
    expect(ok.json.deliveries[0].status).toBe('SENT');
    expect(ok.json.release.status).toBe('COMPLETED');
    expect(ok.json.summary).toMatchObject({ total: 1, sent: 1, failed: 0, delivered: true });

    // Now a delivery that FAILS. The store points at a path that cannot be
    // a directory, so the write fails - and the failure must be visible.
    const broken = await lockedRun('DEL-E6');
    const notADirectory = path.join(documentRoot, 'not-a-directory');
    await fs.mkdir(documentRoot, { recursive: true });
    await fs.writeFile(notADirectory, 'this is a file, not a directory', 'utf8');
    process.env.DOCUMENT_STORE_PATH = notADirectory;

    const failed = await call(`/v1/payroll/runs/${broken.runId}/release`, {
      method: 'POST',
      tenantId,
      userId,
      roles: ['payroll.approve'],
      body: { channel: 'FILE' },
    });

    expect(failed.status).toBe(201);
    expect(failed.json.deliveries).toHaveLength(1);
    expect(failed.json.deliveries[0].status).toBe('FAILED');
    expect(failed.json.deliveries[0].last_error).toBeTruthy();
    // The release says it failed, not that it was delivered.
    expect(failed.json.release.status).toBe('FAILED');
    expect(failed.json.summary).toMatchObject({ total: 1, sent: 0, failed: 1, delivered: false });
  });
});

/**
 * The "your payslip is out" message.
 *
 * The notification lane built the template, the dispatcher and the preferences
 * and tested all three - and nothing ever called them, so the message never
 * happened. This is the producer, and this is the proof that it fires.
 */
describe('the employee is told their payslip is out', () => {
  it('queues one PAYSLIP_RELEASED notification for a delivered payslip', async () => {
    const good = await lockedRun('DEL-N1');
    process.env.DOCUMENT_STORE_PATH = documentRoot;

    // The dispatcher addresses the user BOUND to the employee: an employee with
    // no account has nobody to tell, and the outcome says so rather than
    // inventing a recipient. So this journey binds one.
    const employeeUser = testUserId(tenantId, 91);
    await owner.query(
      `INSERT INTO users (id, tenant_id, email, full_name, status) VALUES ($1,$2,$3,'Payee','ACTIVE')
       ON CONFLICT (id) DO NOTHING`,
      [employeeUser, tenantId, `payee-${employeeUser}@example.com`],
    );
    await owner.query(
      `INSERT INTO memberships (tenant_id, user_id, employee_id, roles, scopes)
       VALUES ($1,$2,$3,$4,'{}'::jsonb)
       ON CONFLICT (tenant_id, user_id) DO UPDATE SET employee_id = EXCLUDED.employee_id`,
      [tenantId, employeeUser, good.employeeId, ['self.view']],
    );

    const ok = await call(`/v1/payroll/runs/${good.runId}/release`, {
      method: 'POST',
      tenantId,
      userId,
      roles: ['payroll.approve'],
      body: { channel: 'FILE' },
    });
    expect(ok.status).toBe(201);
    expect(ok.json.deliveries[0].status).toBe('SENT');

    const queued = await owner.query<{ template: string; subject: string; status: string }>(
      `SELECT template, subject, status FROM notifications
        WHERE tenant_id = $1 AND template = 'PAYSLIP_RELEASED'`,
      [tenantId],
    );
    expect(
      queued.rows.length,
      'a delivered payslip must queue exactly one PAYSLIP_RELEASED message',
    ).toBe(1);
    expect(queued.rows[0]!.subject.length).toBeGreaterThan(0);

    // A completed release makes the run PUBLISHED, and a PUBLISHED run is not
    // released again - the API refuses it. So the second call must NOT act, and
    // it must not queue a second message either.
    const again = await call(`/v1/payroll/runs/${good.runId}/release`, {
      method: 'POST',
      tenantId,
      userId,
      roles: ['payroll.approve'],
      body: { channel: 'FILE' },
    });
    expect(again.status, 'a completed release is not repeated').not.toBe(201);

    const afterRetry = await owner.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM notifications
        WHERE tenant_id = $1 AND template = 'PAYSLIP_RELEASED'`,
      [tenantId],
    );
    expect(afterRetry.rows[0]!.n, 'a second release must not queue a second message').toBe(1);
  });
});
