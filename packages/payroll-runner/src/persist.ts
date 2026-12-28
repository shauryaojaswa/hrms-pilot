/**
 * Persisting a payroll run.
 *
 * The engine is pure; this module is the only place where computed money
 * becomes rows. It is shared by the API (which can run a payroll synchronously)
 * and the worker (which runs it as a leased job) so there is exactly ONE
 * implementation of "how a run is written" — the audit spine of the product.
 *
 * Every function here expects an open transaction with the tenant context set
 * (`set_config('app.tenant_id', …, true)`). Nothing here opens its own
 * connection: the caller owns the transaction, so a run and its lines are
 * written atomically or not at all.
 *
 * F-03/F-04/F-05 notes:
 *  - `persistEmployeeResult` is the ONE per-employee writer used by both the
 *    frozen-orchestration path and the legacy `persistRunOutput` wrapper. It
 *    writes lines, statement (with `output_hash`, `result`, `input_hash`,
 *    `hash_version`), payment obligation and the TDS ledger row in the caller's
 *    transaction; every insert is idempotent on its existing unique key.
 *  - New frozen snapshots are stored losslessly in `canonical_snapshot` (v2
 *    typed codec, see snapshot-codec.ts) alongside the legacy `payload` jsonb
 *    which existing readers still use. `payroll_inputs_snapshot.hash` for a
 *    frozen snapshot is `hashObject(snapshot)` (the snapshot content hash,
 *    verifiable from the decoded canonical text alone); the employee's engine
 *    `inputHash` (which also pins period/policy/packs) is stored on
 *    `payroll_statements.input_hash` and aggregated into the run `input_hash`
 *    (F-04).
 */
import type pg from 'pg';
import { hashObject, type ComputeInput, type PayrollResult, type RunResult } from '@hrms/payroll-engine';
import { writeTdsLedgerForResult } from './tds-ledger.js';
import { encodeTypedSnapshot, SNAPSHOT_ENCODING_VERSION } from './snapshot-codec.js';

export interface CreateRunArgs {
  client: pg.PoolClient;
  tenantId: string;
  periodId: string;
  entityId: string;
  /** The human actor. Null for a run started by the worker itself. */
  userId: string | null;
  engineVersion: string;
  runKind?: 'REGULAR' | 'OFF_CYCLE' | 'ARREARS' | 'SUPPLEMENTARY' | 'SETTLEMENT' | 'FINAL_SETTLEMENT' | 'FULL_AND_FINAL' | 'FNF' | 'BONUS';
  /** Idempotency: a run id that already exists is reused, not duplicated. */
  runId?: string;
}

export async function createRunRow(args: CreateRunArgs): Promise<string> {
  const { rows } = await args.client.query<{ id: string }>(
    `INSERT INTO payroll_runs
       (id, tenant_id, period_id, entity_id, status, run_kind, engine_version, created_by)
     VALUES (coalesce($5::uuid, gen_random_uuid()), $1, $2, $3, 'COMPUTING', $6, $4, $7)
     ON CONFLICT (id) DO NOTHING
     RETURNING id`,
    [
      args.tenantId,
      args.periodId,
      args.entityId,
      args.engineVersion,
      args.runId ?? null,
      args.runKind ?? 'REGULAR',
      args.userId,
    ],
  );
  if (rows.length > 0) return rows[0]!.id;
  // The run already existed (idempotent retry) — take its id.
  const existing = await args.client.query<{ id: string }>(
    `SELECT id FROM payroll_runs WHERE tenant_id = $1 AND id = $2`,
    [args.tenantId, args.runId],
  );
  if (existing.rows.length === 0) {
    throw new Error(`payroll run ${args.runId ?? '(unknown)'} could not be created`);
  }
  return existing.rows[0]!.id;
}

/** The legacy jsonb shape (bigints stringified) kept for existing readers. */
function legacySnapshotJson(snapshot: unknown): string {
  return JSON.stringify(snapshot, (_, value) =>
    typeof value === 'bigint' ? value.toString() : value,
  );
}

export interface FrozenSnapshotRowArgs {
  client: pg.PoolClient;
  tenantId: string;
  runId: string;
  employeeId: string;
  snapshot: unknown;
  /** Content hash of the snapshot (hashObject(snapshot) for v2 rows). */
  hash: string;
  canonicalSnapshot: string;
  encodingVersion?: number;
}

/**
 * Insert one immutable frozen input snapshot row. `ON CONFLICT DO NOTHING`
 * because payroll_inputs_snapshot is append-only by trigger: the first freeze
 * of a (run, employee, input_rev) wins for ever.
 */
