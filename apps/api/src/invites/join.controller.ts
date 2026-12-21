/**
 * THE EMPLOYEE'S WAY IN (design §3.1, "Account provisioning").
 *
 *   POST /v1/auth/join          redeem an invite code and start the sign-in
 *   GET  /v1/auth/self-signup   what to do when you have no account
 *
 * WHY A SEPARATE ENTRY POINT
 *
 * A self-signed-up Cognito user has NO tenant claim: the claim is set by an
 * administrator when the account is created, and a person who signs
 * themselves up has nobody to set it for them. So the ordinary sign-in
 * cannot resolve a tenant for them - and the tenant is exactly what the
 * invite carries.
 *
 * So the redemption happens HERE, before the identity provider is involved:
 * the code is checked, the tenant is read from the invite, and the pending
 * sign-in request carries the invite (as a hash) into the identity
 * provider's round trip. When the identity comes back, the callback binds
 * that identity to the employee the invite named.
 *
 * THE CODE NEVER TRAVELS IN A URL
 *
 * It is typed into a form, hashed, and attached to the pending request that
 * the sign-in flow already keeps server side. The browser only ever holds
 * the random OAuth `state`. A code in a URL is a bearer credential that
 * escapes every control the product puts around it - it lands in access
 * logs, in the `Referer` header, in browser history and in a chat window.
 *
 * THE LIMITS
 *
 * The attempts are counted twice, because there are two things to stop: a
 * flood from one place, and a hammering of one code. Neither limit is a
 * substitute for the code's entropy - 120 bits is not guessable - they are
 * what makes a flood visible and countable.
 *
 * WHAT THIS DOES NOT DO
 *
 * It does not create a Cognito account, and it does not change the user
 * pool. Whether a person may create an account at all is the operator's
 * decision about their own identity provider; the runbook says exactly what
 * to change, and the product refuses to change it silently.
 */
import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpException,
  Inject,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { log } from '../common/logging.js';
import { toJsonSafe } from '../common/serialize.js';
import { RateLimitService } from '../ratelimit/rate-limit.service.js';
import {
  OAUTH_STATE_COOKIE_NAME,
  SessionService,
} from '../session/session.service.js';
import { isSecureRequest } from '../auth/cookie-security.js';
import { loadCognitoConfig } from '../auth/cognito-verifier.js';
import { hashInviteCode, inviteCodeFingerprint, normalizeInviteCode } from './invite-code.js';
import { INVALID_INVITE_MESSAGE, InvitesService } from './invites.service.js';

/**
 * How many invite attempts one address may make a minute.
 *
 * The number is shaped by the office, not by a rule of thumb: an office of
 * 200 people behind one NAT shares one address, and an onboarding morning
 * is exactly when every one of them types a code. Thirty a minute is three
 * times the plausible rush, and it is still nothing against 120 bits.
 */
export const INVITE_ATTEMPTS_PER_IP = 30;

/**
 * How many attempts one code may collect a minute.
 *
 * A code is bound to one invite, so this is the "stop hammering this one"
 * limit. Ten a minute is generous for a person who mistypes and ruthless
 * for a guesser.
 */
export const INVITE_ATTEMPTS_PER_CODE = 10;

@Controller('v1/auth')
export class EmployeeJoinController {
  constructor(
    @Inject(InvitesService) private readonly invites: InvitesService,
    @Inject(SessionService) private readonly session: SessionService,
    @Inject(RateLimitService) private readonly limiter: RateLimitService,
  ) {}

