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
import { ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import type { CanActivate, ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';
import { loadConfig } from '../config.js';
import { ROLE_HEADER, TENANT_HEADER, USER_HEADER, type TenantContext } from './tenant-context.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Injectable()
export class TenantGuard implements CanActivate {
  private readonly authMode = loadConfig().authMode;

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<Request>();
    const resolved = this.resolve(request);
    if (!resolved) {
      throw new UnauthorizedException(
        'No tenant context. Provide a verified identity with a tenant claim.',
      );
    }
    request.hrms = resolved;
    return true;
  }

  private resolve(request: Request): TenantContext | null {
    const header = (name: string): string | undefined => {
      const value = request.header(name);
      return value === undefined || value === '' ? undefined : value;
    };

    let tenantId: string | undefined;
    let userId: string | undefined;
    let roles: string[] = [];

    if (this.authMode === 'jwt') {
      // The token is verified upstream; its claims are read here.
      const claims = request.header('x-verified-claims');
      if (claims === undefined) return null;
      try {
        const parsed = JSON.parse(Buffer.from(claims, 'base64url').toString('utf8')) as {
          'custom:tenant_id'?: string;
          sub?: string;
          'custom:roles'?: string[];
        };
        tenantId = parsed['custom:tenant_id'];
        userId = parsed.sub;
        roles = parsed['custom:roles'] ?? [];
      } catch {
        return null;
      }
    } else {
      tenantId = header(TENANT_HEADER);
      userId = header(USER_HEADER);
      roles = (header(ROLE_HEADER) ?? '')
        .split(',')
        .map((role) => role.trim())
        .filter((role) => role.length > 0);
    }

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
