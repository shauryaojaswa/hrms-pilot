/**
 * Single-Frozen-Snapshot payroll orchestration (F-03 / F-04 / F-05 / F-24).
 *
 * Both the synchronous API path (`PayrollService`) and the worker path call
 * the SAME three phases implemented here, taking a `pg.PoolClient` that is
 * already inside a tenant-scoped transaction:
 *
 *   Phase 1 - freezeRunInputs(client, …)
 *     Inside ONE REPEATABLE READ transaction (`withFrozenSnapshotTransaction`),
 *     load the effective rule packs ONCE, assemble every employee snapshot
 *     ONCE from live tables, and store each snapshot losslessly in
 *     `payroll_inputs_snapshot.canonical_snapshot` (v2 typed codec) plus the
 *     legacy `payload` jsonb for existing readers. The effective policy,
 *     period context, rule packs, engine version, employee id list and
 *     settlement inputs are pinned on `payroll_runs.frozen_*`. Re-running
 *     phase 1 on a resumed job returns the already-frozen context and NEVER
 *     re-reads live employee data or newer rule packs.
 *
 *   Phase 2 - computeAndPersistFrozenChunk(client, …)
 *     Reads ONLY stored frozen snapshots + frozen packs/policy/period, decodes
 *     and hash-verifies each snapshot, computes ONLY the requested chunk with
 *     `computePayrollRun`, and persists lines, statements (with per-employee
 *     `input_hash`), payment obligations and TDS ledger rows through the one
 *     shared `persistEmployeeResult` writer. Employees that already have a
 *     statement for the run are skipped, so resuming after a crash never
 *     duplicates money or ledger rows.
 *
 *   Phase 3 - finalizeFrozenRun(client, …)
 *     Never recomputes employee money. Asserts the stored statements cover the
 *     frozen employee set EXACTLY (else throws RunIncompleteError), derives
 *     `result_hash` = hashObject(sorted stored output_hash values) exactly as
 *     `computePayrollRun.runHash` does, derives the true input hash
 *     `computeRunInputHash(sorted per-employee input hashes, frozen period,
 *     frozen policy, frozen engine version)` (F-04), aggregates run totals and
 *     establishment-level minimum top-ups from the stored results + frozen
 *     packs (so chunked totals equal a single-shot computePayrollRun), and
 *     performs ONE compare-and-swap status update plus the audit insert in the
 *     same transaction (no swallowed errors).
 *
 * ADR-006: every phase takes `pg_advisory_xact_lock(hashtext('payroll_run'),
 * hashtext(runId))` so two workers/sync requests can never compute or
 * finalize the same run concurrently.
 */
import pg from 'pg';
import {
  ENGINE_VERSION,
  computePayrollRun,
  hashObject,
  resolveRulePack,
  type ComputeInput,
  type EmployeeSnapshot,
  type LwfPayload,
  type PayrollPolicy,
  type PeriodContext,
  type PfPayload,
  type RulePack,
  type RunResult,
} from '@hrms/payroll-engine';
import { assembleSnapshots, isSettlementRunKind, type SettlementInput } from './assembler.js';
import { loadEffectivePacks } from './packs.js';
import {
  insertFrozenSnapshotRow,
  persistEmployeeResult,
  recordStep,
} from './persist.js';
import {
  decodeTypedSnapshot,
  encodeTypedSnapshot,
  SNAPSHOT_ENCODING_VERSION,
} from './snapshot-codec.js';

export type JobRunKind =
  | 'REGULAR'
  | 'OFF_CYCLE'
  | 'ARREARS'
  | 'SUPPLEMENTARY'
  | 'SETTLEMENT'
  | 'FINAL_SETTLEMENT'
  | 'FULL_AND_FINAL'
  | 'FNF'
  | 'BONUS';

export const RUN_LEGACY_SNAPSHOT_RESTART_REQUIRED = 'RUN_LEGACY_SNAPSHOT_RESTART_REQUIRED';

/** Existing runs with legacy jsonb-only snapshots must be restarted, never mixed. */
export class LegacySnapshotRestartRequiredError extends Error {
  readonly code = RUN_LEGACY_SNAPSHOT_RESTART_REQUIRED;
  constructor(runId: string, detail: string) {
    super(`${RUN_LEGACY_SNAPSHOT_RESTART_REQUIRED}: payroll run ${runId} ${detail}`);
    this.name = 'LegacySnapshotRestartRequiredError';
  }
}

/** Finalize refused because stored statements do not cover the frozen employee set. */
export class RunIncompleteError extends Error {
  readonly missingEmployeeIds: string[];
  readonly extraEmployeeIds: string[];
  constructor(runId: string, missing: string[], extra: string[]) {
    super(
      `payroll run ${runId} is incomplete: ${missing.length} frozen employee(s) have no statement` +
        (extra.length > 0 ? ` and ${extra.length} statement(s) belong to non-frozen employees` : ''),
    );
    this.name = 'RunIncompleteError';
    this.missingEmployeeIds = missing;
    this.extraEmployeeIds = extra;
  }
}

/** A worker's lease/fence no longer owns the job row (F-06). */
export class JobLeaseLostError extends Error {
  readonly jobId: string;
  readonly workerId: string;
  constructor(jobId: string, workerId: string) {
    super(`job ${jobId} lease lost for worker ${workerId}`);
    this.name = 'JobLeaseLostError';
  }
}

/** Stored canonical snapshot does not match the hash recorded at freeze time. */
export class SnapshotHashMismatchError extends Error {
  constructor(employeeId: string) {
    super(`frozen snapshot hash mismatch for employee ${employeeId}`);
    this.name = 'SnapshotHashMismatchError';
  }
}

