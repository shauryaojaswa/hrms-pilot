/**
 * The payroll worker.
 *
 * F-03: a queued payroll run is processed as the shared three-phase pipeline
 * from `@hrms/payroll-runner`'s run-orchestration module (phase 1 freeze inputs
 * once inside a REPEATABLE READ transaction, phase 2 compute one bounded chunk
 * from the stored frozen snapshots, phase 3 finalize from the stored
 * statements with no recompute). Sync and async therefore write identical
 * money, hashes, obligations and TDS ledger rows.
 *
 * F-06/F-07: claims use `claim_next_job_v2` with a lease `fence_token`;
 * heartbeat is a crash-safe self-scheduling loop with bounded query timeout
 * that aborts the in-flight job when the lease is lost; chunk writes and
 * finalization assert the job fence and take the per-run advisory lock;
 * requeue/defer are fenced and deferrals never reset the failure budget.
 */
import { hostname } from 'node:os';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { log } from '../../api/src/common/logging.js';
import { ENGINE_VERSION, type PayrollPolicy } from '@hrms/payroll-engine';
import {
  configurePgDateParsers,
  createRunRow,
  isSettlementRunKind,
  recordStep,
} from '@hrms/payroll-runner';
import {
  assertRunJobFence,
  computeAndPersistFrozenChunk,
  finalizeFrozenRun,
  freezeRunInputs,
  JobLeaseLostError,
  lockPayrollRun,
  withFrozenSnapshotTransaction,
  type JobRunKind,
} from '../../../packages/payroll-runner/src/run-orchestration.js';
import { NotificationOutbox } from '../../api/src/notifications/notification-outbox.js';
import { buildNotificationTransport } from '../../api/src/notifications/notification-transport.js';
import {
  createNotificationDispatcher,
  notifyPayrollReadyForApproval,
  sweepNotificationReminders,
} from '../../api/src/notifications/notification-producers.js';
import { fullJitterDelayMs } from './backoff.js';
import { startHeartbeatLoop } from './heartbeat.js';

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
  chunkSize: Number(process.env.WORKER_CHUNK_SIZE ?? 25),
  heartbeatIntervalMs: Number(process.env.WORKER_HEARTBEAT_MS ?? 60_000),
  /** How many notifications one drain pass may claim. */
  notificationBatchSize: Number(process.env.NOTIFICATION_BATCH_SIZE ?? 50),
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

interface JobSettlementInput {
  employeeId: string;
  noticePayDays?: number | null;
  leaveEncashmentDays?: number | null;
}

interface JobPayload {
  runId: string;
  employeeIds?: string[];
  period?: { periodStart: string; periodEnd: string; financialYear?: string };
  entityId?: string;
  userId?: string;
  requestId?: string;
  chunkSize?: number;
  hashVersion?: 1 | 2;
  runKind?: JobRunKind;
  settlementInputs?: JobSettlementInput[];
  /**
   * The policy the run must be computed with.
   *
   * WHY this is in the payload: the API's own paths (the `?sync=true` run and
   * the preview) apply the tenant's EFFECTIVE policy, so a queued job that
   * carried no policy computed a DIFFERENT payroll for the same request - the
   * same month paid two different amounts depending on which path asked. The
   * payload carries the effective policy the API resolved; a hand-made job
   * without one still works and falls back to DEFAULT_POLICY.
   */
  policy?: Partial<PayrollPolicy>;
}

interface WorkerDatabaseOptions {
  queue?: string;
  workerId?: string;
  leaseSeconds?: number;
  maxAttempts?: number;
  heartbeatIntervalMs?: number;
  /**
   * Chunk-deferral requeue jitter. Production default is 50-500ms (F-07);
   * tests may inject a smaller window so multi-chunk runs stay fast.
   */
  deferJitterMs?: { min: number; max: number };
  /** Injectable RNG for full-jitter failure backoff (tests use deterministic 0). */
  requeueRandom?: () => number;
}

class WorkerDatabase {
  readonly pool: pg.Pool;
  /** Dedicated small pool for heartbeats: bounded connect + query timeout. */
  private readonly heartbeatPool: pg.Pool;
  readonly workerId: string;
  readonly leaseSeconds: number;
  readonly maxAttempts: number;
  readonly heartbeatIntervalMs: number;
  readonly deferJitterMs: { min: number; max: number };
  private readonly requeueRandom: () => number;
  /**
   * The queue this worker takes jobs from.
   *
   * It is per instance on purpose: a test that shares the production queue
   * competes with the jobs of every other test file, and the worker claims the
   * oldest job - not the one the test just queued.
   */
  private readonly queue: string;

