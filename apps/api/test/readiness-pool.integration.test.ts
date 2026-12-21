/**
 * Readiness must not queue behind the traffic it is supposed to judge.
 *
 * The defect this locks down: `GET /health/ready` used to take a connection
 * from the SAME pool as every tenant request. Under load the probe waited
 * behind 300 users and timed out - so the load balancer marked a healthy pod
 * unready exactly when traffic was high (measured: ready p95 683 ms under
 * load while liveness, which touches no database, stayed at 110 ms).
 *
 * The fix is a dedicated probe pool. This test saturates the tenant pool with
 * real in-flight tenant transactions and then asks readiness to answer. It
 * must answer, and it must answer quickly.
 *
 * Requires: docker compose -f db/docker-compose.yml up -d
 *           node db/scripts/migrate.mjs
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { AppModule } from '../src/app.module.js';
import { DatabaseService } from '../src/db/database.service.js';

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';

const owner = new pg.Client({ connectionString: OWNER_URL });

let app: INestApplication;
let baseUrl: string;
let tenantId: string;
let db: DatabaseService;

// Small on purpose: the tenant pool must be exhaustible by a handful of
// requests, so the test proves isolation rather than luck.
const POOL_MAX = 3;

beforeAll(async () => {
  process.env.PG_POOL_MAX = String(POOL_MAX);
  await owner.connect();
  tenantId = (await owner.query(`SELECT provision_tenant('it_readiness') AS id`)).rows[0].id;

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;
  db = app.get(DatabaseService);
}, 60_000);

afterAll(async () => {
  await app?.close();
  await owner.query('SELECT purge_tenant($1)', [tenantId]);
  await owner.end();
}, 60_000);

/** Hold every tenant-pool slot open with a real tenant transaction. */
async function saturateTenantPool(): Promise<() => Promise<void>> {
  const releases: Array<() => void> = [];
  const acquired: Array<() => void> = [];
  const held: Promise<void>[] = [];
  /** How many of OUR transactions currently hold a connection. */
  let taken = 0;

  for (let i = 0; i < POOL_MAX; i++) {
    // The gate and its resolver are created UP FRONT, so a release is always
    // available for every slot we asked for.
    //
    // They used to be created inside the callback, which meant the resolver
    // only existed once the callback STARTED - and the callback only starts
    // when the pool hands it a connection. Under a parallel suite the pool
    // was sometimes already busy, so the transaction queued, the resolver was
    // never registered, and `release()` freed nothing: `await
    // Promise.all(held)` then waited for a slot that could never arrive and
    // the test hung to its timeout. It showed up as a flaky timeout in a full
    // run and as a clean pass when the file ran alone.
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    releases.push(open);

    // A separate signal for "this transaction HAS a connection now", so the
    // wait below measures OUR saturation and not somebody else's.
    let got!: () => void;
    const hasSlot = new Promise<void>((resolve) => {
      got = resolve;
    });
    acquired.push(hasSlot);

    held.push(
      db.withTenant(tenantId, async (client) => {
        taken++;
        got();
        // The slot is taken and the transaction is open. Park here until the
        // test lets go, exactly like a slow request under load.
        await gate;
        await client.query('SELECT 1');
      }),
    );
  }

  // Wait until every slot is genuinely occupied - OUR slots, counted by the
  // transactions themselves rather than by a query over the whole database,
  // which would also count another suite's connections.
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && taken < POOL_MAX) {
    await new Promise((r) => setTimeout(r, 25));
  }

  if (taken < POOL_MAX) {
    // Do NOT carry on half-saturated: the control test below would then be
    // meaningless. Release what was opened, wait for the rest to settle, and
    // fail with the reason. A clear failure beats a hang.
    for (const release of releases) release();
    await Promise.allSettled(held);
    throw new Error(
      `the tenant pool could not be saturated (${taken}/${POOL_MAX} slots held) - ` +
        'either PG_POOL_MAX was not applied to this app, or the probe pool is ' +
        'sharing the tenant pool',
    );
  }

  return async () => {
    for (const release of releases) release();
    await Promise.allSettled(held);
  };
}

describe('readiness under a saturated tenant pool', () => {
  it('answers while every tenant-pool slot is held open', async () => {
    const release = await saturateTenantPool();
    try {
      const started = performance.now();
      const response = await fetch(`${baseUrl}/health/ready`);
      const elapsed = performance.now() - started;
      const body = (await response.json()) as { status: string };

      expect(response.status).toBe(200);
      expect(body.status).toBe('ready');
      // The probe has its own pool and a 2 s connection timeout. It must not
      // wait for a tenant slot to free up.
      expect(elapsed).toBeLessThan(2000);
    } finally {
      await release();
    }
  }, 30_000);

  it('a tenant request DOES queue behind the saturated pool', async () => {
    // The control: proves the pool really was saturated, so the readiness
    // result above is isolation and not an idle database.
    const release = await saturateTenantPool();
    let tenantRequestFinished = false;
    const pending = db
      .withTenant(tenantId, async (client) => {
        await client.query('SELECT 1');
        tenantRequestFinished = true;
      })
      .catch(() => undefined);

    await new Promise((r) => setTimeout(r, 400));
    expect(tenantRequestFinished).toBe(false);

    await release();
    await pending;
    expect(tenantRequestFinished).toBe(true);
  }, 30_000);

  it('liveness never touches the database at all', async () => {
    const release = await saturateTenantPool();
    try {
      const response = await fetch(`${baseUrl}/health`);
      expect(response.status).toBe(200);
      const body = (await response.json()) as { status: string };
      expect(body.status).toBe('ok');
    } finally {
      await release();
    }
  }, 30_000);
});