export async function insertFrozenSnapshotRow(args: FrozenSnapshotRowArgs): Promise<void> {
  await args.client.query(
    `INSERT INTO payroll_inputs_snapshot
       (tenant_id, run_id, employee_id, input_rev, payload, hash,
        canonical_snapshot, snapshot_encoding_version)
     VALUES ($1, $2, $3, 1, $4::jsonb, $5, $6, $7)
     ON CONFLICT (tenant_id, run_id, employee_id, input_rev) DO NOTHING`,
    [
      args.tenantId,
      args.runId,
      args.employeeId,
      legacySnapshotJson(args.snapshot),
      args.hash,
      args.canonicalSnapshot,
      args.encodingVersion ?? SNAPSHOT_ENCODING_VERSION,
    ],
  );
}

export interface PersistEmployeeArgs {
  client: pg.PoolClient;
  tenantId: string;
  runId: string;
  periodId: string;
  periodStart: string;
  input: ComputeInput;
  employeeResult: PayrollResult;
  /** 1 = legacy canonical hash, 2 = future hashVersion (F-09). */
  hashVersion?: number;
  /**
   * Legacy persistRunOutput writes the snapshot row here too. Orchestration
   * writes snapshots in Phase 1 (freezeRunInputs) and passes false.
   */
  writeSnapshot?: boolean;
}

/**
 * Write one employee's computed output: lines, statement, payment obligation,
 * TDS ledger row (and optionally the frozen snapshot row). All inserts are
 * idempotent on the database unique keys, so a resumed chunk that re-processes
 * an employee can never duplicate money or ledger rows.
 */
export async function persistEmployeeResult(args: PersistEmployeeArgs): Promise<void> {
  const { client, tenantId, runId, input, employeeResult } = args;
  const employeeId = input.snapshot.employeeId;

  if (args.writeSnapshot === true) {
    await insertFrozenSnapshotRow({
      client,
      tenantId,
      runId,
      employeeId,
      snapshot: input.snapshot,
      hash: hashObject(input.snapshot),
      canonicalSnapshot: encodeTypedSnapshot(input.snapshot),
      encodingVersion: SNAPSHOT_ENCODING_VERSION,
    });
  }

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
        employeeId,
        line.code,
        line.kind === 'INFORMATIONAL' ? 'INFO' : line.kind,
        line.amountPaise.toString(),
        line.quantity ?? null,
        line.rate?.toString() ?? null,
        line.trace?.formula ?? null,
        JSON.stringify(line.trace ?? {}, (_, value) =>
          typeof value === 'bigint' ? value.toString() : value,
        ),
        JSON.stringify(employeeResult.rulePackVersions),
        seq++,
      ],
    );
  }

  await client.query(
    `INSERT INTO payroll_statements
       (tenant_id, run_id, employee_id, gross_paisa, deductions_paisa, net_paisa,
        employer_cost_paisa, output_hash, result, input_hash, hash_version)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11)
     ON CONFLICT (tenant_id, run_id, employee_id) DO NOTHING`,
    [
      tenantId,
      runId,
      employeeId,
      employeeResult.grossPaise.toString(),
      employeeResult.employeeDeductionsPaise.toString(),
      employeeResult.netPaise.toString(),
      employeeResult.employerContributionsPaise.toString(),
      employeeResult.outputHash,
      // Bigints are serialized as strings — the engine's money never becomes a float.
      JSON.stringify(employeeResult, (_, value) =>
        typeof value === 'bigint' ? value.toString() : value,
      ),
      employeeResult.inputHash,
      args.hashVersion ?? 1,
    ],
  );

  // A negative net pay is a NEGATIVE_NET BLOCKER exception on the statement,
  // not a bank obligation (engine golden scenario 14: "the other employees are
  // still computed — a blocker is not an excuse to skip work"). Inserting a
  // negative amount here violates payment_obligations.amount_paisa CHECK (>= 0)
  // and used to abort the chunk with SQL 23514, marking the run FAILED with
  // partial statements persisted instead of COMPUTED with blockers. Runs with
  // blockers or negative net pay cannot be locked, approved or disbursed
  // (payroll.service.ts lock/approve gates and bank.service.ts net < 0 guard).
  if (employeeResult.netPaise >= 0n) {
    await client.query(
      `INSERT INTO payment_obligations (tenant_id, run_id, employee_id, amount_paisa, status)
       VALUES ($1, $2, $3, $4, 'OPEN')
       ON CONFLICT (tenant_id, run_id, employee_id) DO NOTHING`,
      [tenantId, runId, employeeId, employeeResult.netPaise.toString()],
    );
  }

  // The TDS ledger row of this employee, in the SAME transaction as the
  // lines and the statement: the certificate reads it and the next month's
  // projection carries its detail forward. A no-op when the employee has no
  // TDS computation. Unique (tenant_id, run_id, employee_id) from 0072 makes
  // retries idempotent.
  await writeTdsLedgerForResult({
    client,
    tenantId,
    runId,
    periodId: args.periodId,
    periodStart: args.periodStart,
    input,
    employeeResult,
  });
}

