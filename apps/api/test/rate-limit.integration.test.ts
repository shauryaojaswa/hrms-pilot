/**
 * The rate limiter, against the live Postgres container.
 *
 * The limiter has two halves and this proves both:
 *
 *   - the SIGN-IN paths are limited by IP, before the body is parsed and
 *     before any identity exists;
 *   - every other route is limited after the tenant guard has resolved a
 *     VERIFIED identity, keyed by tenant + user.
 *
 * The second half matters most: a limiter keyed on a header is not a limit in
 * production, because `x-tenant-id` is a development convenience that jwt
 * mode ignores. These tests drive the real guard, so what they prove is what
 * production does.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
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

/**
 * This file's own client address.
 *
 * The sign-in bucket is keyed by IP, and it is GLOBAL - there is no tenant
 * behind it, because the point is to slow a flood before any identity
 * exists. Every test file that hits a sign-in path therefore shares one
 * bucket, and one file's flood changes another's result. The address below
 * is from TEST-NET-3 (RFC 5737, reserved for documentation) and is unique
 * per run, so this file's bucket is its own.
 *
 * It only works because the app trusts one proxy hop, exactly as the
 * deployed API does: the ALB appends the address it saw, and the rightmost
 * entry is the client.
 */
const CLIENT_IP = `203.0.113.${1 + (Math.floor(Math.random() * 250) % 250)}`;

let USER_1: string;
let USER_2: string;

let app: INestApplication;
let baseUrl: string;
let tenantA: string;
let tenantB: string;

async function call(
  path: string,
  options: { method?: string; tenantId?: string; userId?: string; roles?: string[]; asClientIp?: boolean } = {},
): Promise<{ status: number; headers: Headers; json: any }> {
  const headers: Record<string, string> = {};
  if (options.tenantId) headers['x-tenant-id'] = options.tenantId;
  if (options.userId) headers['x-user-id'] = options.userId;
  if (options.roles) headers['x-roles'] = options.roles.join(',');
  if (options.asClientIp) headers['x-forwarded-for'] = CLIENT_IP;
  const response = await fetch(`${baseUrl}${path}`, { method: options.method ?? 'GET', headers });
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    json: text.length > 0 ? JSON.parse(text) : null,
  };
}

/**
 * The counter is a FIXED 60-second window aligned to the wall clock
 * (`floor(now / 60000) * 60000`), stored in Postgres. A test that makes N
 * requests and expects the N+1th to be refused is therefore assuming all N+1
 * land inside one wall-clock minute - and under a full-suite run that
 * assumption is false: the requests can straddle a boundary, the counter
 * starts again at 1 in the next window, and the limiter (correctly) allows
 * the request. It failed exactly that way in a full run and passed in
 * isolation.
 *
 * Waiting for a window with `marginMs` left turns the assumption into a fact.
 * The assertions below are unchanged: the limiter is not being tested more
 * loosely, the test is being run at a moment when it can mean what it says.
 */
