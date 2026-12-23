import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  RateLimitService,
  classifyRequest,
  isPreIdentityAuthPath,
} from '../../src/ratelimit/rate-limit.service.js';

const services: RateLimitService[] = [];

function makeService() {
  const s = new RateLimitService();
  services.push(s);
  vi.spyOn(s, 'count').mockResolvedValue({
    allowed: true,
    bucket: 'auth',
    limit: 60,
    count: 1,
    retryAfterSeconds: 30,
  });
  return s;
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const s of services.splice(0)) await s.onModuleDestroy().catch(() => undefined);
});

describe('session vs pre-identity auth rate-limit classification', () => {
  it('keeps session-authenticated endpoints out of the anonymous per-IP bucket', () => {
    expect(isPreIdentityAuthPath('/v1/auth/config')).toBe(true);
    expect(isPreIdentityAuthPath('/v1/auth/callback?state=x')).toBe(true);
    expect(isPreIdentityAuthPath('/v1/auth/join')).toBe(true);
    expect(isPreIdentityAuthPath('/v1/auth/logout/')).toBe(true);

    for (const p of ['/v1/auth/tenants', '/v1/auth/me', '/v1/auth/switch-tenant']) {
      expect(isPreIdentityAuthPath(p)).toBe(false);
      // Still classified as auth so the VERIFIED per-user limiter uses auth bucket.
      expect(classifyRequest(p, p.includes('switch') ? 'POST' : 'GET')).toBe('auth');
    }
  });

  it('checkAnonymous counts config by IP and never counts tenants by IP', async () => {
    const s = makeService();
    const cfg = await s.checkAnonymous('203.0.113.7', '/v1/auth/config', 'GET');
    expect(cfg).not.toBeNull();
    expect(s.count).toHaveBeenCalledWith(null, 'auth', 'ip:203.0.113.7', 60);

    const ten = await s.checkAnonymous('203.0.113.7', '/v1/auth/tenants', 'GET');
    expect(ten).toBeNull();
    expect(s.count).toHaveBeenCalledTimes(1); // only config was counted!
  });
});
