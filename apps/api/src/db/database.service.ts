/**
 * The database gateway.
 *
 * Two pools, one rule:
 *   • the APP pool is exposed ONLY through withTenant() — every query runs in a
 *     transaction with `app.tenant_id` set locally, so Postgres' row-level
 *     security decides what the query can see. There is no way to reach the app
 *     pool without a tenant context.
 *   • withSelf() is the same transaction with ONE more setting,
 *     `app.employee_id`: the second dimension of the principal, which narrows
 *     the visible rows to a single employee. It is used on the self-service
 *     surface only, because a manager reading a report's attendance is a
 *     legitimate widening and must not be narrowed by accident.
 *   • the OWNER pool is for platform operations only (provisioning a tenant,
 *     seeding global rule-packs). It bypasses RLS and must never see payroll
 *     data.
 */
import { Injectable } from '@nestjs/common';
import type { OnModuleDestroy } from '@nestjs/common';
import { AsyncLocalStorage } from 'node:async_hooks';
import pg from 'pg';
import { configurePgDateParsers } from '@hrms/payroll-runner';
import { loadConfig } from '../config.js';
import { log } from '../common/logging.js';

// Postgres DATE columns are calendar dates, not instants: keep the
// 'YYYY-MM-DD' string (see packages/payroll-runner/src/dates.ts).
configurePgDateParsers();

export type TenantIsolationLevel = 'READ COMMITTED' | 'REPEATABLE READ' | 'SERIALIZABLE';

/**
 * Per-transaction options for withTenant / withSelf. All optional: existing
 * two-argument callers keep the READ COMMITTED default and env-configured
 * bounded statement/lock timeouts.
 */
export interface TenantTxOptions {
  isolationLevel?: TenantIsolationLevel;
  readOnly?: boolean;
  /** Largest 600_000 ms (10 minutes). 0 disables the server timeout. */
  statementTimeoutMs?: number;
  /** Largest 600_000 ms (10 minutes). 0 disables the lock timeout. */
  lockTimeoutMs?: number;
}

const ISOLATION_SQL: Readonly<Record<TenantIsolationLevel, string>> = {
  'READ COMMITTED': 'READ COMMITTED',
  'REPEATABLE READ': 'REPEATABLE READ',
  SERIALIZABLE: 'SERIALIZABLE',
};

const MAX_TX_TIMEOUT_MS = 600_000;
const DEFAULT_STATEMENT_TIMEOUT_MS = 30_000;
const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function validateTimeoutMs(name: string, value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_TX_TIMEOUT_MS) {
    throw new RangeError(`${name} must be an integer between 0 and ${MAX_TX_TIMEOUT_MS} ms`);
  }
  return value;
}

function timeoutFromEnv(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  if (!/^\d+$/.test(raw)) {
    throw new RangeError(`${name} must be an integer between 0 and ${MAX_TX_TIMEOUT_MS} ms`);
  }
  return validateTimeoutMs(name, Number(raw));
}

export interface ResolvedTenantTxOptions {
  isolationLevel: TenantIsolationLevel;
  readOnly: boolean;
  statementTimeoutMs: number;
  lockTimeoutMs: number;
}

/** Validate options BEFORE BEGIN/pool checkout; fixed allow-lists only. */
export function resolveTenantTxOptions(
  opts: TenantTxOptions = {},
  env: NodeJS.ProcessEnv = process.env,
): ResolvedTenantTxOptions {
  const isolationLevel = opts.isolationLevel ?? 'READ COMMITTED';
  if (!Object.prototype.hasOwnProperty.call(ISOLATION_SQL, isolationLevel)) {
    throw new RangeError(`unsupported transaction isolation level: ${String(isolationLevel)}`);
  }
  if (opts.readOnly !== undefined && typeof opts.readOnly !== 'boolean') {
    throw new TypeError('readOnly must be a boolean');
  }
  const statementTimeoutMs =
    opts.statementTimeoutMs !== undefined
      ? validateTimeoutMs('statementTimeoutMs', opts.statementTimeoutMs)
      : timeoutFromEnv(env, 'API_TX_STATEMENT_TIMEOUT_MS', DEFAULT_STATEMENT_TIMEOUT_MS);
  const lockTimeoutMs =
    opts.lockTimeoutMs !== undefined
      ? validateTimeoutMs('lockTimeoutMs', opts.lockTimeoutMs)
      : timeoutFromEnv(env, 'API_TX_LOCK_TIMEOUT_MS', DEFAULT_LOCK_TIMEOUT_MS);
  return { isolationLevel, readOnly: opts.readOnly ?? false, statementTimeoutMs, lockTimeoutMs };
}

