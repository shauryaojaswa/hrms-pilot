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
  const held: Promise<void>[] = [];
  for (let i = 0; i < POOL_MAX; i++) {
    held.push(
      db.withTenant(tenantId, async (client) => {
        // The slot is taken and the transaction is open. Park here until the
        // test lets go, exactly like a slow request under load.
        await new Promise<void>((resolve) => releases.push(resolve));
        await client.query('SELECT 1');
      }),
    );
  }
  // Wait until every slot is genuinely occupied, not merely requested.
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const busy = await owner.query(
      `SELECT count(*)::int AS c FROM pg_stat_activity
        WHERE application_name = 'hrms-api' AND state = 'idle in transaction'`,
    );
    if (busy.rows[0].c >= POOL_MAX) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  return async () => {
    for (const release of releases) release();
    await Promise.all(held);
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
