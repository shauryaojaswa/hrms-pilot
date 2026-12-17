import { describe, expect, it } from 'vitest';
import { SessionService } from '../../src/session/session.service.js';
import { contextFromClaims } from '../../src/auth/tenant-claims.js';

const TENANT = '550e8400-e29b-41d4-a716-446655440000';
const USER = '123e4567-e89b-12d3-a456-426614174000';

describe('SessionService', () => {
  it('creates and reads a session', () => {
    const s = new SessionService();
    const rec = s.createSession({ tenantId: TENANT, userId: USER, roles: ['r'] });
    expect(rec.id).toBeTruthy();
    const read = s.readSession(rec.id);
    expect(read?.ctx).toEqual({ tenantId: TENANT, userId: USER, roles: ['r'] });
  });

  it('destroys a session', () => {
    const s = new SessionService();
    const rec = s.createSession({ tenantId: TENANT, userId: USER, roles: [] });
    s.destroySession(rec.id);
    expect(s.readSession(rec.id)).toBeNull();
  });

  it('expires a session', () => {
    const s = new SessionService();
    const rec = s.createSession({ tenantId: TENANT, userId: USER, roles: [] }, 0);
    expect(s.readSession(rec.id)).toBeNull();
  });

  it('resolves tenant context from signed cookie', () => {
    const s = new SessionService();
    const rec = s.createSession({ tenantId: TENANT, userId: USER, roles: ['r'] });
    const cookie = s.signSessionCookie(rec.id, rec.expiresAt);
    const ctx = s.resolveFromCookie(`hrms_session=${cookie}`);
    expect(ctx).toEqual({ tenantId: TENANT, userId: USER, roles: ['r'] });
  });

  it('rejects tampered cookie', () => {
    const s = new SessionService();
    const rec = s.createSession({ tenantId: TENANT, userId: USER, roles: [] });
    const parts = s.signSessionCookie(rec.id, rec.expiresAt).split('.');
    parts[2] = parts[2]!.slice(0, -1) + (parts[2]!.endsWith('a') ? 'b' : 'a');
    const cookie = parts.join('.');
    expect(s.resolveFromCookie(`hrms_session=${cookie}`)).toBeNull();
  });

  it('cookie flags include HttpOnly, SameSite=Lax, Secure in prod', () => {
    const s = new SessionService();
    const attrs = s.cookieAttributes(true);
    expect(attrs).toContain('HttpOnly');
    expect(attrs).toContain('SameSite=Lax');
    expect(attrs).toContain('Secure');
    const attrsNoSecure = s.cookieAttributes(false);
    expect(attrsNoSecure).not.toContain('Secure');
  });

  it('PKCE: rejects unknown state', () => {
    const s = new SessionService();
    expect(s.consumeAuthRequest('nope')).toBeNull();
  });

  it('PKCE: single-use state', () => {
    const s = new SessionService();
    const { state } = s.issueAuthRequest();
    const v = s.consumeAuthRequest(state);
    expect(typeof v).toBe('string');
    expect(s.consumeAuthRequest(state)).toBeNull();
  });

  it('PKCE: state mismatch rejected', () => {
    const s = new SessionService();
    s.issueAuthRequest();
    // a different state value is not stored
    expect(s.consumeAuthRequest('different-state')).toBeNull();
  });

  it('contextFromClaims mapping', () => {
    const ctx = contextFromClaims({ sub: USER, 'custom:tenant_id': TENANT, 'custom:roles': 'a,b' });
    expect(ctx).toEqual({ tenantId: TENANT, userId: USER, roles: ['a', 'b'] });
  });
});
