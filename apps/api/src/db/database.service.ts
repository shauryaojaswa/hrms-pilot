/**
 * The database gateway.
 *
 * Two pools, one rule:
 *   • the APP pool is exposed ONLY through withTenant() — every query runs in a
 *     transaction with `app.tenant_id` set locally, so Postgres' row-level
 *     security decides what the query can see. There is no way to reach the app
 *     pool without a tenant context.
 *   • the OWNER pool is for platform operations only (provisioning a tenant,
 *     seeding global rule-packs). It bypasses RLS and must never see payroll
 *     data.
 */
import { Injectable } from '@nestjs/common';
import type { OnModuleDestroy } from '@nestjs/common';
import { AsyncLocalStorage } from 'node:async_hooks';
import pg from 'pg';
import { loadConfig } from '../config.js';

// Postgres DATE → plain 'YYYY-MM-DD' string.
//
// By default node-postgres parses DATE columns into JavaScript Date objects,
// which then render as 'Tue Dec 31 2019 05:30:00 GMT+0530' under the local time
// zone. The engine compares dates as ISO strings; a Date object would silently
// produce "0 days in service". Every date in this system is a calendar date,
// never an instant — so parse it as the string Postgres sent.
pg.types.setTypeParser(pg.types.builtins.DATE, (value) => value);
pg.types.setTypeParser(pg.types.builtins.TIMESTAMPTZ, (value) => new Date(value));

@Injectable()
export class DatabaseService implements OnModuleDestroy {
  private readonly appPool: pg.Pool;
  private readonly ownerPool: pg.Pool;
  /** Tracks the tenant transaction currently in flight on this async chain. */
  private readonly scope = new AsyncLocalStorage<{ tenantId: string }>();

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
  }

  /**
   * Run a unit of work inside a transaction with the tenant context set.
   *
   * `set_config(..., true)` is transaction-local — the setting disappears at
   * COMMIT/ROLLBACK, so a pooled connection can never leak a tenant context
   * into the next request.
   *
   * NOT re-entrant: calling withTenant inside withTenant would open a second
   * transaction on a second connection while the first is still open, and the
   * inner one would commit independently. That is almost always a bug, so it
   * throws instead of quietly doing the wrong thing.
   */
  async withTenant<T>(
    tenantId: string,
    fn: (client: pg.PoolClient) => Promise<T>,
  ): Promise<T> {
    if (this.scope.getStore() !== undefined) {
      throw new Error(
        'withTenant is not re-entrant — a tenant transaction is already open on this request.',
      );
    }
    return this.scope.run({ tenantId }, async () => {
      const client = await this.appPool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    });
  }

  /** The tenant whose transaction is currently open, if any. */
  currentTenantId(): string | null {
    return this.scope.getStore()?.tenantId ?? null;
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
   * Readiness probe — the app role may connect, but sees nothing without a
   * tenant. `SELECT 1` touches no table, so no tenant context is needed.
   */
  async ping(): Promise<boolean> {
    const client = await this.appPool.connect();
    try {
      await client.query('SELECT 1');
      return true;
    } finally {
      client.release();
    }
  }

  async onModuleDestroy(): Promise<void> {
    await Promise.all([this.appPool.end(), this.ownerPool.end()]);
  }
}