/** The Indian financial year ('YYYY-YY', April-March) that a date belongs to. */
export function financialYearOfPeriodStart(periodStart: string): string {
  const match = /^(\d{4})-(\d{2})-\d{2}$/.exec(periodStart);
  if (!match) throw new Error(`not an ISO date: ${periodStart}`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (month < 1 || month > 12) throw new Error(`not an ISO date: ${periodStart}`);
  const start = month >= 4 ? year : year - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}

/** Explicit financialYear wins; otherwise derive it from the period start. */
export function resolveFinancialYear(periodStart: string, explicit?: string | null): string {
  return typeof explicit === 'string' && explicit.length > 0
    ? explicit
    : financialYearOfPeriodStart(periodStart);
}

/**
 * The true run input hash (F-04): distinct from `runHash` (which hashes
 * sorted output hashes). Order-independent because the per-employee input
 * hashes are sorted before hashing. v2 envelope keeps it distinguishable from
 * any legacy hash shape.
 */
export function computeRunInputHash(
  perEmployeeInputHashesSorted: readonly string[],
  frozenPeriod: unknown,
  frozenPolicy: unknown,
  engineVersion: string,
): string {
  return hashObject({
    v: 2,
    inputHashes: [...perEmployeeInputHashesSorted].sort(),
    period: frozenPeriod,
    policy: frozenPolicy,
    engineVersion,
  });
}

/** Serialise everyone computing one run (ADR-006 / F-03). */
export async function lockPayrollRun(client: pg.PoolClient, runId: string): Promise<void> {
  await client.query(`SELECT pg_advisory_xact_lock(hashtext('payroll_run'), hashtext($1::text))`, [
    runId,
  ]);
}

/**
 * F-06 fence guard. MUST be called inside the chunk/finalize/setup transaction
 * AFTER the advisory lock and BEFORE any write. `FOR SHARE` on the job row
 * prevents a concurrent `claim_next_job_v2` / `requeue` / `deferJob` UPDATE
 * from committing a lease takeover while this transaction is still writing.
 */
export async function assertRunJobFence(
  client: pg.PoolClient,
  args: {
    jobId: bigint | string | number;
    tenantId: string;
    workerId: string;
    fenceToken: bigint | string | number;
  },
): Promise<void> {
  const { rows } = await client.query(
    `SELECT 1
       FROM jobs
      WHERE id = $1
        AND tenant_id = $2
        AND status = 'LEASED'
        AND worker_id = $3
        AND fence_token = $4
        AND lease_until > clock_timestamp()
      FOR SHARE`,
    [String(args.jobId), args.tenantId, args.workerId, String(args.fenceToken)],
  );
  if (rows.length === 0) {
    throw new JobLeaseLostError(String(args.jobId), args.workerId);
  }
}

export type FrozenSnapshotTxSource = string | pg.Pool;

/**
 * Run `fn` inside ONE REPEATABLE READ transaction with the tenant context
 * set, using a connection from `source` (a connection string creates a
 * short-lived client; a pg.Pool acquires/releases one).
 *
 * Postgres requires `SET TRANSACTION ISOLATION LEVEL REPEATABLE READ` to be
 * the FIRST statement after BEGIN — before `set_config` — so it is sent as its
 * own query here rather than relying on a wrapper that runs set_config first.
 * This guarantees a single MVCC snapshot for Phase 1 (all live-table reads of
 * every employee snapshot + rule packs see the same instant).
 */
export async function withFrozenSnapshotTransaction<T>(
  source: FrozenSnapshotTxSource,
  tenantId: string,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(tenantId)) {
    throw new Error('withFrozenSnapshotTransaction: tenantId must be a uuid');
  }
  let client: pg.PoolClient;
  let release: () => void;
  if (typeof source === 'string') {
    const direct = new pg.Client({ connectionString: source });
    await direct.connect();
    client = direct as unknown as pg.PoolClient;
    release = () => {
      direct.end().catch(() => undefined);
    };
  } else {
    const pooled = await source.connect();
    client = pooled;
    release = () => pooled.release();
  }
  try {
    await client.query('BEGIN');
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
    await client.query(`SELECT set_config('app.employee_id', '', true)`);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    release();
  }
}

interface RunRow {
  id: string;
  period_id: string;
  entity_id: string;
  status: string;
  run_kind: string;
  engine_version: string;
  created_by: string | null;
  request_hash: string | null;
  snapshot_hash: string | null;
  result_hash: string | null;
  input_hash: string | null;
  hash_version: string | number;
  pf_admin_top_up_paisa: string;
  lwf_employer_min_top_up_paisa: string;
  total_employee_count: number;
  computed_employee_count: number;
  frozen_policy_text: string | null;
  frozen_period_text: string | null;
  frozen_packs_text: string | null;
  frozen_employee_ids: string[] | null;
  frozen_engine_version: string | null;
  frozen_settlement_inputs: unknown;
}

const RUN_ROW_COLUMNS = `id, period_id, entity_id, status, run_kind, engine_version, created_by,
  request_hash, snapshot_hash, result_hash, input_hash, hash_version,
  pf_admin_top_up_paisa::text AS pf_admin_top_up_paisa,
  lwf_employer_min_top_up_paisa::text AS lwf_employer_min_top_up_paisa,
  total_employee_count, computed_employee_count,
  frozen_policy_text, frozen_period_text, frozen_packs_text, frozen_employee_ids,
  frozen_engine_version, frozen_settlement_inputs`;

interface FrozenContext {
  period: PeriodContext;
  policy: PayrollPolicy;
  rulePacks: RulePack[];
  employeeIds: string[];
  engineVersion: string;
  runKind: JobRunKind;
  settlementInputs: SettlementInput[];
  hashVersion: 1 | 2;
}

