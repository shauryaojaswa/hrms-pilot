import {
  Controller,
  Get,
  Post,
  Query,
  Req,
  Res,
  Inject,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { loadCognitoConfig, type CognitoConfig } from './cognito-verifier.js';
import { AuthService } from './auth.service.js';
import { SessionService, SESSION_COOKIE_NAME, OAUTH_STATE_COOKIE_NAME, parseCookie as parseCookieValueImported } from '../session/session.service.js';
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

  @Get('config')
  config(@Res({ passthrough: true }) res: Response): {
    domain: string;
    clientId: string;
    redirectUri: string;
    authorizationUrl: string;
  } {
    const cfg = this.cognitoConfig();
    const domain = process.env.COGNITO_DOMAIN ?? '';
    const redirectUri = process.env.COGNITO_REDIRECT_URI ?? `${process.env.API_PUBLIC_URL ?? 'http://localhost:3000'}/v1/auth/callback`;
    const req = this.session.issueAuthRequest();
    const authorizationUrl = this.session.buildAuthorizationUrl({
      domain,
      clientId: cfg.clientId,
      redirectUri,
      state: req.state,
      codeChallenge: req.codeChallenge,
    });
    // Store the PKCE verifier in a short-lived, HttpOnly cookie so the callback
    // (possibly a different process instance) can recover it. We also keep an
    // in-memory copy for the single-instance case.
    const secure = loadConfig().authMode === 'jwt' && (process.env.NODE_ENV === 'production' || process.env.DEPLOYMENT === 'production');
    res.cookie(OAUTH_STATE_COOKIE_NAME, JSON.stringify({ state: req.state, verifier: req.codeVerifier }), {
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
    // Recover PKCE verifier: prefer the cookie (cross-instance), fall back to
    // the in-memory store.
    let verifier: string | null = null;
    const cookieRaw = parseCookieValue(req.header('cookie'), OAUTH_STATE_COOKIE_NAME);
    if (cookieRaw) {
      try {
        const parsed = JSON.parse(cookieRaw) as { state?: string; verifier?: string };
        if (parsed.state === state && typeof parsed.verifier === 'string') {
          verifier = parsed.verifier;
        }
      } catch {
        // ignore
      }
    }
    if (!verifier) {
      verifier = this.session.consumeAuthRequest(state);
    } else {
      // consume to prevent replay
      this.session.consumeAuthRequest(state);
    }

    if (!verifier) {
      // state mismatch / unknown / expired
      throw new UnauthorizedException('invalid_state');
    }
    // Also enforce that the state was issued (in-memory) when present.
    // If state not in in-memory store AND no cookie, already rejected above.

    const cfg = this.cognitoConfig();
    const domain = process.env.COGNITO_DOMAIN ?? '';
    const redirectUri = process.env.COGNITO_REDIRECT_URI ?? `${process.env.API_PUBLIC_URL ?? 'http://localhost:3000'}/v1/auth/callback`;

    let tokens: { idToken?: string; accessToken?: string };
    try {
      tokens = await this.session.exchangeCode({
        domain,
        clientId: cfg.clientId,
        redirectUri,
        code,
        codeVerifier: verifier,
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

    const rec = this.session.createSession(ctx);
    const cookieValue = this.session.signSessionCookie(rec.id, rec.expiresAt);
    const secure = process.env.NODE_ENV === 'production' || process.env.DEPLOYMENT === 'production';
    res.cookie(SESSION_COOKIE_NAME, cookieValue, {
      httpOnly: true,
      secure,
      sameSite: 'lax',
      path: '/',
      maxAge: Math.floor((rec.expiresAt - Date.now()) / 1000),
    });
    // clear oauth cookie
    res.clearCookie(OAUTH_STATE_COOKIE_NAME, { path: '/v1/auth' });

    const appUrl = process.env.WEB_APP_URL ?? 'http://localhost:3001';
    res.redirect(302, `${appUrl}/auth/callback`);
  }

  @Post('logout')
  logout(@Req() req: Request, @Res({ passthrough: true }) res: Response): { ok: boolean } {
    const value = parseCookieValue(req.header('cookie'), SESSION_COOKIE_NAME);
    if (value) {
      const v = this.session.verifySignedCookie(value);
      if (v) this.session.destroySession(v.sessionId);
    }
    res.clearCookie(SESSION_COOKIE_NAME, { path: '/' });
    return { ok: true };
  }

  @Get('me')
  me(@Req() req: Request): { tenantId: string; userId: string; roles: string[] } {
    const ctx = this.session.resolveFromCookie(req.header('cookie'));
    if (!ctx) throw new UnauthorizedException('no_session');
    return { tenantId: ctx.tenantId, userId: ctx.userId, roles: ctx.roles };
  }
}

function parseCookieValue(header: string | undefined, name: string): string | null {
  return parseCookieValueImported(header, name);
}
