/**
 * Pure unit tests for rate-limit pool sizing and fail-closed checkout timeout.
 * Protects RDS max_connections (79 on prod db.t4g.micro): the rate limiter runs
 * one single-statement UPSERT per check and needs a small bounded pool, not a
 * hardcoded 10 per API task on top of ownerPool(2). Pool checkout must also
 * time out cleanly into 503 (fail-closed) rather than hang forever.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { ServiceUnavailableException } from '@nestjs/common';
import { RateLimitService, rateLimitPoolOptions } from '../../src/ratelimit/rate-limit.service.js';

describe('rateLimitPoolOptions', () => {
  it('defaults to a small pool (max 4) and bounded checkout timeout (5s)', () => {
    expect(rateLimitPoolOptions({})).toEqual({ max: 4, connectionTimeoutMillis: 5000 });
    expect(rateLimitPoolOptions({ RATE_LIMIT_POOL_MAX: '' })).toEqual({ max: 4, connectionTimeoutMillis: 5000 });
  });

  it('honours explicit integer pool sizes within 1..32 and rejects invalid values loudly', () => {
    expect(rateLimitPoolOptions({ RATE_LIMIT_POOL_MAX: '1' }).max).toBe(1);
    expect(rateLimitPoolOptions({ RATE_LIMIT_POOL_MAX: '8' }).max).toBe(8);
    expect(rateLimitPoolOptions({ RATE_LIMIT_POOL_MAX: '32' }).max).toBe(32);
    for (const bad of ['0', '33', '-2', 'abc', '2.5', ' 3 ']) {
      expect(() => rateLimitPoolOptions({ RATE_LIMIT_POOL_MAX: bad }), bad).toThrow(/RATE_LIMIT_POOL_MAX/);
    }
  });
});

describe('RateLimitService pool exhaustion / timeout fails closed with 503', () => {
  const created: RateLimitService[] = [];
  afterEach(async () => {
    for (const s of created.splice(0)) await s.onModuleDestroy().catch(() => undefined);
  });

  it('when pool.query rejects with checkout timeout, count() returns ServiceUnavailableException (503) not raw 500', async () => {
    const s = new RateLimitService();
    created.push(s);
    (s as unknown as { pool: { query: () => Promise<never> } }).pool = {
      query: async () => {
        throw new Error('timeout exceeded when trying to connect');
      },
    };
    let caught: unknown = null;
    try {
      await s.count('00000000-0000-4000-8000-000000000001', 'read', 't:x:u:y', 60000);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ServiceUnavailableException);
    expect((caught as ServiceUnavailableException).getStatus()).toBe(503);
  });
});
