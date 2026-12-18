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
import { loadConfig } from '../config.js';

@Controller('v1/auth')
export class AuthController {
  constructor(
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(SessionService) private readonly session: SessionService,
  ) {}

  private cognitoConfig(): CognitoConfig {
    return loadCognitoConfig();
  }

  /** The parent domain the session cookie is shared on, if any. */
  private cookieDomain(): string | null {
    const raw = process.env.COOKIE_DOMAIN;
    return raw && raw.length > 0 ? raw : null;
  }

  /**
   * Whether the cookie may be marked Secure.
   *
   * The deployed stack terminates TLS at the load balancer, so the request
   * that sets the cookie arrives with `X-Forwarded-Proto: https` and the
   * cookie IS Secure. A local stack without a TLS terminator speaks plain
   * HTTP, and a browser DROPS a Secure cookie over plain HTTP - so outside
   * production the flag follows the connection, and the local sign-in flow
   * can be run for real.
   *
   * Inside production it is always on. There is no configuration that can
   * weaken it: the alternative - believing a request's own claim to be
   * secure - is the mistake this guard exists to prevent.
   */
  private isSecure(request?: Request): boolean {
    if (loadConfig().authMode !== 'jwt') return false;
    const production =
      process.env.NODE_ENV === 'production' || process.env.DEPLOYMENT === 'production';
    if (production) return true;
    // `req.secure` honours the trusted proxy hop (common/proxy.ts), so it is
    // the address the browser actually used.
    return request?.secure === true;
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
    const verifier = await this.session.consumeAuthRequest(state);
    if (!verifier) {
      throw new UnauthorizedException('invalid_state');
    }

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

    const ctx = contextFromClaims({
      sub: claims.sub,
      'custom:tenant_id': claims['custom:tenant_id'],
      'custom:roles': claims['custom:roles'],
    });
    if (!ctx) throw new UnauthorizedException('invalid_claims');

    const rec = await this.session.createSession(ctx);
    const cookieValue = this.session.signSessionCookie(rec.id, rec.expiresAt);
    const secure = this.isSecure(req);
    res.cookie(SESSION_COOKIE_NAME, cookieValue, {
      httpOnly: true,
      secure,
      sameSite: 'lax',
      path: '/',
      maxAge: Math.floor((rec.expiresAt - Date.now()) / 1000),
      ...(this.cookieDomain() ? { domain: this.cookieDomain()! } : {}),
    });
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
  async me(@Req() req: Request): Promise<{ tenantId: string; userId: string; roles: string[] }> {
    const ctx = await this.session.resolveFromCookie(req.header('cookie'));
    if (!ctx) throw new UnauthorizedException('no_session');
    return { tenantId: ctx.tenantId, userId: ctx.userId, roles: ctx.roles };
  }
}
