import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpException,
  Post,
  Query,
  Req,
  Res,
  Inject,
  ServiceUnavailableException,
  UnauthorizedException,
  ForbiddenException,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { RateLimitService } from '../ratelimit/rate-limit.service.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { loadCognitoConfig, type CognitoConfig } from './cognito-verifier.js';
import { AuthService } from './auth.service.js';
import {
  SessionService,
  SESSION_COOKIE_NAME,
  OPERATOR_COOKIE_NAME,
  SESSION_TTL_MS,
  OAUTH_STATE_COOKIE_NAME,
  parseCookie,
} from '../session/session.service.js';
import { contextFromClaims } from './tenant-claims.js';
import { TenantNotActiveError } from '../session/session.store.js';
import { cookieDomain, isSecureRequest } from './cookie-security.js';
import { InvitesService } from '../invites/invites.service.js';
import { DatabaseService } from '../db/database.service.js';
import { OperatorService } from '../operator/operator.service.js';
import { writeAuditLog } from '../audit/audit-log.js';
import { toJsonSafe } from '../common/serialize.js';
import { loadConfig } from '../config.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The caller as the sign-in surface sees it, before any tenant guard runs. */
interface SignInIdentity {
  tenantId: string;
  userId: string;
  roles: string[];
  /** The session to revoke on a switch; null in dev mode, which has no session. */
  sessionId: string | null;
}

/**
 * The message a person gets when their account exists but is not linked to
 * an employee.
 *
 * It is a sentence, not a code: the person reading it is an employee who
 * signed up and cannot get in, and "invalid_claims" tells them nothing they
 * can act on.
 */
const NO_EMPLOYEE_BINDING =
  'This account is not linked to an employee yet. Redeem the invite code your employer gave you, ' +
  'or ask your employer to create your account for you.';

@Controller('v1/auth')
export class AuthController {
  private readonly authMode = loadConfig().authMode;

  constructor(
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(SessionService) private readonly session: SessionService,
    @Inject(InvitesService) private readonly invites: InvitesService,
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(OperatorService) private readonly operator: OperatorService,
    @Inject(RateLimitService) private readonly limiter: RateLimitService,
  ) {}

