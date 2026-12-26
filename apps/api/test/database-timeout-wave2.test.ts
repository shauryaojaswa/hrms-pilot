/**
 * Wave 2 — DatabaseService transaction timeouts, isolation levels, read-only
 * transactions and RLS isolation with options. Real Postgres integration test.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import {
  DatabaseService,
  resolveTenantTxOptions,
} from '../src/db/database.service.js';

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';

const owner = new pg.Client({ connectionString: OWNER_URL });
let db: DatabaseService;
let tenantA: string;
let tenantB: string;
let lockedPackId: string;
let versionCounter = 0;

async function seedPack(tenantId: string, label: string): Promise<string> {
  versionCounter += 1;
  const version = `wave2-${label}-${Date.now()}-${versionCounter}`;
  const r = await owner.query<{ id: string }>(
    `INSERT INTO rule_packs (tenant_id, code, state, version, effective_from, payload)
     VALUES ($1, 'PT', 'MH', $2, '2026-01-01', '{}'::jsonb)
     RETURNING id`,
    [tenantId, version],
  );
  return r.rows[0]!.id;
}

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant('it_wave2_tx_a') AS id`)).rows[0].id;
  tenantB = (await owner.query(`SELECT provision_tenant('it_wave2_tx_b') AS id`)).rows[0].id;
  lockedPackId = await seedPack(tenantA, 'lock');
  await seedPack(tenantB, 'b');
  db = new DatabaseService();
}, 60_000);

afterAll(async () => {
  await db?.onModuleDestroy().catch(() => undefined);
  await owner.query('SELECT purge_tenant($1)', [tenantA]).catch(() => undefined);
  await owner.query('SELECT purge_tenant($1)', [tenantB]).catch(() => undefined);
  await owner.end();
}, 60_000);

describe('DatabaseService transaction options', () => {
  it('validates option/env values before opening a transaction', () => {
    expect(resolveTenantTxOptions({}, {})).toEqual({
      isolationLevel: 'READ COMMITTED',
      readOnly: false,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 5_000,
    });
    expect(
      resolveTenantTxOptions(
        { isolationLevel: 'REPEATABLE READ', readOnly: true, statementTimeoutMs: 0, lockTimeoutMs: 250 },
        {},
      ),
    ).toEqual({
      isolationLevel: 'REPEATABLE READ',
      readOnly: true,
      statementTimeoutMs: 0,
      lockTimeoutMs: 250,
    });
    expect(() => resolveTenantTxOptions({ statementTimeoutMs: -1 }, {})).toThrow(RangeError);
    expect(() => resolveTenantTxOptions({ statementTimeoutMs: 600_001 }, {})).toThrow(RangeError);
    expect(() => resolveTenantTxOptions({ statementTimeoutMs: 1.5 }, {})).toThrow(RangeError);
    expect(() => resolveTenantTxOptions({ lockTimeoutMs: 600_001 }, {})).toThrow(RangeError);
    expect(() =>
      resolveTenantTxOptions({ isolationLevel: 'SERIALIZABLE; DROP TABLE x' as any }, {}),
    ).toThrow(RangeError);
    expect(() =>
      resolveTenantTxOptions({}, { API_TX_STATEMENT_TIMEOUT_MS: 'abc' }),
    ).toThrow(RangeError);
    expect(() =>
      resolveTenantTxOptions({}, { API_TX_STATEMENT_TIMEOUT_MS: '900000' }),
    ).toThrow(RangeError);
  });

  it('statement timeout rejects a slow query with 57014 in <1s, rolls back, and leaves the pool healthy', async () => {
    await expect(
      db.withTenant(tenantA, async () => 'never', { statementTimeoutMs: 600_001 }),
    ).rejects.toThrow(RangeError);

    const started = Date.now();
    const err = await db
      .withTenant(tenantA, (client) => client.query('SELECT pg_sleep(2)'), {
        statementTimeoutMs: 150,
      })
      .catch((error: unknown) => error);
    const elapsed = Date.now() - started;
    expect((err as { code?: string }).code).toBe('57014');
    expect(elapsed).toBeLessThan(1000);

    for (let i = 0; i < 20; i += 1) {
      const row = await db.withTenant(tenantA, async (client) => {
        const r = await client.query<{ tenant: string; employee: string }>(
          `SELECT current_setting('app.tenant_id', true)::text AS tenant,
                  current_setting('app.employee_id', true)::text AS employee`,
        );
        return r.rows[0]!;
      });
      expect(row.tenant).toBe(tenantA);
      expect(row.employee).toBe('');
    }
  }, 30_000);

  it('lock timeout rejects a blocked row lock with 55P03 in <1s; retry succeeds after holder commits', async () => {
    await owner.query('BEGIN');
    try {
      await owner.query('SELECT id FROM rule_packs WHERE tenant_id = $1 AND id = $2 FOR UPDATE', [
        tenantA,
        lockedPackId,
      ]);
      const started = Date.now();
      const err = await db
        .withTenant(
          tenantA,
          (client) =>
            client.query('SELECT id FROM rule_packs WHERE tenant_id = $1 AND id = $2 FOR UPDATE', [
              tenantA,
              lockedPackId,
            ]),
          { lockTimeoutMs: 200 },
        )
        .catch((error: unknown) => error);
      expect((err as { code?: string }).code).toBe('55P03');
      expect(Date.now() - started).toBeLessThan(1000);
    } finally {
      await owner.query('ROLLBACK');
    }

    const retried = await db.withTenant(
      tenantA,
      (client) =>
        client.query<{ id: string }>(
          'SELECT id FROM rule_packs WHERE tenant_id = $1 AND id = $2 FOR UPDATE',
          [tenantA, lockedPackId],
        ),
      { lockTimeoutMs: 1000 },
    );
    expect(retried.rows[0]?.id).toBe(lockedPackId);
  }, 30_000);

  it('REPEATABLE READ sees a consistent snapshot across a concurrent committed write; default READ COMMITTED sees it', async () => {
    const countA = async (client: pg.PoolClient): Promise<number> =>
      Number(
        (
          await client.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM rule_packs WHERE tenant_id = $1`,
            [tenantA],
          )
        ).rows[0]!.n,
      );

    const rr = await db.withTenant(
      tenantA,
      async (client) => {
        const first = await countA(client);
        await seedPack(tenantA, 'rr-concurrent');
        const second = await countA(client);
        return { first, second };
      },
      { isolationLevel: 'REPEATABLE READ' },
    );
    expect(rr.second).toBe(rr.first);

    const rc = await db.withTenant(tenantA, async (client) => {
      const first = await countA(client);
      await seedPack(tenantA, 'rc-concurrent');
      const second = await countA(client);
      return { first, second };
    });
    expect(rc.second).toBe(rc.first + 1);
  }, 30_000);

  it('readOnly option makes writes fail with read_only_sql_transaction and still enforces RLS', async () => {
    const read = await db.withTenant(
      tenantA,
      async (client) => {
        const r = await client.query<{ tenant_id: string }>(
          `SELECT DISTINCT tenant_id::text AS tenant_id FROM rule_packs`,
        );
        return r.rows.map((row) => row.tenant_id);
      },
      { isolationLevel: 'REPEATABLE READ', readOnly: true, statementTimeoutMs: 5000, lockTimeoutMs: 1000 },
    );
    expect(read.length).toBeGreaterThan(0);
    expect(read.every((id) => id === tenantA)).toBe(true);
    expect(read).not.toContain(tenantB);

    const writeErr = await db
      .withTenant(
        tenantA,
        (client) =>
          client.query(
            `INSERT INTO rule_packs (tenant_id, code, version, effective_from, payload)
             VALUES ($1, 'PT', $2, '2026-01-01', '{}'::jsonb)`,
            [tenantA, `readonly-${Date.now()}`],
          ),
        { readOnly: true },
      )
      .catch((error: unknown) => error);
    expect((writeErr as { code?: string }).code).toBe('25006');
  }, 30_000);
});
