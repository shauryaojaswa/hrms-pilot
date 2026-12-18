import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { AppModule } from '../src/app.module.js';
import { testUserId } from './test-ids.js';

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';

const owner = new pg.Client({ connectionString: OWNER_URL });

let USER_1: string;

let app: INestApplication;
let baseUrl: string;
let tenantA: string;
let tenantB: string;

async function call(
  path: string,
  options: { method?: string; tenantId?: string; userId?: string; roles?: string[] } = {},
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (options.tenantId) headers['x-tenant-id'] = options.tenantId;
  if (options.userId) headers['x-user-id'] = options.userId;
  if (options.roles) headers['x-roles'] = options.roles.join(',');
  const response = await fetch(`${baseUrl}${path}`, { method: options.method ?? 'GET', headers });
  const text = await response.text();
  return { status: response.status, json: text.length > 0 ? JSON.parse(text) : null };
}

async function cleanupTenant(tenantId: string): Promise<void> {
  await owner.query('SELECT purge_tenant($1)', [tenantId]);
}

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant('it_av_tenant_a') AS id`)).rows[0].id;
  // This file's own users, derived from the tenant: no two test files claim
  // the same id, so they cannot quietly interfere with each other.
  USER_1 = testUserId(tenantA, 1);
  tenantB = (await owner.query(`SELECT provision_tenant('it_av_tenant_b') AS id`)).rows[0].id;

  // Seed a spread of audit rows for tenant A.
  for (let i = 0; i < 120; i++) {
    await owner.query(
      `INSERT INTO audit_log (tenant_id, actor_id, action, entity, entity_id, before, after, recorded_at)
       VALUES ($1, $2::uuid, $3, $4, $5, $6::jsonb, $7::jsonb, $8::timestamptz)`,
      [
        tenantA,
        USER_1,
        i % 2 === 0 ? 'salary.updated' : 'salary.approved',
        'employee',
        `emp-${i % 5}`,
        JSON.stringify({ salary: 100 + i }),
        JSON.stringify({ salary: 200 + i }),
        new Date(Date.UTC(2026, 10, 1 + Math.floor(i / 4))).toISOString(),
      ],
    );
  }
  // Tenant B gets a couple of rows that must never leak.
  for (let i = 0; i < 3; i++) {
    await owner.query(
      `INSERT INTO audit_log (tenant_id, actor_id, action, entity, entity_id, recorded_at)
       VALUES ($1, $2::uuid, 'secret.action', 'employee', 'emp-x', now())`,
      [tenantB, USER_1],
    );
  }

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 120_000);

afterAll(async () => {
  await app?.close();
  await cleanupTenant(tenantA);
  await cleanupTenant(tenantB);
  await owner.end();
}, 60_000);

describe('audit viewer', () => {
  it('filters by entity + entityId exactly', async () => {
    const res = await call('/v1/audit?entity=employee&entityId=emp-2&limit=1000', {
      tenantId: tenantA,
      userId: USER_1,
      roles: ['payroll.view'],
    });
    expect(res.status).toBe(200);
    expect(res.json.items.length).toBe(24); // 120/5
    expect(res.json.items.every((e: any) => e.entity === 'employee' && e.entityId === 'emp-2')).toBe(true);
  });

  it('filters by actor', async () => {
    const res = await call(`/v1/audit?actorId=${USER_1}&limit=5`, {
      tenantId: tenantA,
      userId: USER_1,
      roles: ['payroll.view'],
    });
    expect(res.status).toBe(200);
    expect(res.json.items.length).toBe(5);
  });

  it('filters by action', async () => {
    const res = await call('/v1/audit?action=salary.approved&limit=1000', {
      tenantId: tenantA,
      userId: USER_1,
      roles: ['payroll.view'],
    });
    expect(res.status).toBe(200);
    expect(res.json.items.length).toBe(60);
    expect(res.json.items.every((e: any) => e.action === 'salary.approved')).toBe(true);
  });

  it('filters by date range', async () => {
    const res = await call('/v1/audit?from=2026-11-01&to=2026-11-05&limit=1000', {
      tenantId: tenantA,
      userId: USER_1,
      roles: ['payroll.view'],
    });
    expect(res.status).toBe(200);
    expect(res.json.items.length).toBeGreaterThan(0);
    for (const e of res.json.items) {
      const d = new Date(e.recordedAt);
      expect(d.getUTCMonth()).toBe(10); // November
    }
  });

  it('rejects a malformed date with 400', async () => {
    const res = await call('/v1/audit?from=not-a-date', {
      tenantId: tenantA,
      userId: USER_1,
      roles: ['payroll.view'],
    });
    expect(res.status).toBe(400);
  });

  it('includes the whole to-date and excludes the day after it', async () => {
    // The date filter casts the parameter, not the column. The two forms
    // must agree on the boundary: everything recorded ON the to-date is in,
    // everything recorded the day after is out.
    const onTheDay = await owner.query(
      `SELECT count(*)::int AS c FROM audit_log
        WHERE tenant_id = $1 AND recorded_at >= '2026-11-05'::date AND recorded_at < '2026-11-06'::date`,
      [tenantA],
    );
    const res = await call('/v1/audit?from=2026-11-05&to=2026-11-05&limit=1000', {
      tenantId: tenantA,
      userId: USER_1,
      roles: ['payroll.view'],
    });
    expect(res.status).toBe(200);
    expect(res.json.items.length).toBe(onTheDay.rows[0].c);
    for (const e of res.json.items) {
      expect(new Date(e.recordedAt).getUTCDate()).toBe(5);
    }
  });

  it('paginates a FILTERED search with no duplicates and no gaps', async () => {
    // The next page of a search is a different query shape from the first
    // page: the matched rows are materialised and the keyset range is
    // applied to them. It must still page without losing or repeating a
    // row.
    const seen = new Set<string>();
    let cursor: string | null = null;
    let pages = 0;
    let total = 0;
    do {
      const qs = cursor
        ? `/v1/audit?entity=employee&entityId=emp-2&limit=10&cursor=${cursor}`
        : '/v1/audit?entity=employee&entityId=emp-2&limit=10';
      const res = await call(qs, { tenantId: tenantA, userId: USER_1, roles: ['payroll.view'] });
      expect(res.status).toBe(200);
      for (const e of res.json.items) {
        expect(seen.has(e.id)).toBe(false);
        seen.add(e.id);
        expect(e.entityId).toBe('emp-2');
      }
      total += res.json.items.length;
      cursor = res.json.nextCursor;
      pages += 1;
    } while (cursor);
    expect(total).toBe(24);
    expect(seen.size).toBe(24);
    expect(pages).toBe(3);
  });

  it('a filtered page and the whole filtered set agree', async () => {
    const all = await call('/v1/audit?entity=employee&entityId=emp-2&limit=1000', {
      tenantId: tenantA,
      userId: USER_1,
      roles: ['payroll.view'],
    });
    // The cursor is "the id of the last row of the previous page", so a
    // cursor below every row means a page that is empty - not a page with
    // everything in it.
    const page = await call('/v1/audit?entity=employee&entityId=emp-2&limit=1000&cursor=1', {
      tenantId: tenantA,
      userId: USER_1,
      roles: ['payroll.view'],
    });
    expect(page.status).toBe(200);
    expect(page.json.items.length).toBe(0);
    expect(all.json.items.length).toBe(24);
  });

  it('rejects a malformed cursor with 400', async () => {
    const res = await call('/v1/audit?cursor=abc', {
      tenantId: tenantA,
      userId: USER_1,
      roles: ['payroll.view'],
    });
    expect(res.status).toBe(400);
  });

  it('paginates with no duplicates and no gaps', async () => {
    const seen = new Set<string>();
    let cursor: string | null = null;
    let pages = 0;
    let total = 0;
    do {
      const qs = cursor ? `/v1/audit?limit=50&cursor=${cursor}` : '/v1/audit?limit=50';
      const res = await call(qs, { tenantId: tenantA, userId: USER_1, roles: ['payroll.view'] });
      expect(res.status).toBe(200);
      for (const e of res.json.items) {
        expect(seen.has(e.id)).toBe(false);
        seen.add(e.id);
      }
      total += res.json.items.length;
      cursor = res.json.nextCursor;
      pages += 1;
    } while (cursor);
    expect(total).toBe(120);
    expect(seen.size).toBe(120);
    expect(pages).toBe(3);
  });

  it('tenant B sees none of tenant A entries', async () => {
    const res = await call('/v1/audit?limit=1000', {
      tenantId: tenantB,
      userId: USER_1,
      roles: ['payroll.view'],
    });
    expect(res.status).toBe(200);
    expect(res.json.items.length).toBe(3);
    expect(res.json.items.every((e: any) => e.action === 'secret.action')).toBe(true);
    // none of A's ids
    const aRes = await call('/v1/audit?limit=1000', { tenantId: tenantA, userId: USER_1, roles: ['payroll.view'] });
    const aIds = new Set(aRes.json.items.map((e: any) => e.id));
    for (const e of res.json.items) expect(aIds.has(e.id)).toBe(false);
  });

  it('existing {items} contract still present', async () => {
    const res = await call('/v1/audit?limit=1', { tenantId: tenantA, userId: USER_1, roles: ['payroll.view'] });
    expect(res.status).toBe(200);
    expect(Array.isArray(res.json.items)).toBe(true);
    expect(res.json).toHaveProperty('nextCursor');
  });

  it('verify reports a valid chain', async () => {
    const res = await call('/v1/audit/verify', { tenantId: tenantA, userId: USER_1, roles: ['payroll.view'] });
    expect(res.status).toBe(200);
    expect(res.json.ok).toBe(true);
    expect(res.json.checked).toBe(120);
  });

  it('rejects caller without role with 403', async () => {
    const res = await call('/v1/audit', { tenantId: tenantA, userId: USER_1, roles: [] });
    expect(res.status).toBe(403);
  });
});
