/**
 * The payroll worker.
 */
import { hostname } from 'node:os';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { log } from '../../api/src/common/logging.js';
import { computePayrollRun, type ComputeInput, type PayrollPolicy } from '@hrms/payroll-engine';
import {
  assembleSnapshots,
  configurePgDateParsers,
  createRunRow,
  isSettlementRunKind,
  loadEffectivePacks,
  recordStep,
  writeTdsLedgerForResult,
} from '@hrms/payroll-runner';
import { NotificationOutbox } from '../../api/src/notifications/notification-outbox.js';
import { buildNotificationTransport } from '../../api/src/notifications/notification-transport.js';
import {
  createNotificationDispatcher,
  notifyPayrollReadyForApproval,
  sweepNotificationReminders,
} from '../../api/src/notifications/notification-producers.js';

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

type JobRunKind =
  | 'REGULAR'
  | 'OFF_CYCLE'
  | 'ARREARS'
  | 'SUPPLEMENTARY'
  | 'SETTLEMENT'
  | 'FINAL_SETTLEMENT'
  | 'FULL_AND_FINAL'
  | 'FNF'
  | 'BONUS';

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

class WorkerDatabase {
  readonly pool: pg.Pool;
  /**
   * The queue this worker takes jobs from.
   *
   * It is per instance on purpose: a test that shares the production queue
   * competes with the jobs of every other test file, and the worker claims the
   * oldest job - not the one the test just queued.
   */
  private readonly queue: string;