  /**
   * Per-verified-user limit for session endpoints (`tenants`, `me`,
   * `switch-tenant`). Keyed by tenant+user, never a shared office IP — one
   * user opening many pages cannot throttle a colleague behind the same NAT,
   * and a tenant's `feature_flags.rate_limits.auth` override still applies.
   */
  private async limitVerifiedSession(
    req: Request,
    ctx: { tenantId: string; userId: string },
  ): Promise<void> {
    const decision = await this.limiter.checkVerified(
      { tenantId: ctx.tenantId, userId: ctx.userId } as TenantContext,
      req.originalUrl ?? req.path,
      req.method,
    );
    if (decision && !decision.allowed) {
      req.res?.setHeader?.('Retry-After', String(decision.retryAfterSeconds));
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

  private cognitoConfig(): CognitoConfig {
    return loadCognitoConfig();
  }

  /** The parent domain the session cookie is shared on, if any. */
  private cookieDomain(): string | null {
    return cookieDomain();
  }

  /**
   * Whether the cookie may be marked Secure.
   *
   * The rule lives in `cookie-security.ts`, because the invite redemption
   * entry point writes the same state cookie and the two MUST agree.
   */
  private isSecure(request?: Request): boolean {
    return isSecureRequest(request);
  }

  @Get('config')
  async config(
    @Req() request: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{
    domain: string;
    clientId: string;
    redirectUri: string;
    authorizationUrl: string;
  }> {
    const cfg = this.cognitoConfig();
    const domain = process.env.COGNITO_DOMAIN ?? '';
    // A deployment without Cognito configured is NOT a server fault, and the
    // answer must say so: a 500 says "our bug", and an operator reading that
    // at 2 a.m. would look in the wrong place. A production process refuses
    // to start without these settings, so this only happens in a
    // development or test environment.
    if (domain.length === 0 || cfg.clientId.length === 0) {
      throw new ServiceUnavailableException(
        'the sign-in flow is not configured: COGNITO_DOMAIN and COGNITO_CLIENT_ID must be set',
      );
    }
    const redirectUri =
      process.env.COGNITO_REDIRECT_URI ??
      `${process.env.API_PUBLIC_URL ?? 'http://localhost:3000'}/v1/auth/callback`;
    const pending = await this.session.issueAuthRequest();
    const authorizationUrl = this.session.buildAuthorizationUrl({
      domain,
      clientId: cfg.clientId,
      redirectUri,
      state: pending.state,
      codeChallenge: pending.codeChallenge,
    });
    // The state is bound to this browser by an HttpOnly cookie. The PKCE
    // verifier itself stays server side: it is stored with the state and is
    // consumed exactly once, so the flow cannot be replayed and does not
    // depend on which API task handles the callback.
    const secure = this.isSecure(request);
    res.cookie(OAUTH_STATE_COOKIE_NAME, pending.state, {
      httpOnly: true,
      secure,
      sameSite: 'lax',
      path: '/v1/auth',
      maxAge: 10 * 60 * 1000,
    });
    return { domain, clientId: cfg.clientId, redirectUri, authorizationUrl };
  }

  @Get('callback')
  async callback(
    @Query('code') code: string,
    @Query('state') state: string,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    // The state must match the cookie this browser was given AND must still
    // be outstanding on the server: that is what makes the flow single use
    // and stops a state that was never issued from being accepted.
    const cookieState = parseCookie(req.header('cookie'), OAUTH_STATE_COOKIE_NAME);
    if (!cookieState || cookieState !== state) {
      throw new UnauthorizedException('invalid_state');
    }
    // The pending request carries the verifier AND, when this sign-in is an
    // invite redemption, the invite it is for. Taking it is the single-use
    // guarantee: two callbacks that race for the same state cannot both get
    // it, and therefore only one of them can redeem the invite.
    const pending = await this.session.consumePendingAuth(state);
    if (!pending) {
      throw new UnauthorizedException('invalid_state');
    }
    const verifier = pending.codeVerifier;

    const cfg = this.cognitoConfig();
    const domain = process.env.COGNITO_DOMAIN ?? '';
    const redirectUri =
      process.env.COGNITO_REDIRECT_URI ??
      `${process.env.API_PUBLIC_URL ?? 'http://localhost:3000'}/v1/auth/callback`;

    let tokens: { idToken?: string; accessToken?: string };
    try {
      tokens = await this.session.exchangeCode({
        domain,
        clientId: cfg.clientId,
        redirectUri,
        code,
        codeVerifier: verifier,
        tokenUrl: process.env.COGNITO_TOKEN_URL || undefined,
      });
    } catch {
      throw new UnauthorizedException('token_exchange_failed');
    }

    const token = tokens.idToken ?? tokens.accessToken;
    if (!token) throw new UnauthorizedException('no_token');

    let claims;
    try {
      claims = await this.auth.verifyTokenRaw(token, cfg);
    } catch {
      throw new UnauthorizedException('invalid_token');
    }

    let ctx = contextFromClaims({
      sub: claims.sub,
      'custom:tenant_id': claims['custom:tenant_id'],
      'custom:roles': claims['custom:roles'],
    });

    // A PLATFORM OPERATOR. One Cognito subject, several companies: the token
    // may name a tenant the operator may not enter (or none at all), and the
    // user id in the token is the subject, not a tenant user row. The landing
    // company is chosen here - the one the token names if the operator may
    // enter it, otherwise the last one used, otherwise the first - and the
    // session is built from THAT company's user row and membership.
    const operatorId = await this.operator.operatorIdBySub(String(claims.sub ?? ''));
    if (operatorId) {
      const claimed = claims['custom:tenant_id'];
      const chosen = await this.operator.chooseTenant(
        operatorId,
        typeof claimed === 'string' ? claimed : null,
      );
      if (!chosen) {
        // A newly registered operator on a deployment with no companies yet
        // (or an operator with no granted company yet) must still reach
        // `/companies` to create or see the first company. Issue a narrow,
        // HMAC-signed, HttpOnly operator cookie — NOT a tenant session — and
        // send the browser straight to `/companies`. `/v1/auth/switch-tenant`
        // exchanges it for an ordinary tenant session once a company exists.
        const expiresAt = Date.now() + SESSION_TTL_MS;
        const opValue = this.session.signOperatorCookie(operatorId, String(claims.sub ?? ''), expiresAt);
        res.cookie(
          OPERATOR_COOKIE_NAME,
          opValue,
          this.session.sessionCookieOptions(expiresAt, this.isSecure(req), this.cookieDomain()),
        );
        res.clearCookie(OAUTH_STATE_COOKIE_NAME, { path: '/v1/auth' });
        const appUrl = process.env.WEB_APP_URL ?? 'http://localhost:3001';
        res.redirect(302, `${appUrl}/companies`);
        return;
      }
      ctx = {
        tenantId: chosen.tenantId,
        userId: chosen.userId,
        roles: chosen.roles,
        employeeId: null,
        entityIds: null,
        actorKind: 'TENANT_USER',
        selfEmployeeId: null,
      };
    }

    if (!ctx) {
      // NO TENANT CLAIM. This is an employee who signed themselves up: the
      // tenant claim is set by an administrator when an account is created,
      // and a person who signs themselves up has nobody to set it for them.
      //
      // The invite is what carries the tenant. So the redemption happens
      // HERE, with the identity that has just come back from the provider:
      // the invite names ONE employee of ONE tenant, and the redemption
      // creates the binding. The employee is never chosen by the redeemer.
      if (!pending.inviteCodeHash) {
        throw new UnauthorizedException(NO_EMPLOYEE_BINDING);
      }
      const appUrl = process.env.WEB_APP_URL ?? 'http://localhost:3001';
      try {
        const redemption = await this.invites.redeem({
          codeHash: pending.inviteCodeHash,
          userId: String(claims.sub ?? ''),
          email: typeof claims.email === 'string' ? claims.email : null,
        });
        ctx = {
          tenantId: redemption.tenantId,
          userId: redemption.userId,
          roles: redemption.roles,
          employeeId: null,
          entityIds: null,
          actorKind: 'TENANT_USER',
          selfEmployeeId: null,
        };
      } catch (error) {
        // The person is a browser, not an API client: send them back to the
        // page that can explain it, instead of a JSON error at the API's
        // own address.
        const code =
          error instanceof ForbiddenException ? 'invite_not_yours' : 'invite_not_valid';
        res.redirect(302, `${appUrl}/auth/callback?error=${code}`);
        return;
      }
    }

    let rec;
    try {
      rec = await this.session.createSession(ctx);
    } catch (error) {
      if (error instanceof TenantNotActiveError) {
        // The company was closed (Delete company) or suspended: a former
        // client login or invitee must not get a new session, even though
        // their Cognito sign-in itself succeeded.
        res.clearCookie(OAUTH_STATE_COOKIE_NAME, { path: '/v1/auth' });
        const appUrl = process.env.WEB_APP_URL ?? 'http://localhost:3001';
        res.redirect(302, `${appUrl}/auth/callback?error=company_closed`);
        return;
      }
      throw error;
    }
    const cookieValue = this.session.signSessionCookie(rec.id, rec.expiresAt);
    const secure = this.isSecure(req);
    // The lifetime is handed over in the unit Express expects (milliseconds) -
    // see the note on sessionCookieOptions. The cookie must live exactly as
    // long as the session it signs: they are one credential.
    res.cookie(
      SESSION_COOKIE_NAME,
      cookieValue,
      this.session.sessionCookieOptions(rec.expiresAt, secure, this.cookieDomain()),
    );
    this.clearOperatorCookie(res);
    res.clearCookie(OAUTH_STATE_COOKIE_NAME, { path: '/v1/auth' });

    const appUrl = process.env.WEB_APP_URL ?? 'http://localhost:3001';
    res.redirect(302, `${appUrl}/auth/callback`);
  }

  @Post('logout')
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<{ ok: boolean }> {
    const value = parseCookie(req.header('cookie'), SESSION_COOKIE_NAME);
    if (value) {
      const v = this.session.verifySignedCookie(value);
      // Deleting the row revokes the session everywhere, not just here.
      if (v) await this.session.destroySession(v.sessionId);
    }
    res.clearCookie(SESSION_COOKIE_NAME, { path: '/' });
    return { ok: true };
  }

  @Get('me')
  async me(@Req() req: Request): Promise<{
    tenantId: string;
    userId: string;
    roles: string[];
    email: string | null;
    fullName: string | null;
    employeeId: string | null;
    entityId: string | null;
  }> {
    const ctx = await this.session.resolveFromCookie(req.header('cookie'));
    if (!ctx && this.authMode !== 'dev') {
      const operatorId = await this.activeOperatorFromCookie(req);
      if (operatorId) {
        await this.limitOperator(req, operatorId);
        return {
          tenantId: '',
          userId: operatorId,
          roles: [],
          email: null,
          fullName: null,
          employeeId: null,
          entityId: null,
        };
      }
    }
    if (!ctx) throw new UnauthorizedException('no_session');
    await this.limitVerifiedSession(req, ctx);
    // Who the person is, and what they are scoped to - server-authoritative,
    // so a screen can show a name and choose a shell without guessing. The
    // ROLES still come from the session (that is what the guard enforces);
    // the profile is presentation, and a missing row leaves nulls rather than
    // failing the endpoint a sign-in depends on.
    const profile = await this.db.withTenant(ctx.tenantId, async (client) => {
      const { rows } = await client.query<{
        email: string | null;
        full_name: string | null;
        employee_id: string | null;
        entity_id: string | null;
      }>(
        `SELECT u.email, u.full_name, m.employee_id, m.entity_id
           FROM users u
           LEFT JOIN memberships m ON m.tenant_id = u.tenant_id AND m.user_id = u.id
          WHERE u.tenant_id = $1 AND u.id = $2`,
        [ctx.tenantId, ctx.userId],
      );
      return rows[0] ?? null;
    });
    return {
      tenantId: ctx.tenantId,
      userId: ctx.userId,
      roles: ctx.roles,
      email: profile?.email ?? null,
      fullName: profile?.full_name ?? null,
      employeeId: profile?.employee_id ?? null,
      entityId: profile?.entity_id ?? null,
    };
  }

  /**
   * GET /v1/auth/tenants - the companies this identity may enter.
   *
   * An ordinary tenant user gets exactly one entry (their own company), so a
   * screen can always show the company it is in. A platform operator gets
   * every company it may enter, with headcount and the last run, so a switcher
   * can be drawn without a second call.
   */
  @Get('tenants')
  async tenants(@Req() req: Request): Promise<unknown> {
    const identity = await this.currentIdentity(req);
    if (!identity && this.authMode !== 'dev') {
      const operatorId = await this.activeOperatorFromCookie(req);
      if (operatorId) {
        await this.limitOperator(req, operatorId);
        const items = await this.operator.listTenants(operatorId);
        return toJsonSafe({
          current: '',
          operator: true,
          tenants: items.map((tenant) => ({ ...tenant, current: false })),
        });
      }
    }
    if (!identity) throw new UnauthorizedException('no_session');
    await this.limitVerifiedSession(req, identity);

    const operatorId = await this.operatorFor(req, identity);
    if (operatorId) {
      const items = await this.operator.listTenants(operatorId);
      return toJsonSafe({
        current: identity.tenantId,
        operator: true,
        tenants: items.map((tenant) => ({ ...tenant, current: tenant.tenantId === identity.tenantId })),
      });
    }

    const single = await this.db.withTenant(identity.tenantId, async (client) => {
      const tenant = await client.query<{ id: string; name: string; created_at: Date | string }>(
        'SELECT id, name, created_at FROM tenants WHERE id = $1',
        [identity.tenantId],
      );
      const headcount = await client.query<{ c: string }>(
        'SELECT count(*)::bigint AS c FROM employees WHERE tenant_id = $1',
        [identity.tenantId],
      );
      const run = await client.query<{ status: string; created_at: Date | string }>(
        'SELECT status, created_at FROM payroll_runs WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 1',
        [identity.tenantId],
      );
      return { tenant: tenant.rows[0] ?? null, headcount: headcount.rows[0]?.c ?? '0', run: run.rows[0] ?? null };
    });

    return toJsonSafe({
      current: identity.tenantId,
      operator: false,
      tenants: [
        {
          tenantId: identity.tenantId,
          tenantName: single.tenant?.name ?? '',
          roles: identity.roles,
          userId: identity.userId,
          headcount: Number(single.headcount),
          lastRunStatus: single.run?.status ?? null,
          lastRunAt: single.run?.created_at ?? null,
          createdAt: single.tenant?.created_at ?? null,
          current: true,
        },
      ],
    });
  }

  /**
   * POST /v1/auth/switch-tenant { tenantId }
   *
   * A company switch is a SERVER-SIDE RE-BIND of the session: the old session
   * is destroyed and a new one is issued for the target company. The tenant id
   * in the body is a REQUEST, never an identity - access is checked against
   * the operator's own record, and a company the operator may not enter is a
   * 403, not a redirect to some other company.
   */
  @Post('switch-tenant')
  async switchTenant(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() body: unknown,
  ): Promise<unknown> {
    const identity = await this.currentIdentity(req);
    if (!identity && this.authMode !== 'dev') {
      const bootstrapOperatorId = await this.activeOperatorFromCookie(req);
      if (bootstrapOperatorId) {
        await this.limitOperator(req, bootstrapOperatorId);
        const targetId = String((body as { tenantId?: unknown } | null)?.tenantId ?? '').trim();
        if (!UUID.test(targetId)) throw new BadRequestException('tenantId must be a uuid');
        const bootUserId = await this.operator.tenantUserId(bootstrapOperatorId, targetId);
        if (!bootUserId) throw new ForbiddenException('this account may not enter that company');
        const bootRoles = await this.operator.rolesOfTenantUser(targetId, bootUserId);
        if (bootRoles === null) throw new ForbiddenException('this account has no membership in that company');
        const bootRequestId = req.header('x-request-id') ?? null;
        await this.db.withTenant(targetId, async (client) => {
          await writeAuditLog(client, {
            tenantId: targetId,
            actorId: bootUserId,
            action: 'auth.tenant.switch',
            entity: 'tenant',
            entityId: targetId,
            before: { operatorBootstrap: true },
            after: { to: targetId, actor: bootUserId, requestId: bootRequestId },
          });
        });
        await this.operator.setLastTenant(bootstrapOperatorId, targetId);
        let bootRec;
        try {
          bootRec = await this.session.createSession({
            tenantId: targetId,
            userId: bootUserId,
            roles: bootRoles,
          });
        } catch (error) {
          if (error instanceof TenantNotActiveError) {
            throw new ForbiddenException('this company is closed');
          }
          throw error;
        }
        const bootCookie = this.session.signSessionCookie(bootRec.id, bootRec.expiresAt);
        res.cookie(
          SESSION_COOKIE_NAME,
          bootCookie,
          this.session.sessionCookieOptions(bootRec.expiresAt, this.isSecure(req), this.cookieDomain()),
        );
        this.clearOperatorCookie(res);
        return toJsonSafe({
          tenantId: targetId,
          userId: bootUserId,
          roles: bootRoles,
          switched: true,
        });
      }
    }
    if (!identity) throw new UnauthorizedException('no_session');
    await this.limitVerifiedSession(req, identity);

    const target = String((body as { tenantId?: unknown } | null)?.tenantId ?? '').trim();
    if (!UUID.test(target)) throw new BadRequestException('tenantId must be a uuid');

    const operatorId = await this.operatorFor(req, identity);
    if (!operatorId) throw new ForbiddenException('this account cannot switch companies');

    const userId = await this.operator.tenantUserId(operatorId, target);
    if (!userId) throw new ForbiddenException('this account may not enter that company');
    const roles = await this.operator.rolesOfTenantUser(target, userId);
    if (roles === null) throw new ForbiddenException('this account has no membership in that company');

    const requestId = req.header('x-request-id') ?? null;
    // The audit row is written in BOTH companies: the one being left and the
    // one being entered. A switch that cannot be audited does not happen.
    await this.db.withTenant(target, async (client) => {
      await writeAuditLog(client, {
        tenantId: target,
        actorId: userId,
        action: 'auth.tenant.switch',
        entity: 'tenant',
        entityId: target,
        before: { tenantId: identity.tenantId },
        after: { from: identity.tenantId, to: target, actor: identity.userId, requestId },
      });
    });
    if (identity.tenantId !== target) {
      await this.db.withTenant(identity.tenantId, async (client) => {
        await writeAuditLog(client, {
          tenantId: identity.tenantId,
          actorId: identity.userId,
          action: 'auth.tenant.switch',
          entity: 'tenant',
          entityId: identity.tenantId,
          after: { from: identity.tenantId, to: target, actor: identity.userId, requestId },
        });
      });
    }
    await this.operator.setLastTenant(operatorId, target);

    if (this.authMode === 'dev') {
      // Dev mode has no session: the browser holds the identity in
      // localStorage, and the answer tells it what to write there.
      return toJsonSafe({ tenantId: target, userId, roles, switched: true });
    }

    // The old session dies BEFORE the new one exists, so replaying the
    // previous cookie after a switch fails.
    if (identity.sessionId) await this.session.destroySession(identity.sessionId);
    let rec;
    try {
      rec = await this.session.createSession({ tenantId: target, userId, roles });
    } catch (error) {
      if (error instanceof TenantNotActiveError) {
        throw new ForbiddenException('this company is closed');
      }
      throw error;
    }
    const cookieValue = this.session.signSessionCookie(rec.id, rec.expiresAt);
    res.cookie(
      SESSION_COOKIE_NAME,
      cookieValue,
      this.session.sessionCookieOptions(rec.expiresAt, this.isSecure(req), this.cookieDomain()),
    );
    return toJsonSafe({ tenantId: target, userId, roles, switched: true });
  }

  /**
   * The caller, as the sign-in surface sees it.
   *
   * jwt mode: the session cookie, verified. dev mode: the dev headers, which
   * ARE the identity in development. Anything else is "no session".
   */
  private async currentIdentity(req: Request): Promise<SignInIdentity | null> {
    if (this.authMode === 'dev') {
      const tenantId = req.header('x-tenant-id') ?? '';
      const userId = req.header('x-user-id') ?? '';
      if (!UUID.test(tenantId) || !UUID.test(userId)) return null;
      const roles = (req.header('x-roles') ?? '')
        .split(',')
        .map((role) => role.trim())
        .filter((role) => role.length > 0);
      return { tenantId, userId, roles, sessionId: null };
    }
    const value = parseCookie(req.header('cookie'), SESSION_COOKIE_NAME);
    if (!value) return null;
    const verified = this.session.verifySignedCookie(value);
    if (!verified) return null;
    const ctx = await this.session.resolveFromCookie(req.header('cookie'));
    if (!ctx) return null;
    return { tenantId: ctx.tenantId, userId: ctx.userId, roles: ctx.roles, sessionId: verified.sessionId };
  }

  /**
   * The operator behind this identity, or null when it is an ordinary tenant
   * user. In dev mode the operator subject is a header, exactly as the other
   * dev headers stand in for a verified identity.
   */
  /** Verify signed operator cookie and re-check the operator is still ACTIVE. */
  private async activeOperatorFromCookie(req: Request): Promise<string | null> {
    const cookie = this.session.resolveOperatorCookie(req.header('cookie'));
    if (!cookie) return null;
    const id = await this.operator.operatorIdBySub(cookie.sub);
    return id && id === cookie.operatorId ? id : null;
  }

  /** Per-operator rate limit on operator-cookie endpoints (tenant_id NULL bucket). */
  private async limitOperator(req: Request, operatorId: string): Promise<void> {
    const decision = await this.limiter.count(null, 'auth', `op:${operatorId}`, 60);
    if (decision && !decision.allowed) {
      req.res?.setHeader?.('Retry-After', String(decision.retryAfterSeconds));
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

  private clearOperatorCookie(res: Response): void {
    const domain = this.cookieDomain();
    res.clearCookie(OPERATOR_COOKIE_NAME, {
      path: '/',
      ...(domain && domain.length > 0 ? { domain } : {}),
    });
  }

  private async operatorFor(req: Request, identity: SignInIdentity): Promise<string | null> {
    const fromUser = await this.operator.operatorIdOfUser(identity.tenantId, identity.userId);
    if (fromUser) return fromUser;
    if (this.authMode !== 'dev') return null;
    return this.operator.operatorIdBySub(req.header('x-operator-sub') ?? '');
  }
}
