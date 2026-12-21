import { describe, expect, it } from 'vitest';
import {
  SessionService,
  sessionSecret,
  isProductionEnv,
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
