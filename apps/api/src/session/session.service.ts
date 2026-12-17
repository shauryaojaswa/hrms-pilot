import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import type { TenantContext } from '../tenancy/tenant-context.js';

export const SESSION_COOKIE_NAME = 'hrms_session';
export const OAUTH_STATE_COOKIE_NAME = 'hrms_oauth_state';
export const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
export const PENDING_TTL_MS = 10 * 60 * 1000;

export interface SessionRecord {
  id: string;
  ctx: TenantContext;
  createdAt: number;
  expiresAt: number;
}

export interface PendingAuth {
  state: string;
  codeVerifier: string;
  createdAt: number;
  expiresAt: number;
}

function base64Url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function secret(): string {
  return process.env.SESSION_SECRET ?? 'dev-only-session-secret-change-in-production';
}

export function isProductionEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV === 'production' || env.DEPLOYMENT === 'production';
}

export class SessionService {
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly pending = new Map<string, PendingAuth>();

  createSession(ctx: TenantContext, ttlMs: number = SESSION_TTL_MS): SessionRecord {
    const id = base64Url(randomBytes(32));
    const now = Date.now();
    const rec: SessionRecord = { id, ctx, createdAt: now, expiresAt: now + ttlMs };
    this.sessions.set(id, rec);
    return rec;
  }

  readSession(id: string): SessionRecord | null {
    if (typeof id !== 'string' || id.length === 0) return null;
    const rec = this.sessions.get(id);
    if (!rec) return null;
    if (rec.expiresAt <= Date.now()) {
      this.sessions.delete(id);
      return null;
    }
    return rec;
  }

  destroySession(id: string): void {
    if (typeof id === 'string' && id.length > 0) this.sessions.delete(id);
  }

  resolveFromCookie(cookieHeader: string | undefined): TenantContext | null {
    const value = parseCookie(cookieHeader, SESSION_COOKIE_NAME);
    if (!value) return null;
    const verified = verifySignedCookieStatic(value);
    if (!verified) return null;
    const rec = this.readSession(verified.sessionId);
    if (!rec) return null;
    if (verified.expiresAt !== rec.expiresAt) return null;
    return rec.ctx;
  }

  signSessionCookie(sessionId: string, expiresAt: number): string {
    const payload = `${sessionId}.${expiresAt}`;
    const sig = createHmac('sha256', secret()).update(payload).digest('hex');
    return `${payload}.${sig}`;
  }

  verifySignedCookie(value: string): { sessionId: string; expiresAt: number } | null {
    return verifySignedCookieStatic(value);
  }

  cookieAttributes(secure: boolean): string {
    const parts = [
      `${SESSION_COOKIE_NAME}=`,
      'HttpOnly',
      'Path=/',
      'SameSite=Lax',
      `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
    ];
    if (secure) parts.push('Secure');
    return parts.join('; ');
  }

  issueAuthRequest(): { state: string; codeVerifier: string; codeChallenge: string } {
    const state = base64Url(randomBytes(16));
    const codeVerifier = base64Url(randomBytes(32));
    const codeChallenge = base64Url(createHash('sha256').update(codeVerifier).digest());
    const now = Date.now();
    this.pending.set(state, { state, codeVerifier, createdAt: now, expiresAt: now + PENDING_TTL_MS });
    this.cleanupPending();
    return { state, codeVerifier, codeChallenge };
  }

  consumeAuthRequest(state: string): string | null {
    if (typeof state !== 'string' || state.length === 0) return null;
    const rec = this.pending.get(state);
    if (!rec) return null;
    this.pending.delete(state);
    if (rec.expiresAt <= Date.now()) return null;
    return rec.codeVerifier;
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
  }): Promise<{ idToken?: string; accessToken?: string }> {
    const tokenUrl = new URL('/oauth2/token', params.domain).toString();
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

  private cleanupPending(): void {
    const now = Date.now();
    for (const [k, v] of this.pending) {
      if (v.expiresAt <= now) this.pending.delete(k);
    }
  }
}

// static helpers using module-level secret
function verifySignedCookieStatic(value: string): { sessionId: string; expiresAt: number } | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  const parts = value.split('.');
  if (parts.length !== 3) return null;
  const [sessionId, expiresStr, sig] = parts as [string, string, string];
  const expiresAt = Number(expiresStr);
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return null;
  const payload = `${sessionId}.${expiresAt}`;
  const expected = createHmac('sha256', secret()).update(payload).digest('hex');
  let ok = false;
  try {
    ok = timingSafeEqual(Buffer.from(sig, 'hex'), Buffer.from(expected, 'hex'));
  } catch {
    ok = false;
  }
  if (!ok) return null;
  return { sessionId, expiresAt };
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

export function fingerprint(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 8);
}
