/**
 * The payroll worker.
 *
 * One loop, one rule: a payroll run is a LEASED job. The worker claims a job
 * across all tenants through a single SECURITY DEFINER database function (the
 * only door through row-level security), then does the actual work inside a
 * normal tenant transaction where RLS applies again.
 *
 *  claim_next_job ──▶ withTenant(tenant) ──▶ assemble ──▶ compute ──▶ persist
 *        │                                                        │
 *        └── renew lease every 60s until ──────────────────────────┘
 *                                                                   finish_job
 *
 * Interruptions are expected (the worker runs on Spot): a lease expires, the
 * job becomes claimable again, and the next claim resumes from
 * `payroll_run_steps`. Nothing is ever written twice — every insert is
 * idempotent on its natural key.
 */
import { hostname } from 'node:os';
import pg from 'pg';
import { log } from '../../api/src/common/logging.js';
import { computePayrollRun, type ComputeInput, type PayrollPolicy } from '@hrms/payroll-engine';
import {
  assembleSnapshots,
  configurePgDateParsers,
  createRunRow,
  loadEffectivePacks,
  persistRunOutput,
  recordStep,
} from '@hrms/payroll-runner';

// Calendar dates must stay 'YYYY-MM-DD' strings — see the module comment.
configurePgDateParsers();

const isProd = process.env.NODE_ENV === 'production' || process.env.DEPLOYMENT === 'production';

if (isProd) {
  const missing: string[] = [];
  if (!process.env.APP_DATABASE_URL) missing.push('APP_DATABASE_URL');
  if (!process.env.DATABASE_URL) missing.push('DATABASE_URL');
  if (!process.env.AWS_REGION) missing.push('AWS_REGION');
  if (!process.env.S3_BUCKET && !process.env.S3_BUCKET_NAME) missing.push('S3_BUCKET');
  if (missing.length > 0) {
    throw new Error(`Missing required production configuration: ${missing.join(', ')}`);
  }
}

const config = {
  appDatabaseUrl:
    process.env.APP_DATABASE_URL ?? 'postgres://hrms_app:hrms_app_dev_only@localhost:55432/hrms',
  workerId: process.env.WORKER_ID ?? `worker-${hostname()}-${process.pid}`,
  queue: process.env.WORKER_QUEUE ?? 'payroll.run',
  pollIntervalMs: Number(process.env.WORKER_POLL_MS ?? 2_000),
  leaseSeconds: Number(process.env.WORKER_LEASE_SECONDS ?? 300),
  maxAttempts: Number(process.env.WORKER_MAX_ATTEMPTS ?? 5),
  poolMax: Number(process.env.PG_POOL_MAX ?? 4),
};

const DEFAULT_POLICY: PayrollPolicy = {
  lopModel: 'FIXED_DIVISOR',
  lopDivisor: 30,
  otDivisorDays: 26,
  otHoursPerDay: 8,
  otMultiplier: '2',
  wageFloorEnabled: true,
  gratuityProvisionRate: '0.0481',
  bonusProvisionRate: '0.0833',
  minimumNetPaise: null,
};

interface JobPayload {
  runId: string;
  employeeIds?: string[];
  period?: { periodStart: string; periodEnd: string; financialYear?: string };
  entityId?: string;
  userId?: string;
  requestId?: string;
}

class WorkerDatabase {
  readonly pool: pg.Pool;

  constructor(connectionString: string) {
    this.pool = new pg.Pool({
      connectionString,
      max: config.poolMax,
      application_name: `hrms-${config.workerId}`,
    });
  }

