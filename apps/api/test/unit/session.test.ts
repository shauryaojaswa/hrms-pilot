import { describe, expect, it, vi } from 'vitest';
import {
  SessionService,
  sessionSecret,
  isProductionEnv,
  SESSION_TTL_MS,
} from '../../src/session/session.service.js';
import type { SessionRow, SessionStore } from '../../src/session/session.store.js';
import { contextFromClaims } from '../../src/auth/tenant-claims.js';

const TENANT = '550e8400-e29b-41d4-a716-446655440000';
const USER = '123e4567-e89b-12d3-a456-426614174000';

/**
 * An in-memory store with the same semantics as the Postgres one: a session
 * disappears when it is destroyed or when it expires, and an authorisation
 * request can be taken exactly once.
 */
class FakeStore implements SessionStore {
  readonly sessions = new Map<string, SessionRow>();
  readonly requests = new Map<string, { verifier: string; expiresAt: number }>();

  async create(ctx: { tenantId: string; userId: string; roles: string[] }, id: string, expiresAt: number) {
    const row: SessionRow = {
      id,
      tenantId: ctx.tenantId,
      userId: ctx.userId,
      roles: ctx.roles,
      createdAt: Date.now(),
      expiresAt,
    };
    this.sessions.set(id, row);
    return row;
  }

  async read(id: string): Promise<SessionRow | null> {
    const row = this.sessions.get(id);
    if (!row) return null;
    if (row.expiresAt <= Date.now()) {
      this.sessions.delete(id);
      return null;
    }
    return row;
  }

  async destroy(id: string): Promise<void> {
    this.sessions.delete(id);
  }

  async putAuthRequest(state: string, verifier: string, expiresAt: number): Promise<void> {
    this.requests.set(state, { verifier, expiresAt });
  }

  async takeAuthRequest(state: string): Promise<string | null> {
    const row = this.requests.get(state);
    this.requests.delete(state);
    if (!row) return null;
    if (row.expiresAt <= Date.now()) return null;
    return row.verifier;
  }
}

const service = () => new SessionService(new FakeStore());

