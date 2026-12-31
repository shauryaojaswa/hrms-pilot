import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { TenantContext } from '../tenancy/tenant-context.js';
import type { SessionIdentity, SessionRow, SessionStore } from './session.store.js';

export const SESSION_COOKIE_NAME = 'hrms_session';
export const OAUTH_STATE_COOKIE_NAME = 'hrms_oauth_state';
export const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
export const PENDING_TTL_MS = 10 * 60 * 1000;

export interface SessionRecord {
  id: string;
  ctx: SessionIdentity;
  createdAt: number;
  expiresAt: number;
}

export interface PendingAuth {
  state: string;
  codeVerifier: string;
  codeChallenge: string;
  createdAt: number;
  expiresAt: number;
  /**
   * The invite this sign-in is for, as a HASH.
   *
   * Null for an ordinary sign-in. It is a hash and never the code: the code
   * is typed into a form by the employee, and it stays server side. The
   * pending request is protected by the state, exactly like the PKCE
   * verifier.
   */
  inviteCodeHash: string | null;
}

function base64Url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function isProductionEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV === 'production' || env.DEPLOYMENT === 'production';
}

/**
 * The key that signs the session cookie.
 *
 * There is NO default in production: a shared, published fallback secret
 * would let anyone who has read this file forge a session cookie. In
 * development the fallback keeps local work frictionless.
 */
export function sessionSecret(env: NodeJS.ProcessEnv = process.env): string {
  const value = env.SESSION_SECRET;
  if (value && value.length > 0) return value;
  if (isProductionEnv(env)) {
    throw new Error('SESSION_SECRET is required in production');
  }
  return 'dev-only-session-secret-change-in-production';
}

export const OPERATOR_COOKIE_NAME = 'hrms_operator';

export class SessionService {
  constructor(private readonly store: SessionStore) {}

  /** A new session id: 256 bits of randomness, base64url encoded. */
  newSessionId(): string {
    return base64Url(randomBytes(32));
  }

  async createSession(
    ctx: SessionIdentity,
    ttlMs: number = SESSION_TTL_MS,
  ): Promise<SessionRecord> {
    const id = this.newSessionId();
    const now = Date.now();
    const expiresAt = now + ttlMs;
    await this.store.create(ctx, id, expiresAt);
    return { id, ctx, createdAt: now, expiresAt };
  }

  async readSession(id: string): Promise<SessionRow | null> {
    if (typeof id !== 'string' || id.length === 0) return null;
    return this.store.read(id);
  }

  async destroySession(id: string): Promise<void> {
    if (typeof id !== 'string' || id.length === 0) return;
    await this.store.destroy(id);
  }

  /**
   * The tenant context behind a session cookie, or null.
   *
   * The signature is checked BEFORE the database is touched, so an unsigned
   * id never reaches the store; the row behind the id must also exist, must
   * not be revoked and must not have expired.
   */
  async resolveFromCookie(cookieHeader: string | undefined): Promise<TenantContext | null> {
    const value = parseCookie(cookieHeader, SESSION_COOKIE_NAME);
    if (!value) return null;
    const verified = this.verifySignedCookie(value);
    if (!verified) return null;
    const row = await this.store.read(verified.sessionId);
    if (!row) return null;
    if (verified.expiresAt !== row.expiresAt) return null;
    // A session names a TENANT USER. The employee a self-service request acts
    // on is resolved separately, from the membership, by the self principal
    // guard - never from the session row and never from the request.
    return {
      tenantId: row.tenantId,
      userId: row.userId,
      roles: row.roles,
      employeeId: null,
      entityIds: null,
      actorKind: 'TENANT_USER',
      selfEmployeeId: null,
    };
  }

  signSessionCookie(sessionId: string, expiresAt: number): string {
    const payload = `${sessionId}.${expiresAt}`;
    const sig = createHmac('sha256', sessionSecret()).update(payload).digest('hex');
    return `${payload}.${sig}`;
  }