@Injectable()
export class DatabaseService implements OnModuleDestroy {
  private readonly appPool: pg.Pool;
  private readonly ownerPool: pg.Pool;
  /**
   * Readiness has its own tiny pool. Sharing the tenant pool meant a readiness
   * probe queued behind 300 users and timed out - marking a healthy pod unready
   * exactly when traffic was high (measured: ready p95 683 ms under load while
   * liveness stayed at 110 ms).
   */
  private readonly probePool: pg.Pool;
  /**
   * Tracks the tenant transaction currently in flight on this async chain.
   *
   * `employeeId` is present only inside a SELF transaction (`withSelf`): the
   * second dimension of the principal. It is absent from an ordinary tenant
   * transaction, and absent means "not narrowed to one employee".
   */
  private readonly scope = new AsyncLocalStorage<{ tenantId: string; employeeId?: string }>();

  constructor() {
    const config = loadConfig();
    this.appPool = new pg.Pool({
      connectionString: config.appDatabaseUrl,
      max: config.poolMax,
      application_name: 'hrms-api',
    });
    this.ownerPool = new pg.Pool({
      connectionString: config.ownerDatabaseUrl,
      max: 2,
      application_name: 'hrms-api-owner',
    });
    this.probePool = new pg.Pool({
      connectionString: config.appDatabaseUrl,
      max: 2,
      application_name: 'hrms-api-probe',
      // A probe that cannot get a connection in 2 s is not ready; waiting
      // behind the request queue would report the queue, not the database.
      connectionTimeoutMillis: 2000,
      // NO `statement_timeout` HERE.
      //
      // `pg` sends `statement_timeout` as a STARTUP PARAMETER, and the
      // pooler refuses it:
      //
      //   ERROR: unsupported startup parameter: statement_timeout (08P01)
      //
      // So every connection this pool opened failed, the readiness probe
      // answered 503, the load balancer marked the task unhealthy, and the
      // deployed API was never ready - while every real request worked,
      // because the request pool does not set it.
      //
      // The bound on the probe's QUERY is `query_timeout` instead, which pg
      // enforces on the client: it never reaches the wire, so the pooler
      // never sees it, and it actually bounds the query instead of merely
      // describing it.
      query_timeout: 2000,
    });
    // A pool with no 'error' listener is a process that dies on an idle
    // connection error: node emits the error on the pool, nobody handles it,
    // and the process exits. An idle client error is routine (the server
    // closes an idle connection); it must be logged, not fatal.
    for (const [name, pool] of [
      ['app', this.appPool],
      ['owner', this.ownerPool],
      ['probe', this.probePool],
    ] as const) {
      pool.on('error', (error: Error) => {
        log('error', 'database pool error', { pool: name, message: error.message });
      });
    }
  }

