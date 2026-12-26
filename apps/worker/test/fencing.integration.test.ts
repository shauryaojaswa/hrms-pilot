/**
 * F-06 / F-07 integration tests on hrms_sub_b:
 *  - zombie worker with an expired lease cannot renew, finish, requeue,
 *    defer or write through the fence after worker B reclaimed the job;
 *  - 25 clean chunk deferrals never consume the failure budget;
 *  - the failure path consumes maxAttempts and marks FAILED exactly once.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { WorkerDatabase } from '../src/main.js';
import {
  JobLeaseLostError,
  assertRunJobFence,
} from '../../../packages/payroll-runner/src/run-orchestration.js';
import { APP_URL, OWNER_URL, insertJob, provisionTestTenant } from './helpers.js';

const owner = new pg.Client({ connectionString: OWNER_URL });
const openedDbs: WorkerDatabase[] = [];

function makeDb(options: ConstructorParameters<typeof WorkerDatabase>[1]): WorkerDatabase {
  const db = new WorkerDatabase(APP_URL, options);
  openedDbs.push(db);
  return db;
}

let tenantA = '';
let tenantB = '';
const suffix = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
const QUEUE_A = `payroll.run.fencing.${suffix}`;
const QUEUE_B = `payroll.run.retry.${suffix}`;

beforeAll(async () => {
  await owner.connect();
  tenantA = await provisionTestTenant(owner, 'fence');
  tenantB = await provisionTestTenant(owner, 'retry');
}, 60_000);

afterAll(async () => {
  for (const db of openedDbs) await db.close().catch(() => undefined);
  if (tenantA) await owner.query('SELECT purge_tenant($1)', [tenantA]).catch(() => undefined);
  if (tenantB) await owner.query('SELECT purge_tenant($1)', [tenantB]).catch(() => undefined);
  await owner.end();
}, 60_000);

describe('F-06 worker lease fencing', () => {
  it('zombie worker A (fence 1) loses every fenced operation after B reclaims (fence 2)', async () => {
    const dbA = makeDb({ queue: QUEUE_A, workerId: `zombie-A-${suffix}`, leaseSeconds: 5 });
    const dbB = makeDb({ queue: QUEUE_A, workerId: `zombie-B-${suffix}`, leaseSeconds: 5 });
    const jobId = await insertJob(owner, {
      tenantId: tenantA,
      queue: QUEUE_A,
      payload: { marker: 'zombie' },
    });

    const claimA = await dbA.claimNextJob();
    expect(claimA).not.toBeNull();
    // jobs.fence_token starts at 1 (migration 0100); the first claim bumps it.
    const fenceA = claimA!.fenceToken;
    expect(fenceA).toBeGreaterThanOrEqual(2n);
    expect(claimA!.attempts).toBe(1);
    expect(String(claimA!.id)).toBe(jobId);

    // Worker A pauses past its lease expiry (simulated with SQL, no real sleep).
    await owner.query(
      `UPDATE jobs SET lease_until = now() - interval '1 minute' WHERE id = $1`,
      [jobId],
    );

    // Worker B reclaims the expired lease: fence bumps, attempt budget 2.
    const claimB = await dbB.claimNextJob();
    expect(claimB).not.toBeNull();
    expect(String(claimB!.id)).toBe(jobId);
    expect(claimB!.fenceToken).toBe(fenceA + 1n);
    expect(claimB!.fenceToken).toBeGreaterThan(fenceA);
    expect(claimB!.attempts).toBe(2);

    // Worker A wakes up: every fenced operation fails cleanly.
    expect(await dbA.renewLease(claimA!.id, claimA!.fenceToken)).toBe(false);
    expect(await dbA.finishJob(claimA!.id, claimA!.fenceToken, 'DONE')).toBe(false);
    expect(await dbA.finishJob(claimA!.id, claimA!.fenceToken, 'FAILED', 'stale')).toBe(false);
    expect(await dbA.requeue(claimA!.id, claimA!.fenceToken, tenantA, 'stale failure', 1)).toBe(false);
    expect(await dbA.deferJob(claimA!.id, tenantA, claimA!.fenceToken)).toBe(false);

    // B's lease is still healthy and still owns the row.
    expect(await dbB.renewLease(claimB!.id, claimB!.fenceToken)).toBe(true);
    const row = (
      await owner.query<{ status: string; worker_id: string; fence_token: string; attempts: number; lease_until: string | null }>(
        `SELECT status, worker_id, fence_token, attempts, lease_until::text AS lease_until
           FROM jobs WHERE id = $1`,
        [jobId],
      )
    ).rows[0]!;
    expect(row.status).toBe('LEASED');
    expect(row.worker_id).toBe(`zombie-B-${suffix}`);
    expect(BigInt(row.fence_token)).toBe(claimB!.fenceToken);
    expect(row.attempts).toBe(2);
    expect(row.lease_until).not.toBeNull();

    // Fence guard used by chunk/finalize transactions.
    await expect(
      dbA.withTenant(tenantA, (client) =>
        assertRunJobFence(client, {
          jobId: claimA!.id,
          tenantId: tenantA,
          workerId: `zombie-A-${suffix}`,
          fenceToken: claimA!.fenceToken,
        }),
      ),
    ).rejects.toBeInstanceOf(JobLeaseLostError);
    await expect(
      dbB.withTenant(tenantA, (client) =>
        assertRunJobFence(client, {
          jobId: claimB!.id,
          tenantId: tenantA,
          workerId: `zombie-B-${suffix}`,
          fenceToken: claimB!.fenceToken,
        }),
      ),
    ).resolves.toBeUndefined();

    // B finishes normally; stale A still cannot touch it.
    expect(await dbB.finishJob(claimB!.id, claimB!.fenceToken, 'DONE')).toBe(true);
    expect(await dbA.finishJob(claimA!.id, claimA!.fenceToken, 'DONE')).toBe(false);
    const finalRow = (
      await owner.query<{ status: string }>(`SELECT status FROM jobs WHERE id = $1`, [jobId])
    ).rows[0]!;
    expect(finalRow.status).toBe('DONE');
  }, 60_000);
});

describe('F-06/F-07 retry budget monotonicity', () => {
  it('25 clean deferrals leave attempts unchanged; then failures consume maxAttempts and FAIL exactly once', async () => {
    const workerId = `retry-worker-${suffix}`;
    const db = makeDb({
      queue: QUEUE_B,
      workerId,
      leaseSeconds: 30,
      maxAttempts: 5,
      deferJitterMs: { min: 0, max: 0 },
      requeueRandom: () => 0,
    });
    const jobId = await insertJob(owner, {
      tenantId: tenantB,
      queue: QUEUE_B,
      payload: { marker: 'retry' },
    });

    let claimed: Awaited<ReturnType<WorkerDatabase['claimNextJob']>> = null;
    for (let i = 0; i < 25; i++) {
      for (let tries = 0; tries < 20 && claimed === null; tries++) {
        claimed = await db.claimNextJob();
        if (claimed === null) await new Promise((resolve) => setTimeout(resolve, 2));
      }
      expect(claimed, `claim ${i + 1}`).not.toBeNull();
      expect(String(claimed!.id)).toBe(jobId);
      expect(claimed!.attempts).toBe(1);
      expect(await db.deferJob(claimed!.id, tenantB, claimed!.fenceToken)).toBe(true);
      claimed = null;
      const row = (
        await owner.query<{ status: string; attempts: number; defer_count: string; fence_token: string }>(
          `SELECT status, attempts, defer_count, fence_token FROM jobs WHERE id = $1`,
          [jobId],
        )
      ).rows[0]!;
      expect(row.status).toBe('PENDING');
      expect(row.attempts).toBe(1);
      expect(Number(row.defer_count)).toBe(i + 1);
      // Fence advances on every claim, never consumed by deferral attempts.
      expect(BigInt(row.fence_token)).toBe(BigInt(i + 2));
    }

    // Failure path: 5 attempts consume the maxAttempts=5 budget exactly.
    const observedAttempts: number[] = [];
    for (let attempt = 1; attempt <= 5; attempt++) {
      let claim: Awaited<ReturnType<WorkerDatabase['claimNextJob']>> = null;
      for (let tries = 0; tries < 20 && claim === null; tries++) {
        claim = await db.claimNextJob();
        if (claim === null) await new Promise((resolve) => setTimeout(resolve, 2));
      }
      expect(claim, `failure claim ${attempt}`).not.toBeNull();
      observedAttempts.push(claim!.attempts);
      const ok = await db.requeue(claim!.id, claim!.fenceToken, tenantB, `failure ${attempt}`, claim!.attempts);
      expect(ok).toBe(true);
    }
    expect(observedAttempts).toEqual([1, 2, 3, 4, 5]);

    const failedRow = (
      await owner.query<{ status: string; attempts: number; last_error: string | null; defer_count: string }>(
        `SELECT status, attempts, last_error, defer_count FROM jobs WHERE id = $1`,
        [jobId],
      )
    ).rows[0]!;
    expect(failedRow.status).toBe('FAILED');
    expect(failedRow.attempts).toBe(5);
    expect(failedRow.last_error).toBe('failure 5');
    expect(Number(failedRow.defer_count)).toBe(25);

    // FAILED once: no worker can claim it again and stale requeue is a no-op.
    expect(await db.claimNextJob()).toBeNull();
    expect(await db.requeue(BigInt(jobId), 6n, tenantB, 'late', 5)).toBe(false);
    const stillFailed = (
      await owner.query<{ status: string }>(`SELECT status FROM jobs WHERE id = $1`, [jobId])
    ).rows[0]!;
    expect(stillFailed.status).toBe('FAILED');
  }, 60_000);
});