  constructor(connectionString: string, options: WorkerDatabaseOptions = {}) {
    this.queue = options.queue ?? config.queue;
    this.workerId = options.workerId ?? config.workerId;
    this.leaseSeconds = options.leaseSeconds ?? config.leaseSeconds;
    this.maxAttempts = options.maxAttempts ?? config.maxAttempts;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? config.heartbeatIntervalMs;
    this.deferJitterMs = options.deferJitterMs ?? { min: 50, max: 500 };
    this.requeueRandom = options.requeueRandom ?? Math.random;
    this.pool = new pg.Pool({
      connectionString,
      max: config.poolMax,
      application_name: `hrms-${this.workerId}`,
    });
    // A pool without an 'error' listener DIES on an idle-connection error:
    // node emits the error on the pool, nobody handles it, and the process
    // exits. A worker that vanishes while idle looks exactly like a queue
    // that stopped being drained, and the only evidence was a PENDING job
    // nobody claimed. An idle client error is routine (the server closes an
    // idle connection); it must be logged, not fatal.
    this.pool.on('error', (error: Error) => {
      log('error', 'worker pool error', { message: error.message });
    });
    // Heartbeat connection: query_timeout is a client-side pg bound (never a
    // startup parameter, so PgBouncer-safe), and connectionTimeoutMillis stops
    // a heartbeat from hanging behind an exhausted pool.
    this.heartbeatPool = new pg.Pool({
      connectionString,
      max: 1,
      connectionTimeoutMillis: 3_000,
      query_timeout: 5_000,
      application_name: `hrms-${this.workerId}-heartbeat`,
    });
    this.heartbeatPool.on('error', (error: Error) => {
      log('error', 'worker heartbeat pool error', { message: error.message });
    });
  }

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

  async claimNextJob(): Promise<{
    id: bigint;
    tenantId: string;
    payload: JobPayload;
    attempts: number;
    fenceToken: bigint;
  } | null> {
    const client = await this.pool.connect();
    try {
      const { rows } = await client.query<{
        job_id: string;
        job_tenant_id: string;
        job_payload: JobPayload;
        job_attempts: number;
        job_fence_token: string;
      }>(
        `SELECT * FROM claim_next_job_v2($1, $2, $3, $4)`,
        [this.queue, this.workerId, this.leaseSeconds, this.maxAttempts],
      );
      const row = rows[0];
      if (!row) return null;
      return {
        id: BigInt(row.job_id),
        tenantId: row.job_tenant_id,
        payload: row.job_payload,
        attempts: Number(row.job_attempts),
        fenceToken: BigInt(row.job_fence_token),
      };
    } finally {
      client.release();
    }
  }

  /** Renew the lease only while this worker still holds the fence token. */
  async renewLease(jobId: bigint, fenceToken: bigint): Promise<boolean> {
    const client = await this.heartbeatPool.connect();
    try {
      const { rows } = await client.query<{ ok: boolean }>(
        `SELECT renew_job_lease_v2($1, $2, $3, $4) AS ok`,
        [jobId.toString(), this.workerId, fenceToken.toString(), this.leaseSeconds],
      );
      return rows[0]?.ok === true;
    } finally {
      client.release();
    }
  }