function asObject(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`frozen ${label} is not an object`);
  }
  return value as Record<string, unknown>;
}

function decodeFrozenContext(run: RunRow): FrozenContext {
  if (
    run.frozen_policy_text === null ||
    run.frozen_period_text === null ||
    run.frozen_packs_text === null ||
    run.frozen_employee_ids === null
  ) {
    throw new Error(`payroll run ${run.id} has no frozen run context`);
  }
  const policy = decodeTypedSnapshot<unknown>(run.frozen_policy_text);
  const periodRaw = decodeTypedSnapshot<unknown>(run.frozen_period_text);
  const packs = decodeTypedSnapshot<unknown>(run.frozen_packs_text);
  asObject(policy, 'policy');
  const periodObj = asObject(periodRaw, 'period');
  if (
    typeof periodObj['periodStart'] !== 'string' ||
    typeof periodObj['periodEnd'] !== 'string' ||
    typeof periodObj['financialYear'] !== 'string'
  ) {
    throw new Error(`frozen period of run ${run.id} is malformed`);
  }
  if (!Array.isArray(packs)) {
    throw new Error(`frozen rule packs of run ${run.id} are not an array`);
  }
  const employeeIds = run.frozen_employee_ids.map(String);
  const settlementInputs = Array.isArray(run.frozen_settlement_inputs)
    ? (run.frozen_settlement_inputs as SettlementInput[])
    : [];
  return {
    period: {
      periodStart: periodObj['periodStart'],
      periodEnd: periodObj['periodEnd'],
      financialYear: periodObj['financialYear'],
    },
    policy: policy as PayrollPolicy,
    rulePacks: packs as RulePack[],
    employeeIds,
    engineVersion: run.frozen_engine_version ?? run.engine_version,
    runKind: (run.run_kind ?? 'REGULAR') as JobRunKind,
    settlementInputs,
    hashVersion: Number(run.hash_version) === 2 ? 2 : 1,
  };
}

async function readRunRow(client: pg.PoolClient, tenantId: string, runId: string): Promise<RunRow> {
  const { rows } = await client.query<RunRow>(
    `SELECT ${RUN_ROW_COLUMNS} FROM payroll_runs WHERE tenant_id = $1 AND id = $2`,
    [tenantId, runId],
  );
  if (rows.length === 0) throw new Error(`payroll run ${runId} not found`);
  return rows[0]!;
}

const TERMINAL_STATUSES = new Set([
  'COMPUTED',
  'PENDING_APPROVAL',
  'APPROVED',
  'LOCKED',
  'PUBLISHED',
  'VOIDED',
  'SUPERSEDED',
]);

export interface FreezeRunInputsArgs {
  tenantId: string;
  runId: string;
  employeeIds: readonly string[];
  period: { periodStart: string; periodEnd: string; financialYear?: string | null };
  policy: PayrollPolicy;
  runKind?: JobRunKind;
  settlementInputs?: readonly SettlementInput[];
  engineVersion?: string;
  /** 1 = legacy hash encoding (default here); 2 = F-09 collision-free encoding. */
  hashVersion?: 1 | 2;
  /** Harness-only inline snapshots (no live-table assembly). */
  providedSnapshots?: readonly EmployeeSnapshot[];
}

export interface FreezeRunInputsResult extends FrozenContext {
  alreadyFrozen: boolean;
}

interface SnapshotRow {
  employee_id: string;
  hash: string;
  canonical_snapshot: string | null;
  snapshot_encoding_version: string | number;
}

async function loadFrozenSnapshots(
  client: pg.PoolClient,
  tenantId: string,
  runId: string,
  employeeIds: readonly string[],
): Promise<Map<string, EmployeeSnapshot>> {
  const out = new Map<string, EmployeeSnapshot>();
  if (employeeIds.length === 0) return out;
  const { rows } = await client.query<SnapshotRow>(
    `SELECT employee_id, hash, canonical_snapshot, snapshot_encoding_version
       FROM payroll_inputs_snapshot
      WHERE tenant_id = $1 AND run_id = $2 AND input_rev = 1
        AND employee_id = ANY($3::uuid[])`,
    [tenantId, runId, [...employeeIds]],
  );
  const byId = new Map(rows.map((row) => [row.employee_id, row]));
  for (const employeeId of employeeIds) {
    const row = byId.get(employeeId);
    if (!row) throw new Error(`frozen snapshot for employee ${employeeId} is missing from run ${runId}`);
    if (
      row.canonical_snapshot === null ||
      Number(row.snapshot_encoding_version) !== SNAPSHOT_ENCODING_VERSION
    ) {
      throw new LegacySnapshotRestartRequiredError(
        runId,
        `has a legacy snapshot for employee ${employeeId} (no canonical_snapshot)`,
      );
    }
    const decoded = decodeTypedSnapshot<EmployeeSnapshot>(row.canonical_snapshot);
    if (hashObject(decoded) !== row.hash) {
      throw new SnapshotHashMismatchError(employeeId);
    }
    out.set(employeeId, decoded);
  }
  return out;
}

/**
 * Phase 1 — freeze all run inputs once (F-03/F-05).
 *
 * Must be called inside a single REPEATABLE READ transaction (see
 * withFrozenSnapshotTransaction). Idempotent on resume: if the run already has
 * a frozen context this returns it and never re-reads live data.
 */