  verifySignedCookie(value: string): { sessionId: string; expiresAt: number } | null {
    if (typeof value !== 'string' || value.length === 0) return null;
    const parts = value.split('.');
    if (parts.length !== 3) return null;
    const [sessionId, expiresStr, sig] = parts as [string, string, string];
    const expiresAt = Number(expiresStr);
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return null;
    const payload = `${sessionId}.${expiresAt}`;
    const expected = createHmac('sha256', sessionSecret()).update(payload).digest('hex');
    let ok = false;
    try {
      ok = timingSafeEqual(Buffer.from(sig, 'hex'), Buffer.from(expected, 'hex'));
    } catch {
      ok = false;
    }
    if (!ok) return null;
    return { sessionId, expiresAt };
  }

  /**
   * Narrow operator-only cookie for an operator who has zero companies so
   * far. Signed with the same SESSION_SECRET (HMAC-SHA256), never holds any
   * tenant claim, and is accepted ONLY by platform/auth operator endpoints —
   * never by `resolveFromCookie` or `TenantGuard`.
   */
  signOperatorCookie(operatorId: string, sub: string, expiresAt: number): string {
    const payload = base64Url(
      Buffer.from(JSON.stringify({ o: operatorId, s: sub, e: expiresAt }), 'utf8'),
    );
    const sig = createHmac('sha256', sessionSecret()).update(`operator:${payload}`).digest('hex');
    return `${payload}.${sig}`;
  }