  /** Finish the job only if its current fence token still belongs to this worker. */
  async finishJob(
    jobId: bigint,
    fenceToken: bigint,
    status: 'DONE' | 'FAILED',
    error?: string,
  ): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      const { rows } = await client.query<{ ok: boolean }>(
        `SELECT finish_job_v2($1, $2, $3, $4, $5) AS ok`,
        [jobId.toString(), this.workerId, fenceToken.toString(), status, error ?? null],
      );
      return rows[0]?.ok === true;
    } finally {
      client.release();
    }
  }

  /**
   * Failure path: fenced by worker_id + fence_token + LEASED status. Spaces
   * retries out with full-jitter backoff (F-07) and increments the failure
   * attempt budget atomically; marks FAILED once the budget is exhausted.
   */
  async requeue(
    jobId: bigint,
    fenceToken: bigint,
    tenantId: string,
    error: string,
    attempts: number,
  ): Promise<boolean> {
    return this.withTenant(tenantId, async (client) => {
      const nextStatus = attempts >= this.maxAttempts ? 'FAILED' : 'PENDING';
      const delayMs =
        nextStatus === 'PENDING' ? fullJitterDelayMs(attempts, undefined, this.requeueRandom) : 0;
      const { rows } = await client.query<{ updated: number }>(
        `WITH updated AS (
           UPDATE jobs
              SET status = $3,
                  worker_id = NULL,
                  lease_until = NULL,
                  last_error = $4,
                  failed_reason = CASE WHEN $3 = 'FAILED' THEN $4 ELSE failed_reason END,
                  attempts = CASE WHEN $3 = 'PENDING' THEN attempts + 1 ELSE attempts END,
                  run_at = CASE
                    WHEN $3 = 'PENDING' THEN now() + make_interval(secs => $6::double precision / 1000.0)
                    ELSE run_at
                  END,
                  updated_at = now()
            WHERE id = $1 AND tenant_id = $2
              AND status = 'LEASED' AND worker_id = $5 AND fence_token = $7
            RETURNING 1
         )
         SELECT count(*)::int AS updated FROM updated`,
        [
          jobId.toString(),
          tenantId,
          nextStatus,
          error.slice(0, 500),
          this.workerId,
          delayMs,
          fenceToken.toString(),
        ],
      );
      return (rows[0]?.updated ?? 0) > 0;
    });
  }

  /**
   * Clean chunk deferral: releases the lease back to PENDING for fairness,
   * increments ONLY defer_count (never attempts / failure budget), schedules
   * a small jitter (50-500ms default) so other tenants' jobs get a turn, and
   * is fenced so a stale worker cannot release a newer owner's lease.
   * Returns false when the lease was lost.
   */
  async deferJob(jobId: bigint, tenantId: string, fenceToken: bigint): Promise<boolean> {
    const min = Math.max(0, Math.floor(this.deferJitterMs.min));
    const max = Math.max(min, Math.floor(this.deferJitterMs.max));
    const delayMs = min + Math.floor(Math.random() * Math.max(1, max - min + 1));
    return this.withTenant(tenantId, async (client) => {
      const result = await client.query(
        `UPDATE jobs
            SET status = 'PENDING',
                worker_id = NULL,
                lease_until = NULL,
                defer_count = defer_count + 1,
                run_at = now() + ($5::double precision * interval '1 millisecond'),
                updated_at = now()
          WHERE id = $1 AND tenant_id = $2
            AND status = 'LEASED' AND worker_id = $3 AND fence_token = $4`,
        [jobId.toString(), tenantId, this.workerId, fenceToken.toString(), delayMs],
      );
      return (result.rowCount ?? 0) > 0;
    });
  }

  /**
   * Bring back the orphans: runs stuck in COMPUTING whose compute job is
   * terminal.
   */
  async reconcileAbandonedRuns(): Promise<number> {
    const client = await this.pool.connect();
    try {
      const { rows } = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM reconcile_abandoned_payroll_runs()`,
      );
      return rows[0]?.n ?? 0;
    } finally {
      client.release();
    }
  }

  /** The notification outbox claim (one cross-tenant SECURITY DEFINER door). */
  async claimPendingNotifications(limit: number): Promise<{ id: string; tenantId: string }[]> {
    const client = await this.pool.connect();
    try {
      const { rows } = await client.query<{
        notification_id: string;
        notification_tenant_id: string;
      }>(`SELECT * FROM claim_pending_notifications($1, $2, $3)`, [
        this.workerId,
        this.leaseSeconds,
        limit,
      ]);
      return rows.map((row) => ({ id: row.notification_id, tenantId: row.notification_tenant_id }));
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    await Promise.all([this.pool.end(), this.heartbeatPool.end()]);
  }
}

interface RunJobGuard {
  jobId: bigint;
  workerId: string;
  fenceToken: bigint;
  signal?: AbortSignal;
  leaseLost?: () => boolean;
  shouldStop?: () => boolean;
}

interface RunJobOptions {
  guard?: RunJobGuard;
}

interface RunJobOutcome {
  employees: number;
  more: boolean;
  total: number;
}

function throwIfLeaseLost(guard: RunJobGuard | undefined): void {
  if (!guard) return;
  if (guard.leaseLost?.() === true || guard.signal?.aborted === true) {
    throw new JobLeaseLostError(String(guard.jobId), guard.workerId);
  }
}

async function runPayrollJob(
  db: WorkerDatabase,
  tenantId: string,
  payload: JobPayload,
  options: RunJobOptions = {},
): Promise<RunJobOutcome> {
  const guard = options.guard;
  const readyState: { value: { runId: string; blockers: number; warnings: number } | null } = {
    value: null,
  };

  throwIfLeaseLost(guard);

  // ── Phase 1: resolve/create the run and freeze inputs ONCE ────────────────
  // One REPEATABLE READ transaction gives Phase 1 a single MVCC snapshot:
  // period, packs and every employee snapshot are read at the same instant.
  const setup = await withFrozenSnapshotTransaction(db.pool, tenantId, async (client) => {
    if (guard) {
      if (payload.runId) await lockPayrollRun(client, payload.runId);
      await assertRunJobFence(client, {
        jobId: guard.jobId,
        tenantId,
        workerId: guard.workerId,
        fenceToken: guard.fenceToken,
      });
    }

    let runId: string | undefined = payload.runId;
    let periodId: string | undefined;
    let periodStart = payload.period?.periodStart;
    let periodEnd = payload.period?.periodEnd;
    let entityId = payload.entityId;
    let employeeIds = payload.employeeIds ?? [];
    let status: string | undefined;
    let createdBy: string | null = payload.userId ?? null;
    let rowChunkSize: number | null = null;
    let frozenIdsFromRow: string[] | null = null;
    let runKind: JobRunKind | undefined = payload.runKind;
    const settlementInputs: JobSettlementInput[] = payload.settlementInputs ?? [];
    const policy: PayrollPolicy = { ...DEFAULT_POLICY, ...(payload.policy ?? {}) };

    if (runId) {
      const run = await client.query<{
        id: string;
        period_id: string;
        entity_id: string;
        engine_version: string;
        status: string;
        run_kind: JobRunKind;
        total_employee_count: number;
        computed_employee_count: number;
        chunk_size: number | null;
        created_by: string | null;
        frozen_employee_ids: string[] | null;
      }>(
        `SELECT id, period_id, entity_id, engine_version, status, run_kind,
                total_employee_count, computed_employee_count, chunk_size, created_by,
                frozen_employee_ids
           FROM payroll_runs
          WHERE tenant_id = $1 AND id = $2
          FOR UPDATE`,
        [tenantId, runId],
      );
      const row = run.rows[0];
      if (row) {
        periodId = row.period_id;
        entityId = row.entity_id;
        status = row.status;
        runKind = row.run_kind ?? runKind;
        rowChunkSize = row.chunk_size;
        createdBy = row.created_by ?? createdBy;
        frozenIdsFromRow = row.frozen_employee_ids;
        const period = await client.query<{ start_date: string; end_date: string }>(
          `SELECT start_date::text AS start_date, end_date::text AS end_date
             FROM payroll_periods WHERE tenant_id = $1 AND id = $2`,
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

    const settlementRun = isSettlementRunKind(runKind);
    if (settlementRun && employeeIds.length === 0) {
      throw new Error('a settlement run must name the employees being settled');
    }

    if (employeeIds.length === 0) {
      if (frozenIdsFromRow !== null && frozenIdsFromRow.length > 0) {
        // Resuming an already-frozen run: never consult live employees again.
        employeeIds = [...frozenIdsFromRow];
      } else {
        const all = await client.query<{ id: string }>(
          `SELECT id FROM employees WHERE tenant_id = $1 AND status IN ('ACTIVE', 'NOTICE') ORDER BY employee_code`,
          [tenantId],
        );
        employeeIds = all.rows.map((r) => r.id);
      }
    }

    if (employeeIds.length === 0) {
      throw new Error('no employees to pay');
    }

    if (!runId) {
      // The period row is IMMUTABLE once created (same rule as payroll.service).
      const periodYear = Number(periodStart.slice(0, 4));
      const periodMonth = Number(periodStart.slice(5, 7));
      const periodKey = `${periodStart}/${periodEnd}`;

      const byKey = await client.query<{ id: string }>(
        `SELECT id FROM payroll_periods WHERE tenant_id = $1 AND period_key = $2`,
        [tenantId, periodKey],
      );
      let storedPeriodId: string | null = byKey.rows[0]?.id ?? null;

      if (!storedPeriodId) {
        const legacyExact = await client.query<{ id: string }>(
          `SELECT id FROM payroll_periods
            WHERE tenant_id = $1 AND start_date = $2::date AND end_date = $3::date AND period_key IS NULL
            ORDER BY created_at
            LIMIT 1`,
          [tenantId, periodStart, periodEnd],
        );
        if (legacyExact.rows.length > 0) {
          await client.query(
            `UPDATE payroll_periods SET period_key = $3
              WHERE tenant_id = $1 AND id = $2 AND period_key IS NULL`,
            [tenantId, legacyExact.rows[0]!.id, periodKey],
          );
          storedPeriodId = legacyExact.rows[0]!.id;
        }
      }

      if (!storedPeriodId) {
        await client.query(
          `INSERT INTO payroll_periods (tenant_id, year, month, start_date, end_date, period_key)
           VALUES ($1, $2, $3, $4::date, $5::date, $6)
           ON CONFLICT (tenant_id, period_key) DO NOTHING`,
          [tenantId, periodYear, periodMonth, periodStart, periodEnd, periodKey],
        );
        const periodRow = await client.query<{ id: string }>(
          `SELECT id FROM payroll_periods WHERE tenant_id = $1 AND period_key = $2`,
          [tenantId, periodKey],
        );
        storedPeriodId = periodRow.rows[0]?.id ?? null;
        if (!storedPeriodId) {
          throw new Error(`payroll period ${periodKey} could not be stored`);
        }
      }
      if (!entityId) {
        const entity = await client.query<{ id: string }>(
          `SELECT id FROM legal_entities WHERE tenant_id = $1 ORDER BY created_at LIMIT 1`,
          [tenantId],
        );
        entityId = entity.rows[0]?.id;
        if (!entityId) throw new Error('no legal entity configured for this tenant');
      }
      periodId = storedPeriodId;
      runId = await createRunRow({
        client,
        tenantId,
        periodId,
        entityId,
        userId: createdBy,
        engineVersion: ENGINE_VERSION,
        runKind: runKind ?? 'REGULAR',
      });
      status = 'COMPUTING';
    }
    if (!periodId) throw new Error('payroll run has no period id');
    await lockPayrollRun(client, runId);

    const chunkSize = payload.chunkSize ?? rowChunkSize ?? config.chunkSize;

    // Terminal or already done: no-op.
    if (
      status === 'COMPUTED' ||
      status === 'APPROVED' ||
      status === 'LOCKED' ||
      status === 'PENDING_APPROVAL'
    ) {
      const count = Math.max(employeeIds.length, frozenIdsFromRow?.length ?? 0);
      await client.query(
        `UPDATE payroll_runs SET total_employee_count = $2, computed_employee_count = $2 WHERE tenant_id = $1 AND id = $3`,
        [tenantId, count, runId],
      );
      return {
        terminal: true as const,
        runId,
        periodId,
        frozen: null,
        remaining: [] as string[],
        chunkSize,
        createdBy,
        total: count,
      };
    }

    if (status === 'FAILED') {
      await client.query(
        `UPDATE payroll_runs SET status = 'COMPUTING', failed_at = NULL, failure_reason = NULL WHERE tenant_id = $1 AND id = $2`,
        [tenantId, runId],
      );
    }

    await client.query(
      `UPDATE payroll_runs
          SET status = 'COMPUTING',
              total_employee_count = $2,
              chunk_size = COALESCE(chunk_size, $3)
        WHERE tenant_id = $1 AND id = $4`,
      [tenantId, employeeIds.length, chunkSize, runId],
    );

    const freeze = await freezeRunInputs(client, {
      tenantId,
      runId,
      employeeIds,
      period: {
        periodStart,
        periodEnd,
        financialYear: payload.period?.financialYear ?? null,
      },
      policy,
      runKind,
      settlementInputs,
      engineVersion: ENGINE_VERSION,
      hashVersion: payload.hashVersion === 1 ? 1 : payload.hashVersion === 2 ? 2 : undefined,
    });

    const doneRows = await client.query<{ employee_id: string }>(
      `SELECT employee_id FROM payroll_statements WHERE tenant_id = $1 AND run_id = $2`,
      [tenantId, runId],
    );
    const doneSet = new Set(doneRows.rows.map((r) => r.employee_id));
    const remaining = freeze.employeeIds.filter((id) => !doneSet.has(id));
    await recordStep({
      client,
      tenantId,
      runId,
      step: 'compute',
      status: 'RUNNING',
      counts: {
        employeesDone: freeze.employeeIds.length - remaining.length,
        employeesTotal: freeze.employeeIds.length,
      },
    });
    return {
      terminal: false as const,
      runId,
      periodId,
      frozen: freeze,
      remaining,
      chunkSize,
      createdBy,
      total: freeze.employeeIds.length,
    };
  });

  if (setup.terminal || setup.frozen === null) {
    return { employees: 0, more: false, total: setup.total };
  }

  const finalizeInTx = async (client: pg.PoolClient): Promise<number> => {
    const finalized = await finalizeFrozenRun(client, {
      tenantId,
      runId: setup.runId,
      actorId: setup.createdBy,
    });
    readyState.value = {
      runId: setup.runId,
      blockers: finalized.blockers.length,
      warnings: finalized.warnings.length,
    };
    return finalized.employeeCount;
  };

  // Graceful shutdown between phases: release the job cleanly (deferrer) so it
  // is picked up by another worker, without starting a new chunk.
  if (guard?.shouldStop?.() === true) {
    return { employees: 0, more: true, total: setup.total };
  }
  throwIfLeaseLost(guard);

  let outcome: RunJobOutcome;

  if (setup.remaining.length === 0) {
    // Everything is already persisted (resumed after crash before finalize):
    // finalize only, inside a fenced transaction with the per-run advisory lock.
    const finalizedCount = await db.withTenant(tenantId, async (client) => {
      await lockPayrollRun(client, setup.runId);
      if (guard) {
        await assertRunJobFence(client, {
          jobId: guard.jobId,
          tenantId,
          workerId: guard.workerId,
          fenceToken: guard.fenceToken,
        });
      }
      return finalizeInTx(client);
    });
    outcome = { employees: finalizedCount, more: false, total: setup.total };
  } else {
    const chunkIds = setup.remaining.slice(0, Math.max(1, Math.floor(setup.chunkSize)));
    const chunkOutcome = await db.withTenant(tenantId, async (client) => {
      await lockPayrollRun(client, setup.runId);
      if (guard) {
        await assertRunJobFence(client, {
          jobId: guard.jobId,
          tenantId,
          workerId: guard.workerId,
          fenceToken: guard.fenceToken,
        });
      }
      const chunk = await computeAndPersistFrozenChunk(client, {
        tenantId,
        runId: setup.runId,
        employeeIds: chunkIds,
      });
      if (chunk.remainingEmployeeIds.length === 0) {
        const employees = await finalizeInTx(client);
        return { employees, more: false as const };
      }
      await recordStep({
        client,
        tenantId,
        runId: setup.runId,
        step: 'compute',
        status: 'RUNNING',
        counts: {
          employeesDone: setup.total - chunk.remainingEmployeeIds.length,
          employeesTotal: setup.total,
        },
      });
      return { employees: chunk.computedEmployeeIds.length, more: true as const };
    });
    outcome = { employees: chunkOutcome.employees, more: chunkOutcome.more, total: setup.total };
  }

  const ready = readyState.value;
  if (ready) {
    try {
      await notifyPayrollReadyForApproval(createNotificationDispatcher(db), db, {
        tenantId,
        runId: ready.runId,
        blockers: ready.blockers,
        warnings: ready.warnings,
      });
    } catch (error) {
      log('error', 'payroll ready notification failed', {
        tenantId,
        runId: ready.runId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return outcome;
}

async function main(): Promise<void> {
  const db = new WorkerDatabase(config.appDatabaseUrl);
  const notificationOutbox = new NotificationOutbox(db, buildNotificationTransport());
  log('info', 'worker starting', { workerId: db.workerId, queue: config.queue });

  let running = true;
  let current: bigint | null = null;

  // A liveness line. Without it, a worker that has died looks exactly like a
  // worker that is idle: both leave the queue unclaimed and neither writes a
  // word.
  const alive = setInterval(() => {
    log('info', 'worker alive', { workerId: db.workerId, busy: current !== null });
  }, 15_000);

  const shutdown = (signal: string) => {
    log('info', 'worker shutting down', { signal });
    running = false;
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  const reconcile = async (): Promise<void> => {
    try {
      const runs = await db.reconcileAbandonedRuns();
      if (runs > 0) {
        log('warn', 'abandoned payroll runs reconciled', { runs });
      }
    } catch (error) {
      log('error', 'run reconciliation failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };
  void reconcile();
  const reconciler = setInterval(() => void reconcile(), 60_000);

  const notificationDispatcher = createNotificationDispatcher(db);
  const sweep = async (): Promise<void> => {
    try {
      const result = await sweepNotificationReminders(notificationDispatcher, db, {
        onError: (tenantId, error) =>
          log('error', 'reminder sweep failed for tenant', {
            tenantId,
            error: error instanceof Error ? error.message : String(error),
          }),
      });
      if (result.closingMessages > 0 || result.documentMessages > 0) {
        log('info', 'reminder sweep queued messages', { workerId: db.workerId, ...result });
      }
    } catch (error) {
      log('error', 'reminder sweep failed', {
        workerId: db.workerId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };
  void sweep();
  const sweeper = setInterval(() => void sweep(), 5 * 60_000);

  while (running) {
    try {
      const drained = await drainNotificationOutbox(
        db,
        notificationOutbox,
        config.notificationBatchSize,
      );
      if (drained.claimed > 0) {
        log('info', 'notification outbox drained', {
          workerId: db.workerId,
          ...drained,
        });
      }
    } catch (error) {
      log('error', 'notification drain failed', {
        workerId: db.workerId,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    let processed = false;
    try {
      processed = await processNextJob(
        db,
        (jobId) => {
          current = jobId;
        },
        { shouldStop: () => !running },
      );
    } catch (error) {
      log('error', 'worker job loop error', {
        workerId: db.workerId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (!processed) {
      await new Promise((resolve) => setTimeout(resolve, config.pollIntervalMs));
    }
    current = null;
  }

  clearInterval(alive);
  clearInterval(reconciler);
  clearInterval(sweeper);
  await db.close();
  log('info', 'worker stopped');
}

/**
 * Drain the notification outbox.
 */
export async function drainNotificationOutbox(
  db: WorkerDatabase,
  outbox: NotificationOutbox,
  limit = 50,
): Promise<{
  claimed: number;
  sent: number;
  failed: number;
  refused: number;
  skipped: number;
}> {
  const claimed = await db.claimPendingNotifications(limit);
  let sent = 0;
  let failed = 0;
  let refused = 0;
  let skipped = 0;
  for (const row of claimed) {
    const outcome = await outbox.sendClaimed(row.tenantId, row.id, db.workerId);
    if (outcome === 'sent') sent += 1;
    else if (outcome === 'failed') failed += 1;
    else if (outcome === 'refused') refused += 1;
    else skipped += 1;
  }
  return { claimed: claimed.length, sent, failed, refused, skipped };
}

export interface ProcessNextJobOptions {
  shouldStop?: () => boolean;
}

export async function processNextJob(
  db: WorkerDatabase,
  onJobStart?: (jobId: bigint, fenceToken?: bigint) => void,
  options: ProcessNextJobOptions = {},
): Promise<boolean> {
  let job: Awaited<ReturnType<WorkerDatabase['claimNextJob']>> = null;
  try {
    job = await db.claimNextJob();
  } catch (error) {
    log('error', 'worker claim failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
  if (!job) return false;

  onJobStart?.(job.id, job.fenceToken);
  const startedAt = Date.now();
  const requestId = job.payload?.requestId;
  const abortController = new AbortController();
  let leaseLost = false;

  // F-06 heartbeat: self-scheduling, non-overlapping, all rejections caught.
  const heartbeat = startHeartbeatLoop({
    intervalMs: db.heartbeatIntervalMs,
    renew: () => db.renewLease(job!.id, job!.fenceToken),
    onLeaseLost: (reason) => {
      leaseLost = true;
      abortController.abort();
      log('warn', 'worker lease lost', {
        requestId,
        jobId: String(job!.id),
        tenantId: job!.tenantId,
        fenceToken: String(job!.fenceToken),
        reason,
      });
    },
    onError: (error) => {
      log('error', 'worker heartbeat failed', {
        requestId,
        jobId: String(job!.id),
        tenantId: job!.tenantId,
        fenceToken: String(job!.fenceToken),
        error: error instanceof Error ? error.message : String(error),
      });
    },
  });
  let heartbeatStopped = false;
  const stopHeartbeat = (): void => {
    if (!heartbeatStopped) {
      heartbeatStopped = true;
      heartbeat.stop();
    }
  };

  try {
    const outcome = await runPayrollJob(db, job.tenantId, job.payload, {
      guard: {
        jobId: job.id,
        workerId: db.workerId,
        fenceToken: job.fenceToken,
        signal: abortController.signal,
        leaseLost: () => leaseLost,
        shouldStop: options.shouldStop,
      },
    });
    if (leaseLost) {
      log('warn', 'worker stale attempt discarded', {
        requestId,
        jobId: String(job.id),
        tenantId: job.tenantId,
        fenceToken: String(job.fenceToken),
      });
    } else if (outcome.more) {
      const kept = await db.deferJob(job.id, job.tenantId, job.fenceToken);
      if (!kept) {
        log('warn', 'worker stale defer discarded', {
          requestId,
          jobId: String(job.id),
          tenantId: job.tenantId,
          fenceToken: String(job.fenceToken),
        });
      }
    } else {
      const finished = await db.finishJob(job.id, job.fenceToken, 'DONE');
      if (!finished) {
        log('warn', 'worker stale finish discarded', {
          requestId,
          jobId: String(job.id),
          tenantId: job.tenantId,
          fenceToken: String(job.fenceToken),
        });
      }
    }
    log('info', 'worker job done', {
      requestId,
      jobId: String(job.id),
      tenantId: job.tenantId,
      employees: outcome.employees,
      durationMs: Date.now() - startedAt,
    });
  } catch (error) {
    stopHeartbeat();
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof JobLeaseLostError || leaseLost) {
      log('warn', 'worker stale attempt aborted', {
        requestId,
        jobId: String(job.id),
        tenantId: job.tenantId,
        fenceToken: String(job.fenceToken),
        error: message,
      });
      return true;
    }
    log('error', 'worker job failed', {
      requestId,
      jobId: String(job.id),
      tenantId: job.tenantId,
      fenceToken: String(job.fenceToken),
      attempt: job.attempts,
      error: message,
      durationMs: Date.now() - startedAt,
    });
    let stale = false;
    try {
      const requeued = await db.requeue(
        job.id,
        job.fenceToken,
        job.tenantId,
        message,
        job.attempts,
      );
      if (!requeued) {
        stale = true;
        log('warn', 'worker stale requeue discarded', {
          requestId,
          jobId: String(job.id),
          tenantId: job.tenantId,
          fenceToken: String(job.fenceToken),
        });
      }
    } catch (requeueError) {
      log('error', 'worker requeue failed', {
        requestId,
        jobId: String(job.id),
        error: requeueError instanceof Error ? requeueError.message : String(requeueError),
      });
    }
    // If exhausted, mark the run FAILED with the reason.
    if (!stale && job.attempts >= db.maxAttempts && job.payload?.runId) {
      try {
        await db.withTenant(job.tenantId, async (client) => {
          await lockPayrollRun(client, job.payload.runId);
          await client.query(
            `UPDATE payroll_runs
                SET status = 'FAILED', failed_at = now(), failure_reason = $3
              WHERE tenant_id = $1 AND id = $2 AND status = 'COMPUTING'`,
            [job.tenantId, job.payload.runId, message.slice(0, 500)],
          );
          await recordStep({
            client,
            tenantId: job.tenantId,
            runId: job.payload.runId,
            step: 'compute',
            status: 'FAILED',
            error: message.slice(0, 500),
          });
        });
      } catch (markError) {
        log('error', 'mark run failed error', {
          error: markError instanceof Error ? markError.message : String(markError),
        });
      }
    }
  } finally {
    stopHeartbeat();
  }
  return true;
}

export { WorkerDatabase, config as workerConfig, runPayrollJob };

const isEntryPoint =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntryPoint) {
  void main();
}
