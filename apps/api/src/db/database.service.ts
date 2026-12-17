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
import { configurePgDateParsers } from '@hrms/payroll-runner';
import { loadConfig } from '../config.js';

// Postgres DATE columns are calendar dates, not instants: keep the
// 'YYYY-MM-DD' string (see packages/payroll-runner/src/dates.ts).
configurePgDateParsers();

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
  ): Promise<T> {
    if (this.scope.getStore() !== undefined) {
      throw new Error(
        'withTenant is not re-entrant — a tenant transaction is already open on this request.',
      );
    }
    // Defence in depth: the id is validated as a uuid before it is inlined
    // into the statement below.
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(tenantId)) {
      throw new Error('withTenant: tenantId must be a uuid');
    }
    return this.scope.run({ tenantId }, async () => {
      const client = await this.appPool.connect();
      try {
        await client.query(`BEGIN; SELECT set_config('app.tenant_id', '${tenantId}', true)`);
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
