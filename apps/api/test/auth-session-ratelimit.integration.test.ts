/**
 * SESSION AUTH RATE LIMITS: `/v1/auth/tenants` is per verified user, NOT a
 * shared per-IP sign-in budget. Proves 80 calls from ONE client IP across two
 * users never trip a shared IP limit and write no anonymous IP counter row,
 * while a per-user override still 429s that one user (not their colleague).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { AppModule } from '../src/app.module.js';
import { rateLimitMiddleware } from '../src/ratelimit/rate-limit.middleware.js';
import { RateLimitService } from '../src/ratelimit/rate-limit.service.js';
import { trustOneProxyHop } from '../src/common/proxy.js';
import { testUserId } from './test-ids.js';

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const owner = new pg.Client({ connectionString: OWNER_URL });

let app: INestApplication;
let baseUrl: string;
let tenantId: string;
let userA: string;
let userB: string;
const IP = `198.51.100.${40 + (Math.floor(Math.random() * 200) % 200)}`;

async function callTenants(userId: string) {
  const res = await fetch(`${baseUrl}/v1/auth/tenants`, {
    headers: {
      'x-tenant-id': tenantId,
      'x-user-id': userId,
      'x-roles': 'hr.view',
      'x-forwarded-for': IP,
    },
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text };
}

beforeAll(async () => {
  await owner.connect();
  tenantId = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_rlsess_${Date.now()}`])).rows[0].id;
  userA = testUserId(tenantId, 1);
  userB = testUserId(tenantId, 2);

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  app.use(rateLimitMiddleware(app.get(RateLimitService)));
  trustOneProxyHop(app);
  await app.listen(0);
  baseUrl = `http://127.0.0.1:${app.getHttpServer().address().port}`;
}, 60_000);

afterAll(async () => {
  await owner.query(`DELETE FROM rate_limit_buckets WHERE tenant_id = $1 OR key = $2`, [
    tenantId,
    `ip:${IP}`,
  ]).catch(() => undefined);
  await app?.close();
  await owner.query('SELECT purge_tenant($1)', [tenantId]).catch(() => undefined);
  await owner.end();
}, 60_000);

describe('session endpoint rate limiting', () => {
  it('80 calls to /v1/auth/tenants from ONE IP do not share an anonymous IP bucket or 429', async () => {
    for (let i = 0; i < 80; i++) {
      const r = await callTenants(i % 2 === 0 ? userA : userB);
      expect(r.status, r.text).toBe(200);
    }
    const anon = await owner.query(
      `SELECT count(*)::int AS c FROM rate_limit_buckets WHERE tenant_id IS NULL AND bucket = 'auth' AND key = $1`,
      [`ip:${IP}`],
    );
    expect(anon.rows[0].c).toBe(0);
  });

  it('per-user verified auth limit still applies (and tenant override is honoured)', async () => {
    await owner.query(`UPDATE tenants SET feature_flags = '{"rate_limits":{"auth":3}}'::jsonb WHERE id = $1`, [
      tenantId,
    ]);
    // userA already has calls in this window from the previous test -> reset its key first.
    await owner.query(`DELETE FROM rate_limit_buckets WHERE tenant_id = $1 AND bucket = 'auth'`, [tenantId]);
    for (let i = 0; i < 3; i++) {
      expect((await callTenants(userA)).status).toBe(200);
    }
    const fourth = await callTenants(userA);
    expect(fourth.status).toBe(429);
    expect(fourth.headers.get('retry-after')).toBeTruthy();
    expect(fourth.text).toContain('"bucket":"auth"');

    // userB in the same tenant is not throttled by userA's limit.
    expect((await callTenants(userB)).status).toBe(200);
  });

  it('unauthenticated /v1/auth/me requests never consume a shared IP auth bucket', async () => {
    for (let i = 0; i < 70; i++) {
      const res = await fetch(`${baseUrl}/v1/auth/me`, {
        headers: { 'x-forwarded-for': IP },
      });
      await res.text();
      expect(res.status).toBe(401); // session required — not 429 from a shared IP pool
    }
    const anon = await owner.query(
      `SELECT count(*)::int AS c FROM rate_limit_buckets WHERE tenant_id IS NULL AND bucket = 'auth' AND key = $1`,
      [`ip:${IP}`],
    );
    expect(anon.rows[0].c).toBe(0);
  });
});