  /**
   * Run a unit of work inside a transaction with the tenant context set.
   *
   * `set_config(..., true)` is transaction-local — the setting disappears at
   * COMMIT/ROLLBACK, so a pooled connection can never leak a tenant context
   * into the next request.
   *
   * The BEGIN and the context set go out as ONE round trip: on a laptop with
   * Docker's network bridge a round trip is tens of milliseconds, and the
   * request path should not pay for more trips than it needs.
   *
   * NOT re-entrant: calling withTenant inside withTenant would open a second
   * transaction on a second connection while the first is still open, and the
   * inner one would commit independently. That is almost always a bug, so it
   * throws instead of quietly doing the wrong thing.
   */
  async withTenant<T>(
    tenantId: string,
    fn: (client: pg.PoolClient) => Promise<T>,
    opts?: TenantTxOptions,
  ): Promise<T> {
    if (this.scope.getStore() !== undefined) {
      throw new Error(
        'withTenant is not re-entrant — a tenant transaction is already open on this request.',
      );
    }
    // Defence in depth: the id is validated as a uuid before it is inlined
    // into the statement below.
    if (!UUID_PATTERN.test(tenantId)) {
      throw new Error('withTenant: tenantId must be a uuid');
    }
    // Validate timeouts/isolation BEFORE taking a connection or opening BEGIN.
    const tx = resolveTenantTxOptions(opts);
    return this.scope.run({ tenantId }, async () => {
      const client = await this.appPool.connect();
      let rollbackFailed = false;
      try {
        // SET TRANSACTION must be the first statement after BEGIN. The
        // isolation keyword comes from a fixed allow-list and the mode from a
        // boolean, never from raw caller text.
        await client.query(
          `BEGIN; SET TRANSACTION ISOLATION LEVEL ${ISOLATION_SQL[tx.isolationLevel]}, ${
            tx.readOnly ? 'READ ONLY' : 'READ WRITE'
          }`,
        );
        // Parameterised transaction-local settings (set_config third arg true
        // = SET LOCAL). Explicitly clear employee scope so a pooled connection
        // never carries a previous withSelf narrowing into withTenant.
        await client.query(
          `SELECT set_config('app.tenant_id', $1, true),
                  set_config('app.employee_id', $2, true),
                  set_config('statement_timeout', $3, true),
                  set_config('lock_timeout', $4, true)`,
          [tenantId, '', String(tx.statementTimeoutMs), String(tx.lockTimeoutMs)],
        );
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        try {
          await client.query('ROLLBACK');
        } catch {
          // A connection that cannot even roll back must be discarded by the
          // pool, not returned with an aborted transaction.
          rollbackFailed = true;
        }
        throw error;
      } finally {
        client.release(rollbackFailed || undefined);
      }
    });
  }

  /** The tenant whose transaction is currently open, if any. */
  currentTenantId(): string | null {
    return this.scope.getStore()?.tenantId ?? null;
  }

  /**
   * The employee whose transaction is currently open, if any.
   *
   * Null outside a `withSelf` transaction - which is the ADMIN case: an
   * ordinary tenant transaction is not narrowed to one employee.
   */
  currentEmployeeId(): string | null {
    return this.scope.getStore()?.employeeId ?? null;
  }

  /**
   * Run a unit of work inside a transaction with the tenant context AND the
   * employee context set.
   *
   * THE SECOND DIMENSION OF THE PRINCIPAL.
   *
   * `withTenant` says WHO may call: a tenant. It cannot say WHOSE record this
   * call is about, because "this employee and nothing else" is a narrowing
   * constraint and the tenant context is a widening one. `withSelf` adds the
   * narrowing: `app.employee_id` is set alongside `app.tenant_id`, and the
   * row-level-security policies that AND the self predicate then let the
   * transaction see only that employee's rows - even if the service forgets
   * its WHERE clause.
   *
   * The rules are the same as `withTenant`, because it is the same kind of
   * transaction:
   *
   *   * `set_config(..., true)` is transaction-local, so a pooled connection
   *     can never leak one request's employee into the next request's query.
   *   * The BEGIN and the context set go out as ONE round trip.
   *   * NOT re-entrant: a transaction inside a transaction would open a
   *     second connection while the first is still open.
   *
   * The employee id is validated as a uuid before it is inlined into the
   * statement, exactly as the tenant id is.
   */
  async withSelf<T>(
    tenantId: string,
    employeeId: string,
    fn: (client: pg.PoolClient) => Promise<T>,
    opts?: TenantTxOptions,
  ): Promise<T> {
    if (this.scope.getStore() !== undefined) {
      throw new Error(
        'withSelf is not re-entrant — a tenant transaction is already open on this request.',
      );
    }
    // Defence in depth: both ids are validated as uuids before they are
    // passed as parameters into the statements below.
    if (!UUID_PATTERN.test(tenantId)) {
      throw new Error('withSelf: tenantId must be a uuid');
    }
    if (!UUID_PATTERN.test(employeeId)) {
      throw new Error('withSelf: employeeId must be a uuid');
    }
    const tx = resolveTenantTxOptions(opts);
    return this.scope.run({ tenantId, employeeId }, async () => {
      const client = await this.appPool.connect();
      let rollbackFailed = false;
      try {
        await client.query(
          `BEGIN; SET TRANSACTION ISOLATION LEVEL ${ISOLATION_SQL[tx.isolationLevel]}, ${
            tx.readOnly ? 'READ ONLY' : 'READ WRITE'
          }`,
        );
        await client.query(
          `SELECT set_config('app.tenant_id', $1, true),
                  set_config('app.employee_id', $2, true),
                  set_config('statement_timeout', $3, true),
                  set_config('lock_timeout', $4, true)`,
          [tenantId, employeeId, String(tx.statementTimeoutMs), String(tx.lockTimeoutMs)],
        );
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        try {
          await client.query('ROLLBACK');
        } catch {
          rollbackFailed = true;
        }
        throw error;
      } finally {
        client.release(rollbackFailed || undefined);
      }
    });
  }

