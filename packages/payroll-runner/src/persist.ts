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
 */
import type pg from 'pg';
import type { ComputeInput, PayrollResult, RunResult } from '@hrms/payroll-engine';
import { writeTdsLedgerForResult } from './tds-ledger.js';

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

export interface PersistArgs {
  client: pg.PoolClient;
  tenantId: string;
  runId: string;
  engineVersion: string;
  inputs: readonly ComputeInput[];
  result: RunResult;
}

/**
 * Write the frozen inputs, the money lines and the statements of a computed run.
 *
 * Lines are APPEND-ONLY, so a re-run never updates: it writes a new run. The
 * only thing updated here is the run header's status and hash.
 */
export async function persistRunOutput(args: PersistArgs): Promise<void> {
  const { client, tenantId, runId } = args;

  // Retry safety: if lines already exist, never overwrite the header from new
  // data. Verify the frozen result hash matches before doing anything.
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

    await client.query(
      `INSERT INTO payroll_inputs_snapshot
         (tenant_id, run_id, employee_id, input_rev, payload, hash)
       VALUES ($1, $2, $3, 1, $4::jsonb, $5)
       ON CONFLICT (tenant_id, run_id, employee_id, input_rev) DO NOTHING`,
      [
        tenantId,
        runId,
        input.snapshot.employeeId,
        JSON.stringify(input.snapshot, (_, value) =>
          typeof value === 'bigint' ? value.toString() : value,
        ),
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
        // Bigints are serialized as strings — the engine's money never becomes a float.
        JSON.stringify(employeeResult, (_, value) =>
          typeof value === 'bigint' ? value.toString() : value,
        ),
      ],
    );

    // The TDS ledger row of this employee, in the SAME transaction as the
    // lines and the statement: the certificate reads it and the next month's
    // projection carries its detail forward. A no-op when the employee has no
    // TDS computation.
    await writeTdsLedgerForResult({
      client,
      tenantId,
      runId,
      periodId: run.period_id,
      periodStart: run.start_date,
      input,
      employeeResult,
    });
  }

  await client.query(
    `UPDATE payroll_runs
        SET status = 'COMPUTED', snapshot_hash = $3
      WHERE tenant_id = $1 AND id = $2`,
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