  constructor(connectionString: string, options: { queue?: string } = {}) {
    this.queue = options.queue ?? config.queue;
    this.pool = new pg.Pool({
      connectionString,
      max: config.poolMax,
      application_name: `hrms-${config.workerId}`,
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
        [this.queue, config.workerId, config.leaseSeconds, config.maxAttempts],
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

  async deferJob(jobId: bigint, tenantId: string): Promise<void> {
    await this.withTenant(tenantId, async (client) => {
      await client.query(
        `UPDATE jobs
            SET status = 'PENDING', worker_id = NULL, lease_until = NULL, attempts = 0,
                -- The deferred job goes to the BACK of the queue. Without this
                -- it keeps the run_at it was queued with, so a tenant with many
                -- chunks keeps winning the queue and the other tenants wait
                -- for its whole month.
                run_at = now(),
                updated_at = now()
          WHERE id = $1 AND tenant_id = $2`,
        [jobId.toString(), tenantId],
      );
    });
  }

  /**
   * Bring back the orphans: runs stuck in COMPUTING whose compute job is
   * terminal.
   *
   * The mark-on-exhaustion path above fails WRITES like any other, and once
   * it did - the status constraint of the day refused 'FAILED', so the job
   * recorded its reason and died while the run went on showing "Computing"
   * with zero amounts for ever. The reconciliation is the promise that no
   * single failed write can strand a run again: a run whose job is FAILED (or
   * gone) becomes FAILED and carries the reason the job carried. It runs as
   * one cross-tenant function (the shape of `claim_next_job`) because the
   * orphan's tenant is known only from the job row.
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

  /**
   * The notification outbox claim.
   *
   * This is the ONE cross-tenant door for notifications, exactly like
   * `claim_next_job` is for payroll jobs: a SECURITY DEFINER function that
   * leases a bounded number of due rows across every tenant and returns
   * their tenant, so the worker can then open a normal tenant transaction and
   * do the work under row-level security.
   *
   * It returns the id and the tenant of each claimed row and NOTHING ELSE -
   * no recipient, no subject, no body. The message is read afterwards, in
   * the tenant's own transaction, so a notification can never be read in
   * another tenant's context.
   */
  async claimPendingNotifications(limit: number): Promise<{ id: string; tenantId: string }[]> {
    const client = await this.pool.connect();
    try {
      const { rows } = await client.query<{
        notification_id: string;
        notification_tenant_id: string;
      }>(`SELECT * FROM claim_pending_notifications($1, $2, $3)`, [
        config.workerId,
        config.leaseSeconds,
        limit,
      ]);
      return rows.map((row) => ({ id: row.notification_id, tenantId: row.notification_tenant_id }));
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

async function runPayrollJob(
  db: WorkerDatabase,
  tenantId: string,
  payload: JobPayload,
): Promise<{ employees: number; more: boolean; total: number }> {
  // Set when this pass marks the run COMPUTED; the approvers are told after
  // the transaction commits, so a message can never fail the run. The holder
  // is an object because TypeScript does not track assignments made inside
  // the transaction callback.
  const readyState: { value: { runId: string; blockers: number; warnings: number } | null } = {
    value: null,
  };
  const outcome = await db.withTenant(tenantId, async (client) => {
    let runId = payload.runId;
    let periodId: string | undefined;
    let periodStart = payload.period?.periodStart;
    let periodEnd = payload.period?.periodEnd;
    let entityId = payload.entityId;
    let employeeIds = payload.employeeIds ?? [];
    let status: string | undefined;
    let createdBy: string | null = payload.userId ?? null;
    let chunkSize = payload.chunkSize ?? config.chunkSize;
    let runKind: JobRunKind | undefined = payload.runKind;
    const settlementInputs: JobSettlementInput[] = payload.settlementInputs ?? [];
    // The policy this run is computed with: the house defaults, overridden by
    // the policy the API resolved and enqueued with the job. A payload without
    // one (a hand-made job) falls back to the defaults, exactly as before.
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
      }>(
        `SELECT id, period_id, entity_id, engine_version, status, run_kind, total_employee_count, computed_employee_count, chunk_size, created_by
           FROM payroll_runs WHERE tenant_id = $1 AND id = $2`,
        [tenantId, runId],
      );
      const row = run.rows[0];
      if (row) {
        periodId = row.period_id;
        entityId = row.entity_id;
        status = row.status;
        runKind = row.run_kind ?? runKind;
        chunkSize = row.chunk_size ?? chunkSize;
        createdBy = row.created_by ?? createdBy;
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

    const settlementRun = isSettlementRunKind(runKind);
    if (settlementRun && employeeIds.length === 0) {
      throw new Error('a settlement run must name the employees being settled');
    }

    if (employeeIds.length === 0) {
      const all = await client.query<{ id: string }>(
        `SELECT id FROM employees WHERE tenant_id = $1 AND status IN ('ACTIVE', 'NOTICE') ORDER BY employee_code`,
        [tenantId],
      );
      employeeIds = all.rows.map((r) => r.id);
    }

    if (employeeIds.length === 0) {
      throw new Error('no employees to pay');
    }

    if (!runId) {
      // The period row is IMMUTABLE once created.
      //
      // WHY: the period is the frame every money row of the month hangs on,
      // and a run that has already been computed against one range must not
      // find the frame moved under it. The old clause (`DO UPDATE SET
      // start_date = EXCLUDED.start_date`) rewrote the stored start date
      // under a locked run - and only the start date, so the API and the
      // worker could end up disagreeing about the same month.
      //
      // The SAME rule lives in apps/api/src/payroll/payroll.service.ts:
      // two writers, one rule. A test reads both files and compares the
      // text, so they cannot drift apart again.
      const periodYear = Number(periodStart.slice(0, 4));
      const periodMonth = Number(periodStart.slice(5, 7));
      const periodKey = `${periodStart}/${periodEnd}`;
      const monthLabel = `${periodYear}-${String(periodMonth).padStart(2, '0')}`;

      // 1. The identity first: a period is its start/end, not its month.
      const byKey = await client.query<{ id: string }>(
        `SELECT id FROM payroll_periods WHERE tenant_id = $1 AND period_key = $2`,
        [tenantId, periodKey],
      );
      let storedPeriodId: string | null = byKey.rows[0]?.id ?? null;

      // 2. The legacy month unique: adopt the row when it IS this range (and
      //    give it its key), or refuse clearly when it is another one.
      if (!storedPeriodId) {
        const byMonth = await client.query<{
          id: string;
          start_date: string;
          end_date: string;
          period_key: string | null;
        }>(
          `SELECT id, start_date::text AS start_date, end_date::text AS end_date, period_key
             FROM payroll_periods
            WHERE tenant_id = $1 AND year = $2 AND month = $3`,
          [tenantId, periodYear, periodMonth],
        );
        const monthRow = byMonth.rows[0];
        if (monthRow) {
          if (monthRow.start_date === periodStart && monthRow.end_date === periodEnd) {
            if (monthRow.period_key === null) {
              await client.query(
                `UPDATE payroll_periods SET period_key = $3
                  WHERE tenant_id = $1 AND id = $2 AND period_key IS NULL`,
                [tenantId, monthRow.id, periodKey],
              );
            }
            storedPeriodId = monthRow.id;
          } else {
            // The STORED range wins. A second period in the same month is
            // refused out loud rather than silently replacing the first one.
            throw new Error(
              `payroll period ${monthLabel} already exists with ` +
                `${monthRow.start_date}..${monthRow.end_date}; this request asks for ` +
                `${periodStart}..${periodEnd} - periods are identified by period_key (start/end) ` +
                'and the legacy month uniqueness drops in a later contract migration: ' +
                'a second period in the same month is not supported yet',
            );
          }
        }
      }

      // 3. Insert with its identity. ON CONFLICT (tenant_id, period_key) needs
      //    the unique index built in 0088.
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
        engineVersion: '0.2.0',
        runKind: runKind ?? 'REGULAR',
      });
      status = 'COMPUTING';
    }
    if (!periodId) throw new Error('payroll run has no period id');

    // Terminal or already done: no-op.
    if (status === 'COMPUTED' || status === 'APPROVED' || status === 'LOCKED' || status === 'PENDING_APPROVAL') {
      await client.query(
        `UPDATE payroll_runs SET total_employee_count = $2, computed_employee_count = $2 WHERE tenant_id = $1 AND id = $3`,
        [tenantId, employeeIds.length, runId],
      );
      return { employees: 0, more: false, total: employeeIds.length };
    }

    // Allow retry of a failed run.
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

    // Already-done employees (resumability).
    const doneRows = await client.query<{ employee_id: string }>(
      `SELECT employee_id FROM payroll_statements WHERE tenant_id = $1 AND run_id = $2`,
      [tenantId, runId],
    );
    const doneSet = new Set(doneRows.rows.map((r) => r.employee_id));
    const remaining = employeeIds.filter((id) => !doneSet.has(id));

    await recordStep({ client, tenantId, runId, step: 'compute', status: 'RUNNING' });

    if (remaining.length === 0) {
      // Finalize: compute the full result hash and mark the run COMPUTED.
      const snapshots = await assembleSnapshots(
        client,
        employeeIds,
        { periodStart, periodEnd },
        { runKind, settlement: settlementRun, settlementInputs },
      );
      const packs = await loadEffectivePacks(client);
      const inputs: ComputeInput[] = snapshots.map((snapshot) => ({
        snapshot,
        period: { periodStart, periodEnd, financialYear: payload.period?.financialYear ?? '2026-27' },
        policy,
        rulePacks: packs,
        runKind,
      }));
      const result = computePayrollRun(inputs, packs);

      // Ensure every employee's payment obligation exists (idempotent).
      for (const r of result.results) {
        await client.query(
          `INSERT INTO payment_obligations (tenant_id, run_id, employee_id, amount_paisa, status)
           VALUES ($1, $2, $3, $4, 'OPEN')
           ON CONFLICT (tenant_id, run_id, employee_id) DO NOTHING`,
          [tenantId, runId, r.employeeId, r.netPaise.toString()],
        );
      }

      const manifest = {
        period: { periodStart, periodEnd, financialYear: payload.period?.financialYear ?? '2026-27' },
        entityId,
        // The policy the money was actually computed with. It used to be
        // `null`, which made the manifest a lie: the run record said "no
        // policy" while the engine had applied one.
        policy,
        rulePacks: packs.map((p) => ({ code: p.code, version: p.version, state: p.state, localBody: p.localBody })),
        engineVersion: '0.2.0',
        runKind: runKind ?? 'REGULAR',
        settlementInputs,
        inputHash: result.runHash,
        resultHash: result.runHash,
      };

      await client.query(
        `UPDATE payroll_runs
            SET status = 'COMPUTED',
                snapshot_hash = $2,
                manifest = $4::jsonb,
                input_hash = $5,
                result_hash = $6,
                computed_employee_count = $7,
                failed_at = NULL,
                failure_reason = NULL,
                pf_admin_top_up_paisa = $8,
                lwf_employer_min_top_up_paisa = $9
          WHERE tenant_id = $1 AND id = $3`,
        [
          tenantId,
          result.runHash,
          runId,
          JSON.stringify(manifest),
          result.runHash,
          result.runHash,
          employeeIds.length,
          result.pfAdminTopUpPaise.toString(),
          result.lwfEmployerMinTopUpPaise.toString(),
        ],
      );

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

      if (createdBy) {
        await client.query(
          `INSERT INTO audit_log (tenant_id, actor_id, action, entity, entity_id, after)
           VALUES ($1, $2, 'payroll.run.computed', 'payroll_run', $3, $4::jsonb)`,
          [
            tenantId,
            createdBy,
            runId,
            JSON.stringify({
              engineVersion: '0.2.0',
              employees: result.results.length,
              runHash: result.runHash,
              blockers: result.blockers.length,
            }),
          ],
        );
      }

      readyState.value = {
        runId: runId!,
        blockers: result.blockers.length,
        warnings: result.warnings.length,
      };
      return { employees: result.results.length, more: false, total: employeeIds.length };
    }

    // Process one bounded chunk.
    const chunkIds = remaining.slice(0, chunkSize);
    const snapshots = await assembleSnapshots(
      client,
      chunkIds,
      { periodStart, periodEnd },
      { runKind, settlement: settlementRun, settlementInputs },
    );
    const packs = await loadEffectivePacks(client);
    const inputs: ComputeInput[] = snapshots.map((snapshot) => ({
      snapshot,
      period: { periodStart, periodEnd, financialYear: payload.period?.financialYear ?? '2026-27' },
      policy,
      rulePacks: packs,
      runKind,
    }));
    const result = computePayrollRun(inputs, packs);

    // Persist chunk outputs (idempotent).
    for (const input of inputs) {
      const employeeResult = result.results.find((e) => e.employeeId === input.snapshot.employeeId);
      if (!employeeResult) continue;

      await client.query(
        `INSERT INTO payroll_inputs_snapshot
           (tenant_id, run_id, employee_id, input_rev, payload, hash)
         VALUES ($1, $2, $3, 1, $4::jsonb, $5)
         ON CONFLICT (tenant_id, run_id, employee_id, input_rev) DO NOTHING`,
        [
          tenantId,
          runId,
          input.snapshot.employeeId,
          JSON.stringify(input.snapshot, (_, value) => (typeof value === 'bigint' ? value.toString() : value)),
          employeeResult.inputHash,
        ],
      );

      let seq = 0;
      for (const line of employeeResult.lines) {
        await client.query(
          `INSERT INTO payroll_lines
             (tenant_id, run_id, employee_id, component_code, kind, amount_paisa, qty,
              rate_paisa, formula_ref, trace, rule_pack_versions, seq)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12)
           ON CONFLICT (tenant_id, run_id, employee_id, component_code, seq) DO NOTHING`,
          [
            tenantId,
            runId,
            input.snapshot.employeeId,
            line.code,
            line.kind === 'INFORMATIONAL' ? 'INFO' : line.kind,
            line.amountPaise.toString(),
            line.quantity ?? null,
            line.rate?.toString() ?? null,
            line.trace?.formula ?? null,
            JSON.stringify(line.trace ?? {}, (_, value) => (typeof value === 'bigint' ? value.toString() : value)),
            JSON.stringify(employeeResult.rulePackVersions),
            seq++,
          ],
        );
      }

      await client.query(
        `INSERT INTO payroll_statements
           (tenant_id, run_id, employee_id, gross_paisa, deductions_paisa, net_paisa,
            employer_cost_paisa, output_hash, result)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
         ON CONFLICT (tenant_id, run_id, employee_id) DO NOTHING`,
        [
          tenantId,
          runId,
          input.snapshot.employeeId,
          employeeResult.grossPaise.toString(),
          employeeResult.employeeDeductionsPaise.toString(),
          employeeResult.netPaise.toString(),
          employeeResult.employerContributionsPaise.toString(),
          employeeResult.outputHash,
          JSON.stringify(employeeResult, (_, value) => (typeof value === 'bigint' ? value.toString() : value)),
        ],
      );

      await client.query(
        `INSERT INTO payment_obligations (tenant_id, run_id, employee_id, amount_paisa, status)
         VALUES ($1, $2, $3, $4, 'OPEN')
         ON CONFLICT (tenant_id, run_id, employee_id) DO NOTHING`,
        [tenantId, runId, input.snapshot.employeeId, employeeResult.netPaise.toString()],
      );

      // The employee's TDS ledger entry, in the same transaction as their
      // statement and lines. The sync path writes it in persistRunOutput; the
      // worker writes its chunk outputs itself, so it must call the same
      // shared helper - otherwise a worker-computed run would leave the
      // ledger empty and the next month would project TDS from zero YTD.
      await writeTdsLedgerForResult({
        client,
        tenantId,
        runId,
        periodId,
        periodStart,
        input,
        employeeResult,
      });
    }

    const newDone = employeeIds.length - remaining.length + chunkIds.length;
    await client.query(
      `UPDATE payroll_runs SET computed_employee_count = $2 WHERE tenant_id = $1 AND id = $3`,
      [tenantId, newDone, runId],
    );

    const isLastChunk = remaining.length <= chunkIds.length;

    if (isLastChunk) {
      // Finalize: compute the full result hash and mark the run COMPUTED.
      const allSnapshots = await assembleSnapshots(
        client,
        employeeIds,
        { periodStart, periodEnd },
        { runKind, settlement: settlementRun, settlementInputs },
      );
      const allPacks = await loadEffectivePacks(client);
      const allInputs: ComputeInput[] = allSnapshots.map((snapshot) => ({
        snapshot,
        period: { periodStart, periodEnd, financialYear: payload.period?.financialYear ?? '2026-27' },
        policy,
        rulePacks: allPacks,
        runKind,
      }));
      const finalResult = computePayrollRun(allInputs, allPacks);

      const manifest = {
        period: { periodStart, periodEnd, financialYear: payload.period?.financialYear ?? '2026-27' },
        entityId,
        // The policy the money was actually computed with (see the manifest
        // note above).
        policy,
        rulePacks: allPacks.map((p) => ({ code: p.code, version: p.version, state: p.state, localBody: p.localBody })),
        engineVersion: '0.2.0',
        runKind: runKind ?? 'REGULAR',
        settlementInputs,
        inputHash: finalResult.runHash,
        resultHash: finalResult.runHash,
      };

      await client.query(
        `UPDATE payroll_runs
            SET status = 'COMPUTED',
                snapshot_hash = $2,
                manifest = $4::jsonb,
                input_hash = $5,
                result_hash = $6,
                computed_employee_count = $7,
                failed_at = NULL,
                failure_reason = NULL,
                pf_admin_top_up_paisa = $8,
                lwf_employer_min_top_up_paisa = $9
          WHERE tenant_id = $1 AND id = $3`,
        [
          tenantId,
          finalResult.runHash,
          runId,
          JSON.stringify(manifest),
          finalResult.runHash,
          finalResult.runHash,
          employeeIds.length,
          finalResult.pfAdminTopUpPaise.toString(),
          finalResult.lwfEmployerMinTopUpPaise.toString(),
        ],
      );

      await recordStep({
        client,
        tenantId,
        runId,
        step: 'compute',
        status: 'DONE',
        counts: {
          employees: finalResult.results.length,
          grossPaise: finalResult.totalGrossPaise.toString(),
          netPaise: finalResult.totalNetPaise.toString(),
          blockers: finalResult.blockers.length,
          warnings: finalResult.warnings.length,
        },
      });

      if (createdBy) {
        await client.query(
          `INSERT INTO audit_log (tenant_id, actor_id, action, entity, entity_id, after)
           VALUES ($1, $2, 'payroll.run.computed', 'payroll_run', $3, $4::jsonb)`,
          [
            tenantId,
            createdBy,
            runId,
            JSON.stringify({
              engineVersion: '0.2.0',
              employees: finalResult.results.length,
              runHash: finalResult.runHash,
              blockers: finalResult.blockers.length,
            }),
          ],
        ).catch(() => undefined);
      }
      readyState.value = {
        runId: runId!,
        blockers: finalResult.blockers.length,
        warnings: finalResult.warnings.length,
      };
    } else {
      await recordStep({
        client,
        tenantId,
        runId,
        step: 'compute',
        status: 'RUNNING',
        counts: { employeesDone: newDone, employeesTotal: employeeIds.length },
      });
    }

    return { employees: chunkIds.length, more: !isLastChunk, total: employeeIds.length };
  });

  // The run is COMPUTED and durable. Tell the approvers - everyone with
  // `payroll.approve` except the preparer - through the dispatcher, so
  // preferences, channel and once-only delivery are the dispatcher's rules.
  // A notification failure is logged and never changes the outcome.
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
  // The transport this deployment uses. With no provider configured it
  // REFUSES, and the refusal is recorded on the notification - which stays
  // QUEUED, still owed - instead of a status that says "sent".
  const notificationOutbox = new NotificationOutbox(db, buildNotificationTransport());
  log('info', 'worker starting', { workerId: config.workerId, queue: config.queue });

  let running = true;
  let current: bigint | null = null;
  const heartbeat = setInterval(() => {
    if (current !== null) void db.renewLease(current);
  }, 60_000);

  // A liveness line. Without it, a worker that has died looks exactly like a
  // worker that is idle: both leave the queue unclaimed and neither writes a
  // word. The browser suite waits for this line to know the worker is
  // actually alive, and an operator watching the log sees the same.
  const alive = setInterval(() => {
    log('info', 'worker alive', { workerId: config.workerId, busy: current !== null });
  }, 15_000);

  const shutdown = (signal: string) => {
    log('info', 'worker shutting down', { signal });
    running = false;
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  // Orphan reconciliation. A run in COMPUTING whose compute job is terminal
  // must come back as FAILED with the reason - once at start (so a deploy
  // heals what was left behind), then on a timer as the backstop for any
  // future failed write. See reconcileAbandonedRuns.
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

  // Periodic reminders: a declaration window about to close, and required
  // documents still not on file. The dispatcher dedupes on the event, so the
  // sweep can run as often as it likes; five minutes keeps it cheap.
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
        log('info', 'reminder sweep queued messages', { workerId: config.workerId, ...result });
      }
    } catch (error) {
      log('error', 'reminder sweep failed', {
        workerId: config.workerId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };
  void sweep();
  const sweeper = setInterval(() => void sweep(), 5 * 60_000);

  while (running) {
    // The notification outbox drains on EVERY pass of the loop, not only
    // when the payroll queue is empty. It used to be reachable only through
    // an HTTP endpoint, so in production nothing drained it: a queued
    // notification could sit QUEUED for ever, and a payslip notice or a
    // compliance mail would never be sent.
    //
    // The drain cannot take the worker down: a failure here is logged and
    // the payroll loop carries on.
    try {
      const drained = await drainNotificationOutbox(
        db,
        notificationOutbox,
        config.notificationBatchSize,
      );
      if (drained.claimed > 0) {
        log('info', 'notification outbox drained', {
          workerId: config.workerId,
          ...drained,
        });
      }
    } catch (error) {
      log('error', 'notification drain failed', {
        workerId: config.workerId,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    const processed = await processNextJob(db, (job) => (current = job));
    if (!processed) {
      await new Promise((resolve) => setTimeout(resolve, config.pollIntervalMs));
    }
    current = null;
  }

  clearInterval(heartbeat);
  clearInterval(alive);
  clearInterval(reconciler);
  clearInterval(sweeper);
  await db.close();
  log('info', 'worker stopped');
}

/**
 * Drain the notification outbox.
 *
 * The claim is cross-tenant (one SECURITY DEFINER function, the same shape as
 * `claim_next_job`); the delivery is not. Every claimed row is delivered
 * inside its own tenant's transaction, so the message is read, sent and
 * marked under row-level security.
 *
 * The counts are the honest ones: `sent` is what a provider accepted,
 * `failed` is what a provider refused, and `refused` is what the DEPLOYMENT
 * could not send - those rows stay QUEUED, with the reason on them.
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
    const outcome = await outbox.sendClaimed(row.tenantId, row.id, config.workerId);
    if (outcome === 'sent') sent += 1;
    else if (outcome === 'failed') failed += 1;
    else if (outcome === 'refused') refused += 1;
    else skipped += 1;
  }
  return { claimed: claimed.length, sent, failed, refused, skipped };
}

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
    if (outcome.more) {
      await db.deferJob(job.id, job.tenantId);
    } else {
      await db.finishJob(job.id, 'DONE');
    }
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
    await db.requeue(job.id, job.tenantId, message, job.attempts).catch((requeueError) => {
      log('error', 'worker requeue failed', {
        requestId,
        jobId: String(job.id),
        error: requeueError instanceof Error ? requeueError.message : String(requeueError),
      });
    });
    // If exhausted, mark the run FAILED with the reason.
    if (job.attempts >= config.maxAttempts && job.payload?.runId) {
      try {
        await db.withTenant(job.tenantId, async (client) => {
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
        log('error', 'mark run failed error', { error: markError instanceof Error ? markError.message : String(markError) });
      }
    }
  }
  return true;
}

export { WorkerDatabase, config as workerConfig };

const isEntryPoint =
  process.argv[1] !== undefined &&
  // pathToFileURL percent-encodes the path: a path with a space in it ("C:\Program
  // Files\..." or a project folder with a space) produces a URL that differs
  // from import.meta.url, and the worker would silently never start.
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntryPoint) {
  void main();
}