  /** Platform-level work with the owner role. No tenant data belongs here. */
  async withPlatform<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.ownerPool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Run a unit of work as the app role with a tenant context AND an identity
   * setting.
   *
   * Creating a session needs both: the INSERT policy wants the tenant in
   * context, and the RETURNING clause re-checks the SELECT policy, which
   * wants the session id in context. A row that the caller may not read
   * cannot be returned, so the caller has to be the identity it just created.
   */
  async withTenantIdentity<T>(
    tenantId: string,
    settings: { sessionId?: string; oauthState?: string },
    fn: (client: pg.PoolClient) => Promise<T>,
  ): Promise<T> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(tenantId)) {
      throw new Error('withTenantIdentity: tenantId must be a uuid');
    }
    const client = await this.appPool.connect();
    try {
      await client.query(`BEGIN; SELECT set_config('app.tenant_id', '${tenantId}', true)`);
      if (settings.sessionId !== undefined) {
        await client.query(`SELECT set_config('app.session_id', $1, true)`, [settings.sessionId]);
      }
      if (settings.oauthState !== undefined) {
        await client.query(`SELECT set_config('app.oauth_state', $1, true)`, [settings.oauthState]);
      }
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Run a unit of work as the app role with an IDENTITY setting and no
   * tenant context.
   *
   * The session store needs this: a session id IS the credential, so the row
   * it names is the only row the app role may see. The setting is
   * transaction-local, exactly like the tenant context, so a pooled
   * connection can never carry an identity into the next request.
   *
   * `app.tenant_id` is deliberately NOT set: a tenant context is never enough
   * to read a session, and setting it would let the session rows be reached
   * through the ordinary tenant policy as well.
   */
  async withIdentity<T>(
    settings: { sessionId?: string; oauthState?: string },
    fn: (client: pg.PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await this.appPool.connect();
    try {
      await client.query('BEGIN');
      if (settings.sessionId !== undefined) {
        await client.query(`SELECT set_config('app.session_id', $1, true)`, [settings.sessionId]);
      }
      if (settings.oauthState !== undefined) {
        await client.query(`SELECT set_config('app.oauth_state', $1, true)`, [settings.oauthState]);
      }
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Readiness probe — the app role may connect, but sees nothing without a
   * tenant. `SELECT 1` touches no table, so no tenant context is needed.
   *
   * The bound is the probe pool's `query_timeout`: pg enforces it on the
   * client, so it never becomes a startup parameter the pooler would refuse,
   * and it really does cut the query off. (A per-query `statement_timeout`
   * would do neither: `pg` ignores unknown query-config keys silently, so
   * the probe would have run unbounded while appearing to be bounded.)
   */
  async ping(): Promise<boolean> {
    const client = await this.probePool.connect();
    try {
      await client.query('SELECT 1');
      return true;
    } finally {
      client.release();
    }
  }

  async onModuleDestroy(): Promise<void> {
    await Promise.all([this.appPool.end(), this.ownerPool.end(), this.probePool.end()]);
  }
}
