/**
 * F-03/F-04/F-05/F-24 integration tests on hrms_sub_b:
 *  1. sync vs async chunk-size invariance (1, 3, 5, 12) over 12 synthetic
 *     employees across a multi-month period, including TDS ledger rows;
 *     hash cross-foot invariants; chunked totals equal single computePayrollRun.
 *  2. mid-run concurrent salary edit + inserted employee cannot change frozen
 *     run results (single-frozen-snapshot guarantee).
 *  3. kill/fail a middle chunk and resume: exact counts, no duplicate
 *     obligations/ledger/audit rows, idempotent finalize.
 *  4. rule pack published mid-run between chunks does not change the frozen
 *     run, while a new run after publish sees the new pack.
 *  5. legacy jsonb-only snapshot runs fail closed with
 *     RUN_LEGACY_SNAPSHOT_RESTART_REQUIRED.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import {
  ENGINE_VERSION,
  VERIFIED_RULE_PACKS,
  computePayrollRun,
  hashObject,
  type PayrollPolicy,
} from '@hrms/payroll-engine';
import { assembleSnapshots, loadEffectivePacks } from '@hrms/payroll-runner';
import {
  computeAndPersistFrozenChunk,
  computeRunInputHash,
  finalizeFrozenRun,
  freezeRunInputs,
  LegacySnapshotRestartRequiredError,
  withFrozenSnapshotTransaction,
} from '../../../packages/payroll-runner/src/run-orchestration.js';
import { WorkerDatabase } from '../src/main.js';
import {
  ACTOR_ID,
  APP_URL,
  DEFAULT_POLICY,
  OWNER_URL,
  insertJob,
  insertRun,
  readRunMoney,
  runSyncFrozen,
  runWorkerUntilDone,
  seedTenant,
  voidRun,
} from './helpers.js';

const owner = new pg.Client({ connectionString: OWNER_URL });
const openedDbs: WorkerDatabase[] = [];
function makeDb(options: ConstructorParameters<typeof WorkerDatabase>[1]): WorkerDatabase {
  const db = new WorkerDatabase(APP_URL, options);
  openedDbs.push(db);
  return db;
}

const suffix = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;

async function metricsForRun(
  tenantId: string,
  runId: string,
  periodStart: string,
  periodEnd: string,
  policy: PayrollPolicy,
): Promise<Record<string, unknown>> {
  return withFrozenSnapshotTransaction(APP_URL, tenantId, async (client) => {
    const { rows } = await client.query<{
      snapshot_hash: string | null;
      result_hash: string | null;
      input_hash: string | null;
      hash_version: number;
      pf_admin_top_up_paisa: string;
      lwf_employer_min_top_up_paisa: string;
    }>(
      `SELECT snapshot_hash, result_hash, input_hash, hash_version::int AS hash_version,
              pf_admin_top_up_paisa::text AS pf_admin_top_up_paisa,
              lwf_employer_min_top_up_paisa::text AS lwf_employer_min_top_up_paisa
         FROM payroll_runs WHERE tenant_id = $1 AND id = $2`,
      [tenantId, runId],
    );
    const run = rows[0]!;
    const statements = await client.query<{ employee_id: string; output_hash: string; input_hash: string | null }>(
      `SELECT employee_id, output_hash, input_hash
         FROM payroll_statements WHERE tenant_id = $1 AND run_id = $2 ORDER BY employee_id`,
      [tenantId, runId],
    );
    const outputHashes = statements.rows.map((r) => r.output_hash).sort();
    const inputHashes = statements.rows.map((r) => r.input_hash ?? '').sort();
    return { run, outputHashes, inputHashes, periodStart, periodEnd, policy };
  });
}

beforeAll(async () => {
  await owner.connect();
}, 60_000);

afterAll(async () => {
  for (const db of openedDbs) await db.close().catch(() => undefined);
  await owner.end();
}, 60_000);

// ─────────────────────────────────────────────────────────────────────────────
// 1. Sync vs async invariance
// ─────────────────────────────────────────────────────────────────────────────
describe('F-03/F-04 sync vs async chunk-size invariance (12 employees, multi-month)', () => {
  let tenantId = '';
  let entityId = '';
  let periodId = '';
  let employeeIds: string[] = [];
  const periodStart = '2026-11-01';
  const periodEnd = '2026-12-31';
  const financialYear = '2026-27';
  const queue = `payroll.run.invariance.${suffix}`;
  let directResult: ReturnType<typeof computePayrollRun>;
  let syncMoney: Awaited<ReturnType<typeof readRunMoney>>;

  beforeAll(async () => {
    const employees = Array.from({ length: 12 }, (_, index) => {
      const n = index + 1;
      const high = n <= 2;
      return {
        code: `INV-${String(n).padStart(2, '0')}`,
        basicPaise: high ? '15000000' : String(1500000 + n * 100000),
        specialPaise: high ? '9000000' : String(900000 + n * 50000),
        tds: high,
      };
    });
    const seeded = await seedTenant(owner, {
      prefix: 'invariance',
      employees,
      periodStart,
      periodEnd,
      financialYear,
    });
    tenantId = seeded.tenantId;
    entityId = seeded.entityId;
    periodId = seeded.periodId;
    employeeIds = seeded.employeeIds;
    expect(employeeIds).toHaveLength(12);

    // Single-shot engine oracle BEFORE any run writes a TDS ledger row.
    directResult = await withFrozenSnapshotTransaction(APP_URL, tenantId, async (client) => {
      const snapshots = await assembleSnapshots(
        client,
        employeeIds,
        { periodStart, periodEnd },
        { runKind: 'REGULAR' },
      );
      const packs = await loadEffectivePacks(client);
      return computePayrollRun(
        snapshots.map((snapshot) => ({
          snapshot,
          period: { periodStart, periodEnd, financialYear },
          policy: DEFAULT_POLICY,
          rulePacks: packs,
          engineVersion: ENGINE_VERSION,
          hashVersion: 2,
          runKind: 'REGULAR',
        })),
        packs,
      );
    });
    expect(directResult.results).toHaveLength(12);

    const sync = await runSyncFrozen(owner, {
      tenantId,
      periodId,
      entityId,
      employeeIds,
      periodStart,
      periodEnd,
      financialYear,
      policy: DEFAULT_POLICY,
      chunkSize: null,
    });
    syncMoney = await readRunMoney(owner, tenantId, sync.runId);

    // Sync totals/topups equal the single computePayrollRun oracle.
    expect(syncMoney.run.result_hash).toBe(directResult.runHash);
    expect(syncMoney.run.snapshot_hash).toBe(directResult.runHash);
    expect(syncMoney.run.pf_admin_top_up_paisa).toBe(directResult.pfAdminTopUpPaise.toString());
    expect(syncMoney.run.lwf_employer_min_top_up_paisa).toBe(
      directResult.lwfEmployerMinTopUpPaise.toString(),
    );
    const sum = (field: 'gross_paisa' | 'deductions_paisa' | 'net_paisa' | 'employer_cost_paisa') =>
      syncMoney.statements.reduce((total, row) => total + BigInt(row[field]), 0n);
    expect(sum('gross_paisa')).toBe(directResult.totalGrossPaise);
    expect(sum('deductions_paisa')).toBe(directResult.totalDeductionsPaise);
    expect(sum('net_paisa')).toBe(directResult.totalNetPaise);
    expect(sum('employer_cost_paisa') + BigInt(syncMoney.run.pf_admin_top_up_paisa) + BigInt(syncMoney.run.lwf_employer_min_top_up_paisa)).toBe(
      directResult.totalEmployerPaise,
    );
    // F-04: input_hash is the true input hash, distinct from result_hash.
    const expectedInputHash = computeRunInputHash(
      syncMoney.statements.map((s) => s.input_hash ?? '').sort(),
      { periodStart, periodEnd, financialYear },
      DEFAULT_POLICY,
      ENGINE_VERSION,
    );
    expect(syncMoney.run.input_hash).toBe(expectedInputHash);
    expect(syncMoney.run.input_hash).not.toBe(syncMoney.run.result_hash);
    expect(syncMoney.run.hash_version).toBe(2);
    expect(syncMoney.obligations).toHaveLength(12);
    expect(syncMoney.tds.length).toBeGreaterThanOrEqual(2);
    await voidRun(owner, sync.runId);
  }, 120_000);

  for (const chunkSize of [1, 3, 5, 12]) {
    it(`async worker with chunkSize ${chunkSize} matches sync exactly`, async () => {
      const runId = await insertRun(owner, {
        tenantId,
        periodId,
        entityId,
        chunkSize,
        createdBy: ACTOR_ID,
      });
      // Reverse the payload employee order: input_hash/result_hash stay
      // order-independent and the frozen list is canonicalised.
      const payloadOrder = [...employeeIds].reverse();
      await insertJob(owner, {
        tenantId,
        queue,
        payload: {
          runId,
          employeeIds: payloadOrder,
          period: { periodStart, periodEnd, financialYear },
          entityId,
          userId: ACTOR_ID,
          chunkSize,
          runKind: 'REGULAR',
          settlementInputs: [],
          policy: DEFAULT_POLICY,
        },
      });
      const db = makeDb({
        queue,
        workerId: `inv-${chunkSize}-${suffix}`,
        leaseSeconds: 60,
        maxAttempts: 5,
        deferJitterMs: { min: 0, max: 0 },
      });
      const status = await runWorkerUntilDone(db, owner, tenantId, runId);
      expect(status).toBe('COMPUTED');

      const asyncMoney = await readRunMoney(owner, tenantId, runId);
      expect(asyncMoney.statements).toEqual(syncMoney.statements);
      expect(asyncMoney.lines).toEqual(syncMoney.lines);
      expect(asyncMoney.obligations).toEqual(syncMoney.obligations);
      expect(asyncMoney.tds).toEqual(syncMoney.tds);
      expect(asyncMoney.run.result_hash).toBe(syncMoney.run.result_hash);
      expect(asyncMoney.run.snapshot_hash).toBe(syncMoney.run.snapshot_hash);
      expect(asyncMoney.run.input_hash).toBe(syncMoney.run.input_hash);
      expect(asyncMoney.run.pf_admin_top_up_paisa).toBe(syncMoney.run.pf_admin_top_up_paisa);
      expect(asyncMoney.run.lwf_employer_min_top_up_paisa).toBe(
        syncMoney.run.lwf_employer_min_top_up_paisa,
      );
      expect(asyncMoney.run.result_hash).not.toBe(asyncMoney.run.input_hash);

      // SQL hash cross-foot invariant.
      const metrics = (await metricsForRun(tenantId, runId, periodStart, periodEnd, DEFAULT_POLICY)) as {
        run: { snapshot_hash: string | null; result_hash: string | null; input_hash: string | null };
        outputHashes: string[];
        inputHashes: string[];
      };
      expect(metrics.run.result_hash).toBe(hashObject(metrics.outputHashes));
      expect(metrics.run.snapshot_hash).toBe(metrics.run.result_hash);
      expect(metrics.run.input_hash).toBe(
        computeRunInputHash(metrics.inputHashes, { periodStart, periodEnd, financialYear }, DEFAULT_POLICY, ENGINE_VERSION),
      );
      expect(metrics.run.input_hash).not.toBe(metrics.run.result_hash);

      const job = (
        await owner.query<{ status: string; attempts: number; defer_count: string }>(
          `SELECT status, attempts, defer_count FROM jobs WHERE tenant_id = $1 AND payload->>'runId' = $2`,
          [tenantId, runId],
        )
      ).rows[0]!;
      expect(job.status).toBe('DONE');
      // Clean chunk deferrals never consume the failure budget.
      expect(job.attempts).toBe(1);
      expect(Number(job.defer_count)).toBeGreaterThanOrEqual(Math.ceil(12 / chunkSize) - 1);
      await voidRun(owner, runId);
    }, 120_000);
  }

  it('explicit hashVersion 1 pin produces legacy hashes identically on sync and async worker', async () => {
    const seeded = await seedTenant(owner, {
      prefix: 'v1pin',
      employees: [
        { code: 'V1-01', basicPaise: '15000000', specialPaise: '9000000', tds: true },
        { code: 'V1-02', basicPaise: '1800000', specialPaise: '1000000', tds: false },
      ],
      periodStart: '2026-11-01',
      periodEnd: '2026-11-30',
      financialYear: '2026-27',
    });
    const p = { periodStart: '2026-11-01', periodEnd: '2026-11-30' };
    const directV1 = await withFrozenSnapshotTransaction(APP_URL, seeded.tenantId, async (client) => {
      const snapshots = await assembleSnapshots(client, seeded.employeeIds, p, { runKind: 'REGULAR' });
      const packs = await loadEffectivePacks(client);
      return computePayrollRun(
        snapshots.map((snapshot) => ({
          snapshot,
          period: { ...p, financialYear: '2026-27' },
          policy: DEFAULT_POLICY,
          rulePacks: packs,
          engineVersion: ENGINE_VERSION,
          hashVersion: 1,
          runKind: 'REGULAR',
        })),
        packs,
      );
    });

    const syncV1 = await runSyncFrozen(owner, {
      tenantId: seeded.tenantId,
      periodId: seeded.periodId,
      entityId: seeded.entityId,
      employeeIds: seeded.employeeIds,
      periodStart: p.periodStart,
      periodEnd: p.periodEnd,
      financialYear: '2026-27',
      policy: DEFAULT_POLICY,
      hashVersion: 1,
    });
    const syncMoney = await readRunMoney(owner, seeded.tenantId, syncV1.runId);
    expect(syncMoney.run.hash_version).toBe(1);
    expect(syncMoney.run.result_hash).toBe(directV1.runHash);
    await voidRun(owner, syncV1.runId);

    const runId = await insertRun(owner, {
      tenantId: seeded.tenantId,
      periodId: seeded.periodId,
      entityId: seeded.entityId,
      chunkSize: 1,
      createdBy: ACTOR_ID,
    });
    const v1Queue = `payroll.run.v1pin.${suffix}`;
    await insertJob(owner, {
      tenantId: seeded.tenantId,
      queue: v1Queue,
      payload: {
        runId,
        employeeIds: [...seeded.employeeIds].reverse(),
        period: { periodStart: p.periodStart, periodEnd: p.periodEnd, financialYear: '2026-27' },
        entityId: seeded.entityId,
        userId: ACTOR_ID,
        chunkSize: 1,
        runKind: 'REGULAR',
        settlementInputs: [],
        policy: DEFAULT_POLICY,
        hashVersion: 1,
      },
    });
    const db = makeDb({
      queue: v1Queue,
      workerId: `v1pin-${suffix}`,
      leaseSeconds: 60,
      maxAttempts: 5,
      deferJitterMs: { min: 0, max: 0 },
    });
    const status = await runWorkerUntilDone(db, owner, seeded.tenantId, runId);
    expect(status).toBe('COMPUTED');
    const asyncMoney = await readRunMoney(owner, seeded.tenantId, runId);
    expect(asyncMoney.run.hash_version).toBe(1);
    expect(asyncMoney.run.result_hash).toBe(syncMoney.run.result_hash);
    expect(asyncMoney.run.input_hash).toBe(syncMoney.run.input_hash);
    expect(asyncMoney.statements).toEqual(syncMoney.statements);
    await voidRun(owner, runId);
  }, 120_000);
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. Mid-run concurrent edit
// ─────────────────────────────────────────────────────────────────────────────
describe('F-03 mid-run concurrent edit never changes frozen run results', () => {
  let tenantId = '';
  let entityId = '';
  let periodId = '';
  let locationId = '';
  let employeeIds: string[] = [];
  let sortedIds: string[] = [];
  const periodStart = '2026-11-01';
  const periodEnd = '2026-11-30';

  beforeAll(async () => {
    const seeded = await seedTenant(owner, {
      prefix: 'midedit',
      employees: Array.from({ length: 6 }, (_, i) => ({
        code: `MID-${i + 1}`,
        basicPaise: String(2000000 + i * 100000),
        specialPaise: String(1000000 + i * 50000),
      })),
      periodStart,
      periodEnd,
    });
    tenantId = seeded.tenantId;
    entityId = seeded.entityId;
    periodId = seeded.periodId;
    locationId = seeded.locationId;
    employeeIds = seeded.employeeIds;
    sortedIds = [...employeeIds].sort();
  }, 60_000);

  it('chunk 1 commits, concurrent salary edit + new employee are ignored by remaining chunks', async () => {
    const baseline = await runSyncFrozen(owner, {
      tenantId,
      periodId,
      entityId,
      employeeIds,
      periodStart,
      periodEnd,
      financialYear: '2026-27',
    });
    const baselineMoney = await readRunMoney(owner, tenantId, baseline.runId);
    await voidRun(owner, baseline.runId);

    const runId = await insertRun(owner, {
      tenantId,
      periodId,
      entityId,
      chunkSize: 3,
      createdBy: ACTOR_ID,
    });
    await withFrozenSnapshotTransaction(APP_URL, tenantId, async (client) => {
      await freezeRunInputs(client, {
        tenantId,
        runId,
        employeeIds: [...employeeIds].reverse(),
        period: { periodStart, periodEnd, financialYear: '2026-27' },
        policy: DEFAULT_POLICY,
        runKind: 'REGULAR',
        engineVersion: ENGINE_VERSION,
      });
    });
    // Chunk 1 of 3 commits.
    await withFrozenSnapshotTransaction(APP_URL, tenantId, async (client) => {
      const chunk = await computeAndPersistFrozenChunk(client, {
        tenantId,
        runId,
        employeeIds: sortedIds.slice(0, 3),
      });
      expect(chunk.computedEmployeeIds).toHaveLength(3);
      expect(chunk.remainingEmployeeIds).toHaveLength(3);
    });

    // CONCURRENT EDIT between chunks: change the last frozen employee's
    // salary version and insert a brand-new employee with attendance.
    const targetId = sortedIds[sortedIds.length - 1]!;
    await owner.query(
      `UPDATE employee_salary_versions
          SET components = jsonb_set(components, '{monthly,BASIC}', to_jsonb('77777777'::text))
        WHERE tenant_id = $1 AND employee_id = $2 AND recorded_until IS NULL`,
      [tenantId, targetId],
    );
    const structure = (
      await owner.query<{ id: string }>(
        `SELECT id FROM salary_structures WHERE tenant_id = $1 ORDER BY created_at LIMIT 1`,
        [tenantId],
      )
    ).rows[0]!.id;
    const newEmployeeId = (
      await owner.query<{ id: string }>(
        `INSERT INTO employees
           (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags)
         VALUES ($1, 'MID-99', 'New Midrun Joiner', '1992-06-01', 'MALE', '2021-03-01', $2,
                 '{"pf": true, "pfEps": true, "esi": false, "gratuityEligible": true, "bonusDaysWorkedInYear": 240}'::jsonb)
         RETURNING id`,
        [tenantId, locationId],
      )
    ).rows[0]!.id;
    await owner.query(
      `INSERT INTO employee_salary_versions
         (tenant_id, employee_id, structure_id, ctc_paisa, components, valid_from)
       VALUES ($1, $2, $3, 36000000, $4::jsonb, '2020-01-01')`,
      [
        tenantId,
        newEmployeeId,
        structure,
        JSON.stringify({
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
          ],
          monthly: { BASIC: '1500000' },
        }),
      ],
    );
    await owner.query(
      `INSERT INTO attendance_days
         (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version)
       SELECT $1, $2, gs.d::date, 'PRESENT', 480, 0, 'test'
         FROM generate_series($3::date, $4::date, '1 day') AS gs(d)`,
      [tenantId, newEmployeeId, periodStart, periodEnd],
    );

    // Remaining chunks + finalize from frozen snapshots only.
    await withFrozenSnapshotTransaction(APP_URL, tenantId, async (client) => {
      const chunk = await computeAndPersistFrozenChunk(client, {
        tenantId,
        runId,
        employeeIds: sortedIds.slice(3),
      });
      expect(chunk.remainingEmployeeIds).toHaveLength(0);
      const finalized = await finalizeFrozenRun(client, { tenantId, runId, actorId: ACTOR_ID });
      expect(finalized.resultHash).toBe(baselineMoney.run.result_hash);
    });

    const afterMoney = await readRunMoney(owner, tenantId, runId);
    expect(afterMoney.statements).toEqual(baselineMoney.statements);
    expect(afterMoney.lines).toEqual(baselineMoney.lines);
    expect(afterMoney.obligations).toEqual(baselineMoney.obligations);
    expect(afterMoney.run.result_hash).toBe(baselineMoney.run.result_hash);
    expect(afterMoney.run.input_hash).toBe(baselineMoney.run.input_hash);
    // Last employee was frozen BEFORE the edit: statement still equals baseline.
    const targetStmt = afterMoney.statements.find((s) => s.employee_id === targetId)!;
    const baselineTarget = baselineMoney.statements.find((s) => s.employee_id === targetId)!;
    expect(targetStmt.gross_paisa).toBe(baselineTarget.gross_paisa);
    expect(targetStmt.output_hash).toBe(baselineTarget.output_hash);
    // The employee inserted after freeze is not in the frozen run at all.
    expect(afterMoney.statements.map((s) => s.employee_id)).toEqual(sortedIds);
    expect(afterMoney.statements.some((s) => s.employee_id === newEmployeeId)).toBe(false);
    const frozenRows = (
      await owner.query<{ employee_id: string }>(
        `SELECT employee_id FROM payroll_inputs_snapshot WHERE tenant_id = $1 AND run_id = $2 ORDER BY employee_id`,
        [tenantId, runId],
      )
    ).rows;
    expect(frozenRows.map((r) => r.employee_id)).toEqual(sortedIds);
    // Cross-foot result_hash == hash(sorted stored output_hash).
    const outputHashes = afterMoney.statements.map((s) => s.output_hash).sort();
    expect(afterMoney.run.result_hash).toBe(hashObject(outputHashes));
  }, 120_000);
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. Kill and resume
// ─────────────────────────────────────────────────────────────────────────────
describe('F-03 kill-and-resume mid-run', () => {
  let tenantId = '';
  let entityId = '';
  let periodId = '';
  let employeeIds: string[] = [];
  const periodStart = '2026-11-01';
  const periodEnd = '2026-11-30';

  beforeAll(async () => {
    const seeded = await seedTenant(owner, {
      prefix: 'resume',
      employees: Array.from({ length: 6 }, (_, i) => ({
        code: `RES-${i + 1}`,
        basicPaise: String(1800000 + i * 120000),
        specialPaise: String(700000 + i * 40000),
      })),
      periodStart,
      periodEnd,
    });
    tenantId = seeded.tenantId;
    entityId = seeded.entityId;
    periodId = seeded.periodId;
    employeeIds = [...seeded.employeeIds].sort();
  }, 60_000);

  it('failed middle chunk rolls back; resume finishes with exact counts and one audit row', async () => {
    const runId = await insertRun(owner, {
      tenantId,
      periodId,
      entityId,
      chunkSize: 2,
      createdBy: ACTOR_ID,
    });
    await withFrozenSnapshotTransaction(APP_URL, tenantId, async (client) => {
      await freezeRunInputs(client, {
        tenantId,
        runId,
        employeeIds,
        period: { periodStart, periodEnd, financialYear: '2026-27' },
        policy: DEFAULT_POLICY,
        runKind: 'REGULAR',
        engineVersion: ENGINE_VERSION,
      });
    });
    await withFrozenSnapshotTransaction(APP_URL, tenantId, async (client) => {
      const chunk = await computeAndPersistFrozenChunk(client, {
        tenantId,
        runId,
        employeeIds: employeeIds.slice(0, 2),
      });
      expect(chunk.computedEmployeeIds).toHaveLength(2);
    });

    // Chunk 2 fails mid-transaction: everything it wrote must roll back.
    await expect(
      withFrozenSnapshotTransaction(APP_URL, tenantId, async (client) => {
        await computeAndPersistFrozenChunk(client, {
          tenantId,
          runId,
          employeeIds: employeeIds.slice(2, 4),
        });
        throw new Error('simulated worker crash in chunk 2');
      }),
    ).rejects.toThrow('simulated worker crash in chunk 2');

    const mid = await readRunMoney(owner, tenantId, runId);
    expect(mid.statements).toHaveLength(2);
    expect(mid.obligations).toHaveLength(2);
    expect(mid.run.status).toBe('COMPUTING');
    const midAudit = (
      await owner.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM audit_log
          WHERE tenant_id = $1 AND action = 'payroll.run.computed' AND entity_id = $2`,
        [tenantId, runId],
      )
    ).rows[0]!;
    expect(midAudit.n).toBe(0);

    // Resume: remaining chunks + finalize.
    let finalizedResultHash = '';
    await withFrozenSnapshotTransaction(APP_URL, tenantId, async (client) => {
      const chunk = await computeAndPersistFrozenChunk(client, {
        tenantId,
        runId,
        employeeIds: employeeIds,
      });
      expect(chunk.skippedEmployeeIds).toHaveLength(2);
      expect(chunk.computedEmployeeIds).toHaveLength(4);
      expect(chunk.remainingEmployeeIds).toHaveLength(0);
      const finalized = await finalizeFrozenRun(client, { tenantId, runId, actorId: ACTOR_ID });
      finalizedResultHash = finalized.resultHash;
      expect(finalized.alreadyFinalized).toBe(false);
    });

    const done = await readRunMoney(owner, tenantId, runId);
    expect(done.run.status).toBe('COMPUTED');
    expect(done.statements).toHaveLength(6);
    expect(done.obligations).toHaveLength(6);
    expect(new Set(done.obligations.map((o) => o.employee_id)).size).toBe(6);
    expect(done.statements.map((s) => s.employee_id)).toEqual(employeeIds);
    expect(done.run.result_hash).toBe(hashObject(done.statements.map((s) => s.output_hash).sort()));
    expect(done.run.result_hash).toBe(finalizedResultHash);

    const auditRows = (
      await owner.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM audit_log
          WHERE tenant_id = $1 AND action = 'payroll.run.computed' AND entity_id = $2`,
        [tenantId, runId],
      )
    ).rows[0]!;
    expect(auditRows.n).toBe(1);
    const step = (
      await owner.query<{ status: string; counts: Record<string, unknown> }>(
        `SELECT status, counts FROM payroll_run_steps
          WHERE tenant_id = $1 AND run_id = $2 AND step = 'compute'`,
        [tenantId, runId],
      )
    ).rows[0]!;
    expect(step.status).toBe('DONE');
    expect(Number(step.counts['employees'])).toBe(6);

    // Retried finalize is idempotent: no second audit row, no state change.
    await withFrozenSnapshotTransaction(APP_URL, tenantId, async (client) => {
      const again = await finalizeFrozenRun(client, { tenantId, runId, actorId: ACTOR_ID });
      expect(again.alreadyFinalized).toBe(true);
      expect(again.resultHash).toBe(finalizedResultHash);
    });
    const auditRowsAfter = (
      await owner.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM audit_log
          WHERE tenant_id = $1 AND action = 'payroll.run.computed' AND entity_id = $2`,
        [tenantId, runId],
      )
    ).rows[0]!;
    expect(auditRowsAfter.n).toBe(1);
    const lines = (
      await owner.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM payroll_lines WHERE tenant_id = $1 AND run_id = $2`,
        [tenantId, runId],
      )
    ).rows[0]!;
    expect(lines.n).toBeGreaterThan(0);

    // Legacy policy: an OFF_CYCLE run with legacy jsonb-only snapshots fails
    // closed before mixing formats.
    const legacyRunId = await insertRun(owner, {
      tenantId,
      periodId,
      entityId,
      runKind: 'OFF_CYCLE',
      createdBy: ACTOR_ID,
    });
    await owner.query(
      `INSERT INTO payroll_inputs_snapshot
         (tenant_id, run_id, employee_id, input_rev, payload, hash, snapshot_encoding_version)
       VALUES ($1, $2, $3, 1, '{"legacy":true}'::jsonb, 'legacy-hash', 1)`,
      [tenantId, legacyRunId, employeeIds[0]],
    );
    await expect(
      withFrozenSnapshotTransaction(APP_URL, tenantId, async (client) => {
        await freezeRunInputs(client, {
          tenantId,
          runId: legacyRunId,
          employeeIds,
          period: { periodStart, periodEnd, financialYear: '2026-27' },
          policy: DEFAULT_POLICY,
          runKind: 'OFF_CYCLE',
          engineVersion: ENGINE_VERSION,
        });
      }),
    ).rejects.toBeInstanceOf(LegacySnapshotRestartRequiredError);
  }, 120_000);
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. Frozen rule packs mid-run
// ─────────────────────────────────────────────────────────────────────────────
describe('F-03 frozen rule packs are pinned mid-run', () => {
  let tenantId = '';
  let entityId = '';
  let periodId = '';
  let employeeIds: string[] = [];
  const periodStart = '2026-11-01';
  const periodEnd = '2026-11-30';

  beforeAll(async () => {
    const seeded = await seedTenant(owner, {
      prefix: 'frozenpacks',
      employees: Array.from({ length: 6 }, (_, i) => ({
        code: `FP-${i + 1}`,
        basicPaise: String(2200000 + i * 50000),
        specialPaise: String(1100000 + i * 20000),
      })),
      periodStart,
      periodEnd,
    });
    tenantId = seeded.tenantId;
    entityId = seeded.entityId;
    periodId = seeded.periodId;
    employeeIds = [...seeded.employeeIds].sort();
  }, 60_000);

  it('a PT override published between chunks does not affect the frozen run but affects new runs', async () => {
    const baseline = await runSyncFrozen(owner, {
      tenantId,
      periodId,
      entityId,
      employeeIds,
      periodStart,
      periodEnd,
      financialYear: '2026-27',
    });
    const baselineMoney = await readRunMoney(owner, tenantId, baseline.runId);
    const baselinePt = baselineMoney.statements.reduce((total, s) => {
      const result = (s.result ?? {}) as { lines?: Array<{ code?: string; amountPaise?: string }> };
      const pt = result.lines?.find((line) => line.code === 'PT');
      return total + BigInt(pt?.amountPaise ?? '0');
    }, 0n);
    expect(baselinePt).toBeGreaterThan(0n);
    await voidRun(owner, baseline.runId);

    const runId = await insertRun(owner, {
      tenantId,
      periodId,
      entityId,
      chunkSize: 2,
      createdBy: ACTOR_ID,
    });
    await withFrozenSnapshotTransaction(APP_URL, tenantId, async (client) => {
      await freezeRunInputs(client, {
        tenantId,
        runId,
        employeeIds,
        period: { periodStart, periodEnd, financialYear: '2026-27' },
        policy: DEFAULT_POLICY,
        runKind: 'REGULAR',
        engineVersion: ENGINE_VERSION,
      });
    });
    await withFrozenSnapshotTransaction(APP_URL, tenantId, async (client) => {
      await computeAndPersistFrozenChunk(client, {
        tenantId,
        runId,
        employeeIds: employeeIds.slice(0, 2),
      });
    });

    // Publish a tenant PT pack for MH that zeroes PT from 2026-04-01.
    const platformPt = VERIFIED_RULE_PACKS.find(
      (pack) =>
        pack.code === 'PT' &&
        pack.state === 'MH' &&
        (pack.localBody ?? null) === null &&
        pack.effectiveFrom <= periodEnd &&
        (pack.effectiveTo === null || pack.effectiveTo >= periodStart),
    );
    expect(platformPt).toBeTruthy();
    const payload = JSON.parse(
      JSON.stringify(platformPt!.payload, (_key, value) =>
        typeof value === 'bigint' ? value.toString() : value,
      ),
    ) as { variants: Array<Record<string, unknown>> };
    payload.variants = payload.variants.map((variant) => ({
      ...variant,
      slabs: [{ minPaise: '0', maxPaise: null, amountPaise: '0' }],
    }));
    await owner.query(
      `INSERT INTO rule_packs
         (tenant_id, code, state, local_body, version, effective_from, effective_to,
          payload, status, published_by, notes)
       VALUES ($1, 'PT', 'MH', NULL, $2, '2026-04-01', NULL, $3::jsonb, 'PUBLISHED', $4, $5::text[])`,
      [tenantId, `MIDRUN-ZERO-PT-${suffix}`, JSON.stringify(payload), ACTOR_ID, ['test mid-run override']],
    );

    // Remaining chunks + finalize still use the frozen pre-publish packs.
    await withFrozenSnapshotTransaction(APP_URL, tenantId, async (client) => {
      const chunk = await computeAndPersistFrozenChunk(client, {
        tenantId,
        runId,
        employeeIds: employeeIds,
      });
      expect(chunk.remainingEmployeeIds).toHaveLength(0);
      await finalizeFrozenRun(client, { tenantId, runId, actorId: ACTOR_ID });
    });
    const pinnedMoney = await readRunMoney(owner, tenantId, runId);
    expect(pinnedMoney.statements).toEqual(baselineMoney.statements);
    expect(pinnedMoney.lines).toEqual(baselineMoney.lines);
    expect(pinnedMoney.run.result_hash).toBe(baselineMoney.run.result_hash);
    const pinnedPt = pinnedMoney.statements.reduce((total, s) => {
      const result = (s.result ?? {}) as { lines?: Array<{ code?: string; amountPaise?: string }> };
      const pt = result.lines?.find((line) => line.code === 'PT');
      return total + BigInt(pt?.amountPaise ?? '0');
    }, 0n);
    expect(pinnedPt).toBe(baselinePt);

    // A NEW sync run after publish sees the tenant override (PT is zero).
    await voidRun(owner, runId);
    const after = await runSyncFrozen(owner, {
      tenantId,
      periodId,
      entityId,
      employeeIds,
      periodStart,
      periodEnd,
      financialYear: '2026-27',
    });
    const afterMoney = await readRunMoney(owner, tenantId, after.runId);
    const afterPt = afterMoney.statements.reduce((total, s) => {
      const result = (s.result ?? {}) as { lines?: Array<{ code?: string; amountPaise?: string }> };
      const pt = result.lines?.find((line) => line.code === 'PT');
      return total + BigInt(pt?.amountPaise ?? '0');
    }, 0n);
    expect(afterPt).toBe(0n);
    expect(afterMoney.run.result_hash).not.toBe(baselineMoney.run.result_hash);
  }, 120_000);
});