export interface PersistArgs {
  client: pg.PoolClient;
  tenantId: string;
  runId: string;
  engineVersion: string;
  inputs: readonly ComputeInput[];
  result: RunResult;
}

/**
 * Legacy single-shot writer kept for signature compatibility. The production
 * sync and worker paths now go through run-orchestration.ts (freeze → chunk →
 * finalize) which uses `persistEmployeeResult`; this wrapper delegates to the
 * same per-employee writer and keeps the retry-hash guard.
 *
 * Lines are APPEND-ONLY, so a re-run never updates: it writes a new run. The
 * status transition is a compare-and-swap (`AND status IN ('COMPUTING','DRAFT')`)
 * so a stale writer can never overwrite an already-finalized run.
 */
export async function persistRunOutput(args: PersistArgs): Promise<void> {
  const { client, tenantId, runId } = args;

  const existing = await client.query<{
    snapshot_hash: string | null;
    period_id: string;
    start_date: string;
  }>(
    `SELECT r.snapshot_hash, r.period_id, p.start_date::text AS start_date
       FROM payroll_runs r
       JOIN payroll_periods p ON p.tenant_id = r.tenant_id AND p.id = r.period_id
      WHERE r.tenant_id = $1 AND r.id = $2`,
    [tenantId, runId],
  );
  const run = existing.rows[0];
  if (!run) throw new Error(`payroll run ${runId} not found for tenant ${tenantId}`);
  const existingHash = run.snapshot_hash ?? null;
  if (existingHash !== null && existingHash !== args.result.runHash) {
    throw new Error(
      `retry hash mismatch for run ${runId}: expected ${existingHash}, got ${args.result.runHash}`,
    );
  }
  const lineCount = await client.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM payroll_statements WHERE tenant_id = $1 AND run_id = $2`,
    [tenantId, runId],
  );
  if (Number(lineCount.rows[0]?.n ?? 0) > 0) {
    // Already persisted: do not re-write or update header.
    return;
  }

  for (const input of args.inputs) {
    const employeeResult: PayrollResult | undefined = args.result.results.find(
      (entry) => entry.employeeId === input.snapshot.employeeId,
    );
    if (!employeeResult) continue;
    await persistEmployeeResult({
      client,
      tenantId,
      runId,
      periodId: run.period_id,
      periodStart: run.start_date,
      input,
      employeeResult,
      writeSnapshot: true,
    });
  }

  await client.query(
    `UPDATE payroll_runs
        SET status = 'COMPUTED', snapshot_hash = $3
      WHERE tenant_id = $1 AND id = $2 AND status IN ('COMPUTING', 'DRAFT')`,
    [tenantId, runId, args.result.runHash],
  );
}

/** Record a step of the run so an interrupted run can be resumed. */
export async function recordStep(args: {
  client: pg.PoolClient;
  tenantId: string;
  runId: string;
  step: string;
  status: 'PENDING' | 'RUNNING' | 'DONE' | 'FAILED';
  counts?: Record<string, unknown>;
  error?: string;
}): Promise<void> {
  await args.client.query(
    `INSERT INTO payroll_run_steps
       (tenant_id, run_id, step, status, started_at, finished_at, counts, error)
     VALUES ($1, $2, $3, $4,
             CASE WHEN $4 IN ('RUNNING', 'DONE', 'FAILED') THEN now() ELSE NULL END,
             CASE WHEN $4 IN ('DONE', 'FAILED') THEN now() ELSE NULL END,
             $5::jsonb, $6)
     ON CONFLICT (tenant_id, run_id, step) DO UPDATE
        SET status = EXCLUDED.status,
            counts = EXCLUDED.counts,
            error = EXCLUDED.error,
            finished_at = EXCLUDED.finished_at`,
    [
      args.tenantId,
      args.runId,
      args.step,
      args.status,
      JSON.stringify(args.counts ?? {}),
      args.error ?? null,
    ],
  );
}
