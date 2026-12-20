/**
 * A session row belongs to its tenant.
 *
 * A session id is the credential — whoever presents it is the user — but it is
 * not a GLOBAL credential. `app_sessions_select` and `app_sessions_delete`
 * keyed on `session_id = app_current_session()` alone, and `app.session_id` is
 * a GUC the caller sets for ITSELF. So a transaction with NO tenant context
 * at all could read another tenant's session row — its tenant, its user and
 * its roles — and delete it.
 *
 * This file proves both directions:
 *   1. INSIDE the session's own tenant, the row is visible and deletable;
 *   2. OUTSIDE it — another tenant's context, or no context at all — the row
 *      is invisible and cannot be deleted.
 *
 * It also proves that the SIGN-IN FLOW still works: the store resolves a
 * session by its id when there is no tenant context yet (the tenant is what
 * the session row says), and that exchange is the one sanctioned path.
 *
 * Requires: docker compose -f db/docker-compose.yml up -d
 *           npm run db:migrate
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { AppModule } from '../src/app.module.js';
import { PostgresSessionStore } from '../src/session/session.store.js';

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const APP_URL =
  process.env.APP_DATABASE_URL ?? 'postgres://hrms_app:hrms_app_dev_only@localhost:55432/hrms';

const owner = new pg.Client({ connectionString: OWNER_URL });
const appPool = new pg.Pool({ connectionString: APP_URL, max: 2 });

let nest: INestApplication;
let store: PostgresSessionStore;
let tenantA: string;
let tenantB: string;
let userA: string;

const SESSION_A = 'scope-session-a';
const SESSION_B = 'scope-session-b';

/** Run SQL as the APP role with a tenant context (and optionally a session id). */
async function asApp(
  tenantId: string | null,
  fn: (client: pg.PoolClient) => Promise<void>,
  sessionId?: string,
): Promise<void> {
  const client = await appPool.connect();
  try {
    await client.query('BEGIN');
    if (tenantId !== null) {
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
    }
    if (sessionId !== undefined) {
      await client.query(`SELECT set_config('app.session_id', $1, true)`, [sessionId]);
    }
    await fn(client);
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
  }
}

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant('it_sessionscope_a') AS id`)).rows[0].id;
  tenantB = (await owner.query(`SELECT provision_tenant('it_sessionscope_b') AS id`)).rows[0].id;
  userA = (await owner.query(`SELECT gen_random_uuid() AS id`)).rows[0].id;

  await owner.query(
    `INSERT INTO app_sessions (session_id, tenant_id, user_id, roles, expires_at)
     VALUES ($1, $2, $3, '["payroll.view"]'::jsonb, now() + interval '1 hour'),
            ($4, $5, $3, '["payroll.approve"]'::jsonb, now() + interval '1 hour')`,
    [SESSION_A, tenantA, userA, SESSION_B, tenantB],
  );

  nest = await NestFactory.create(AppModule, { logger: false });
  await nest.init();
  store = nest.get(PostgresSessionStore);
}, 120_000);

afterAll(async () => {
  await owner.query('SELECT purge_tenant($1)', [tenantA]).catch(() => undefined);
  await owner.query('SELECT purge_tenant($1)', [tenantB]).catch(() => undefined);
  await nest?.close();
  await appPool.end().catch(() => undefined);
  await owner.end().catch(() => undefined);
});

describe('a session row is visible only inside its own tenant', () => {
  it('is visible to its own tenant', async () => {
    await asApp(
      tenantA,
      async (c) => {
        const rows = await c.query(
          `SELECT session_id, tenant_id FROM app_sessions WHERE session_id = $1`,
          [SESSION_A],
        );
        expect(rows.rows).toHaveLength(1);
        expect(rows.rows[0].tenant_id).toBe(tenantA);
      },
      SESSION_A,
    );
  });

  it('is invisible to another tenant, even with the session id', async () => {
    await asApp(
      tenantB,
      async (c) => {
        const rows = await c.query(
          `SELECT session_id, tenant_id, roles FROM app_sessions WHERE session_id = $1`,
          [SESSION_A],
        );
        expect(rows.rows).toHaveLength(0);
      },
      SESSION_A,
    );
  });

  it('is invisible with no tenant context at all, even with the session id', async () => {
    await asApp(
      null,
      async (c) => {
        const rows = await c.query(
          `SELECT session_id, tenant_id, roles FROM app_sessions WHERE session_id = $1`,
          [SESSION_A],
        );
        expect(rows.rows).toHaveLength(0);
      },
      SESSION_A,
    );
  });

  it('cannot be deleted from another tenant, nor with no context', async () => {
    await asApp(
      tenantB,
      async (c) => {
        const deleted = await c.query(
          `DELETE FROM app_sessions WHERE session_id = $1 RETURNING session_id`,
          [SESSION_A],
        );
        expect(deleted.rows).toHaveLength(0);
      },
      SESSION_A,
    );
    await asApp(
      null,
      async (c) => {
        const deleted = await c.query(
          `DELETE FROM app_sessions WHERE session_id = $1 RETURNING session_id`,
          [SESSION_A],
        );
        expect(deleted.rows).toHaveLength(0);
      },
      SESSION_A,
    );

    const still = await owner.query(
      `SELECT count(*)::int AS n FROM app_sessions WHERE session_id = $1`,
      [SESSION_A],
    );
    expect(still.rows[0].n).toBe(1);
  });
});

describe('the sign-in flow still works', () => {
  it('the store resolves a session by its id with no tenant context', async () => {
    const row = await store.read(SESSION_A);
    expect(row).not.toBeNull();
    expect(row!.tenantId).toBe(tenantA);
    expect(row!.roles).toEqual(['payroll.view']);
  });

  it('the store destroys a session by its id', async () => {
    await store.destroy(SESSION_B);
    expect(await store.read(SESSION_B)).toBeNull();
    const gone = await owner.query(
      `SELECT count(*)::int AS n FROM app_sessions WHERE session_id = $1`,
      [SESSION_B],
    );
    expect(gone.rows[0].n).toBe(0);
  });

  it('the sanctioned exchange answers only which tenant owns a session id', async () => {
    const rows = await owner.query(
      `SELECT app_session_tenant($1) AS tenant_id`,
      [SESSION_A],
    );
    expect(rows.rows[0].tenant_id).toBe(tenantA);
  });
});