describe('SessionService', () => {
  it('creates and reads a session', async () => {
    const s = service();
    const rec = await s.createSession({ tenantId: TENANT, userId: USER, roles: ['r'] });
    expect(rec.id).toBeTruthy();
    const read = await s.readSession(rec.id);
    expect(read?.tenantId).toBe(TENANT);
    expect(read?.roles).toEqual(['r']);
  });

  it('destroys a session', async () => {
    const s = service();
    const rec = await s.createSession({ tenantId: TENANT, userId: USER, roles: [] });
    await s.destroySession(rec.id);
    expect(await s.readSession(rec.id)).toBeNull();
  });

  it('expires a session', async () => {
    const s = service();
    const rec = await s.createSession({ tenantId: TENANT, userId: USER, roles: [] }, 0);
    expect(await s.readSession(rec.id)).toBeNull();
  });

  it('resolves tenant context from signed cookie', async () => {
    const s = service();
    const rec = await s.createSession({ tenantId: TENANT, userId: USER, roles: ['r'] });
    const cookie = s.signSessionCookie(rec.id, rec.expiresAt);
    const ctx = await s.resolveFromCookie(`hrms_session=${cookie}`);
    expect(ctx).toEqual({
      tenantId: TENANT,
      userId: USER,
      roles: ['r'],
      employeeId: null,
      entityIds: null,
      // A session names a TENANT USER. It never names a self principal: the
      // employee a self-service request acts on is resolved from the
      // membership, inside the tenant, by the self principal guard.
      actorKind: 'TENANT_USER',
      selfEmployeeId: null,
    });
  });

  it('rejects tampered cookie', async () => {
    const s = service();
    const rec = await s.createSession({ tenantId: TENANT, userId: USER, roles: [] });
    const parts = s.signSessionCookie(rec.id, rec.expiresAt).split('.');
    parts[2] = parts[2]!.slice(0, -1) + (parts[2]!.endsWith('a') ? 'b' : 'a');
    expect(await s.resolveFromCookie(`hrms_session=${parts.join('.')}`)).toBeNull();
  });

  it('rejects a cookie whose session was destroyed', async () => {
    const s = service();
    const rec = await s.createSession({ tenantId: TENANT, userId: USER, roles: [] });
    const cookie = s.signSessionCookie(rec.id, rec.expiresAt);
    await s.destroySession(rec.id);
    expect(await s.resolveFromCookie(`hrms_session=${cookie}`)).toBeNull();
  });

  it('cookie flags include HttpOnly, SameSite=Lax, Secure in prod', () => {
    const s = service();
    const attrs = s.cookieAttributes(true);
    expect(attrs).toContain('HttpOnly');
    expect(attrs).toContain('SameSite=Lax');
    expect(attrs).toContain('Secure');
    const attrsNoSecure = s.cookieAttributes(false);
    expect(attrsNoSecure).not.toContain('Secure');
  });

  it('cookie carries the shared parent domain when given one', () => {
    const attrs = service().cookieAttributes(true, '.example.com');
    expect(attrs).toContain('Domain=.example.com');
  });

  /**
   * The session cookie must live exactly as long as the session it signs.
   *
   * What bit: Express's `maxAge` is in MILLISECONDS, and the value handed to
   * it was divided by 1000 as one writes a raw Set-Cookie header. The cookie
   * carried `Max-Age=28` where 8 hours was meant: the app signed a person in
   * and refused them every request half a minute later. The signed value
   * inside the cookie said 8 hours - the attribute did not - so the session
   * and its cookie disagreed about the same lifetime.
   */
  describe('the session cookie lifetime (Express maxAge is milliseconds)', () => {
    it('is the session lifetime in MILLISECONDS, not seconds', async () => {
      const s = service();
      const rec = await s.createSession({ tenantId: TENANT, userId: USER, roles: [] });
      const opts = s.sessionCookieOptions(rec.expiresAt, true);
      const lifetimeMs = rec.expiresAt - Date.now();
      // The exact value: the cookie dies when the session dies.
      expect(opts.maxAge).toBeGreaterThan(lifetimeMs - 5000);
      expect(opts.maxAge).toBeLessThan(lifetimeMs + 1000);
      // And the unit: a division by 1000 anywhere puts this under 30 seconds.
      expect(opts.maxAge).toBeGreaterThan(7 * 60 * 60 * 1000);
    });

    it('never returns a negative lifetime', () => {
      const opts = service().sessionCookieOptions(Date.now() - 60_000, true);
      expect(opts.maxAge).toBe(0);
    });

    it('has the flags the session needs', () => {
      const opts = service().sessionCookieOptions(Date.now() + 1000, true);
      expect(opts.httpOnly).toBe(true);
      expect(opts.sameSite).toBe('lax');
      expect(opts.path).toBe('/');
      expect(opts.secure).toBe(true);
      expect(service().sessionCookieOptions(Date.now() + 1000, false).secure).toBe(false);
    });

    it('agrees with the raw-header form, which is in seconds', () => {
      // Two spellings of one cookie: if they ever disagree about the unit
      // again, this fails before a person has to notice it in a browser.
      //
      // The clock is FROZEN for this test. Both spellings read "now" on their
      // own, and two reads of a MOVING clock can land on opposite sides of a
      // half-second boundary - 28800 against 28799 - so the test failed at
      // random on CI. That race was in the TEST, never in the cookie: the
      // production code is right, and the assertion below stays strict.
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date('2026-01-15T10:00:00.000Z'));
        const s = service();
        const attrs = s.cookieAttributes(true);
        const headerSeconds = Number(/Max-Age=(\d+)/.exec(attrs)![1]);
        const opts = s.sessionCookieOptions(Date.now() + SESSION_TTL_MS, true);
        expect(Math.round(opts.maxAge / 1000)).toBe(headerSeconds);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('PKCE: rejects unknown state', async () => {
    expect(await service().consumeAuthRequest('nope')).toBeNull();
  });

  it('PKCE: single-use state', async () => {
    const s = service();
    const { state } = await s.issueAuthRequest();
    const v = await s.consumeAuthRequest(state);
    expect(typeof v).toBe('string');
    expect(await s.consumeAuthRequest(state)).toBeNull();
  });

  it('PKCE: state mismatch rejected', async () => {
    const s = service();
    await s.issueAuthRequest();
    expect(await s.consumeAuthRequest('different-state')).toBeNull();
  });

  it('PKCE: the challenge is the base64url SHA-256 of the verifier', async () => {
    const s = service();
    const { codeVerifier, codeChallenge } = await s.issueAuthRequest();
    const expected = await import('node:crypto').then((crypto) =>
      crypto.createHash('sha256').update(codeVerifier).digest('base64url'),
    );
    expect(codeChallenge).toBe(expected);
  });

  it('the signing secret has no default in production', () => {
    expect(isProductionEnv({ NODE_ENV: 'production' })).toBe(true);
    expect(() => sessionSecret({ NODE_ENV: 'production' })).toThrow(/SESSION_SECRET/);
    expect(() => sessionSecret({ NODE_ENV: 'production', SESSION_SECRET: 'x' })).not.toThrow();
    expect(sessionSecret({ NODE_ENV: 'development' })).toContain('dev-only');
  });

  it('contextFromClaims mapping', () => {
    const ctx = contextFromClaims({ sub: USER, 'custom:tenant_id': TENANT, 'custom:roles': 'a,b' });
    expect(ctx).toEqual({
      tenantId: TENANT,
      userId: USER,
      roles: ['a', 'b'],
      employeeId: null,
      entityIds: null,
      // A verified token names a TENANT USER, and only that.
      actorKind: 'TENANT_USER',
      selfEmployeeId: null,
    });
  });
});