  /**
   * Work inside a tenant transaction. `set_config(..., true)` is transaction
   * local, so the context cannot leak to another job on the same connection.
   */
  async withTenant<T>(tenantId: string, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Claim one job across ALL tenants. This is the single cross-tenant door:
   * the function is SECURITY DEFINER and returns exactly one job's tenant id;
   * every other query runs under the tenant's own RLS context.
   */
  async claimNextJob(): Promise<{ id: bigint; tenantId: string; payload: JobPayload; attempts: number } | null> {
    const client = await this.pool.connect();
    try {
      const { rows } = await client.query<{
        job_id: string;
        job_tenant_id: string;
        job_payload: JobPayload;
        job_attempts: number;
      }>(
        `SELECT * FROM claim_next_job($1, $2, $3, $4)`,
        [config.queue, config.workerId, config.leaseSeconds, config.maxAttempts],
      );
      const row = rows[0];
      if (!row) return null;
      return {
        id: BigInt(row.job_id),
        tenantId: row.job_tenant_id,
        payload: row.job_payload,
        attempts: row.job_attempts,
      };
    } finally {
      client.release();
    }
  }

  async renewLease(jobId: bigint): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query(`SELECT renew_job_lease($1, $2, $3)`, [
        jobId.toString(),
        config.workerId,
        config.leaseSeconds,
      ]);
    } finally {
      client.release();
    }
  }

  async finishJob(jobId: bigint, status: 'DONE' | 'FAILED', error?: string): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query(`SELECT finish_job($1, $2, $3, $4)`, [
        jobId.toString(),
        config.workerId,
        status,
        error ?? null,
      ]);
    } finally {
      client.release();
    }
  }

  /** Put a job back for another attempt (up to the maximum). */
  async requeue(jobId: bigint, tenantId: string, error: string, attempts: number): Promise<void> {
    await this.withTenant(tenantId, async (client) => {
      const nextStatus = attempts >= config.maxAttempts ? 'FAILED' : 'PENDING';
      await client.query(
        `UPDATE jobs
            SET status = $3, worker_id = NULL, lease_until = NULL, last_error = $4, updated_at = now()
          WHERE id = $1 AND tenant_id = $2`,
        [jobId.toString(), tenantId, nextStatus, error.slice(0, 500)],
      );
    });
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

/**
 * Run one payroll job. The run row is created by the API when it enqueues; if
 * it is missing (a job queued outside the API) the worker creates it, so a job
 * is always self-sufficient.
 */
async function runPayrollJob(
  db: WorkerDatabase,
  tenantId: string,
  payload: JobPayload,
): Promise<{ employees: number }> {
  return db.withTenant(tenantId, async (client) => {
    // 1. What are we computing?
    let runId = payload.runId;
    let periodStart = payload.period?.periodStart;
    let periodEnd = payload.period?.periodEnd;
    let entityId = payload.entityId;
    let employeeIds = payload.employeeIds ?? [];

    if (runId) {
      const run = await client.query<{
        id: string;
        period_id: string;
        entity_id: string;
        engine_version: string;
        status: string;
      }>(
        `SELECT id, period_id, entity_id, engine_version, status
           FROM payroll_runs WHERE tenant_id = $1 AND id = $2`,
        [tenantId, runId],
      );
      const row = run.rows[0];
      if (row) {
        entityId = row.entity_id;
        const period = await client.query<{ start_date: string; end_date: string }>(
          `SELECT start_date, end_date FROM payroll_periods WHERE tenant_id = $1 AND id = $2`,
          [tenantId, row.period_id],
        );
        const p = period.rows[0];
        if (p) {
          periodStart = String(p.start_date);
          periodEnd = String(p.end_date);
        }
      }
    }

    if (!periodStart || !periodEnd) {
      throw new Error('job payload has no period and no run to read one from');
    }

    // No employee list = every ACTIVE employee at the location the run covers.
    if (employeeIds.length === 0) {
      const all = await client.query<{ id: string }>(
        `SELECT id FROM employees WHERE tenant_id = $1 AND status IN ('ACTIVE', 'NOTICE')`,
        [tenantId],
      );
      employeeIds = all.rows.map((r) => r.id);
    }

    if (!runId) {
      const periodRow = await client.query<{ id: string }>(
        `INSERT INTO payroll_periods (tenant_id, year, month, start_date, end_date)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (tenant_id, year, month) DO UPDATE SET start_date = EXCLUDED.start_date
         RETURNING id`,
        [
          tenantId,
          Number(periodStart.slice(0, 4)),
          Number(periodStart.slice(5, 7)),
          periodStart,
          periodEnd,
        ],
      );
      if (!entityId) {
        const entity = await client.query<{ id: string }>(
          `SELECT id FROM legal_entities WHERE tenant_id = $1 ORDER BY created_at LIMIT 1`,
          [tenantId],
        );
        entityId = entity.rows[0]?.id;
        if (!entityId) throw new Error('no legal entity configured for this tenant');
      }
      runId = await createRunRow({
        client,
        tenantId,
        periodId: periodRow.rows[0]!.id,
        entityId,
        // The actor is the user who queued the run; a worker-initiated run has
        // no human actor and records NULL (created_by is a uuid column — a
        // process name would not fit and must not be forced in).
        userId: payload.userId ?? null,
        engineVersion: '0.2.0',
      });
    }

    await recordStep({ client, tenantId, runId, step: 'compute', status: 'RUNNING' });

    // 2. Assemble the inputs and the law.
    const snapshots = await assembleSnapshots(
      client,
      employeeIds,
      { periodStart, periodEnd },
    );
    const packs = await loadEffectivePacks(client);
    const inputs: ComputeInput[] = snapshots.map((snapshot) => ({
      snapshot,
      period: {
        periodStart,
        periodEnd,
        financialYear: payload.period?.financialYear ?? '2026-27',
      },
      policy: DEFAULT_POLICY,
      rulePacks: packs,
    }));

    // 3. Compute and persist — one implementation, shared with the API.
    const result = computePayrollRun(inputs, packs);
    await persistRunOutput({
      client,
      tenantId,
      runId,
      engineVersion: '0.2.0',
      inputs,
      result,
    });

    await recordStep({
      client,
      tenantId,
      runId,
      step: 'compute',
      status: 'DONE',
      counts: {
        employees: result.results.length,
        grossPaise: result.totalGrossPaise.toString(),
        netPaise: result.totalNetPaise.toString(),
        blockers: result.blockers.length,
        warnings: result.warnings.length,
      },
    });

    return { employees: result.results.length };
  });
}

async function main(): Promise<void> {
  const db = new WorkerDatabase(config.appDatabaseUrl);
  log('info', 'worker starting', { workerId: config.workerId, queue: config.queue });

  let running = true;
  let current: bigint | null = null;
  const heartbeat = setInterval(() => {
    if (current !== null) void db.renewLease(current);
  }, 60_000);

  const shutdown = (signal: string) => {
    log('info', 'worker shutting down', { signal });
    running = false;
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  while (running) {
    const processed = await processNextJob(db, (job) => (current = job));
    if (!processed) {
      await new Promise((resolve) => setTimeout(resolve, config.pollIntervalMs));
    }
    current = null;
  }

  clearInterval(heartbeat);
  await db.close();
  log('info', 'worker stopped');
}

/**
 * Claim and process exactly one job. Returns false when there is nothing to do.
 *
 * Exported so the whole loop is testable without starting the process: the
 * integration test provisions a tenant, queues a job and calls this once.
 */
export async function processNextJob(
  db: WorkerDatabase,
  onJobStart?: (jobId: bigint) => void,
): Promise<boolean> {
  let job: Awaited<ReturnType<WorkerDatabase['claimNextJob']>> = null;
  try {
    job = await db.claimNextJob();
  } catch (error) {
    log('error', 'worker claim failed', { error: error instanceof Error ? error.message : String(error) });
    return false;
  }
  if (!job) return false;

  onJobStart?.(job.id);
  const startedAt = Date.now();
  const requestId = job.payload?.requestId;
  try {
    const outcome = await runPayrollJob(db, job.tenantId, job.payload);
    await db.finishJob(job.id, 'DONE');
    log('info', 'worker job done', {
      requestId,
      jobId: String(job.id),
      tenantId: job.tenantId,
      employees: outcome.employees,
      durationMs: Date.now() - startedAt,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log('error', 'worker job failed', {
      requestId,
      jobId: String(job.id),
      tenantId: job.tenantId,
      attempt: job.attempts,
      error: message,
      durationMs: Date.now() - startedAt,
    });
    // Retryable: put it back until the attempt limit, then it is FAILED and
    // visible to a human. A crashed worker loses the lease and the job is
    // reclaimed automatically.
    await db.requeue(job.id, job.tenantId, message, job.attempts).catch((requeueError) => {
      log('error', 'worker requeue failed', {
        requestId,
        jobId: String(job.id),
        error: requeueError instanceof Error ? requeueError.message : String(requeueError),
      });
    });
  }
  return true;
}

export { WorkerDatabase, config as workerConfig };

// Start the loop only when run as a process, never on import — the integration
// test imports processNextJob and drives one job at a time.
const isEntryPoint =
  process.argv[1] !== undefined &&
  import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}`;
if (isEntryPoint) {
  void main();
}
