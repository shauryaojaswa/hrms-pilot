/**
 * Dedicated REPEATABLE READ transaction helper with an explicit, validated,
 * transaction-local tenant context (isolated from business orchestration so the
 * tenancy gate can bless exactly this one narrow context owner).
 */
import pg from 'pg';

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