  /**
   * Redeem an invite code and start the sign-in.
   *
   * The response is the identity provider's authorization URL, exactly like
   * the ordinary sign-in entry point returns, so the browser journey is the
   * same one the product already has.
   */
  @Post('join')
  async join(
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<unknown> {
    const input = (body && typeof body === 'object' ? body : {}) as { code?: unknown };
    const code = typeof input.code === 'string' ? input.code.trim() : '';
    if (code.length === 0) {
      throw new BadRequestException('the invite code is missing');
    }

    const normalized = normalizeInviteCode(code);
    if (!normalized) {
      // A code that cannot be one is refused without a database round trip.
      await this.countAttempt(request, null);
      throw new BadRequestException(INVALID_INVITE_MESSAGE);
    }

    const codeHash = hashInviteCode(normalized);
    await this.countAttempt(request, codeHash);

    // Which tenant owns this invite? The code carries the tenant - that is
    // what an invite IS.
    const tenantId = await this.invites.tenantForCodeHash(codeHash);
    if (!tenantId) {
      log('warn', 'employee invite redemption refused', {
        reason: 'UNKNOWN_CODE',
        fingerprint: inviteCodeFingerprint(codeHash),
      });
      throw new BadRequestException(INVALID_INVITE_MESSAGE);
    }

    // The employer's own switch. Off means off: the honest answer is that
    // this employer does not let employees make their own accounts.
    if (!(await this.invites.selfSignUpEnabled(tenantId))) {
      throw new ForbiddenException(
        'Your employer has not enabled self sign-up. Ask them to create your account for you.',
      );
    }

    // Is the code still redeemable? Checked HERE, while the person is still
    // on the page, and not after a round trip to the identity provider.
    const redeemable = await this.invites.checkRedeemable(tenantId, codeHash);
    if (!redeemable.ok) {
      await this.invites.auditAttempt(tenantId, redeemable.reason ?? 'UNKNOWN_CODE');
      log('warn', 'employee invite redemption refused', {
        reason: redeemable.reason ?? 'UNKNOWN_CODE',
        fingerprint: inviteCodeFingerprint(codeHash),
      });
      throw new BadRequestException(INVALID_INVITE_MESSAGE);
    }

    // The attempt is on the record either way: this tenant's chain says a
    // code was presented, and whether it was accepted.
    await this.invites.auditAttempt(tenantId, 'ACCEPTED');

    // The pending sign-in request carries the invite, as a HASH. The state
    // cookie is what proves to the callback that this browser is the one
    // that started the flow.
    const pending = await this.session.issueAuthRequest(codeHash);
    const cfg = loadCognitoConfig();
    const domain = process.env.COGNITO_DOMAIN ?? '';
    if (domain.length === 0 || cfg.clientId.length === 0) {
      throw new HttpException(
        {
          error: 'the sign-in flow is not configured',
          message:
            'the sign-in flow is not configured: COGNITO_DOMAIN and COGNITO_CLIENT_ID must be set',
        },
        503,
      );
    }
    const redirectUri =
      process.env.COGNITO_REDIRECT_URI ??
      `${process.env.API_PUBLIC_URL ?? 'http://localhost:3000'}/v1/auth/callback`;
    const authorizationUrl = this.session.buildAuthorizationUrl({
      domain,
      clientId: cfg.clientId,
      redirectUri,
      state: pending.state,
      codeChallenge: pending.codeChallenge,
    });

    const secure = isSecureRequest(request);
    response.cookie(OAUTH_STATE_COOKIE_NAME, pending.state, {
      httpOnly: true,
      secure,
      sameSite: 'lax',
      path: '/v1/auth',
      maxAge: 10 * 60 * 1000,
    });

    return toJsonSafe({ domain, clientId: cfg.clientId, redirectUri, authorizationUrl });
  }

  /**
   * What to do when you have no account.
   *
   * This endpoint is deliberately dull: it names no tenant and reveals
   * nothing. It exists so that the product can say, in one place and in
   * words, what an employee without an account should do - and so that the
   * answer is never an error page.
   */
  @Get('self-signup')
  async selfSignup(): Promise<unknown> {
    return toJsonSafe({
      available: true,
      method: 'INVITE_CODE',
      instructions: [
        'Ask your employer for an invite code.',
        'Enter it on the sign-in page. It is a single-use code that expires.',
        'You will be asked to create a sign-in account with your email address - the same address your employer used for the invite.',
        'If your employer has not enabled self sign-up, ask them to create the account for you.',
      ],
      notice:
        'An invite code is redeemed by an account, and the account is created by your employer\'s sign-in provider. ' +
        'This product never creates one behind the provider\'s back.',
    });
  }

  /**
   * Count one attempt, against the address AND against the code.
   *
   * Both buckets are counted before the answer is given, so a flood is
   * visible in the counters even when every attempt is refused.
   */
  private async countAttempt(request: Request, codeHash: string | null): Promise<void> {
    const ip = String(request?.ip ?? request?.socket?.remoteAddress ?? 'unknown');
    const perIp = await this.limiter.count(null, 'invite', `ip:${ip}`, INVITE_ATTEMPTS_PER_IP);
    if (!perIp.allowed) {
      throw this.rateLimited(perIp.retryAfterSeconds);
    }
    if (codeHash) {
      const perCode = await this.limiter.count(
        null,
        'invite_code',
        `code:${inviteCodeFingerprint(codeHash)}`,
        INVITE_ATTEMPTS_PER_CODE,
      );
      if (!perCode.allowed) {
        throw this.rateLimited(perCode.retryAfterSeconds);
      }
    }
  }

  /** The 429, with the same shape the pre-identity limiter uses. */
  private rateLimited(retryAfterSeconds: number): HttpException {
    return new HttpException(
      {
        error: 'rate_limit_exceeded',
        bucket: 'invite',
        retryAfter: retryAfterSeconds,
        message:
          'Too many invite attempts. Wait a minute and try again, or ask your employer for a new code.',
      },
      429,
    );
  }
}