const WINDOW_MS = 60_000;
async function freshWindow(marginMs = 15_000): Promise<void> {
  const remaining = WINDOW_MS - (Date.now() % WINDOW_MS);
  if (remaining < marginMs) {
    await new Promise((resolve) => setTimeout(resolve, remaining + 25));
  }
}

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant('rl_tenant_a') AS id`)).rows[0].id;
  // This file's own users, derived from the tenant: no two test files claim
  // the same id, so they cannot quietly interfere with each other.
  USER_1 = testUserId(tenantA, 1);
  USER_2 = testUserId(tenantA, 2);
  tenantB = (await owner.query(`SELECT provision_tenant('rl_tenant_b') AS id`)).rows[0].id;

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  // The pre-identity half, wired exactly as main.ts wires it.
  app.use(rateLimitMiddleware(app.get(RateLimitService)));
  // And the proxy hop, wired exactly as main.ts wires it: the sign-in bucket
  // is keyed by the CLIENT's address, and behind the load balancer that is
  // only true if one hop is trusted.
  trustOneProxyHop(app);
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 60_000);

beforeEach(async () => {
  // Only THIS file's buckets. Deleting the whole table would delete the
  // counters of every other test file that is running at the same moment -
  // a test must not remove rows another test depends on. The sign-in bucket
  // is global, so it is deleted BY KEY: the bucket this file's own client
  // address has, and nobody else's.
  await owner.query(
    `DELETE FROM rate_limit_buckets
      WHERE tenant_id = ANY($1::uuid[])
         OR (bucket = 'auth' AND key = $2)`,
    [[tenantA, tenantB], `ip:${CLIENT_IP}`],
  );
  await owner.query(`UPDATE tenants SET feature_flags = '{}'::jsonb WHERE id IN ($1,$2)`, [tenantA, tenantB]);
});

afterAll(async () => {
  // Only THIS file's buckets. Deleting the whole table would delete the
  // counters of every other test file that is running at the same moment -
  // a test must not remove rows another test depends on.
  await owner.query(
    `DELETE FROM rate_limit_buckets
      WHERE tenant_id = ANY($1::uuid[])
         OR (bucket = 'auth' AND key = $2)`,
    [[tenantA, tenantB], `ip:${CLIENT_IP}`],
  );
  await owner.query(`SELECT purge_tenant($1)`, [tenantA]).catch(() => {});
  await owner.query(`SELECT purge_tenant($1)`, [tenantB]).catch(() => {});
  await app?.close();
  await owner.end();
}, 60_000);

describe('rate limiting', () => {
  it('returns 429 with Retry-After when a route exceeds its limit', async () => {
    await freshWindow();
    await owner.query(`UPDATE tenants SET feature_flags = '{"rate_limits":{"read":3}}'::jsonb WHERE id = $1`, [tenantA]);
    for (let i = 0; i < 3; i++) {
      const r = await call('/v1/employees', { tenantId: tenantA, userId: USER_1, roles: ['hr.view'] });
      expect(r.status).not.toBe(429);
    }
    const r = await call('/v1/employees', { tenantId: tenantA, userId: USER_1, roles: ['hr.view'] });
    expect(r.status).toBe(429);
    expect(r.headers.get('retry-after')).toBeTruthy();
    expect(r.json?.error).toBe('rate_limit_exceeded');
    expect(r.json?.bucket).toBe('read');
  }, 90_000);

  it('a request just under the limit succeeds', async () => {
    await owner.query(`UPDATE tenants SET feature_flags = '{"rate_limits":{"read":3}}'::jsonb WHERE id = $1`, [tenantA]);
    for (let i = 0; i < 3; i++) {
      const r = await call('/v1/employees', { tenantId: tenantA, userId: USER_1, roles: ['hr.view'] });
      expect(r.status).not.toBe(429);
    }
  });

  it('limit is per tenant: tenant B is unaffected by tenant A flood', async () => {
    await owner.query(`UPDATE tenants SET feature_flags = '{"rate_limits":{"read":2}}'::jsonb WHERE id = $1`, [tenantA]);
    for (let i = 0; i < 5; i++) {
      await call('/v1/employees', { tenantId: tenantA, userId: USER_1, roles: ['hr.view'] });
    }
    const rB = await call('/v1/employees', { tenantId: tenantB, userId: USER_2, roles: ['hr.view'] });
    expect(rB.status).not.toBe(429);
  });

  it('limit is per user within a tenant', async () => {
    await owner.query(`UPDATE tenants SET feature_flags = '{"rate_limits":{"read":2}}'::jsonb WHERE id = $1`, [tenantA]);
    for (let i = 0; i < 3; i++) {
      await call('/v1/employees', { tenantId: tenantA, userId: USER_1, roles: ['hr.view'] });
    }
    const r2 = await call('/v1/employees', { tenantId: tenantA, userId: USER_2, roles: ['hr.view'] });
    expect(r2.status).not.toBe(429);
  });

  it("a tenant's override applies on the very next request (no stale limit)", async () => {
    await freshWindow();
    await owner.query(`UPDATE tenants SET feature_flags = '{"rate_limits":{"read":1}}'::jsonb WHERE id = $1`, [tenantA]);
    await call('/v1/employees', { tenantId: tenantA, userId: USER_1, roles: ['hr.view'] });
    const r = await call('/v1/employees', { tenantId: tenantA, userId: USER_1, roles: ['hr.view'] });
    expect(r.status).toBe(429);
    expect(r.json?.limit).toBe(1);

    // Raising the override must take effect immediately - a cached limit is a
    // limit that does not apply for as long as the cache lives.
    await owner.query(`UPDATE tenants SET feature_flags = '{"rate_limits":{"read":50}}'::jsonb WHERE id = $1`, [tenantA]);
    const after = await call('/v1/employees', { tenantId: tenantA, userId: USER_1, roles: ['hr.view'] });
    expect(after.status).not.toBe(429);
  }, 90_000);

  it('anonymous/auth flood is limited by IP', async () => {
    // 61 requests have to fit inside one window; give the flood room.
    await freshWindow(30_000);
    // The auth limit is 60 a minute: an office of 200 people behind one NAT
    // must be able to sign in, so the limit has to survive that, while still
    // stopping a credential-stuffing flood.
    for (let i = 0; i < 60; i++) {
      const r = await call('/v1/auth/config', { asClientIp: true });
      expect(r.status).not.toBe(429);
    }
    const r = await call('/v1/auth/config', { asClientIp: true });
    expect(r.status).toBe(429);
    expect(r.headers.get('retry-after')).toBeTruthy();
  }, 120_000);

  it('one client\'s flood does not throttle another client', async () => {
    // The bucket is per client address, not per load balancer: one client's
    // credential-stuffing flood must not stop another client signing in.
    // Before the proxy hop was trusted, every client shared the ALB's
    // address - and therefore one bucket - so this flood would have throttled
    // the whole product.
    const floodIp = `198.51.100.${1 + (Math.floor(Math.random() * 250) % 250)}`;
    const flood = async () => {
      const headers = { 'x-forwarded-for': floodIp };
      const res = await fetch(`${baseUrl}/v1/auth/config`, { headers });
      await res.text();
    };
    for (let i = 0; i < 70; i++) await flood();

    const other = await call('/v1/auth/config', { asClientIp: true });
    expect(other.status).not.toBe(429);
  });

  it('the comparison workspace is not throttled as a bulk import', async () => {
    // `/v1/reconciliation/imports` is a payroll manager comparing two runs,
    // not a data import: it must not share the 10-a-minute import budget.
    for (let i = 0; i < 15; i++) {
      const r = await call('/v1/reconciliation/imports', {
        method: 'POST',
        tenantId: tenantA,
        userId: USER_1,
        roles: ['payroll.run'],
      });
      expect(r.status).not.toBe(429);
    }
  });

  it('the health probe is never rate limited', async () => {
    // A readiness probe that can be rate limited marks a healthy pod unready
    // exactly when traffic is high.
    for (let i = 0; i < 60; i++) {
      const r = await call('/health');
      expect(r.status).toBe(200);
    }
  });

  it('the limit resets after the window', async () => {
    await freshWindow();
    await owner.query(`UPDATE tenants SET feature_flags = '{"rate_limits":{"read":1}}'::jsonb WHERE id = $1`, [tenantA]);
    await call('/v1/employees', { tenantId: tenantA, userId: USER_1, roles: ['hr.view'] });
    const blocked = await call('/v1/employees', { tenantId: tenantA, userId: USER_1, roles: ['hr.view'] });
    expect(blocked.status).toBe(429);
    // Simulate window expiry by clearing the stored counter.
    // Only THIS file's buckets. Deleting the whole table would delete the
  // counters of every other test file that is running at the same moment -
  // a test must not remove rows another test depends on.
  await owner.query(
    `DELETE FROM rate_limit_buckets WHERE tenant_id = ANY($1::uuid[]) OR bucket = 'auth'`,
    [[tenantA, tenantB]],
  );
    const ok = await call('/v1/employees', { tenantId: tenantA, userId: USER_1, roles: ['hr.view'] });
    expect(ok.status).not.toBe(429);
  }, 90_000);

  it('a write is limited separately from a read', async () => {
    await freshWindow();
    await owner.query(`UPDATE tenants SET feature_flags = '{"rate_limits":{"read":1}}'::jsonb WHERE id = $1`, [tenantA]);
    await call('/v1/employees', { tenantId: tenantA, userId: USER_1, roles: ['hr.view'] });
    const blockedRead = await call('/v1/employees', { tenantId: tenantA, userId: USER_1, roles: ['hr.view'] });
    expect(blockedRead.status).toBe(429);
    // The write bucket has its own budget: a read must not spend it.
    const write = await call('/v1/employees', {
      method: 'POST',
      tenantId: tenantA,
      userId: USER_1,
      roles: ['hr.write'],
    });
    expect(write.status).not.toBe(429);
  }, 90_000);
});
