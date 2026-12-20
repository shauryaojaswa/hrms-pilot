import { describe, expect, it } from 'vitest';
import { ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import { TenantGuard } from '../../src/tenancy/tenant.guard.js';
import { UnauthorizedError } from '../../src/auth/auth.service.js';

process.env.AUTH_MODE = 'jwt';

const TENANT = '550e8400-e29b-41d4-a716-446655440000';
const USER = '123e4567-e89b-12d3-a456-426614174000';

/**
 * A session store that cannot be reached.
 *
 * This is what a database outage looks like to the guard: the cookie is
 * perfectly good, but the row behind it cannot be read.
 */
const storeUnreachable = async (): Promise<never> => {
  throw new Error('connect ECONNREFUSED 10.0.1.7:5432');
};

function contextWith(headers: Record<string, string>): ExecutionContext {
  const request = {
    header: (name: string): string | undefined => headers[name.toLowerCase()],
    originalUrl: '/v1/employees',
    path: '/v1/employees',
    method: 'GET',
    res: { setHeader: () => undefined },
  };
  return {
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
}

function guardWith(overrides: {
  resolveFromCookie?: (cookie: string | undefined) => Promise<unknown>;
  verify?: (header: string | undefined) => Promise<unknown>;
}) {
  const session = {
    resolveFromCookie:
      overrides.resolveFromCookie ?? (async () => null),
  };
  const auth = {
    verify:
      overrides.verify ??
      (async () => {
        throw new UnauthorizedError('invalid_claims');
      }),
  };
  const db = {
    withTenant: async (_tenantId: string, fn: (c: unknown) => Promise<unknown>) =>
      fn({ query: async () => ({ rows: [] }) }),
  };
  const limiter = { checkVerified: async () => null };
  return new TenantGuard(auth as never, session as never, db as never, limiter as never);
}

describe('the tenant guard when the session store cannot be reached', () => {
  it('answers 503, not 401: a database outage is not a signed-out user', async () => {
    const guard = guardWith({ resolveFromCookie: storeUnreachable });

    const error = await guard
      .canActivate(contextWith({ cookie: 'hrms_session=whatever' }))
      .catch((e: unknown) => e);

    // A 401 here tells the browser its session is gone, and the web app
    // sends the user to the identity provider to sign in again - because the
    // database was briefly down. On 19 December that is exactly what threw
    // every signed-in user out of the product.
    expect(error).toBeInstanceOf(ServiceUnavailableException);
    expect((error as ServiceUnavailableException).getStatus()).toBe(503);
  });

  it('still refuses a caller with no credential at all, as 401', async () => {
    const guard = guardWith({ resolveFromCookie: async () => null });

    const error = await guard
      .canActivate(contextWith({}))
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(UnauthorizedException);
    // 'no_session', not 'missing_header': a browser holds no token, and
    // 'missing_header' complains about an Authorization header the caller
    // was never supposed to send.
    expect((error as UnauthorizedException).message).toBe('no_session');
  });

  it('lets an API client with a bearer token in even when the store is down', async () => {
    const guard = guardWith({
      resolveFromCookie: storeUnreachable,
      verify: async () => ({ tenantId: TENANT, userId: USER, roles: ['hr.view'] }),
    });

    const ok = await guard.canActivate(
      contextWith({ authorization: 'Bearer a.valid.token' }),
    );

    expect(ok).toBe(true);
  });

  it('refuses an invalid bearer token as 401 even when the store is down', async () => {
    const guard = guardWith({ resolveFromCookie: storeUnreachable });

    const error = await guard
      .canActivate(contextWith({ authorization: 'Bearer not-a-token' }))
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(UnauthorizedException);
  });
});
