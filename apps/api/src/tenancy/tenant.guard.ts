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
import { ForbiddenException, Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import type { CanActivate, ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';
import { AuthService, UnauthorizedError } from '../auth/auth.service.js';
import { SessionService } from '../session/session.service.js';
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
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<Request>();
    const resolved = await this.resolve(request);
    if (!resolved) {
      throw new UnauthorizedException(
        'No tenant context. Provide a verified identity with a tenant claim.',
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
      // Every rejection is an authentication failure (401), never a 500.
      try {
        const fromSession = await this.session.resolveFromCookie(request.header('cookie'));
        if (fromSession) {
          return fromSession;
        }
        return await this.auth.verify(request.header('authorization'));
      } catch (error) {
        if (error instanceof UnauthorizedError) throw new UnauthorizedException(error.code);
        throw new UnauthorizedException('token verification failed');
      }
    }

    const tenantId = header(TENANT_HEADER);
    const userId = header(USER_HEADER);
    const roles = (header(ROLE_HEADER) ?? '')
      .split(',')
      .map((role) => role.trim())
      .filter((role) => role.length > 0);

    if (tenantId === undefined || !UUID.test(tenantId)) return null;
    // The user id is a uuid (Cognito `sub`); it is stored in created_by / actor_id.
    if (userId === undefined || !UUID.test(userId)) return null;
    return { tenantId, userId, roles };
  }
}

/** Throws unless the caller's roles cover every required role. */
export function requireRoles(context: TenantContext, ...required: string[]): void {
  const missing = required.filter((role) => !context.roles.includes(role));
  if (missing.length > 0) {
    throw new ForbiddenException(`Missing role(s): ${missing.join(', ')}`);
  }
}
