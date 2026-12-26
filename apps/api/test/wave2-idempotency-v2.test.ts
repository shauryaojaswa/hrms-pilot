/**
 * Wave 2 — idempotency atomicity (runInTx), fencing (attempt_no), canonical V2
 * request hashing, 4xx release vs 5xx stored replay, TTL purging, and
 * Idempotent-Replayed interceptor. Real Postgres integration test.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { BadRequestException, HttpException } from '@nestjs/common';
import { lastValueFrom, Observable } from 'rxjs';
import { Decimal } from '@hrms/money';
import { DatabaseService } from '../src/db/database.service.js';
import {
  IdempotencyService,
  resolveIdempotencyRetentionDays,
  resolveIdempotencyStaleMs,
} from '../src/idempotency/idempotency.service.js';
import {
  IdempotencyReplayInterceptor,
  markIdempotentReplay,
} from '../src/idempotency/idempotency.interceptor.js';
import { writeAuditLog } from '../src/audit/audit-log.js';

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';

const owner = new pg.Client({ connectionString: OWNER_URL });
let db: DatabaseService;
let idem: IdempotencyService;
let tenantA: string;
let tenantB: string;

function responseBody(err: unknown): any {
  if (err instanceof HttpException) return err.getResponse();
  return undefined;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await wait(5);
  }
}

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant('it_wave2_idem_a') AS id`)).rows[0].id;
  tenantB = (await owner.query(`SELECT provision_tenant('it_wave2_idem_b') AS id`)).rows[0].id;
  db = new DatabaseService();
  idem = new IdempotencyService(db);
}, 60_000);

afterAll(async () => {
  await db?.onModuleDestroy().catch(() => undefined);
  await owner.query('SELECT purge_tenant($1)', [tenantA]).catch(() => undefined);
  await owner.query('SELECT purge_tenant($1)', [tenantB]).catch(() => undefined);
  await owner.end();
}, 60_000);

describe('idempotency canonical V2 request hashing', () => {
  it('collision-free where legacy JSON.stringify canonicalization collided', () => {
    const hash = (body: unknown) => IdempotencyService.hashRequest('POST', '/v1/x', body);
    expect(hash([undefined])).not.toBe(hash([]));
    expect(hash([undefined])).not.toBe(hash([null]));
    expect(hash([undefined, 1])).not.toBe(hash([1]));
    expect(hash(new Date('2020-01-01T00:00:00Z'))).not.toBe(hash({}));
    expect(hash(new Decimal('100'))).not.toBe(hash({ __decimal: '100' }));
    expect(hash('100')).not.toBe(hash(100n));
    expect(hash(100)).not.toBe(hash(100n));
    expect(hash({ a: 1, b: 2 })).toBe(hash({ b: 2, a: 1 }));
    expect(hash({ a: undefined })).toBe(hash({}));
    expect(hash(undefined)).not.toBe(hash(null));
    expect(() => hash({ amount: Number.NaN })).toThrow(TypeError);
    expect(() => hash({ amount: Number.POSITIVE_INFINITY })).toThrow(TypeError);
    expect(() => hash(1.5)).not.toThrow();
    expect(() => hash(10n)).not.toThrow();
  });
});

describe('runInTx single-transaction idempotency', () => {
  it('commits side effects + COMPLETED atomically, then replays without invoking fn', async () => {
    const key = `tx-ok-${Date.now()}`;
    const hash = IdempotencyService.hashRequest('POST', '/tx-ok', { a: 1 });
    const first = await idem.runInTx(
      tenantA,
      key,
      hash,
      async (client) => {
        await writeAuditLog(client, {
          tenantId: tenantA,
          actorId: null,
          action: 'wave2.tx.side_effect',
          entity: 'wave2_test',
          entityId: key,
          after: { key },
        });
        return { status: 201, body: { created: true, key } };
      },
      { route: 'POST /tx-ok' },
    );
    expect(first.replayed).toBe(false);
    expect(first.status).toBe(201);
    expect(first.body).toEqual({ created: true, key });

    let ranAgain = 0;
    const second = await idem.runInTx(
      tenantA,
      key,
      hash,
      async () => {
        ranAgain += 1;
        return { status: 201, body: { created: false } };
      },
      { route: 'POST /tx-ok' },
    );
    expect(ranAgain).toBe(0);
    expect(second.replayed).toBe(true);
    expect(second.status).toBe(201);
    expect(second.body).toEqual({ created: true, key });

    const sideEffects = await owner.query(
      `SELECT count(*)::int AS n FROM audit_log
        WHERE tenant_id = $1 AND action = 'wave2.tx.side_effect' AND entity_id = $2`,
      [tenantA, key],
    );
    expect(sideEffects.rows[0].n).toBe(1);
    const replays = await owner.query(
      `SELECT count(*)::int AS n FROM audit_log
        WHERE tenant_id = $1 AND action = 'idempotency.replay' AND entity_id = $2`,
      [tenantA, key],
    );
    expect(replays.rows[0].n).toBe(1);
    const stored = await owner.query(
      `SELECT state, attempt_no::int AS attempt_no, response_status, response_body
         FROM idempotency_keys WHERE tenant_id = $1 AND key = $2`,
      [tenantA, key],
    );
    expect(stored.rows[0]).toMatchObject({
      state: 'COMPLETED',
      attempt_no: 1,
      response_status: 201,
    });

    const reused = await idem
      .runInTx(tenantA, key, IdempotencyService.hashRequest('POST', '/tx-ok', { a: 2 }), async () => ({
        status: 201,
        body: { created: true },
      }))
      .catch((error: unknown) => error);
    expect(reused).toBeInstanceOf(HttpException);
    expect((reused as HttpException).getStatus()).toBe(409);
    expect(responseBody(reused).code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('rolls back side effects AND the claim on any throw, leaving a clean retry', async () => {
    const key = `tx-fail-${Date.now()}`;
    const hash = IdempotencyService.hashRequest('POST', '/tx-fail', { a: 1 });
    await expect(
      idem.runInTx(tenantA, key, hash, async (client) => {
        await writeAuditLog(client, {
          tenantId: tenantA,
          actorId: null,
          action: 'wave2.tx.rollback_effect',
          entity: 'wave2_test',
          entityId: key,
          after: { key },
        });
        throw new Error('simulated failure mid-transaction');
      }),
    ).rejects.toThrow(/simulated failure/);

    const claim = await owner.query(
      `SELECT 1 FROM idempotency_keys WHERE tenant_id = $1 AND key = $2`,
      [tenantA, key],
    );
    expect(claim.rows.length).toBe(0);
    const side = await owner.query(
      `SELECT count(*)::int AS n FROM audit_log
        WHERE tenant_id = $1 AND action = 'wave2.tx.rollback_effect' AND entity_id = $2`,
      [tenantA, key],
    );
    expect(side.rows[0].n).toBe(0);

    const retried = await idem.runInTx(tenantA, key, hash, async (client) => {
      await writeAuditLog(client, {
        tenantId: tenantA,
        actorId: null,
        action: 'wave2.tx.rollback_effect',
        entity: 'wave2_test',
        entityId: key,
        after: { key },
      });
      return { status: 201, body: { retried: true } };
    });
    expect(retried).toMatchObject({ status: 201, body: { retried: true }, replayed: false });
  });

  it('serializes concurrent duplicates: fn runs once and the other request replays', async () => {
    const key = `tx-conc-${Date.now()}`;
    const hash = IdempotencyService.hashRequest('POST', '/tx-conc', {});
    let calls = 0;
    const fn = async (client: pg.PoolClient) => {
      calls += 1;
      await writeAuditLog(client, {
        tenantId: tenantA,
        actorId: null,
        action: 'wave2.tx.concurrent_effect',
        entity: 'wave2_test',
        entityId: key,
        after: { key },
      });
      await wait(40);
      return { status: 201, body: { calls } };
    };
    const [a, b] = await Promise.all([
      idem.runInTx(tenantA, key, hash, fn),
      idem.runInTx(tenantA, key, hash, fn),
    ]);
    expect(calls).toBe(1);
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(a.body).toEqual(b.body);
    expect([a.replayed, b.replayed].sort()).toEqual([false, true]);
    const side = await owner.query(
      `SELECT count(*)::int AS n FROM audit_log
        WHERE tenant_id = $1 AND action = 'wave2.tx.concurrent_effect' AND entity_id = $2`,
      [tenantA, key],
    );
    expect(side.rows[0].n).toBe(1);
  });
});

describe('non-transactional run: fencing, failure replay, 4xx release', () => {
  it('a stale takeover fences the slow superseded attempt so it cannot overwrite attempt B', async () => {
    const previous = process.env.IDEMPOTENCY_STALE_IN_PROGRESS_MS;
    process.env.IDEMPOTENCY_STALE_IN_PROGRESS_MS = '50';
    try {
      const key = `fence-${Date.now()}`;
      const hash = IdempotencyService.hashRequest('POST', '/fence', { same: true });
      let releaseA: ((value: { status: number; body: unknown }) => void) | undefined;
      const attemptA = idem.run(
        tenantA,
        key,
        hash,
        () =>
          new Promise<{ status: number; body: unknown }>((resolve) => {
            releaseA = resolve;
          }),
        { route: 'POST /fence' },
      );
      await waitFor(() => releaseA !== undefined);
      await wait(120); // claim A is now older than the 50 ms stale window
      const attemptB = await idem.run(
        tenantA,
        key,
        hash,
        async () => ({ status: 200, body: { winner: 'B' } }),
        { route: 'POST /fence' },
      );
      expect(attemptB).toMatchObject({ status: 200, body: { winner: 'B' }, replayed: false });

      releaseA!({ status: 200, body: { winner: 'A' } });
      const failedA = await attemptA.catch((error: unknown) => error);
      expect(failedA).toBeInstanceOf(HttpException);
      expect((failedA as HttpException).getStatus()).toBe(409);
      expect(responseBody(failedA).code).toBe('IDEMPOTENCY_KEY_SUPERSEDED');

      const stored = await owner.query(
        `SELECT state, attempt_no::int AS attempt_no, response_status, response_body
           FROM idempotency_keys WHERE tenant_id = $1 AND key = $2`,
        [tenantA, key],
      );
      expect(stored.rows[0].state).toBe('COMPLETED');
      expect(stored.rows[0].attempt_no).toBe(2);
      expect(stored.rows[0].response_body).toEqual({ winner: 'B' });

      const replay = await idem.run(
        tenantA,
        key,
        hash,
        async () => ({ status: 200, body: { winner: 'should-not-run' } }),
      );
      expect(replay).toMatchObject({ status: 200, body: { winner: 'B' }, replayed: true });
    } finally {
      if (previous === undefined) delete process.env.IDEMPOTENCY_STALE_IN_PROGRESS_MS;
      else process.env.IDEMPOTENCY_STALE_IN_PROGRESS_MS = previous;
    }
  }, 30_000);

  it('a fresh IN_PROGRESS claim returns 409 IDEMPOTENCY_IN_PROGRESS with Retry-After: 2', async () => {
    const key = `fresh-${Date.now()}`;
    const hash = IdempotencyService.hashRequest('POST', '/fresh', { a: 1 });
    let release: ((value: { status: number; body: unknown }) => void) | undefined;
    const first = idem.run(
      tenantA,
      key,
      hash,
      () =>
        new Promise<{ status: number; body: unknown }>((resolve) => {
          release = resolve;
        }),
      { route: 'POST /fresh' },
    );
    await waitFor(() => release !== undefined);
    const second = await idem
      .run(tenantA, key, hash, async () => ({ status: 200, body: { should: 'not-run' } }))
      .catch((error: unknown) => error);
    expect(second).toBeInstanceOf(HttpException);
    expect((second as HttpException).getStatus()).toBe(409);
    expect(responseBody(second).code).toBe('IDEMPOTENCY_IN_PROGRESS');
    expect(responseBody(second).retryAfter).toBe(2);
    expect((second as HttpException & { headers?: Record<string, string> }).headers).toEqual({
      'Retry-After': '2',
    });
    release!({ status: 200, body: { done: true } });
    const firstResult = await first;
    expect(firstResult).toMatchObject({ status: 200, body: { done: true }, replayed: false });
  }, 30_000);

  it('stores an ambiguous 5xx failure and replays the stored failure without re-running fn', async () => {
    const key = `fail-${Date.now()}`;
    const hash = IdempotencyService.hashRequest('POST', '/fail', { a: 1 });
    const first = await idem
      .run(tenantA, key, hash, async () => {
        throw new Error('boom PAN-SECRET-INPUT-1234');
      })
      .catch((error: unknown) => error);
    expect(first).toBeInstanceOf(Error);

    const stored = await owner.query(
      `SELECT state, response_status, response_body, failure_kind
         FROM idempotency_keys WHERE tenant_id = $1 AND key = $2`,
      [tenantA, key],
    );
    expect(stored.rows[0].state).toBe('FAILED');
    expect(stored.rows[0].response_status).toBe(500);
    expect(stored.rows[0].response_body).toEqual({
      statusCode: 500,
      error: 'internal error',
      code: 'INTERNAL',
    });

    let ran = 0;
    const replay = await idem
      .run(tenantA, key, hash, async () => {
        ran += 1;
        return { status: 200, body: { ok: true } };
      })
      .catch((error: unknown) => error);
    expect(ran).toBe(0);
    expect(replay).toBeInstanceOf(HttpException);
    expect((replay as HttpException).getStatus()).toBe(500);
    expect(responseBody(replay)).toEqual({
      statusCode: 500,
      error: 'internal error',
      code: 'INTERNAL',
    });
    expect((replay as HttpException & { headers?: Record<string, string> }).headers).toEqual({
      'Idempotent-Replayed': 'true',
    });
    expect(JSON.stringify(responseBody(replay))).not.toContain('PAN-SECRET-INPUT-1234');
  });

  it('releases the claim on a 4xx validation failure (no permanent FAILED state)', async () => {
    const key = `val-${Date.now()}`;
    const hash = IdempotencyService.hashRequest('POST', '/val', { bad: true });
    const first = await idem
      .run(tenantA, key, hash, async () => {
        throw new BadRequestException({
          statusCode: 400,
          error: 'bad input',
          code: 'VALIDATION_FAILED',
        });
      })
      .catch((error: unknown) => error);
    expect(first).toBeInstanceOf(HttpException);
    expect((first as HttpException).getStatus()).toBe(400);
    const afterFail = await owner.query(
      `SELECT 1 FROM idempotency_keys WHERE tenant_id = $1 AND key = $2`,
      [tenantA, key],
    );
    expect(afterFail.rows.length).toBe(0);

    // Same key, corrected request/body succeeds: the claim was fully released.
    const fixedHash = IdempotencyService.hashRequest('POST', '/val', { bad: false });
    const fixed = await idem.run(tenantA, key, fixedHash, async () => ({
      status: 201,
      body: { fixed: true },
    }));
    expect(fixed).toMatchObject({ status: 201, body: { fixed: true }, replayed: false });
  });

  it('validates stale-window and retention env values', () => {
    expect(resolveIdempotencyStaleMs({})).toBe(120_000);
    expect(() => resolveIdempotencyStaleMs({ IDEMPOTENCY_STALE_IN_PROGRESS_MS: '0' })).toThrow(
      RangeError,
    );
    expect(resolveIdempotencyRetentionDays(undefined, {})).toBe(7);
    expect(resolveIdempotencyRetentionDays(undefined, { IDEMPOTENCY_KEY_RETENTION_DAYS: '14' })).toBe(14);
    expect(() =>
      resolveIdempotencyRetentionDays(undefined, { IDEMPOTENCY_KEY_RETENTION_DAYS: '0' }),
    ).toThrow(RangeError);
    expect(() => resolveIdempotencyRetentionDays(0)).toThrow(RangeError);
  });
});

describe('idempotency key TTL purge', () => {
  it('deletes 12,000 old completed rows in bounded batches, sparing recent, in-progress and other tenants', async () => {
    const prefix = `purge-${Date.now()}`;
    const oldA = `${prefix}-old-a-`;
    const recentA = `${prefix}-recent-a-`;
    const inprogA = `${prefix}-inprog-a-`;
    const oldB = `${prefix}-old-b-`;
    await owner.query(
      `INSERT INTO idempotency_keys
         (tenant_id, key, request_hash, state, created_at, attempt_no, request_hash_version)
       SELECT $1, $2 || g::text, 'hash', 'COMPLETED', now() - interval '10 days', 1, 2
         FROM generate_series(1, 12000) AS g`,
      [tenantA, oldA],
    );
    await owner.query(
      `INSERT INTO idempotency_keys
         (tenant_id, key, request_hash, state, created_at, attempt_no, request_hash_version)
       SELECT $1, $2 || g::text, 'hash', 'COMPLETED', now() - interval '1 hour', 1, 2
         FROM generate_series(1, 50) AS g`,
      [tenantA, recentA],
    );
    await owner.query(
      `INSERT INTO idempotency_keys
         (tenant_id, key, request_hash, state, created_at, attempt_no, request_hash_version)
       SELECT $1, $2 || g::text, 'hash', 'IN_PROGRESS', now() - interval '10 days', 1, 2
         FROM generate_series(1, 5) AS g`,
      [tenantA, inprogA],
    );
    await owner.query(
      `INSERT INTO idempotency_keys
         (tenant_id, key, request_hash, state, created_at, attempt_no, request_hash_version)
       SELECT $1, $2 || g::text, 'hash', 'COMPLETED', now() - interval '10 days', 1, 2
         FROM generate_series(1, 10) AS g`,
      [tenantB, oldB],
    );

    // One direct function call is bounded to at most the requested batch (5000).
    const oneBatch = await db.withTenant(tenantA, async (client) => {
      const r = await client.query<{ deleted: number }>(
        `SELECT cleanup_idempotency_keys(interval '7 days', 5000) AS deleted`,
      );
      return Number(r.rows[0]!.deleted);
    });
    expect(oneBatch).toBe(5000);

    // purgeExpired loops the same function in 5000-row batches.
    const purged = await db.withTenant(tenantA, (client) => idem.purgeExpired(client, 7));
    expect(purged).toBe(7000);

    const count = async (tenantId: string, keyPrefix: string) =>
      Number(
        (
          await owner.query(
            `SELECT count(*)::int AS n FROM idempotency_keys WHERE tenant_id = $1 AND key LIKE $2 || '%'`,
            [tenantId, keyPrefix],
          )
        ).rows[0].n,
      );
    expect(await count(tenantA, oldA)).toBe(0);
    expect(await count(tenantA, recentA)).toBe(50);
    expect(await count(tenantA, inprogA)).toBe(5);
    // Cross-tenant isolation: tenant A's purge must not delete tenant B's keys.
    expect(await count(tenantB, oldB)).toBe(10);

    // Tenant B can purge its own old rows.
    const purgedB = await db.withTenant(tenantB, (client) => idem.purgeExpired(client, 7));
    expect(purgedB).toBe(10);
    expect(await count(tenantB, oldB)).toBe(0);
    // Tenant A's recent/in-progress rows are untouched.
    expect(await count(tenantA, recentA)).toBe(50);
    expect(await count(tenantA, inprogA)).toBe(5);
  }, 60_000);
});

describe('Idempotent-Replayed interceptor', () => {
  it('sets Idempotent-Replayed: true only when the service marked the request as a replay', async () => {
    const interceptor = new IdempotencyReplayInterceptor();
    const setHeader = vi.fn();
    const context: any = {
      switchToHttp: () => ({ getResponse: () => ({ setHeader }) }),
    };

    const replayHandler: any = {
      handle: () =>
        new Observable((subscriber) => {
          markIdempotentReplay();
          subscriber.next({ ok: true });
          subscriber.complete();
        }),
    };
    await expect(lastValueFrom(interceptor.intercept(context, replayHandler))).resolves.toEqual({
      ok: true,
    });
    expect(setHeader).toHaveBeenCalledWith('Idempotent-Replayed', 'true');

    setHeader.mockClear();
    const freshHandler: any = {
      handle: () =>
        new Observable((subscriber) => {
          subscriber.next({ ok: true });
          subscriber.complete();
        }),
    };
    await expect(lastValueFrom(interceptor.intercept(context, freshHandler))).resolves.toEqual({
      ok: true,
    });
    expect(setHeader).not.toHaveBeenCalled();

    // Error path also sets the header when a stored failure is replayed.
    setHeader.mockClear();
    const failingReplay: any = {
      handle: () =>
        new Observable((subscriber) => {
          markIdempotentReplay();
          subscriber.error(new Error('stored failure'));
        }),
    };
    await expect(lastValueFrom(interceptor.intercept(context, failingReplay))).rejects.toThrow(
      'stored failure',
    );
    expect(setHeader).toHaveBeenCalledWith('Idempotent-Replayed', 'true');
  });
});