export async function freezeRunInputs(
  client: pg.PoolClient,
  args: FreezeRunInputsArgs,
): Promise<FreezeRunInputsResult> {
  const { tenantId, runId } = args;
  await lockPayrollRun(client, runId);
  const runResult = await client.query<RunRow>(
    `SELECT ${RUN_ROW_COLUMNS} FROM payroll_runs WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
    [tenantId, runId],
  );
  const run = runResult.rows[0];
  if (!run) throw new Error(`payroll run ${runId} not found`);
  if (
    run.frozen_policy_text !== null &&
    run.frozen_period_text !== null &&
    run.frozen_packs_text !== null &&
    run.frozen_employee_ids !== null
  ) {
    return { ...decodeFrozenContext(run), alreadyFrozen: true };
  }
  if (TERMINAL_STATUSES.has(run.status)) {
    throw new Error(`payroll run ${runId} is ${run.status} and has no frozen context`);
  }
  if (run.status !== 'DRAFT' && run.status !== 'COMPUTING') {
    throw new Error(`payroll run ${runId} cannot be frozen in status ${run.status}`);
  }

  const existingSnapshots = await client.query<{ total: number; legacy: number }>(
    `SELECT count(*)::int AS total,
            count(*) FILTER (WHERE canonical_snapshot IS NULL)::int AS legacy
       FROM payroll_inputs_snapshot
      WHERE tenant_id = $1 AND run_id = $2`,
    [tenantId, runId],
  );
  const snapshotCounts = existingSnapshots.rows[0];
  if (snapshotCounts && snapshotCounts.total > 0) {
    throw new LegacySnapshotRestartRequiredError(
      runId,
      snapshotCounts.legacy > 0
        ? 'already has legacy jsonb-only snapshots without frozen run context'
        : 'has snapshot rows without frozen run context; refusing to mix formats',
    );
  }
  const existingStatements = await client.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM payroll_statements WHERE tenant_id = $1 AND run_id = $2`,
    [tenantId, runId],
  );
  if ((existingStatements.rows[0]?.n ?? 0) > 0) {
    throw new LegacySnapshotRestartRequiredError(
      runId,
      'already has statements without frozen run context',
    );
  }

  const requestedIds = [...new Set(args.employeeIds.map(String))];
  if (requestedIds.length === 0) throw new Error('freezeRunInputs: no employees to freeze');
  const periodStart = args.period.periodStart;
  const periodEnd = args.period.periodEnd;
  const period: PeriodContext = {
    periodStart,
    periodEnd,
    financialYear: resolveFinancialYear(periodStart, args.period.financialYear),
  };
  const runKind: JobRunKind = (args.runKind ?? (run.run_kind as JobRunKind) ?? 'REGULAR') as JobRunKind;
  const settlementInputs = [...(args.settlementInputs ?? [])];
  const engineVersion = args.engineVersion ?? ENGINE_VERSION;
  // Pinned explicitly into the frozen context so every chunk computes with the
  // SAME hash encoding that is recorded in payroll_runs.hash_version, even if
  // the engine default changes. New runs default to hashVersion 2 (F-09);
  // legacy callers may pin hashVersion: 1 explicitly.
  const hashVersion: 1 | 2 = args.hashVersion === 1 ? 1 : 2;

  // ONE pack load and ONE live-table assembly for the whole run, inside the
  // caller's REPEATABLE READ transaction (same MVCC snapshot).
  const rulePacks = await loadEffectivePacks(client);
  let snapshots: EmployeeSnapshot[];
  if (args.providedSnapshots && args.providedSnapshots.length > 0) {
    const byId = new Map(args.providedSnapshots.map((snapshot) => [snapshot.employeeId, snapshot]));
    const missing = requestedIds.filter((id) => !byId.has(id));
    if (missing.length > 0) {
      throw new Error(`freezeRunInputs: inline snapshots missing employee(s) ${missing.join(', ')}`);
    }
    snapshots = requestedIds.map((id) => byId.get(id)!);
  } else {
    snapshots = await assembleSnapshots(
      client,
      requestedIds,
      { periodStart, periodEnd },
      {
        runKind,
        settlement: isSettlementRunKind(runKind),
        settlementInputs,
      },
    );
  }
  // Canonical order for deterministic storage/audit; hashes are order-independent.
  snapshots.sort((a, b) => (a.employeeId < b.employeeId ? -1 : a.employeeId > b.employeeId ? 1 : 0));
  if (snapshots.length !== requestedIds.length) {
    throw new Error(
      `freezeRunInputs: assembled ${snapshots.length} snapshot(s) for ${requestedIds.length} employee(s)`,
    );
  }
  const frozenEmployeeIds = snapshots.map((snapshot) => snapshot.employeeId);

  for (const snapshot of snapshots) {
    const canonicalSnapshot = encodeTypedSnapshot(snapshot);
    await insertFrozenSnapshotRow({
      client,
      tenantId,
      runId,
      employeeId: snapshot.employeeId,
      snapshot,
      hash: hashObject(snapshot),
      canonicalSnapshot,
      encodingVersion: SNAPSHOT_ENCODING_VERSION,
    });
  }

  // Verify freeze-once: every requested employee has its canonical row.
  const verify = await client.query<{ total: number; v2: number }>(
    `SELECT count(*)::int AS total,
            count(*) FILTER (
              WHERE canonical_snapshot IS NOT NULL AND snapshot_encoding_version = $4
            )::int AS v2
       FROM payroll_inputs_snapshot
      WHERE tenant_id = $1 AND run_id = $2 AND input_rev = 1
        AND employee_id = ANY($3::uuid[])`,
    [tenantId, runId, frozenEmployeeIds, SNAPSHOT_ENCODING_VERSION],
  );
  if (
    (verify.rows[0]?.total ?? 0) !== frozenEmployeeIds.length ||
    (verify.rows[0]?.v2 ?? 0) !== frozenEmployeeIds.length
  ) {
    throw new Error(`freezeRunInputs: frozen snapshot rows for run ${runId} are incomplete`);
  }

  const updated = await client.query(
    `UPDATE payroll_runs
        SET status = CASE WHEN status = 'DRAFT' THEN 'COMPUTING' ELSE status END,
            engine_version = $3,
            hash_version = $4,
            frozen_policy_text = $5,
            frozen_period_text = $6,
            frozen_packs_text = $7,
            frozen_employee_ids = $8::uuid[],
            frozen_engine_version = $3,
            frozen_settlement_inputs = $9::jsonb,
            total_employee_count = $10,
            computed_employee_count = 0
      WHERE tenant_id = $1 AND id = $2 AND status IN ('DRAFT', 'COMPUTING')`,
    [
      tenantId,
      runId,
      engineVersion,
      hashVersion,
      encodeTypedSnapshot(args.policy),
      encodeTypedSnapshot(period),
      encodeTypedSnapshot(rulePacks),
      frozenEmployeeIds,
      JSON.stringify(settlementInputs),
      frozenEmployeeIds.length,
    ],
  );
  if (updated.rowCount !== 1) {
    throw new Error(`freezeRunInputs: payroll run ${runId} could not be frozen (state changed)`);
  }

  return {
    period,
    policy: args.policy,
    rulePacks,
    employeeIds: frozenEmployeeIds,
    engineVersion,
    runKind,
    settlementInputs,
    hashVersion,
    alreadyFrozen: false,
  };
}

