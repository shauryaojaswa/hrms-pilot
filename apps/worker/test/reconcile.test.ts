/**
 * The orphan reconciliation: a run in COMPUTING whose compute job is terminal
 * must come back as FAILED, carrying the reason the job carried.
 *
 * What bit: the worker marks a run FAILED when its job exhausts attempts -
 * but that write can fail like any other, and once it did (0048 tells the
 * story: the status constraint of the day refused 'FAILED'). The job died
 * with the reason on it while the run went on showing "Computing" and zero
 * amounts for ever. The reconciliation is the promise that no single failed
 * write can strand a run again.
 *
 * Proven here:
 *   1. an orphan (COMPUTING run, FAILED job) becomes FAILED with the job's
 *      reason, and its step row agrees;
 *   2. an orphan whose job row vanished becomes FAILED too, saying so;
 *   3. a run whose job is still PENDING is NOT touched - the normal path
 *      owns those;
 *   4. the app role can execute the door at all (the GRANT is part of the
 *      contract; without it the worker would fail on every reconcile).
 *
 * Requires: docker compose -f db/docker-compose.yml up -d && npm run db:migrate
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { WorkerDatabase } from '../src/main.js';

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';

const owner = new pg.Client({ connectionString: OWNER_URL });
const db = new WorkerDatabase(
  process.env.APP_DATABASE_URL ?? 'postgres://hrms_app:hrms_app_dev_only@localhost:55432/hrms',
  { queue: 'payroll.run.reconcile-test' },
);

let tenantId: string;
let orphanRun: string;
let vanishedRun: string;
let liveRun: string;

beforeAll(async () => {
  await owner.connect();
  tenantId = (await owner.query(`SELECT provision_tenant('it_reconcile') AS id`)).rows[0].id;

  const entity = (
    await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'Reconcile Ltd') RETURNING id`, [
      tenantId,
    ])
  ).rows[0].id;

  // One live run per period - payroll_runs_active_uq allows a single active
  // run per (tenant, period), which is the product's own idempotency of
  // record. Each orphan gets its own month.
  const insertRun = async (status: string, age: string, month: number): Promise<string> => {
    const p = (
      await owner.query(
        `INSERT INTO payroll_periods (tenant_id, year, month, start_date, end_date)
         VALUES ($1, 2026, $2, make_date(2026, $2, 1), (make_date(2026, $2, 1) + interval '1 month - 1 day')::date)
         RETURNING id`,
        [tenantId, month],
      )
    ).rows[0].id;
    return (
      await owner.query(
        `INSERT INTO payroll_runs (tenant_id, period_id, entity_id, status, engine_version, created_at)
         VALUES ($1, $2, $3, $4, 'test', now() - $5::interval) RETURNING id`,
        [tenantId, p, entity, status, age],
      )
    ).rows[0].id;
  };

  // An orphan: the job failed and the run never heard about it.
  orphanRun = await insertRun('COMPUTING', '1 hour', 11);
  // An orphan whose job row is gone entirely.
  vanishedRun = await insertRun('COMPUTING', '1 hour', 10);
  // A run the worker is still coming for.
  liveRun = await insertRun('COMPUTING', '1 hour', 9);

  await owner.query(
    `INSERT INTO payroll_run_steps (tenant_id, run_id, step, status) VALUES ($1, $2, 'compute', 'PENDING')`,
    [tenantId, orphanRun],
  );
  await owner.query(
    `INSERT INTO jobs (tenant_id, queue, payload, status, last_error)
     VALUES ($1, 'payroll.run', $2::jsonb, 'FAILED', 'Employee X has no attendance rows for the period')`,
    [tenantId, JSON.stringify({ runId: orphanRun, employeeIds: [] })],
  );
  await owner.query(
    `INSERT INTO jobs (tenant_id, queue, payload, status)
     VALUES ($1, 'payroll.run', $2::jsonb, 'PENDING')`,
    [tenantId, JSON.stringify({ runId: liveRun, employeeIds: [] })],
  );
}, 60_000);

afterAll(async () => {
  await owner.query('SELECT purge_tenant($1)', [tenantId]);
  await owner.end();
  await db.close();
}, 60_000);

describe('reconcile_abandoned_payroll_runs', () => {
  it('brings an orphan back as FAILED with the job\'s reason', async () => {
    const { rows } = await owner.query(
      `SELECT status, failure_reason FROM payroll_runs WHERE tenant_id = $1 AND id = $2`,
      [tenantId, orphanRun],
    );
    const marked = await owner.query(
      `SELECT reconciled_reason FROM reconcile_abandoned_payroll_runs() WHERE reconciled_run_id = $1`,
      [orphanRun],
    );
    expect(marked.rows.length).toBe(1);

    const after = (
      await owner.query(`SELECT status, failure_reason FROM payroll_runs WHERE tenant_id = $1 AND id = $2`, [
        tenantId,
        orphanRun,
      ])
    ).rows[0];
    expect(rows[0].status).toBe('COMPUTING');
    expect(after.status).toBe('FAILED');
    expect(after.failure_reason).toBe('Employee X has no attendance rows for the period');

    // The step row must agree - a PENDING step on a FAILED run is a lie.
    const step = (
      await owner.query(
        `SELECT status, error FROM payroll_run_steps WHERE tenant_id = $1 AND run_id = $2 AND step = 'compute'`,
        [tenantId, orphanRun],
      )
    ).rows[0];
    expect(step.status).toBe('FAILED');
    expect(step.error).toBe('Employee X has no attendance rows for the period');
  });

  it('brings back a run whose job vanished, and says the job vanished', async () => {
    await owner.query(`SELECT reconcile_abandoned_payroll_runs()`);
    const row = (
      await owner.query(`SELECT status, failure_reason FROM payroll_runs WHERE tenant_id = $1 AND id = $2`, [
        tenantId,
        vanishedRun,
      ])
    ).rows[0];
    expect(row.status).toBe('FAILED');
    expect(row.failure_reason).toMatch(/disappeared/);
  });

  it('leaves a run whose job is still PENDING alone', async () => {
    await owner.query(`SELECT reconcile_abandoned_payroll_runs()`);
    const row = (
      await owner.query(`SELECT status FROM payroll_runs WHERE tenant_id = $1 AND id = $2`, [tenantId, liveRun])
    ).rows[0];
    expect(row.status).toBe('COMPUTING');
  });

  it('the worker (app role) can execute the door', async () => {
    // The GRANT is part of the contract: without it this call is a
    // permission error and every reconcile in production would fail.
    const runs = await db.reconcileAbandonedRuns();
    expect(runs).toBe(0); // everything is already reconciled above
  });
});
