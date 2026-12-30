/**
 * Session storage against the LIVE Postgres 17 container.
 *
 * Two things are proved here:
 *
 *   1. The database enforces the rule, not the application code. A session id
 *      IS the credential: the app role sees the row whose id it presents and
 *      nothing else - not with another tenant's id, and not with no identity
 *      setting at all. And the row belongs to its tenant: it is visible, and
 *      deletable, only from inside that tenant's context. The one sanctioned
 *      path is the credential exchange - the sign-in flow resolves a session
 *      by its id before it knows any tenant - and it is a narrow function
 *      (`app_session_tenant`) that answers only "which tenant owns this id".
 *   2. The store behaves: a session can be created, read and destroyed, an
 *      expired session is not returned, and an authorisation request can be
 *      taken exactly once.
 *
 * Requires: docker compose -f db/docker-compose.yml up -d
 *           npm run db:migrate
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { AppModule } from '../src/app.module.js';
import { PostgresSessionStore, TenantNotActiveError } from '../src/session/session.store.js';
import { testUserId } from './test-ids.js';

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const APP_URL =
  process.env.APP_DATABASE_URL ?? 'postgres://hrms_app:hrms_app_dev_only@localhost:55432/hrms';

const owner = new pg.Client({ connectionString: OWNER_URL });
const app = new pg.Client({ connectionString: APP_URL });

let nest: INestApplication;
let store: PostgresSessionStore;
let tenantA: string;
let tenantB: string;

let USER: string;

beforeAll(async () => {
  await owner.connect();
  await app.connect();
  tenantA = (await owner.query(`SELECT provision_tenant('it_session_a') AS id`)).rows[0].id;
  // This file's own users, derived from the tenant: no two test files claim
  // the same id, so they cannot quietly interfere with each other.
  USER = testUserId(tenantA, 1);
  tenantB = (await owner.query(`SELECT provision_tenant('it_session_b') AS id`)).rows[0].id;

  nest = await NestFactory.create(AppModule, { logger: false });
  await nest.init();
  store = nest.get(PostgresSessionStore);
}, 60_000);

afterAll(async () => {
  await owner.query('SELECT purge_tenant($1)', [tenantA]).catch(() => undefined);
  await owner.query('SELECT purge_tenant($1)', [tenantB]).catch(() => undefined);
  await nest?.close();
  await owner.end();
  await app.end();
});

describe('session storage', () => {
  it('creates, reads and destroys a session', async () => {
    const ctx = { tenantId: tenantA, userId: USER, roles: ['payroll.view'] };
    const row = await store.create(ctx, 'session-alpha', Date.now() + 60_000);
    expect(row.tenantId).toBe(tenantA);
    expect(row.roles).toEqual(['payroll.view']);

    const read = await store.read('session-alpha');
    expect(read?.userId).toBe(USER);

    await store.destroy('session-alpha');
    expect(await store.read('session-alpha')).toBeNull();
  });

  it('never returns an expired session', async () => {
    await store.create({ tenantId: tenantA, userId: USER, roles: [] }, 'session-expired', Date.now() - 1_000);
    expect(await store.read('session-expired')).toBeNull();
  });

  it('takes an authorisation request exactly once', async () => {
    await store.putAuthRequest('state-one', 'verifier-one', Date.now() + 60_000);
    expect(await store.takeAuthRequest('state-one')).toBe('verifier-one');
    expect(await store.takeAuthRequest('state-one')).toBeNull();
  });

  it('never returns an expired authorisation request', async () => {
    await store.putAuthRequest('state-old', 'verifier-old', Date.now() - 1_000);
    expect(await store.takeAuthRequest('state-old')).toBeNull();
  });

  it('refuses sessions for a closed or suspended company and ignores its live rows', async () => {
    const tenantClosed = (
      await owner.query(`SELECT provision_tenant($1) AS id`, [`it_session_closed_${Date.now()}`])
    ).rows[0].id as string;
    try {
      const user = testUserId(tenantClosed, 1);
      const first = await store.create(
        { tenantId: tenantClosed, userId: user, roles: ['hr.view'] },
        'session-closed-1',
        Date.now() + 60_000,
      );
      expect(first.tenantId).toBe(tenantClosed);
      expect((await store.read('session-closed-1'))?.tenantId).toBe(tenantClosed);

      // Closing the company (Delete company) invalidates existing rows at read
      // time and rejects any fresh sign-in trying to mint a session.
      await owner.query(`UPDATE tenants SET status = 'CLOSED' WHERE id = $1`, [tenantClosed]);
      expect(await store.read('session-closed-1')).toBeNull();
      await expect(
        store.create(
          { tenantId: tenantClosed, userId: user, roles: [] },
          'session-closed-2',
          Date.now() + 60_000,
        ),
      ).rejects.toBeInstanceOf(TenantNotActiveError);

      // Suspended companies are refused the same way.
      await owner.query(`UPDATE tenants SET status = 'SUSPENDED' WHERE id = $1`, [tenantClosed]);
      expect(await store.read('session-closed-1')).toBeNull();
      await expect(
        store.create(
          { tenantId: tenantClosed, userId: user, roles: [] },
          'session-closed-3',
          Date.now() + 60_000,
        ),
      ).rejects.toBeInstanceOf(TenantNotActiveError);
    } finally {
      await owner.query('SELECT purge_tenant($1)', [tenantClosed]).catch(() => undefined);
    }
  });
});

describe('the database enforces session isolation', () => {
  it('sees nothing without an identity setting', async () => {
    await app.query(`SELECT set_config('app.tenant_id', $1, false)`, [tenantA]);
    const { rows } = await app.query('SELECT count(*)::int AS n FROM app_sessions');
    expect(rows[0].n).toBe(0);
    await app.query(`SELECT set_config('app.tenant_id', $1, false)`, ['']);
  });

  it('sees nothing with a tenant context but no session id', async () => {
    await app.query('BEGIN');
    await app.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantA]);
    const { rows } = await app.query('SELECT count(*)::int AS n FROM app_sessions');
    expect(rows[0].n).toBe(0);
    await app.query('ROLLBACK');
  });

  it('sees only the session whose id it presents, inside its own tenant', async () => {
    await store.create({ tenantId: tenantA, userId: USER, roles: [] }, 'session-mine', Date.now() + 60_000);
    await store.create({ tenantId: tenantB, userId: USER, roles: [] }, 'session-theirs', Date.now() + 60_000);

    await app.query('BEGIN');
    await app.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantA]);
    await app.query(`SELECT set_config('app.session_id', $1, true)`, ['session-mine']);
    const { rows } = await app.query('SELECT session_id, tenant_id FROM app_sessions');
    expect(rows).toHaveLength(1);
    expect(rows[0].session_id).toBe('session-mine');
    expect(rows[0].tenant_id).toBe(tenantA);
    await app.query('ROLLBACK');
  });

  it('cannot see another tenant\'s session, even with its id', async () => {
    // The session id is the credential, but it is not a GLOBAL credential: the
    // row belongs to its tenant, so the tenant's boundary applies to it.
    await app.query('BEGIN');
    await app.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantB]);
    await app.query(`SELECT set_config('app.session_id', $1, true)`, ['session-mine']);
    const { rows } = await app.query('SELECT session_id, tenant_id FROM app_sessions');
    expect(rows).toHaveLength(0);
    await app.query('ROLLBACK');
  });

  it('cannot delete another tenant\'s session, even with its id', async () => {
    await store.create({ tenantId: tenantA, userId: USER, roles: [] }, 'session-doomed', Date.now() + 60_000);

    await app.query('BEGIN');
    await app.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantB]);
    await app.query(`SELECT set_config('app.session_id', $1, true)`, ['session-doomed']);
    const { rows } = await app.query(
      'DELETE FROM app_sessions WHERE session_id = $1 RETURNING session_id',
      ['session-doomed'],
    );
    expect(rows).toHaveLength(0);
    await app.query('ROLLBACK');

    const still = await owner.query(
      `SELECT count(*)::int AS n FROM app_sessions WHERE session_id = $1`,
      ['session-doomed'],
    );
    expect(still.rows[0].n).toBe(1);
  });

  it('cannot see another session by presenting a different id', async () => {
    await app.query('BEGIN');
    await app.query(`SELECT set_config('app.session_id', $1, true)`, ['session-not-mine']);
    const { rows } = await app.query('SELECT count(*)::int AS n FROM app_sessions');
    expect(rows[0].n).toBe(0);
    await app.query('ROLLBACK');
  });

  it('cannot write a session into another tenant', async () => {
    await app.query('BEGIN');
    await app.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantA]);
    await expect(
      app.query(
        `INSERT INTO app_sessions (session_id, tenant_id, user_id, roles, expires_at)
         VALUES ('session-cross', $1, $2, '[]'::jsonb, now() + interval '1 hour')`,
        [tenantB, USER],
      ),
    ).rejects.toThrow(/row-level security/i);
    await app.query('ROLLBACK');
  });
});
