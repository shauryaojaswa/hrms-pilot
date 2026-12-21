import { describe, expect, it } from 'vitest';
import { ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import { SessionAuthGuard } from '../../src/session/session.guard.js';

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
  };
  return {
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
}

function guardWith(resolveFromCookie: (cookie: string | undefined) => Promise<unknown>) {
  const session = { resolveFromCookie };
  return new SessionAuthGuard(session as never);
}

describe('the session guard when the session store cannot be reached', () => {
  it('answers 503, not 401: a database outage is not a signed-out user', async () => {
    const guard = guardWith(storeUnreachable);

    const error = await guard
      .canActivate(contextWith({ cookie: 'hrms_session=whatever' }))
      .catch((e: unknown) => e);

    // A 401 here tells the browser its session is gone, and the web app
    // sends the user to the identity provider to sign in again - because the
    // database was briefly down. On 19 December that is exactly what threw
    // every signed-in user out of the product. A store that is unavailable is
    // a 503: retry, do not sign in again. This is the rule the tenant guard
    // already applies.
    expect(error).toBeInstanceOf(ServiceUnavailableException);
    expect((error as ServiceUnavailableException).getStatus()).toBe(503);
  });

  it('still refuses a caller with no session at all, as 401', async () => {
    const guard = guardWith(async () => null);

    const error = await guard.canActivate(contextWith({})).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(UnauthorizedException);
    expect((error as UnauthorizedException).getStatus()).toBe(401);
  });

  it('lets a caller with a valid session through', async () => {
    const ctx = {
      tenantId: '550e8400-e29b-41d4-a716-446655440000',
      userId: '123e4567-e89b-12d3-a456-426614174000',
      roles: ['payroll.view'],
      employeeId: null,
      entityIds: null,
      actorKind: 'TENANT_USER' as const,
      selfEmployeeId: null,
    };
    const guard = guardWith(async () => ctx);

    const ok = await guard.canActivate(contextWith({ cookie: 'hrms_session=good' }));

    expect(ok).toBe(true);
  });
});
