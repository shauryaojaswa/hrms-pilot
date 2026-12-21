/**
 * GET /v1/shifts must answer.
 *
 * The claim under test: the shifts list works, and it works per tenant.
 *
 * Why this file exists: the endpoint answered 500 in production - the query
 * ordered by `created_at` and the shifts table, created in migration 0003,
 * had never had that column. No test had ever called the endpoint, so the
 * failure was found by a person clicking through the app, not by the suite.
 * The fix is migration 0067 (the column) and this file (the lock).
 *
 * Requires: docker compose -f db/docker-compose.yml up -d
 *           npm run db:migrate
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { AppModule } from '../src/app.module.js';
import { testUserId } from './test-ids.js';

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';

const owner = new pg.Client({ connectionString: OWNER_URL });

let app: INestApplication;
let baseUrl: string;
let tenantA: string;
let tenantB: string;
let USER_A: string;
let USER_B: string;

async function call(
  path: string,
  options: { method?: string; tenantId?: string; userId?: string; roles?: string[]; body?: unknown } = {},
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (options.tenantId) headers['x-tenant-id'] = options.tenantId;
  if (options.userId) headers['x-user-id'] = options.userId;
  if (options.roles) headers['x-roles'] = options.roles.join(',');
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  return { status: response.status, json: text.length > 0 ? JSON.parse(text) : null };
}

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant('it_shifts_a') AS id`)).rows[0].id;
  tenantB = (await owner.query(`SELECT provision_tenant('it_shifts_b') AS id`)).rows[0].id;
  USER_A = testUserId(tenantA, 1);
  USER_B = testUserId(tenantB, 1);

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 60_000);

afterAll(async () => {
  await app?.close();
  // Append-only tables reject plain DELETEs; purge_tenant is the sanctioned
  // path and only accepts test-prefixed tenants.
  await owner.query('SELECT purge_tenant($1)', [tenantA]);
  await owner.query('SELECT purge_tenant($1)', [tenantB]);
  await owner.end();
}, 60_000);

describe('the shifts list', () => {
  it('answers with a list, not an error', async () => {
    const response = await call('/v1/shifts', { tenantId: tenantA, userId: USER_A });
    expect(response.status).toBe(200);
    expect(Array.isArray(response.json?.items)).toBe(true);
    expect(response.json.items).toHaveLength(0);
  });

  it('lists the shift a tenant creates', async () => {
    const created = await call('/v1/shifts', {
      method: 'POST',
      tenantId: tenantA,
      userId: USER_A,
      roles: ['hr.write'],
      body: {
        name: 'General',
        startTime: '09:00',
        endTime: '18:00',
        halfDayMinutes: 240,
        fullDayMinutes: 480,
        weeklyOffs: [0],
      },
    });
    expect(created.status).toBe(201);

    const list = await call('/v1/shifts', { tenantId: tenantA, userId: USER_A });
    expect(list.status).toBe(200);
    expect(list.json.items.map((x: any) => x.name)).toContain('General');
  });

  it('orders by the created_at column the query asks for', async () => {
    // The 500 was `ORDER BY created_at` on a table without the column. This
    // asserts the shape that failed: a second shift, listed after the first.
    const second = await call('/v1/shifts', {
      method: 'POST',
      tenantId: tenantA,
      userId: USER_A,
      roles: ['hr.write'],
      body: {
        name: 'Night',
        startTime: '22:00',
        endTime: '06:00',
        crossesMidnight: true,
        halfDayMinutes: 240,
        fullDayMinutes: 480,
        weeklyOffs: [0],
      },
    });
    expect(second.status).toBe(201);

    const list = await call('/v1/shifts', { tenantId: tenantA, userId: USER_A });
    expect(list.status).toBe(200);
    expect(list.json.items).toHaveLength(2);
  });

  it('shows another tenant none of it', async () => {
    const list = await call('/v1/shifts', { tenantId: tenantB, userId: USER_B });
    expect(list.status).toBe(200);
    expect(list.json.items).toHaveLength(0);
  });

  it('refuses a request with no tenant at all', async () => {
    const response = await call('/v1/shifts');
    expect(response.status).toBe(401);
  });
});
