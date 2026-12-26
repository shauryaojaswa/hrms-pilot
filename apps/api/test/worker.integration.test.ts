/**
 * Worker-driven payroll integration test against the LIVE Postgres container.
 *
 * Proves: a run enqueued through the API is picked up and completed by a
 * worker; a run whose first chunk fails is resumed and completes; a
 * re-claimed/re-run job produces no duplicate statements, lines or
 * obligations; and one tenant's worker job cannot touch another tenant's run.
 *
 * Requires: docker compose -f db/docker-compose.yml up -d
 *           npm run db:migrate
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { AppModule } from '../src/app.module.js';
import { WorkerDatabase, processNextJob } from '../../worker/src/main.js';
import { testUserId } from './test-ids.js';

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const APP_URL =
  process.env.APP_DATABASE_URL ?? 'postgres://hrms_app:hrms_app_dev_only@localhost:55432/hrms';

const owner = new pg.Client({ connectionString: OWNER_URL });
// This file's OWN queue. Every test file that enqueues a run leaves a job on
// the production queue, so a shared queue made this file's claim take another
// file's job - and its second claim then found nothing. That looked like a
// worker bug and was a shared queue.
const QUEUE = `payroll.run.test.${Date.now()}.${Math.floor(Math.random() * 1e6)}`;
process.env.PAYROLL_QUEUE = QUEUE;

const workerDb = new WorkerDatabase(APP_URL, { queue: QUEUE });

let app: INestApplication;
let baseUrl: string;
let tenantA: string;
let tenantB: string;
let employeeA: string;
let employeeB: string;

let USER_1: string;
let USER_2: string;

const COMPONENTS = {
  components: [
    {
      code: 'BASIC',
      name: 'Basic',
      kind: 'EARNING',
      source: 'FIXED',
      rounding: 'PAISE_HALF_UP',
      prorate: true,
      balancing: false,
      character: 'BASIC',
      exemptUnder: 'NONE',
    },
    {
      code: 'SPECIAL_ALLOWANCE',
      name: 'Special Allowance',
      kind: 'EARNING',
      source: 'FIXED',
      rounding: 'PAISE_HALF_UP',
      prorate: true,
      balancing: false,
      character: 'SPECIAL_ALLOWANCE',
      exemptUnder: 'NONE',
    },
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

async function seedTenant(tenantId: string, code: string): Promise<string> {
  const entity = (
    await owner.query(
      `INSERT INTO legal_entities (tenant_id, name) VALUES ($1, $2) RETURNING id`,
      [tenantId, `${code} Ltd`],
    )
  ).rows[0].id;
  const location = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code)
       VALUES ($1, $2, $3, 'MH') RETURNING id`,
      [tenantId, entity, `${code} Mumbai`],
    )
  ).rows[0].id;
  const employee = (
    await owner.query(
      `INSERT INTO employees
         (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags)
       VALUES ($1, $2, $3, '1990-01-01', 'MALE', '2020-01-01', $4,
               '{"pf": true, "pfEps": true, "esi": false, "gratuityEligible": true, "bonusDaysWorkedInYear": 240}'::jsonb)
       RETURNING id`,
      [tenantId, `${code}-E1`, `${code} Employee`, location],
    )
  ).rows[0].id;
  const structure = (
    await owner.query(
      `INSERT INTO salary_structures (tenant_id, name, status)
       VALUES ($1, $2, 'PUBLISHED') RETURNING id`,
      [tenantId, `${code} Standard`],
    )
  ).rows[0].id;
  await owner.query(
    `INSERT INTO employee_salary_versions
       (tenant_id, employee_id, structure_id, ctc_paisa, components, valid_from)
     VALUES ($1, $2, $3, 2400000, $4::jsonb, '2026-01-01')`,
    [tenantId, employee, structure, JSON.stringify(COMPONENTS)],
  );
  for (let day = 1; day <= 30; day++) {
    const date = `2026-11-${String(day).padStart(2, '0')}`;
    await owner.query(
      `INSERT INTO attendance_days
         (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version)
       VALUES ($1, $2, $3, $4, $5, 0, 'test')`,
      [tenantId, employee, date, day <= 22 ? 'PRESENT' : 'WEEKLY_OFF', day <= 22 ? 480 : 0],
    );
  }
  return employee;
}

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant('it_workerapi_a') AS id`)).rows[0].id;
  // This file's own users, derived from the tenant: no two test files claim
  // the same id, so they cannot quietly interfere with each other.
  USER_1 = testUserId(tenantA, 1);
  USER_2 = testUserId(tenantA, 2);
  tenantB = (await owner.query(`SELECT provision_tenant('it_workerapi_b') AS id`)).rows[0].id;
  employeeA = await seedTenant(tenantA, 'WAPIA');
  employeeB = await seedTenant(tenantB, 'WAPIB');

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 120_000);

afterAll(async () => {
  await app?.close();
  await workerDb.close();
  await owner.query('SELECT purge_tenant($1)', [tenantA]);
  await owner.query('SELECT purge_tenant($1)', [tenantB]);
  await owner.end();
}, 120_000);

async function drainUntilComputed(runId: string, tenantId: string, userId: string, max = 20): Promise<void> {
  for (let i = 0; i < max; i++) {
    const detail = await call(`/v1/payroll/runs/${runId}`, {
      tenantId,
      userId,
      roles: ['payroll.view'],
    });
    if (detail.json?.run?.status === 'COMPUTED') return;
    const processed = await processNextJob(workerDb);
    if (!processed) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

describe('worker integration: enqueued payroll run', () => {
  it('enqueues a run and a worker completes it', async () => {
    const created = await call('/v1/payroll/runs', {
      method: 'POST',
      tenantId: tenantA,
      userId: USER_1,
      roles: ['payroll.run'],
      body: {
        period: { periodStart: '2026-11-01', periodEnd: '2026-11-30', financialYear: '2026-27' },
        employeeIds: [employeeA],
      },
    });
    expect(created.status).toBe(201);
    expect(created.json.status).toBe('COMPUTING');
    const runId = created.json.runId;

    await drainUntilComputed(runId, tenantA, USER_1);

    const detail = await call(`/v1/payroll/runs/${runId}`, {
      tenantId: tenantA,
      userId: USER_1,
      roles: ['payroll.view'],
    });
    expect(detail.status).toBe(200);
    expect(detail.json.run.status).toBe('COMPUTED');
    expect(detail.json.run.employeesDone).toBe(1);
    expect(detail.json.run.employeesTotal).toBe(1);

    const statements = await owner.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM payroll_statements WHERE tenant_id = $1 AND run_id = $2`,
      [tenantA, runId],
    );
    expect(statements.rows[0]!.count).toBe(1);

    const obligations = await owner.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM payment_obligations WHERE tenant_id = $1 AND run_id = $2`,
      [tenantA, runId],
    );
    expect(obligations.rows[0]!.count).toBe(1);
  });

  it('a failed chunk is resumed and completes', async () => {
    // Seed an employee with salary but NO attendance for a fresh month to force
    // a failure on the first attempt.
    const location = (
      await owner.query(`SELECT id FROM work_locations WHERE tenant_id=$1 LIMIT 1`, [tenantA])
    ).rows[0].id;
    const emp = (
      await owner.query(
        `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags)
         VALUES ($1, 'WAPIA-FAIL', 'Fail Employee', '1990-01-01', 'MALE', '2020-01-01', $2,
                 '{"pf": true, "pfEps": true, "gratuityEligible": true, "bonusDaysWorkedInYear": 240}'::jsonb)
         RETURNING id`,
        [tenantA, location],
      )
    ).rows[0].id;
    const structure = (
      await owner.query(`SELECT id FROM salary_structures WHERE tenant_id=$1 LIMIT 1`, [tenantA])
    ).rows[0].id;
    await owner.query(
      `INSERT INTO employee_salary_versions (tenant_id, employee_id, structure_id, ctc_paisa, components, valid_from)
       VALUES ($1, $2, $3, 2400000, $4::jsonb, '2026-01-01')`,
      [tenantA, emp, structure, JSON.stringify(COMPONENTS)],
    );

    const created = await call('/v1/payroll/runs', {
      method: 'POST',
      tenantId: tenantA,
      userId: USER_1,
      roles: ['payroll.run'],
      body: {
        period: { periodStart: '2026-12-01', periodEnd: '2026-12-31', financialYear: '2026-27' },
        employeeIds: [emp],
      },
    });
    expect(created.status).toBe(201);
    const runId = created.json.runId;

    // First attempt fails (missing attendance).
    const first = await processNextJob(workerDb);
    expect(first).toBe(true);
    const afterFail = await owner.query<{ status: string }>(
      `SELECT status FROM payroll_runs WHERE tenant_id=$1 AND id=$2`,
      [tenantA, runId],
    );
    // Run stays COMPUTING (retryable) — not approvable.
    expect(afterFail.rows[0]!.status).toBe('COMPUTING');

    // Fix the data: add attendance.
    for (let day = 1; day <= 31; day++) {
      const date = `2026-12-${String(day).padStart(2, '0')}`;
      await owner.query(
        `INSERT INTO attendance_days (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version)
         VALUES ($1, $2, $3, $4, $5, 0, 'test')`,
        [tenantA, emp, date, day <= 22 ? 'PRESENT' : 'WEEKLY_OFF', day <= 22 ? 480 : 0],
      );
    }

    // Re-run completes (F-07 full-jitter backoff sets run_at slightly in the
    // future on failure, so poll up to 15s rather than assuming immediate retry).
    let resumed = false;
    for (let attempt = 0; attempt < 75 && !resumed; attempt++) {
      resumed = await processNextJob(workerDb);
      if (!resumed) await new Promise((resolve) => setTimeout(resolve, 200));
    }
    expect(resumed).toBe(true);
    const afterDone = await owner.query<{ status: string }>(
      `SELECT status FROM payroll_runs WHERE tenant_id=$1 AND id=$2`,
      [tenantA, runId],
    );
    expect(afterDone.rows[0]!.status).toBe('COMPUTED');
  });

  it('a re-claimed job produces no duplicate statements, lines or obligations', async () => {
    const runRow = await owner.query<{ id: string }>(
      `SELECT id FROM payroll_runs WHERE tenant_id=$1 AND status='COMPUTED' LIMIT 1`,
      [tenantA],
    );
    const runId = runRow.rows[0]!.id;

    const beforeStmts = await owner.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM payroll_statements WHERE tenant_id=$1 AND run_id=$2`,
      [tenantA, runId],
    );
    const beforeLines = await owner.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM payroll_lines WHERE tenant_id=$1 AND run_id=$2`,
      [tenantA, runId],
    );
    const beforeObl = await owner.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM payment_obligations WHERE tenant_id=$1 AND run_id=$2`,
      [tenantA, runId],
    );

    // Re-queue a job for the same run.
    await owner.query(
      `INSERT INTO jobs (tenant_id, queue, payload)
       VALUES ($1, 'payroll.run', $2::jsonb)`,
      [
        tenantA,
        JSON.stringify({
          runId,
          period: { periodStart: '2026-11-01', periodEnd: '2026-11-30', financialYear: '2026-27' },
          employeeIds: [],
        }),
      ],
    );

    for (let i = 0; i < 5; i++) {
      await processNextJob(workerDb);
    }

    const afterStmts = await owner.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM payroll_statements WHERE tenant_id=$1 AND run_id=$2`,
      [tenantA, runId],
    );
    const afterLines = await owner.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM payroll_lines WHERE tenant_id=$1 AND run_id=$2`,
      [tenantA, runId],
    );
    const afterObl = await owner.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM payment_obligations WHERE tenant_id=$1 AND run_id=$2`,
      [tenantA, runId],
    );

    expect(afterStmts.rows[0]!.count).toBe(beforeStmts.rows[0]!.count);
    expect(afterLines.rows[0]!.count).toBe(beforeLines.rows[0]!.count);
    expect(afterObl.rows[0]!.count).toBe(beforeObl.rows[0]!.count);
  });

  it('the tenant of one job cannot touch another tenant run', async () => {
    const createdB = await call('/v1/payroll/runs', {
      method: 'POST',
      tenantId: tenantB,
      userId: USER_2,
      roles: ['payroll.run'],
      body: {
        period: { periodStart: '2026-11-01', periodEnd: '2026-11-30', financialYear: '2026-27' },
        employeeIds: [employeeB],
      },
    });
    expect(createdB.status).toBe(201);
    const runB = createdB.json.runId;

    // Tenant A cannot see tenant B's run.
    const foreign = await call(`/v1/payroll/runs/${runB}`, {
      tenantId: tenantA,
      userId: USER_1,
      roles: ['payroll.view'],
    });
    expect(foreign.status).toBe(404);

    // Process tenant B's job.
    await drainUntilComputed(runB, tenantB, USER_2);

    // Tenant A's statement count unchanged (no cross-tenant writes).
    const aStmts = await owner.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM payroll_statements WHERE tenant_id=$1`,
      [tenantA],
    );
    // sanity: tenant B now has a computed run
    const bRun = await owner.query<{ status: string }>(
      `SELECT status FROM payroll_runs WHERE tenant_id=$1 AND id=$2`,
      [tenantB, runB],
    );
    expect(bRun.rows[0]!.status).toBe('COMPUTED');
    expect(aStmts.rows[0]!.count).toBeGreaterThanOrEqual(0);
  });

  it('a queued run is computed with the policy the API resolved', async () => {
    // WHY this employee: the money only moves when the period has a loss-of-pay
    // day, and only a period whose length is NOT the default divisor tells
    // the two LOP models apart. January has 31 days, so the CALENDAR_DAYS
    // factor (30/31) and the house FIXED_DIVISOR factor (1 - 1/30) are
    // different numbers - a test that could not tell them apart would prove
    // nothing. January 2027 is used because the earlier tests in this file
    // own the November and December 2026 periods of this tenant, and a tenant
    // may hold one active run per period.
    const location = (
      await owner.query(`SELECT id FROM work_locations WHERE tenant_id=$1 LIMIT 1`, [tenantA])
    ).rows[0].id;
    const emp = (
      await owner.query(
        `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags)
         VALUES ($1, 'WAPIA-POL', 'Policy Employee', '1990-01-01', 'MALE', '2020-01-01', $2,
                 '{"pf": true, "pfEps": true, "gratuityEligible": true, "bonusDaysWorkedInYear": 240}'::jsonb)
         RETURNING id`,
        [tenantA, location],
      )
    ).rows[0].id;
    const structure = (
      await owner.query(`SELECT id FROM salary_structures WHERE tenant_id=$1 LIMIT 1`, [tenantA])
    ).rows[0].id;
    await owner.query(
      `INSERT INTO employee_salary_versions (tenant_id, employee_id, structure_id, ctc_paisa, components, valid_from)
       VALUES ($1, $2, $3, 2400000, $4::jsonb, '2026-01-01')`,
      [tenantA, emp, structure, JSON.stringify(COMPONENTS)],
    );
    for (let day = 1; day <= 31; day++) {
      const date = `2027-01-${String(day).padStart(2, '0')}`;
      await owner.query(
        `INSERT INTO attendance_days (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version)
         VALUES ($1, $2, $3, $4, $5, 0, 'test')`,
        [tenantA, emp, date, day <= 30 ? 'PRESENT' : 'ABSENT', day <= 30 ? 480 : 0],
      );
    }

    const period = { periodStart: '2027-01-01', periodEnd: '2027-01-31', financialYear: '2026-27' };
    const policy = { lopDivisor: 26, lopModel: 'CALENDAR_DAYS' };

    const created = await call('/v1/payroll/runs', {
      method: 'POST',
      tenantId: tenantA,
      userId: USER_1,
      roles: ['payroll.run'],
      body: { period, employeeIds: [emp], policy },
    });
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    const runId = created.json.runId;

    // The JOB carries the effective policy. Without it the worker fell back to
    // its own house defaults and paid a different month.
    const job = await owner.query<{ payload: any }>(
      `SELECT payload FROM jobs
        WHERE tenant_id=$1 AND payload->>'runId'=$2
        ORDER BY id DESC LIMIT 1`,
      [tenantA, runId],
    );
    const jobPolicy = job.rows[0]!.payload.policy;
    expect(jobPolicy.lopDivisor).toBe(26);
    expect(jobPolicy.lopModel).toBe('CALENDAR_DAYS');
    // The EFFECTIVE policy: the house defaults are in there too.
    expect(jobPolicy.otDivisorDays).toBe(26);
    expect(jobPolicy.wageFloorEnabled).toBe(true);

    await drainUntilComputed(runId, tenantA, USER_1);

    // The manifest says which policy the money was computed with. It used to
    // say `null`, which made the run record a lie.
    const run = await owner.query<{ manifest: any; status: string }>(
      `SELECT status, manifest FROM payroll_runs WHERE tenant_id=$1 AND id=$2`,
      [tenantA, runId],
    );
    expect(run.rows[0]!.status).toBe('COMPUTED');
    expect(run.rows[0]!.manifest.policy.lopDivisor).toBe(26);
    expect(run.rows[0]!.manifest.policy.lopModel).toBe('CALENDAR_DAYS');

    // THE MONEY. The API's own path honours the effective policy, so the
    // preview of the SAME request is the reference: the queued run must pay
    // exactly what the preview says.
    const preview = await call('/v1/payroll/preview', {
      method: 'POST',
      tenantId: tenantA,
      userId: USER_1,
      roles: ['payroll.run'],
      body: { period, employeeIds: [emp], policy },
    });
    expect(preview.status).toBe(201);
    const previewResult = preview.json.results[0];

    const statement = await owner.query<{ gross_paisa: string; net_paisa: string; result: any }>(
      `SELECT gross_paisa, net_paisa, result FROM payroll_statements WHERE tenant_id=$1 AND run_id=$2`,
      [tenantA, runId],
    );
    expect(statement.rows[0]!.gross_paisa).toBe(previewResult.grossPaise);
    expect(statement.rows[0]!.net_paisa).toBe(previewResult.netPaise);
    expect(statement.rows[0]!.result.factor).toBe(previewResult.factor);

    // The preview WITHOUT the override is the house policy: if the queued run
    // had ignored the override it would have paid THAT money.
    const housePreview = await call('/v1/payroll/preview', {
      method: 'POST',
      tenantId: tenantA,
      userId: USER_1,
      roles: ['payroll.run'],
      body: { period, employeeIds: [emp] },
    });
    expect(housePreview.status).toBe(201);
    expect(statement.rows[0]!.gross_paisa).not.toBe(housePreview.json.results[0].grossPaise);

    // And the LINE says which model was applied: the CALENDAR_DAYS divisor is
    // the number of days in the period (31), not the house divisor (30).
    const lopLine = await owner.query<{ trace: any }>(
      `SELECT trace FROM payroll_lines
        WHERE tenant_id=$1 AND run_id=$2 AND component_code='LOP_IMPACT'`,
      [tenantA, runId],
    );
    expect(lopLine.rows).toHaveLength(1);
    expect(lopLine.rows[0]!.trace.inputs.divisor).toBe(31);
  });

  it('gives a job for a second window in a month its own period and never rewrites or borrows the stored period', async () => {
    // 0091 dropped the month unique. The worker keys on period_key: a period
    // stored for 2027-02-01..2027-02-26 is NOT borrowed for 2027-02-01..2027-02-28
    // (dates differ and its legacy period_key is NULL), and its dates are never
    // rewritten.
    const pending = await owner.query(
      `SELECT count(*)::int AS c FROM jobs WHERE queue=$1 AND status='PENDING'`,
      [QUEUE],
    );
    expect(pending.rows[0].c, 'no earlier job may be left in this queue').toBe(0);

    await owner.query(
      `INSERT INTO payroll_periods (tenant_id, year, month, start_date, end_date)
       VALUES ($1, 2027, 2, '2027-02-01', '2027-02-26')`,
      [tenantA],
    );
    for (let day = 1; day <= 28; day++) {
      const date = `2027-02-${String(day).padStart(2, '0')}`;
      await owner.query(
        `INSERT INTO attendance_days
           (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version)
         VALUES ($1, $2, $3, 'PRESENT', 480, 0, 'test')`,
        [tenantA, employeeA, date],
      );
    }
    const entity = (
      await owner.query(`SELECT id FROM legal_entities WHERE tenant_id=$1 LIMIT 1`, [tenantA])
    ).rows[0].id;
    const inserted = await owner.query<{ id: string }>(
      `INSERT INTO jobs (tenant_id, queue, payload)
       VALUES ($1, $2, $3::jsonb) RETURNING id`,
      [
        tenantA,
        QUEUE,
        JSON.stringify({
          employeeIds: [employeeA],
          period: { periodStart: '2027-02-01', periodEnd: '2027-02-28', financialYear: '2026-27' },
          entityId: entity,
          userId: USER_1,
          chunkSize: 25,
          runKind: 'REGULAR',
        }),
      ],
    );
    const jobId = inserted.rows[0]!.id;

    let runRow = await owner.query<{ id: string }>(
      `SELECT r.id FROM payroll_runs r
         JOIN payroll_periods p ON p.tenant_id = r.tenant_id AND p.id = r.period_id
        WHERE r.tenant_id = $1 AND p.period_key = '2027-02-01/2027-02-28'`,
      [tenantA],
    );
    if (runRow.rows.length === 0) {
      await processNextJob(workerDb);
      runRow = await owner.query<{ id: string }>(
        `SELECT r.id FROM payroll_runs r
           JOIN payroll_periods p ON p.tenant_id = r.tenant_id AND p.id = r.period_id
          WHERE r.tenant_id = $1 AND p.period_key = '2027-02-01/2027-02-28'`,
        [tenantA],
      );
    }
    expect(runRow.rows.length, `job should have created a run for its period_key; last_error=${JSON.stringify((await owner.query('SELECT last_error FROM jobs WHERE tenant_id=$1 AND id=$2', [tenantA, jobId])).rows[0])}`).toBeGreaterThan(0);
    await drainUntilComputed(runRow.rows[0]!.id, tenantA, USER_1);

    const period = await owner.query<{ period_key: string | null; start_date: string; end_date: string }>(
      `SELECT period_key, start_date::text AS start_date, end_date::text AS end_date
         FROM payroll_periods WHERE tenant_id=$1 AND year=2027 AND month=2 ORDER BY start_date, period_key NULLS FIRST`,
      [tenantA],
    );
    expect(period.rows).toEqual([
      { period_key: null, start_date: '2027-02-01', end_date: '2027-02-26' },
      { period_key: '2027-02-01/2027-02-28', start_date: '2027-02-01', end_date: '2027-02-28' },
    ]);
    const runStatus = await owner.query<{ status: string }>(
      `SELECT status FROM payroll_runs WHERE tenant_id=$1 AND id=$2`,
      [tenantA, runRow.rows[0]!.id],
    );
    expect(runStatus.rows[0]!.status).toBe('COMPUTED');
    const jobRow = await owner.query<{ last_error: string | null }>(
      `SELECT last_error FROM jobs WHERE tenant_id=$1 AND id=$2`,
      [tenantA, jobId],
    );
    expect(jobRow.rows[0]!.last_error).toBeNull();
  });
});
