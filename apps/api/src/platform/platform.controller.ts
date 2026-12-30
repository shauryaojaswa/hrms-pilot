/**
 * Platform administration endpoints.
 *
 *   GET  /v1/platform/tenants   the companies this operator may enter
 *   POST /v1/platform/tenants   create a company
 *
 * These routes are NOT behind the tenant guard: a platform operator is not a
 * tenant user until it enters a company. The identity is therefore resolved
 * here, from a verified session cookie or a verified bearer token (jwt mode),
 * and the answer must be an operator - anybody else gets a 403. In dev mode
 * the identity is the `x-operator-sub` header, exactly as the other dev
 * headers stand in for a verified identity.
 */
import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpException,
  Inject,
  Param,
  Post,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { toJsonSafe } from '../common/serialize.js';
import { AuthService } from '../auth/auth.service.js';
import { SessionService } from '../session/session.service.js';
import { OperatorService } from '../operator/operator.service.js';
import { RateLimitService } from '../ratelimit/rate-limit.service.js';
import { PlatformService } from './platform.service.js';
import { ClientPortalUsersService } from './client-portal-users.service.js';
import { loadConfig } from '../config.js';

/** Platform administration is rare and expensive: a small budget per operator. */
const PLATFORM_LIMIT_PER_MINUTE = 30;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Controller('v1/platform')
export class PlatformController {
  private readonly authMode = loadConfig().authMode;

  constructor(
    @Inject(PlatformService) private readonly platform: PlatformService,
    @Inject(OperatorService) private readonly operator: OperatorService,
    @Inject(SessionService) private readonly session: SessionService,
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(RateLimitService) private readonly limiter: RateLimitService,
    @Inject(ClientPortalUsersService) private readonly clientLogins: ClientPortalUsersService,
  ) {}

  @Get('tenants')
  async list(@Req() request: Request): Promise<unknown> {
    const operatorId = await this.requireOperator(request);
    await this.limit(operatorId);
    return toJsonSafe({ items: await this.platform.listCompanies(operatorId) });
  }

  @Post('tenants')
  async create(@Req() request: Request, @Body() body: unknown): Promise<unknown> {
    const operatorId = await this.requireOperator(request);
    if (this.authMode !== 'dev' && this.session.resolveOperatorCookie(request.header('cookie'))) {
      this.assertOperatorCookieOrigin(request);
    }
    await this.limit(operatorId);
    return toJsonSafe(await this.platform.createCompany(operatorId, body, null));
  }

  /**
   * Close (delete) a whole company. Requires the operator's own login
   * password in the POST body — never in a URL — and verifies it with
   * AWS Cognito server-side before closing anything.
   */
  @Post('tenants/:tenantId/delete')
  async deleteTenant(
    @Param('tenantId') tenantId: string,
    @Req() request: Request,
    @Body() body: unknown,
  ): Promise<unknown> {
    const operatorId = await this.requireOperator(request);
    if (this.authMode !== 'dev' && this.session.resolveOperatorCookie(request.header('cookie'))) {
      this.assertOperatorCookieOrigin(request);
    }
    await this.limit(operatorId);
    if (!UUID.test(String(tenantId ?? ''))) throw new BadRequestException('tenantId must be a uuid');
    const password = body && typeof body === 'object' ? (body as { password?: unknown }).password : undefined;
    if (typeof password !== 'string' || password.length === 0) {
      throw new BadRequestException('password is required to delete a company');
    }
    if (password.length > 256) throw new BadRequestException('password is too long');
    return toJsonSafe(await this.platform.deleteCompanyForOperator(operatorId, tenantId, password));
  }

  /**
   * Company-scoped client portal logins. Every route requires a platform
   * operator AND the service verifies the operator owns `:tenantId`.
   */
  @Get('tenants/:tenantId/client-logins')
  async listClientLogins(
    @Param('tenantId') tenantId: string,
    @Req() request: Request,
  ): Promise<unknown> {
    const operatorId = await this.requireOperator(request);
    await this.limit(operatorId);
    if (!UUID.test(String(tenantId ?? ''))) throw new BadRequestException('tenantId must be a uuid');
    return toJsonSafe(await this.clientLogins.listClientLogins(operatorId, tenantId));
  }

  @Post('tenants/:tenantId/client-logins')
  async createClientLogin(
    @Param('tenantId') tenantId: string,
    @Req() request: Request,
    @Body() body: unknown,
  ): Promise<unknown> {
    const operatorId = await this.requireOperator(request);
    if (this.authMode !== 'dev' && this.session.resolveOperatorCookie(request.header('cookie'))) {
      this.assertOperatorCookieOrigin(request);
    }
    await this.limit(operatorId);
    if (!UUID.test(String(tenantId ?? ''))) throw new BadRequestException('tenantId must be a uuid');
    return toJsonSafe(await this.clientLogins.createClientLogin(operatorId, tenantId, body));
  }

