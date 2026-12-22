import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { AppModule } from '../src/app.module.js';
import { testUserId } from './test-ids.js';

/**
 * The audit trail answers "who did what" - so the API resolves the actor's
 * name and email itself.
 *
 * The screen used to resolve ids by calling /v1/admin/users, which answers
 * only for an unrestricted tenant admin; a payroll manager with scoped access
 * saw a truncated UUID where an auditor needs a name. These tests pin the
 * resolution AND its tenant guard: a user row that belongs to another tenant
 * must never resolve, even though its id appears on this tenant's audit row.
 */
const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';

const owner = new pg.Client({ connectionString: OWNER_URL });

let app: INestApplication;
let baseUrl: string;
let tenantA: string;
let tenantB: string;
let userA: string;
let userB: string;

async function call(path: string, tenantId: string, userId: string): Promise<{ status: number; json: any }> {
  const response = await fetch(`${baseUrl}${path}`, {
    headers: { 'x-tenant-id': tenantId, 'x-user-id': userId, 'x-roles': 'payroll.view' },
  });
  const text = await response.text();
  return { status: response.status, json: text.length > 0 ? JSON.parse(text) : null };
}

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant('it_auditactor_a') AS id`)).rows[0].id;
  tenantB = (await owner.query(`SELECT provision_tenant('it_auditactor_b') AS id`)).rows[0].id;
  userA = testUserId(tenantA, 1);
  userB = testUserId(tenantB, 1);

  await owner.query(
    `INSERT INTO users (id, tenant_id, email, full_name) VALUES ($1, $2, 'asha@auditactor.example', 'Asha Auditor')`,
    [userA, tenantA],
  );
  await owner.query(
    `INSERT INTO users (id, tenant_id, email, full_name) VALUES ($1, $2, 'bala@auditactor.example', 'Bala Other')`,
    [userB, tenantB],
  );

  // Three audit rows in tenant A: one by its own user, one by an id that
  // belongs to tenant B's user, one with no actor at all.
  await owner.query(
    `INSERT INTO audit_log (tenant_id, actor_id, action, entity, entity_id, after)
     VALUES ($1, $2, 'salary.updated', 'employee', 'emp-1', '{}'::jsonb),
            ($1, $3, 'leave_request.created', 'leave', 'lv-1', '{}'::jsonb),
            ($1, NULL, 'job.reconciled', 'job', 'job-1', '{}'::jsonb)`,
    [tenantA, userA, userB],
  );

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 120_000);

afterAll(async () => {
  await owner.query('SELECT purge_tenant($1)', [tenantA]).catch(() => undefined);
  await owner.query('SELECT purge_tenant($1)', [tenantB]).catch(() => undefined);
  await app?.close();
  await owner.end();
}, 60_000);

describe('audit actor resolution', () => {
  it('resolves the actor of this tenant to a name and email', async () => {
    const res = await call('/v1/audit?limit=50', tenantA, userA);
    expect(res.status).toBe(200);
    const row = res.json.items.find((item: any) => item.action === 'salary.updated');
    expect(row).toBeDefined();
    expect(row.actor).toBe(userA);
    expect(row.actorName).toBe('Asha Auditor');
    expect(row.actorEmail).toBe('asha@auditactor.example');
  });

  it('never resolves an id that belongs to another tenant', async () => {
    const res = await call('/v1/audit?limit=50', tenantA, userA);
    const row = res.json.items.find((item: any) => item.action === 'leave_request.created');
    expect(row).toBeDefined();
    // The id is on this tenant's row, and a user with that id exists - in
    // tenant B. The name must not cross the boundary.
    expect(row.actor).toBe(userB);
    expect(row.actorName).toBeNull();
    expect(row.actorEmail).toBeNull();
  });

  it('reads a row with no actor without inventing one', async () => {
    const res = await call('/v1/audit?limit=50', tenantA, userA);
    const row = res.json.items.find((item: any) => item.action === 'job.reconciled');
    expect(row).toBeDefined();
    expect(row.actor).toBeNull();
    expect(row.actorName).toBeNull();
    expect(row.actorEmail).toBeNull();
  });

  it('stops resolving the name once the user row is gone', async () => {
    // Non-vacuous: the name comes from the users row, not from the id.
    await owner.query(`UPDATE users SET full_name = 'Asha Renamed' WHERE id = $1 AND tenant_id = $2`, [
      userA,
      tenantA,
    ]);
    const renamed = await call('/v1/audit?limit=50', tenantA, userA);
    expect(renamed.json.items.find((i: any) => i.action === 'salary.updated').actorName).toBe('Asha Renamed');

    await owner.query(`DELETE FROM users WHERE id = $1 AND tenant_id = $2`, [userA, tenantA]);
    const gone = await call('/v1/audit?limit=50', tenantA, userA);
    const row = gone.json.items.find((i: any) => i.action === 'salary.updated');
    expect(row.actor).toBe(userA);
    expect(row.actorName).toBeNull();
  });
});
