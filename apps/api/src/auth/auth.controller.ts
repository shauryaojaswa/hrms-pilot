import {
  Controller,
  Get,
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
import { loadCognitoConfig, type CognitoConfig } from './cognito-verifier.js';
import { AuthService } from './auth.service.js';
import {
  SessionService,
  SESSION_COOKIE_NAME,
  OAUTH_STATE_COOKIE_NAME,
  parseCookie,
} from '../session/session.service.js';
import { contextFromClaims } from './tenant-claims.js';
import { cookieDomain, isSecureRequest } from './cookie-security.js';
import { InvitesService } from '../invites/invites.service.js';
import { DatabaseService } from '../db/database.service.js';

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
  constructor(
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(SessionService) private readonly session: SessionService,
    @Inject(InvitesService) private readonly invites: InvitesService,
    @Inject(DatabaseService) private readonly db: DatabaseService,
  ) {}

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

    const rec = await this.session.createSession(ctx);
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
    if (!ctx) throw new UnauthorizedException('no_session');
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
}
