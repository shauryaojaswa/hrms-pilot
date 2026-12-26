/**
 * Wave 2 — bounded batched rate_limit_buckets retention against real Postgres.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const APP_URL =
  process.env.APP_DATABASE_URL ?? 'postgres://hrms_app:hrms_app_dev_only@localhost:55432/hrms';

const owner = new pg.Client({ connectionString: OWNER_URL });
const app = new pg.Client({ connectionString: APP_URL });
let tenantA: string;
let tenantB: string;
let bucketName: string;

beforeAll(async () => {
  await owner.connect();
  await app.connect();
  tenantA = (await owner.query(`SELECT provision_tenant('it_wave2_rl_a') AS id`)).rows[0].id;
  tenantB = (await owner.query(`SELECT provision_tenant('it_wave2_rl_b') AS id`)).rows[0].id;
  bucketName = `wave2rl_${Date.now()}`;
}, 30_000);

afterAll(async () => {
  await owner
    .query('DELETE FROM rate_limit_buckets WHERE bucket = $1', [bucketName])
    .catch(() => undefined);
  await owner.query('SELECT purge_tenant($1)', [tenantA]).catch(() => undefined);
  await owner.query('SELECT purge_tenant($1)', [tenantB]).catch(() => undefined);
  await app.end().catch(() => undefined);
  await owner.end();
}, 30_000);

describe('rate limit bucket retention', () => {
  it('deletes old buckets in bounded 5000-row batches, keeps recent rows, and preserves RLS isolation', async () => {
    // Old rows: 12,000 tenant A + 1,000 tenant B + 500 global (tenant_id NULL).
    await owner.query(
      `INSERT INTO rate_limit_buckets (tenant_id, bucket, key, window_start, count)
       SELECT $1, $2, 'old-a-' || g::text, now() - interval '10 days', 1
         FROM generate_series(1, 12000) AS g`,
      [tenantA, bucketName],
    );
    await owner.query(
      `INSERT INTO rate_limit_buckets (tenant_id, bucket, key, window_start, count)
       SELECT $1, $2, 'old-b-' || g::text, now() - interval '10 days', 1
         FROM generate_series(1, 1000) AS g`,
      [tenantB, bucketName],
    );
    await owner.query(
      `INSERT INTO rate_limit_buckets (tenant_id, bucket, key, window_start, count)
       SELECT NULL, $1, 'old-null-' || g::text, now() - interval '10 days', 1
         FROM generate_series(1, 500) AS g`,
      [bucketName],
    );
    // Recent rows: 100 tenant A + 10 tenant B + 5 global.
    await owner.query(
      `INSERT INTO rate_limit_buckets (tenant_id, bucket, key, window_start, count)
       SELECT $1, $2, 'recent-a-' || g::text, now(), 1
         FROM generate_series(1, 100) AS g`,
      [tenantA, bucketName],
    );
    await owner.query(
      `INSERT INTO rate_limit_buckets (tenant_id, bucket, key, window_start, count)
       SELECT $1, $2, 'recent-b-' || g::text, now(), 1
         FROM generate_series(1, 10) AS g`,
      [tenantB, bucketName],
    );
    await owner.query(
      `INSERT INTO rate_limit_buckets (tenant_id, bucket, key, window_start, count)
       SELECT NULL, $1, 'recent-null-' || g::text, now(), 1
         FROM generate_series(1, 5) AS g`,
      [bucketName],
    );

    const batches: number[] = [];
    let totalDeleted = 0;
    for (let i = 0; i < 20; i += 1) {
      const { rows } = await app.query<{ n: number }>(
        `SELECT cleanup_rate_limit_buckets(interval '9 days', 5000) AS n`,
      );
      const deleted = Number(rows[0]!.n);
      batches.push(deleted);
      totalDeleted += deleted;
      expect(deleted, `batch ${i}`).toBeLessThanOrEqual(5000);
      if (deleted === 0) break;
    }
    expect(batches[0]).toBe(5000);
    // 12,000 + 1,000 + 500 old rows = 13,500; each non-empty batch <= 5000.
    expect(batches.filter((n) => n > 0).length).toBeLessThanOrEqual(5);
    expect(totalDeleted).toBeGreaterThanOrEqual(13_500);
    expect(batches.every((n) => n <= 5000)).toBe(true);

    const oldLeft = await owner.query(
      `SELECT count(*)::int AS n FROM rate_limit_buckets
        WHERE bucket = $1 AND (key LIKE 'old-a-%' OR key LIKE 'old-b-%' OR key LIKE 'old-null-%')`,
      [bucketName],
    );
    expect(oldLeft.rows[0].n).toBe(0);
    const recentLeft = await owner.query(
      `SELECT count(*)::int AS n FROM rate_limit_buckets WHERE bucket = $1 AND key LIKE 'recent-%'`,
      [bucketName],
    );
    expect(recentLeft.rows[0].n).toBe(115);

    // The function caps an oversized batch request at 10,000 rows.
    await owner.query(
      `INSERT INTO rate_limit_buckets (tenant_id, bucket, key, window_start, count)
       SELECT $1, $2, 'clamp-' || g::text, now() - interval '10 days', 1
         FROM generate_series(1, 15) AS g`,
      [tenantA, bucketName],
    );
    const clamped = await app.query<{ n: number }>(
      `SELECT cleanup_rate_limit_buckets(interval '9 days', 999999) AS n`,
    );
    expect(Number(clamped.rows[0]!.n)).toBeGreaterThanOrEqual(15);
    expect(Number(clamped.rows[0]!.n)).toBeLessThanOrEqual(10000);

    // RLS: hrms_app scoped to tenant A sees A's recent rows but none of B's.
    await app.query('BEGIN');
    try {
      await app.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantA]);
      const visibleA = await app.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM rate_limit_buckets
          WHERE bucket = $1 AND tenant_id = $2`,
        [bucketName, tenantA],
      );
      expect(visibleA.rows[0]!.n).toBe(100);
      const hiddenB = await app.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM rate_limit_buckets
          WHERE bucket = $1 AND tenant_id = $2`,
        [bucketName, tenantB],
      );
      expect(hiddenB.rows[0]!.n).toBe(0);
    } finally {
      await app.query('ROLLBACK');
    }
  }, 60_000);
});
