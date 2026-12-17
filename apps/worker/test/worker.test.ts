/**
 * The worker end-to-end: queue a job, let the worker claim it, and check that
 * the payroll run lands in the database — and that the job is finished exactly
 * once, with the money written through the shared persistence path.
 *
 * Requires: docker compose -f db/docker-compose.yml up -d && npm run db:migrate
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { WorkerDatabase, processNextJob } from '../src/main.js';

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';

const owner = new pg.Client({ connectionString: OWNER_URL });
const TEST_QUEUE = 'payroll.run.worker-test';
const db = new WorkerDatabase(
  process.env.APP_DATABASE_URL ?? 'postgres://hrms_app:hrms_app_dev_only@localhost:55432/hrms',
  { queue: TEST_QUEUE },
);

let tenantId: string;
let employeeId: string;
let entityId: string;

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

beforeAll(async () => {
  await owner.connect();
  tenantId = (await owner.query(`SELECT provision_tenant('it_worker_tenant') AS id`)).rows[0].id;

  const entity = (
    await owner.query(
      `INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'Worker Test Ltd') RETURNING id`,
      [tenantId],
    )
  ).rows[0].id;
  entityId = entity;
  const location = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code)
       VALUES ($1, $2, 'Worker Pune', 'MH') RETURNING id`,
      [tenantId, entity],
    )
  ).rows[0].id;
  employeeId = (
    await owner.query(
      `INSERT INTO employees
         (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags)
       VALUES ($1, 'W-E1', 'Worker Test Employee', '1992-06-01', 'MALE', '2021-03-01', $2,
               '{"pf": true, "pfEps": true, "gratuityEligible": true, "bonusDaysWorkedInYear": 240}'::jsonb)
       RETURNING id`,
      [tenantId, location],
    )
  ).rows[0].id;
  const structure = (
    await owner.query(
      `INSERT INTO salary_structures (tenant_id, name, status)
       VALUES ($1, 'Worker Standard', 'PUBLISHED') RETURNING id`,
      [tenantId],
    )
  ).rows[0].id;
  await owner.query(
    `INSERT INTO employee_salary_versions
       (tenant_id, employee_id, structure_id, ctc_paisa, components, valid_from)
     VALUES ($1, $2, $3, 2400000, $4::jsonb, '2026-01-01')`,
    [tenantId, employeeId, structure, JSON.stringify(COMPONENTS)],
  );
  for (let day = 1; day <= 30; day++) {
    const date = `2026-11-${String(day).padStart(2, '0')}`;
    await owner.query(
      `INSERT INTO attendance_days
         (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version)
       VALUES ($1, $2, $3, $4, $5, 0, 'test')`,
      [tenantId, employeeId, date, day <= 22 ? 'PRESENT' : 'WEEKLY_OFF', day <= 22 ? 480 : 0],
    );
  }
}, 60_000);

afterAll(async () => {
  await db.close();
  await owner.query('SELECT purge_tenant($1)', [tenantId]);
  await owner.end();
}, 60_000);

describe('worker: job lifecycle', () => {
  it('computes a queued run and finishes the job exactly once', async () => {
    // The API creates the run and queues the job; the worker only computes it.
    const period = (
      await owner.query(
        `INSERT INTO payroll_periods (tenant_id, year, month, start_date, end_date)
         VALUES ($1, 2026, 11, '2026-11-01', '2026-11-30') RETURNING id`,
        [tenantId],
      )
    ).rows[0].id;
    const runId = (
      await owner.query(
        `INSERT INTO payroll_runs
           (tenant_id, period_id, entity_id, status, engine_version, total_employee_count, chunk_size)
         VALUES ($1, $2, $3, 'COMPUTING', '0.2.0', 1, 25) RETURNING id`,
        [tenantId, period, entityId],
      )
    ).rows[0].id;

    await owner.query(
      `INSERT INTO jobs (tenant_id, queue, payload)
       VALUES ($1, $2, $3::jsonb)`,
      [tenantId, TEST_QUEUE,
        JSON.stringify({
          runId,
          period: { periodStart: '2026-11-01', periodEnd: '2026-11-30', financialYear: '2026-27' },
          employeeIds: [employeeId],
        }),
      ],
    );

    const processed = await processNextJob(db);
    expect(processed).toBe(true);

    const run = await owner.query<{ id: string; status: string; snapshot_hash: string }>(
      `SELECT id, status, snapshot_hash FROM payroll_runs WHERE tenant_id = $1`,
      [tenantId],
    );
    expect(run.rows).toHaveLength(1);
    expect(run.rows[0]!.status).toBe('COMPUTED');
    expect(run.rows[0]!.snapshot_hash).toBeTruthy();

    const statements = await owner.query<{ gross_paisa: string; net_paisa: string }>(
      `SELECT gross_paisa, net_paisa FROM payroll_statements WHERE tenant_id = $1`,
      [tenantId],
    );
    expect(statements.rows).toHaveLength(1);
    expect(Number(statements.rows[0]!.gross_paisa)).toBe(2_400_000);
    expect(Number(statements.rows[0]!.net_paisa)).toBeLessThan(2_400_000);

    const lines = await owner.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM payroll_lines WHERE tenant_id = $1`,
      [tenantId],
    );
    expect(lines.rows[0]!.count).toBeGreaterThan(3);

    const steps = await owner.query<{ step: string; status: string }>(
      `SELECT step, status FROM payroll_run_steps WHERE tenant_id = $1`,
      [tenantId],
    );
    expect(steps.rows.some((row) => row.step === 'compute' && row.status === 'DONE')).toBe(true);

    const job = await owner.query<{ status: string; attempts: number }>(
      `SELECT status, attempts FROM jobs WHERE tenant_id = $1`,
      [tenantId],
    );
    expect(job.rows[0]!.status).toBe('DONE');
    expect(job.rows[0]!.attempts).toBe(1);
  });

  it('reports nothing to do when the queue is empty', async () => {
    const processed = await processNextJob(db);
    expect(processed).toBe(false);
  });

  it('re-queueing the same run does not duplicate money (idempotent inserts)', async () => {
    const before = await owner.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM payroll_lines WHERE tenant_id = $1`,
      [tenantId],
    );
    await owner.query(
      `INSERT INTO jobs (tenant_id, queue, payload) VALUES ($1, $2, $3::jsonb)`,
      [tenantId, TEST_QUEUE,
        JSON.stringify({
          runId: (
            await owner.query(`SELECT id FROM payroll_runs WHERE tenant_id = $1`, [tenantId])
          ).rows[0]!.id,
          period: { periodStart: '2026-11-01', periodEnd: '2026-11-30', financialYear: '2026-27' },
          employeeIds: [employeeId],
        }),
      ],
    );
    const processed = await processNextJob(db);
    expect(processed).toBe(true);

    const after = await owner.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM payroll_lines WHERE tenant_id = $1`,
      [tenantId],
    );
    expect(after.rows[0]!.count).toBe(before.rows[0]!.count);
  });
});
