/**
 * Resolves the caller into a tenant context, or rejects the request.
 *
 * dev mode : x-tenant-id / x-user-id / x-roles headers (local development only)
 * jwt mode : a verified Cognito JWT — `custom:tenant_id` names the tenant and
 *            `sub` the user. Verification (signature, issuer, expiry) belongs
 *            in front of this guard; the guard only trusts an already-verified
 *            claim set.
 *
 * The guard is deny-by-default: a request without a tenant context never
 * reaches a handler, and handlers never receive a tenant id from the body.
 */
import {
  ForbiddenException,
  HttpException,
  Inject,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import type { CanActivate, ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';
import { AuthService, UnauthorizedError } from '../auth/auth.service.js';
import { SessionService } from '../session/session.service.js';
import { DatabaseService } from '../db/database.service.js';
import { RateLimitService } from '../ratelimit/rate-limit.service.js';
import { resolveScope } from './scope.js';
import { loadConfig } from '../config.js';
import { ROLE_HEADER, TENANT_HEADER, USER_HEADER, type TenantContext } from './tenant-context.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Resolves the caller into a tenant context, or rejects the request.
 *
 * 'jwt' mode: a verified Cognito token supplies the tenant and the user. The
 *   tenant id comes ONLY from the verified token — never from a header or a
 *   request body, and never from anything the caller can edit.
 * 'dev' mode: x-tenant-id / x-user-id / x-roles headers, for local development.
 *
 * Deny by default: a request without a verified identity never reaches a
 * handler.
 */
@Injectable()
export class TenantGuard implements CanActivate {
  private readonly authMode = loadConfig().authMode;

  // Explicit @Inject: esbuild does not emit design:paramtypes metadata.
  constructor(
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(SessionService) private readonly session: SessionService,
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(RateLimitService) private readonly limiter: RateLimitService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<Request>();
    const resolved = await this.resolve(request);
    if (!resolved) {
      throw new UnauthorizedException(
        'No tenant context. Provide a verified identity with a tenant claim.',
      );
    }
    // The limit is checked HERE, after the identity is verified: this is the
    // only point where the system may trust who the caller is. The pre-identity
    // middleware has already covered the sign-in paths, which have no identity
    // to key on.
    const decision = await this.limiter.checkVerified(
      resolved,
      request.originalUrl ?? request.path,
      request.method,
    );
    if (decision && !decision.allowed) {
      request.res?.setHeader?.('Retry-After', String(decision.retryAfterSeconds));
      throw new HttpException(
        {
          error: 'rate_limit_exceeded',
          bucket: decision.bucket,
          limit: decision.limit,
          count: decision.count,
          retryAfter: decision.retryAfterSeconds,
        },
        429,
      );
    }
    request.hrms = resolved;
    return true;
  }

  private async resolve(request: Request): Promise<TenantContext | null> {
    const header = (name: string): string | undefined => {
      const value = request.header(name);
      return value === undefined || value === '' ? undefined : value;
    };

    if (this.authMode === 'jwt') {
      // A signed session cookie first (the browser holds no token), then a
      // bearer token for API clients that manage their own credentials.
      let identity: TenantContext | null = null;
      // The session store is a database read, and a database that cannot be
      // reached is a SERVER failure, not an authentication failure. It is
      // tracked separately for exactly that reason: see below.
      let storeUnavailable = false;
      try {
        identity = await this.session.resolveFromCookie(request.header('cookie'));
      } catch {
        storeUnavailable = true;
      }
      if (!identity) {
        const authorization = request.header('authorization');
        if (authorization) {
          try {
            identity = await this.auth.verify(authorization);
          } catch (error) {
            if (error instanceof UnauthorizedError) throw new UnauthorizedException(error.code);
            throw new UnauthorizedException('token verification failed');
          }
        }
      }
      if (!identity) {
        // A browser holds NO token - the session cookie is the credential, and
        // it is the only thing a browser can send. With neither, the truth is
        // "no session", and saying so matters: `missing_header` speaks about a
        // bearer token the caller was never supposed to send, and it sent
        // whoever was diagnosing a dropped cookie looking at the wrong place.
        //
        // But a store that could not be REACHED is different: the caller may
        // well be signed in. Answering 401 there tells the browser its
        // session is gone, and the web app sends the user to the identity
        // provider to sign in again - because the database was briefly down.
        // On 19 December the database was unreachable for a few seconds and
        // every signed-in user was thrown out of the product. A store that is
        // unavailable is a 503: retry, do not sign in again.
        if (storeUnavailable) {
          throw new ServiceUnavailableException('the session store is unavailable');
        }
        throw new UnauthorizedException('no_session');
      }
      // The scope is a database read. A failure there is a SERVER error, not
      // an authentication failure, so it is deliberately outside the try
      // above - and it must never fall back to a header, which in jwt mode is
      // whatever the caller typed.
      const scope = await resolveScope(this.db, identity.tenantId, identity.userId, {
        allowHeaderFallback: false,
      });
      // A TENANT USER, until the self principal guard says otherwise. The
      // guard that turns a request into a self principal runs later, on the
      // self surface only, and it resolves the employee from the membership
      // itself - not from this scope.
      return {
        ...identity,
        employeeId: scope.employeeId,
        entityIds: scope.entityIds,
        reportIds: scope.reportIds,
        actorKind: 'TENANT_USER',
        selfEmployeeId: null,
      };
    }

    const tenantId = header(TENANT_HEADER);
    const userId = header(USER_HEADER);
    const roles = (header(ROLE_HEADER) ?? '')
      .split(',')
      .map((role) => role.trim())
      .filter((role) => role.length > 0);

    if (tenantId === undefined || !UUID.test(tenantId)) return null;
    if (userId === undefined || !UUID.test(userId)) return null;
    const headerEmployeeId = request.header('x-employee-id') ?? undefined;
    const headerEntityRaw = request.header('x-entity-ids') ?? request.header('x-entity-id') ?? '';
    const headerEntityIds = headerEntityRaw.split(',').map((s) => s.trim()).filter(Boolean);
    const scope = await resolveScope(this.db, tenantId, userId, {
      headerEmployeeId,
      headerEntityIds,
      // In dev mode the headers ARE the identity, so they may stand in for a
      // missing binding. They never may in production.
      allowHeaderFallback: true,
    });
    // A TENANT USER, until the self principal guard says otherwise.
    //
    // The dev-mode `x-employee-id` header lands in `employeeId`, which is the
    // MANAGER anchor, not a self principal. The self surface never reads it:
    // the employee a self request acts on is resolved from the membership,
    // inside the tenant, by the self principal guard. A header is something
    // the caller typed, and a self-service caller must not be able to NAME
    // anyone - not even in development.
    return {
      tenantId,
      userId,
      roles,
      employeeId: scope.employeeId,
      entityIds: scope.entityIds,
      reportIds: scope.reportIds,
      actorKind: 'TENANT_USER',
      selfEmployeeId: null,
    };
  }
}

/** Throws unless the caller's roles cover every required role. */
export function requireRoles(context: TenantContext, ...required: string[]): void {
  const missing = required.filter((role) => !context.roles.includes(role));
  if (missing.length > 0) {
    throw new ForbiddenException(`Missing role(s): ${missing.join(', ')}`);
  }
}