  @Post('tenants/:tenantId/client-logins/password')
  async resetClientLoginPassword(
    @Param('tenantId') tenantId: string,
    @Req() request: Request,
    @Body() body: unknown,
  ): Promise<unknown> {
    const operatorId = await this.requireOperator(request);
    if (this.authMode !== 'dev' && this.session.resolveOperatorCookie(request.header('cookie'))) {
      this.assertOperatorCookieOrigin(request);
    }
    await this.limit(operatorId);
    if (!UUID.test(String(tenantId ?? ''))) throw new BadRequestException('tenantId must be a uuid');
    return toJsonSafe(await this.clientLogins.resetClientLoginPassword(operatorId, tenantId, body));
  }

  @Post('tenants/:tenantId/client-logins/status')
  async setClientLoginEnabled(
    @Param('tenantId') tenantId: string,
    @Req() request: Request,
    @Body() body: unknown,
  ): Promise<unknown> {
    const operatorId = await this.requireOperator(request);
    if (this.authMode !== 'dev' && this.session.resolveOperatorCookie(request.header('cookie'))) {
      this.assertOperatorCookieOrigin(request);
    }
    await this.limit(operatorId);
    if (!UUID.test(String(tenantId ?? ''))) throw new BadRequestException('tenantId must be a uuid');
    return toJsonSafe(await this.clientLogins.setClientLoginEnabled(operatorId, tenantId, body));
  }

  /** Cross-site POST protection for the operator bootstrap cookie. */
  private assertOperatorCookieOrigin(request: Request): void {
    const origin = String(request.header('origin') ?? '').trim();
    const allowed = new Set<string>();
    const webUrl = String(process.env.WEB_APP_URL ?? '').trim();
    if (webUrl) {
      try { allowed.add(new URL(webUrl).origin); } catch { /* ignore */ }
    }
    for (const entry of String(process.env.CORS_ORIGINS ?? '').split(',')) {
      const item = entry.trim();
      if (item) allowed.add(item);
    }
    if (!origin || !allowed.has(origin)) {
      throw new ForbiddenException('operator session origin is not allowed');
    }
  }

  /**
   * The operator behind this request, or a 403.
   *
   * A session that belongs to an ordinary tenant user is refused even though
   * it is a perfectly valid session: platform administration is not a tenant
   * role, and no tenant role can grant it.
   */
  private async requireOperator(request: Request): Promise<string> {
    if (this.authMode === 'dev') {
      // Dev mode: the headers ARE the identity. An operator may prove itself
      // either way it can in production - by the subject it signs in with, or
      // by the tenant user row its session already names.
      const sub = request.header('x-operator-sub');
      const fromSub = sub ? await this.operator.operatorIdBySub(sub) : null;
      if (fromSub) return fromSub;
      const tenantId = request.header('x-tenant-id') ?? '';
      const userId = request.header('x-user-id') ?? '';
      const fromUser = UUID.test(tenantId) && UUID.test(userId)
        ? await this.operator.operatorIdOfUser(tenantId, userId)
        : null;
      if (fromUser) return fromUser;
      throw new ForbiddenException(
        'platform administration requires an operator identity (dev mode: send x-operator-sub)',
      );
    }

    const session = await this.session.resolveFromCookie(request.header('cookie'));
    if (session) {
      const id = await this.operator.operatorIdOfUser(session.tenantId, session.userId);
      if (id) return id;
    }

    // Operator bootstrap cookie (operator has zero companies so far): verify
    // HMAC signature and expiry, then re-check the operator is still ACTIVE.
    const opCookie = this.session.resolveOperatorCookie(request.header('cookie'));
    if (opCookie) {
      const id = await this.operator.operatorIdBySub(opCookie.sub);
      if (id && id === opCookie.operatorId) return id;
    }

    const authorization = request.header('authorization');
    if (authorization) {
      try {
        const verified = await this.auth.verify(authorization);
        if (verified) {
          const id = await this.operator.operatorIdBySub(verified.userId);
          if (id) return id;
        }
      } catch {
        // An unverifiable token is not an operator: fall through to the 403.
      }
    }

    throw new ForbiddenException('platform administration requires an operator identity');
  }

  /** A budget of its own: this surface is not covered by the tenant guard's limiter. */
  private async limit(operatorId: string): Promise<void> {
    const decision = await this.limiter.count(
      null,
      'platform_admin',
      `op:${operatorId}`,
      PLATFORM_LIMIT_PER_MINUTE,
    );
    if (!decision.allowed) {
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
  }
}