export interface ComputeChunkArgs {
  tenantId: string;
  runId: string;
  /** Subset of the frozen employee id list; omitted = every not-yet-done frozen employee. */
  employeeIds?: readonly string[];
}

export interface ComputeChunkResult {
  computedEmployeeIds: string[];
  skippedEmployeeIds: string[];
  /** Frozen employees that STILL have no statement after this chunk. */
  remainingEmployeeIds: string[];
  totalEmployees: number;
}

/**
 * Phase 2 — compute and persist ONE bounded chunk from stored frozen inputs.
 * Never calls assembleSnapshots/loadEffectivePacks. Idempotent on resume:
 * employees that already have a statement are skipped.
 */
export async function computeAndPersistFrozenChunk(
  client: pg.PoolClient,
  args: ComputeChunkArgs,
): Promise<ComputeChunkResult> {
  const { tenantId, runId } = args;
  await lockPayrollRun(client, runId);
  const run = await readRunRow(client, tenantId, runId);

  if (TERMINAL_STATUSES.has(run.status)) {
    const requested = args.employeeIds ? [...args.employeeIds] : [];
    return {
      computedEmployeeIds: [],
      skippedEmployeeIds: requested,
      remainingEmployeeIds: [],
      totalEmployees: run.frozen_employee_ids?.length ?? 0,
    };
  }
  const frozen = decodeFrozenContext(run);
  const requested = args.employeeIds ? [...args.employeeIds] : [...frozen.employeeIds];
  const frozenSet = new Set(frozen.employeeIds);
  const unknown = requested.filter((id) => !frozenSet.has(id));
  if (unknown.length > 0) {
    throw new Error(
      `computeAndPersistFrozenChunk: employee(s) ${unknown.join(', ')} are not in the frozen run`,
    );
  }
  const uniqueRequested = [...new Set(requested)];

  const doneRows = await client.query<{ employee_id: string }>(
    `SELECT employee_id FROM payroll_statements WHERE tenant_id = $1 AND run_id = $2`,
    [tenantId, runId],
  );
  const doneSet = new Set(doneRows.rows.map((row) => row.employee_id));
  const toCompute = uniqueRequested.filter((id) => !doneSet.has(id));
  const skipped = uniqueRequested.filter((id) => doneSet.has(id));

  if (toCompute.length > 0) {
    const snapshots = await loadFrozenSnapshots(client, tenantId, runId, toCompute);
    const inputs: ComputeInput[] = toCompute.map((employeeId) => ({
      snapshot: snapshots.get(employeeId)!,
      period: frozen.period,
      policy: frozen.policy,
      rulePacks: frozen.rulePacks,
      engineVersion: frozen.engineVersion,
      hashVersion: frozen.hashVersion,
      runKind: frozen.runKind,
    }));
    // Compute ONLY this chunk. Establishment-level top-ups are intentionally
    // NOT persisted from the chunk result (they are establishment-wide and
    // would be double-counted across chunks); finalizeFrozenRun derives them
    // exactly once from the stored per-employee results + frozen packs.
    const chunkResult: RunResult = computePayrollRun(inputs, frozen.rulePacks);
    const resultById = new Map(chunkResult.results.map((r) => [r.employeeId, r]));
    for (const input of inputs) {
      const employeeResult = resultById.get(input.snapshot.employeeId);
      if (!employeeResult) {
        throw new Error(
          `computeAndPersistFrozenChunk: engine produced no result for employee ${input.snapshot.employeeId}`,
        );
      }
      await persistEmployeeResult({
        client,
        tenantId,
        runId,
        periodId: run.period_id,
        periodStart: frozen.period.periodStart,
        input,
        employeeResult,
        hashVersion: frozen.hashVersion,
        writeSnapshot: false,
      });
    }
    const computedSet = new Set(toCompute);
    for (const id of computedSet) doneSet.add(id);
    const countRow = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM payroll_statements WHERE tenant_id = $1 AND run_id = $2`,
      [tenantId, runId],
    );
    await client.query(
      `UPDATE payroll_runs
          SET computed_employee_count = $3, total_employee_count = $4
        WHERE tenant_id = $1 AND id = $2`,
      [tenantId, runId, countRow.rows[0]?.n ?? doneSet.size, frozen.employeeIds.length],
    );
  }

  const remainingEmployeeIds = frozen.employeeIds.filter((id) => !doneSet.has(id));
  return {
    computedEmployeeIds: toCompute,
    skippedEmployeeIds: skipped,
    remainingEmployeeIds,
    totalEmployees: frozen.employeeIds.length,
  };
}

export interface FinalizeRunArgs {
  tenantId: string;
  runId: string;
  /** Audit actor; null/omitted falls back to the run's created_by (worker runs). */
  actorId?: string | null;
  /** Sync path stores its idempotency request hash on the same CAS update. */
  requestHash?: string | null;
  hashVersion?: 1 | 2;
}

export interface FinalizedRun {
  runId: string;
  status: string;
  engineVersion: string;
  runHash: string;
  resultHash: string;
  inputHash: string;
  hashVersion: number;
  totalGrossPaise: string;
  totalDeductionsPaise: string;
  totalNetPaise: string;
  totalEmployerPaise: string;
  pfAdminTopUpPaise: string;
  lwfEmployerMinTopUpPaise: string;
  employeeCount: number;
  blockers: { employeeCode: string; code: string; message: string; scope?: string }[];
  warnings: { employeeCode: string; code: string; message: string; scope?: string }[];
  alreadyFinalized: boolean;
}

interface StatementRow {
  employee_id: string;
  gross_paisa: string;
  deductions_paisa: string;
  net_paisa: string;
  employer_cost_paisa: string;
  output_hash: string;
  input_hash: string | null;
  result: unknown;
}

function parsePaise(value: unknown, label: string): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new Error(`${label} is not an integer paise value`);
    return BigInt(value);
  }
  if (typeof value === 'string' && /^-?\d+$/.test(value)) return BigInt(value);
  throw new Error(`${label} is not an integer paise value`);
}

function storedResultLines(result: unknown): { code: string; amountPaise: bigint }[] {
  const record = asObject(result, 'statement result');
  const rawLines = record['lines'];
  if (!Array.isArray(rawLines)) return [];
  const out: { code: string; amountPaise: bigint }[] = [];
  for (const raw of rawLines) {
    if (raw === null || typeof raw !== 'object') continue;
    const line = raw as Record<string, unknown>;
    if (typeof line['code'] !== 'string') continue;
    out.push({
      code: line['code'],
      amountPaise: parsePaise(line['amountPaise'] ?? 0, `line ${line['code']} amountPaise`),
    });
  }
  return out;
}

function collectStoredExceptions(
  result: unknown,
  blockers: FinalizedRun['blockers'],
  warnings: FinalizedRun['warnings'],
): void {
  const record = asObject(result, 'statement result');
  const employeeCode = typeof record['employeeCode'] === 'string' ? record['employeeCode'] : '';
  const exceptions = Array.isArray(record['exceptions']) ? record['exceptions'] : [];
  for (const raw of exceptions) {
    if (raw === null || typeof raw !== 'object') continue;
    const ex = raw as Record<string, unknown>;
    const item = {
      employeeCode,
      code: String(ex['code'] ?? ''),
      message: String(ex['message'] ?? ''),
    };
    if (ex['severity'] === 'BLOCKER') blockers.push(item);
    else warnings.push(item);
  }
}

/**
 * Phase 3 — finalize from stored statements without recomputing any money.
 */
export async function finalizeFrozenRun(
  client: pg.PoolClient,
  args: FinalizeRunArgs,
): Promise<FinalizedRun> {
  const { tenantId, runId } = args;
  await lockPayrollRun(client, runId);
  const runResult = await client.query<RunRow>(
    `SELECT ${RUN_ROW_COLUMNS} FROM payroll_runs WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
    [tenantId, runId],
  );
  const run = runResult.rows[0];
  if (!run) throw new Error(`payroll run ${runId} not found`);

  // Idempotent: already finalized runs are never overwritten and never get a
  // second audit row.
  if (TERMINAL_STATUSES.has(run.status) && run.result_hash !== null) {
    return readFinalizedSummary(client, tenantId, run, true);
  }
  if (run.status !== 'COMPUTING' && run.status !== 'DRAFT') {
    throw new Error(`payroll run ${runId} cannot be finalized in status ${run.status}`);
  }

  if (
    run.frozen_policy_text === null ||
    run.frozen_period_text === null ||
    run.frozen_packs_text === null ||
    run.frozen_employee_ids === null
  ) {
    const snapshots = await client.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM payroll_inputs_snapshot WHERE tenant_id = $1 AND run_id = $2`,
      [tenantId, runId],
    );
    if ((snapshots.rows[0]?.total ?? 0) > 0) {
      throw new LegacySnapshotRestartRequiredError(
        runId,
        'has statements/snapshots without a frozen v2 context',
      );
    }
    throw new Error(`payroll run ${runId} has no frozen inputs; run freezeRunInputs first`);
  }
  const frozen = decodeFrozenContext(run);

  const statementResult = await client.query<StatementRow>(
    `SELECT employee_id, gross_paisa::text AS gross_paisa, deductions_paisa::text AS deductions_paisa,
            net_paisa::text AS net_paisa, employer_cost_paisa::text AS employer_cost_paisa,
            output_hash, input_hash, result
       FROM payroll_statements
      WHERE tenant_id = $1 AND run_id = $2
      ORDER BY employee_id`,
    [tenantId, runId],
  );
  const statements = statementResult.rows;
  const byEmployee = new Map(statements.map((row) => [row.employee_id, row]));
  const frozenIdSet = new Set(frozen.employeeIds);
  const missing = frozen.employeeIds.filter((id) => !byEmployee.has(id));
  const extra = statements.map((row) => row.employee_id).filter((id) => !frozenIdSet.has(id));
  if (missing.length > 0 || extra.length > 0) {
    throw new RunIncompleteError(runId, missing, extra);
  }
  if (statements.length !== frozen.employeeIds.length) {
    throw new RunIncompleteError(
      runId,
      frozen.employeeIds.filter((id) => !byEmployee.has(id)),
      statements.map((row) => row.employee_id).filter((id) => !frozenIdSet.has(id)),
    );
  }

  // Verify the frozen snapshots decode and match their recorded content hashes
  // (tamper/corruption guard) and read each employee's state for LWF minima.
  const snapshots = await loadFrozenSnapshots(client, tenantId, runId, frozen.employeeIds);

  const sortedOutputHashes: string[] = [];
  const sortedInputHashes: string[] = [];
  let totalGross = 0n;
  let totalDeductions = 0n;
  let totalNet = 0n;
  let totalEmployeeEmployer = 0n;
  let pfAdminRaw = 0n;
  let hasContributingPfMember = false;
  const lwfCollectedByState = new Map<string, bigint>();
  const blockers: FinalizedRun['blockers'] = [];
  const warnings: FinalizedRun['warnings'] = [];

  for (const employeeId of frozen.employeeIds) {
    const row = byEmployee.get(employeeId)!;
    if (row.output_hash.length === 0) {
      throw new Error(`stored statement for employee ${employeeId} has no output_hash`);
    }
    if (row.input_hash === null || row.input_hash.length === 0) {
      throw new Error(`stored statement for employee ${employeeId} has no input_hash`);
    }
    if (row.result === null) {
      throw new Error(`stored statement for employee ${employeeId} has no result payload`);
    }
    sortedOutputHashes.push(row.output_hash);
    sortedInputHashes.push(row.input_hash);
    totalGross += BigInt(row.gross_paisa);
    totalDeductions += BigInt(row.deductions_paisa);
    totalNet += BigInt(row.net_paisa);
    totalEmployeeEmployer += BigInt(row.employer_cost_paisa);

    collectStoredExceptions(row.result, blockers, warnings);
    const snapshot = snapshots.get(employeeId)!;
    let employeeLwfEmployer = 0n;
    for (const line of storedResultLines(row.result)) {
      if (line.code === 'PF_ADMIN') pfAdminRaw += line.amountPaise;
      if (line.code === 'PF_EMPLOYEE') hasContributingPfMember = true;
      if (line.code === 'LWF_EMPLOYER') employeeLwfEmployer += line.amountPaise;
    }
    lwfCollectedByState.set(
      snapshot.state,
      (lwfCollectedByState.get(snapshot.state) ?? 0n) + employeeLwfEmployer,
    );
  }

  sortedOutputHashes.sort();
  sortedInputHashes.sort();
  // Same definition as computePayrollRun's runHash (compute.ts): hash of the
  // sorted stored per-employee output hashes. Never recomputed from live data.
  const runHash = hashObject(sortedOutputHashes);
  const inputHash = computeRunInputHash(
    sortedInputHashes,
    frozen.period,
    frozen.policy,
    frozen.engineVersion,
  );

  // Establishment-level minimums, derived from the stored per-employee
  // results + frozen packs exactly as computePayrollRun.assembleRun does.
  const pfPack = resolveRulePack<PfPayload>(frozen.rulePacks, 'PF', frozen.period.periodEnd);
  const pfMinimum = parsePaise(
    hasContributingPfMember
      ? pfPack.payload.adminMinWithMembersPaise
      : pfPack.payload.adminMinWithoutMembersPaise,
    'PF admin minimum',
  );
  const pfAdminTopUpPaise = pfAdminRaw < pfMinimum ? pfMinimum - pfAdminRaw : 0n;

  const lwfMonth = Number(frozen.period.periodEnd.slice(5, 7));
  const lwfStates = [...lwfCollectedByState.keys()].sort();
  let lwfEmployerMinTopUpPaise = 0n;
  for (const state of lwfStates) {
    const pack = resolveRulePack<LwfPayload>(frozen.rulePacks, 'LWF', frozen.period.periodEnd, state);
    const establishmentMinimumRaw = pack.payload.employerMinPerEstablishmentPaise;
    if (establishmentMinimumRaw === null) continue;
    const establishmentMinimum = parsePaise(establishmentMinimumRaw, 'LWF establishment minimum');
    if (!pack.payload.chargeMonths.includes(lwfMonth)) continue;
    const collected = lwfCollectedByState.get(state) ?? 0n;
    const shortfall = collected < establishmentMinimum ? establishmentMinimum - collected : 0n;
    lwfEmployerMinTopUpPaise += shortfall;
    if (shortfall > 0n) {
      warnings.push({
        employeeCode: '',
        scope: state,
        code: 'LWF_ESTABLISHMENT_MINIMUM',
        message:
          `Employer LWF collected ${collected.toString()} paise in ${state}, below the ` +
          `establishment minimum of ${establishmentMinimum.toString()} paise \u2014 top up ` +
          `${shortfall.toString()} paise before remitting (pack ${pack.version}).`,
      });
    }
  }
  const totalEmployer = totalEmployeeEmployer + pfAdminTopUpPaise + lwfEmployerMinTopUpPaise;

  const manifest = {
    period: frozen.period,
    entityId: run.entity_id,
    policy: frozen.policy,
    rulePacks: frozen.rulePacks.map((p) => ({
      code: p.code,
      version: p.version,
      state: p.state,
      localBody: p.localBody,
    })),
    engineVersion: frozen.engineVersion,
    runKind: run.run_kind ?? frozen.runKind,
    settlementInputs: frozen.settlementInputs,
    inputHash,
    resultHash: runHash,
    hashVersion: args.hashVersion ?? frozen.hashVersion,
  };

  // CAS: never overwrite a run someone else already moved out of COMPUTING/DRAFT.
  // `snapshot_hash` is kept as the legacy alias of `result_hash` so existing
  // readers keep working; `input_hash` now stores the true frozen-input hash.
  const updated = await client.query<{ id: string }>(
    `UPDATE payroll_runs
        SET status = 'COMPUTED',
            snapshot_hash = $2,
            result_hash = $2,
            input_hash = $3,
            manifest = $4::jsonb,
            engine_version = $5,
            hash_version = $6,
            computed_employee_count = $7,
            total_employee_count = $7,
            failed_at = NULL,
            failure_reason = NULL,
            pf_admin_top_up_paisa = $8,
            lwf_employer_min_top_up_paisa = $9,
            request_hash = COALESCE($10, request_hash)
      WHERE tenant_id = $1 AND id = $11 AND status IN ('COMPUTING', 'DRAFT')
      RETURNING id`,
    [
      tenantId,
      runHash,
      inputHash,
      JSON.stringify(manifest),
      frozen.engineVersion,
      args.hashVersion ?? frozen.hashVersion,
      statements.length,
      pfAdminTopUpPaise.toString(),
      lwfEmployerMinTopUpPaise.toString(),
      args.requestHash ?? null,
      runId,
    ],
  );
  if (updated.rows.length === 0) {
    const current = await readRunRow(client, tenantId, runId);
    if (TERMINAL_STATUSES.has(current.status) && current.result_hash !== null) {
      return readFinalizedSummary(client, tenantId, current, true);
    }
    throw new Error(`payroll run ${runId} could not be finalized (status ${current.status})`);
  }

  await recordStep({
    client,
    tenantId,
    runId,
    step: 'compute',
    status: 'DONE',
    counts: {
      employees: statements.length,
      grossPaise: totalGross.toString(),
      netPaise: totalNet.toString(),
      blockers: blockers.length,
      warnings: warnings.length,
    },
  });

  const actorId = args.actorId ?? run.created_by;
  if (actorId) {
    // Same transaction, NO swallowed catch: an audit failure aborts the
    // finalize update so a run can never be marked computed without its audit.
    await client.query(
      `INSERT INTO audit_log (tenant_id, actor_id, action, entity, entity_id, after)
       VALUES ($1, $2, 'payroll.run.computed', 'payroll_run', $3, $4::jsonb)`,
      [
        tenantId,
        actorId,
        runId,
        JSON.stringify({
          engineVersion: frozen.engineVersion,
          employees: statements.length,
          runHash,
          blockers: blockers.length,
        }),
      ],
    );
  }

  return {
    runId,
    status: 'COMPUTED',
    engineVersion: frozen.engineVersion,
    runHash,
    resultHash: runHash,
    inputHash,
    hashVersion: args.hashVersion ?? frozen.hashVersion,
    totalGrossPaise: totalGross.toString(),
    totalDeductionsPaise: totalDeductions.toString(),
    totalNetPaise: totalNet.toString(),
    totalEmployerPaise: totalEmployer.toString(),
    pfAdminTopUpPaise: pfAdminTopUpPaise.toString(),
    lwfEmployerMinTopUpPaise: lwfEmployerMinTopUpPaise.toString(),
    employeeCount: statements.length,
    blockers,
    warnings,
    alreadyFinalized: false,
  };
}

async function readFinalizedSummary(
  client: pg.PoolClient,
  tenantId: string,
  run: RunRow,
  alreadyFinalized: boolean,
): Promise<FinalizedRun> {
  const { rows } = await client.query<StatementRow>(
    `SELECT employee_id, gross_paisa::text AS gross_paisa, deductions_paisa::text AS deductions_paisa,
            net_paisa::text AS net_paisa, employer_cost_paisa::text AS employer_cost_paisa,
            output_hash, input_hash, result
       FROM payroll_statements
      WHERE tenant_id = $1 AND run_id = $2
      ORDER BY employee_id`,
    [tenantId, run.id],
  );
  let totalGross = 0n;
  let totalDeductions = 0n;
  let totalNet = 0n;
  let totalEmployeeEmployer = 0n;
  const blockers: FinalizedRun['blockers'] = [];
  const warnings: FinalizedRun['warnings'] = [];
  for (const row of rows) {
    totalGross += BigInt(row.gross_paisa);
    totalDeductions += BigInt(row.deductions_paisa);
    totalNet += BigInt(row.net_paisa);
    totalEmployeeEmployer += BigInt(row.employer_cost_paisa);
    if (row.result !== null) collectStoredExceptions(row.result, blockers, warnings);
  }
  const pfTopUp = BigInt(run.pf_admin_top_up_paisa ?? '0');
  const lwfTopUp = BigInt(run.lwf_employer_min_top_up_paisa ?? '0');
  const runHash = run.result_hash ?? run.snapshot_hash ?? '';
  return {
    runId: run.id,
    status: run.status,
    engineVersion: run.engine_version,
    runHash,
    resultHash: runHash,
    inputHash: run.input_hash ?? '',
    hashVersion: Number(run.hash_version ?? 1),
    totalGrossPaise: totalGross.toString(),
    totalDeductionsPaise: totalDeductions.toString(),
    totalNetPaise: totalNet.toString(),
    totalEmployerPaise: (totalEmployeeEmployer + pfTopUp + lwfTopUp).toString(),
    pfAdminTopUpPaise: pfTopUp.toString(),
    lwfEmployerMinTopUpPaise: lwfTopUp.toString(),
    employeeCount: rows.length,
    blockers,
    warnings,
    alreadyFinalized,
  };
}