  resolveOperatorCookie(
    cookieHeader: string | undefined,
  ): { operatorId: string; sub: string; expiresAt: number } | null {
    const value = parseCookie(cookieHeader, OPERATOR_COOKIE_NAME);
    if (!value) return null;
    const parts = value.split('.');
    if (parts.length !== 2) return null;
    const [payload, sig] = parts as [string, string];
    if (!/^[0-9a-f]{64}$/i.test(sig)) return null;
    const expected = createHmac('sha256', sessionSecret()).update(`operator:${payload}`).digest('hex');
    let ok = false;
    try {
      ok = timingSafeEqual(Buffer.from(sig, 'hex'), Buffer.from(expected, 'hex'));
    } catch {
      ok = false;
    }
    if (!ok) return null;
    try {
      const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
        o?: unknown;
        s?: unknown;
        e?: unknown;
      };
      const operatorId = typeof parsed.o === 'string' ? parsed.o : '';
      const sub = typeof parsed.s === 'string' ? parsed.s : '';
      const expiresAt = Number(parsed.e);
      if (
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(operatorId) ||
        sub.length === 0 ||
        sub.length > 300 ||
        !Number.isFinite(expiresAt) ||
        expiresAt <= Date.now()
      ) {
        return null;
      }
      return { operatorId, sub, expiresAt };
    } catch {
      return null;
    }
  }

  /**
   * The options handed to Express's `res.cookie` for the session cookie.
   *
   * EXPRESS'S `maxAge` IS IN MILLISECONDS. That is the whole comment, and it
   * is here because of a bug: the session cookie once carried `Max-Age=28` -
   * 28 SECONDS - where 8 hours was meant, because a lifetime in milliseconds
   * was divided by 1000 (as one writes in a raw `Set-Cookie` header) before
   * being handed to Express. The app signed a person in and then refused them
   * every request half a minute later, forever. The value below is the
   * lifetime in milliseconds and is never divided.
   *
   * `cookieAttributes` builds the same cookie as a raw header string, where
   * `Max-Age` IS in seconds - the one place the conversion belongs.
   */
  sessionCookieOptions(
    expiresAt: number,
    secure: boolean,
    domain?: string | null,
  ): {
    httpOnly: boolean;
    secure: boolean;
    sameSite: 'lax';
    path: string;
    maxAge: number;
    domain?: string;
  } {
    return {
      httpOnly: true,
      secure,
      sameSite: 'lax',
      path: '/',
      maxAge: Math.max(0, expiresAt - Date.now()),
      ...(domain && domain.length > 0 ? { domain } : {}),
    };
  }

  cookieAttributes(secure: boolean, domain?: string | null): string {
    // Built from the SAME options as the Express path. The raw header writes
    // Max-Age in seconds, so the single conversion lives here.
    const opts = this.sessionCookieOptions(Date.now() + SESSION_TTL_MS, secure, domain);
    const parts = [
      `${SESSION_COOKIE_NAME}=`,
      'HttpOnly',
      'Path=/',
      'SameSite=Lax',
      `Max-Age=${Math.floor(opts.maxAge / 1000)}`,
    ];
    if (secure) parts.push('Secure');
    // A shared parent domain lets the web app and the API see the same
    // cookie when they live on sibling hosts.
    if (domain && domain.length > 0) parts.push(`Domain=${domain}`);
    return parts.join('; ');
  }

  /**
   * A pending authorisation request.
   *
   * `inviteCodeHash` is the invite this sign-in is for, if any: the hash,
   * never the code. It travels with the request because the callback has to
   * know WHICH invite to redeem once the identity comes back, and the code
   * must not travel in a URL to say so.
   */
  async issueAuthRequest(inviteCodeHash?: string | null): Promise<PendingAuth> {
    const state = base64Url(randomBytes(16));
    const codeVerifier = base64Url(randomBytes(32));
    const codeChallenge = base64Url(createHash('sha256').update(codeVerifier).digest());
    const now = Date.now();
    const expiresAt = now + PENDING_TTL_MS;
    await this.store.putAuthRequest(state, codeVerifier, expiresAt, inviteCodeHash ?? null);
    return {
      state,
      codeVerifier,
      codeChallenge,
      createdAt: now,
      expiresAt,
      inviteCodeHash: inviteCodeHash ?? null,
    };
  }

  async consumeAuthRequest(state: string): Promise<string | null> {
    if (typeof state !== 'string' || state.length === 0) return null;
    return this.store.takeAuthRequest(state);
  }

  /**
   * The pending request AND the invite it carries, taken exactly once.
   *
   * The ordinary sign-in has no invite, and gets `inviteCodeHash: null` -
   * which is how the callback tells "sign in" from "redeem an invite".
   */
  async consumePendingAuth(
    state: string,
  ): Promise<{ codeVerifier: string; inviteCodeHash: string | null } | null> {
    if (typeof state !== 'string' || state.length === 0) return null;
    const store = this.store;
    if (typeof store.takeAuthRequestDetail === 'function') {
      return store.takeAuthRequestDetail(state);
    }
    const verifier = await store.takeAuthRequest(state);
    return verifier ? { codeVerifier: verifier, inviteCodeHash: null } : null;
  }

  buildAuthorizationUrl(params: {
    domain: string;
    clientId: string;
    redirectUri: string;
    state: string;
    codeChallenge: string;
  }): string {
    const u = new URL('/oauth2/authorize', params.domain);
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('client_id', params.clientId);
    u.searchParams.set('redirect_uri', params.redirectUri);
    u.searchParams.set('scope', 'openid email profile');
    u.searchParams.set('state', params.state);
    u.searchParams.set('code_challenge', params.codeChallenge);
    u.searchParams.set('code_challenge_method', 'S256');
    return u.toString();
  }

  async exchangeCode(params: {
    domain: string;
    clientId: string;
    redirectUri: string;
    code: string;
    codeVerifier: string;
    /**
     * Where the token endpoint really is.
     *
     * The default is the identity provider's own domain. The override exists
     * because the browser and the API can reach that domain by different
     * names - behind a load balancer the browser says `localhost` and the
     * task says the internal name - and the token exchange must go wherever
     * the API can actually reach it, while the ISSUER (which is only
     * compared as a string) stays the one the browser used.
     */
    tokenUrl?: string;
  }): Promise<{ idToken?: string; accessToken?: string }> {
    const tokenUrl = params.tokenUrl ?? new URL('/oauth2/token', params.domain).toString();
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: params.clientId,
      code: params.code,
      redirect_uri: params.redirectUri,
      code_verifier: params.codeVerifier,
    });
    const res = await fetch(tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    if (!res.ok) {
      throw new Error(`token_exchange_failed:${res.status}`);
    }
    const json = (await res.json()) as { id_token?: string; access_token?: string };
    return { idToken: json.id_token, accessToken: json.access_token };
  }
}

export function parseCookie(header: string | undefined, name: string): string | null {
  if (typeof header !== 'string' || header.length === 0) return null;
  const cookies = header.split(';');
  for (const c of cookies) {
    const idx = c.indexOf('=');
    if (idx < 0) continue;
    const k = c.slice(0, idx).trim();
    if (k !== name) continue;
    const v = c.slice(idx + 1).trim();
    try {
      return decodeURIComponent(v);
    } catch {
      return v;
    }
  }
  return null;
}

/** A short, non-reversible fingerprint for logs. Never log the value itself. */
export function fingerprint(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 8);
}
