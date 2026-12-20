/**
 * ADVERSARIAL: the session is the credential, and the roles are enforced
 * SERVER-SIDE.
 *
 * `apps/api/test/unit/session.test.ts` proves the session PRIMITIVES (sign,
 * verify, expire, destroy). `apps/api/test/unit/tenant-guard.test.ts` proves
 * that a store outage is a 503 and a missing credential is a 401.
 * `apps/api/test/session.integration.test.ts` proves the RLS of the session
 * table.
 *
 * This file attacks what is left:
 *
 *   • a REVOKED session (the admin "revoke" path) is refused — the session
 *     row is still there, so only the revoked_at check can refuse it,
 *   • an EXPIRED session is refused at the store, not merely at the cookie,
 *   • a session cannot be REPLAYED after the user logged out,
 *   • a forged signature is refused,
 *   • the roles in the session are the roles the SERVER enforces — every
 *     money-moving route must refuse a caller whose session lacks the role,
 *     whatever the client sends.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import { bootstrap, closeOwner, owner, type Harness } from './_harness.js';
import { PostgresSessionStore } from '../../src/session/session.store.js';
import { SessionService } from '../../src/session/session.service.js';

let h: Harness;
let store: PostgresSessionStore;
let sessions: SessionService;

beforeAll(async () => {
  h = await bootstrap({
    tenantName: 'it_adv_session',
    employees: ['ADV-S1'],
    month: '2026-10',
    days: 30,
  });
  store = h.app.get(PostgresSessionStore);
  sessions = h.app.get(SessionService);
}, 180_000);

afterAll(async () => {
  await h?.cleanup();
  await closeOwner();
});

describe('adversarial: the session is the credential', () => {
  it('an expired session is refused by the store, not only by the cookie', async () => {
    const ctx = {
      tenantId: h.seeded.tenantId,
      userId: h.seeded.user1,
      roles: ['payroll.view'],
      employeeId: null,
      entityIds: null,
    };
    const rec = await sessions.createSession(ctx as never, 2_000);
    // Alive now.
    expect(await store.read(rec.id)).not.toBeNull();
    // Expired a moment later.
    await new Promise((resolve) => setTimeout(resolve, 2_200));
    expect(await store.read(rec.id)).toBeNull();
    // And the cookie alone cannot resurrect it.
    const cookie = sessions.signSessionCookie(rec.id, rec.expiresAt);
    expect(sessions.verifySignedCookie(cookie)).toBeNull();
  });

  it('a revoked session is refused even though the row is still there', async () => {
    const ctx = {
      tenantId: h.seeded.tenantId,
      userId: h.seeded.user1,
      roles: ['payroll.view', 'payroll.run'],
      employeeId: null,
      entityIds: null,
    };
    const rec = await sessions.createSession(ctx as never);
    expect(await store.read(rec.id)).not.toBeNull();

    // The tenant administrator revokes it.
    await owner.query(
      `UPDATE app_sessions SET revoked_at = now() WHERE session_id = $1`,
      [rec.id],
    );
    expect(await store.read(rec.id)).toBeNull();
    const row = await owner.query(
      `SELECT count(*)::int AS n FROM app_sessions WHERE session_id = $1 AND revoked_at IS NOT NULL`,
      [rec.id],
    );
    expect(row.rows[0].n).toBe(1);
  });

  it('a session cannot be replayed after the user logged out', async () => {
    const ctx = {
      tenantId: h.seeded.tenantId,
      userId: h.seeded.user1,
      roles: ['payroll.view'],
      employeeId: null,
      entityIds: null,
    };
    const rec = await sessions.createSession(ctx as never);
    const cookie = sessions.signSessionCookie(rec.id, rec.expiresAt);
    expect(sessions.verifySignedCookie(cookie)).not.toBeNull();
    expect(await store.read(rec.id)).not.toBeNull();

    await sessions.destroySession(rec.id);

    // The signed cookie is still perfectly well signed — but the session
    // behind it is gone.
    expect(sessions.verifySignedCookie(cookie)).not.toBeNull();
    expect(await store.read(rec.id)).toBeNull();
    expect(await sessions.resolveFromCookie(`hrms_session=${encodeURIComponent(cookie)}`)).toBeNull();
  });

  it('a forged signature is refused', async () => {
    const ctx = {
      tenantId: h.seeded.tenantId,
      userId: h.seeded.user1,
      roles: ['payroll.approve'],
      employeeId: null,
      entityIds: null,
    };
    const rec = await sessions.createSession(ctx as never);
    const cookie = sessions.signSessionCookie(rec.id, rec.expiresAt);

    // A tampered expiry: the payload is edited, the signature is not.
    const parts = cookie.split('.');
    const id = parts[0]!;
    const expiry = parts[1]!;
    const sig = parts[2]!;
    const forgedExpiry = `${id}.${Number(expiry) + 60_000}.${sig}`;
    expect(sessions.verifySignedCookie(forgedExpiry)).toBeNull();

    // A tampered session id.
    const forgedId = `${id}x.${expiry}.${sig}`;
    expect(sessions.verifySignedCookie(forgedId)).toBeNull();

    // A flipped signature.
    const flipped = `${id}.${expiry}.${sig.slice(0, -1)}${sig.endsWith('a') ? 'b' : 'a'}`;
    expect(sessions.verifySignedCookie(flipped)).toBeNull();

    // A cookie signed with a DIFFERENT secret — the attacker's own key.
    const foreignSig = createHmac('sha256', 'not-the-session-secret')
      .update(`${id}.${expiry}`)
      .digest('hex');
    expect(sessions.verifySignedCookie(`${id}.${expiry}.${foreignSig}`)).toBeNull();

    // The real one still works.
    expect(sessions.verifySignedCookie(cookie)).not.toBeNull();
  });
});

describe('adversarial: roles are enforced on the server', () => {
  /** Every route that moves money or reads it, and the role it needs. */
  const ROUTES: { name: string; method: string; path: string; body?: unknown; need: string }[] = [
    {
      name: 'run payroll',
      method: 'POST',
      path: '/v1/payroll/runs?sync=true',
      body: {
        period: { periodStart: '2026-10-01', periodEnd: '2026-10-30', financialYear: '2026-27' },
      },
      need: 'payroll.run',
    },
    { name: 'preview payroll', method: 'POST', path: '/v1/payroll/preview', body: {}, need: 'payroll.run' },
    { name: 'list runs', method: 'GET', path: '/v1/payroll/runs', need: 'payroll.view' },
    { name: 'read a run', method: 'GET', path: '/v1/payroll/runs/00000000-0000-4000-8000-000000000000', need: 'payroll.view' },
    { name: 'approve a run', method: 'POST', path: '/v1/payroll/runs/00000000-0000-4000-8000-000000000000/approve', need: 'payroll.approve' },
    { name: 'lock a run', method: 'POST', path: '/v1/payroll/runs/00000000-0000-4000-8000-000000000000/lock', need: 'payroll.approve' },
    { name: 'build a bank file', method: 'POST', path: '/v1/bank-files', body: { runId: '00000000-0000-4000-8000-000000000000', format: 'CSV' }, need: 'payroll.bank' },
    { name: 'read a bank file', method: 'GET', path: '/v1/bank-files/00000000-0000-4000-8000-000000000000', need: 'payroll.view' },
    { name: 'create an employee', method: 'POST', path: '/v1/employees', body: {}, need: 'hr.write' },
    { name: 'list employees', method: 'GET', path: '/v1/employees', need: 'hr.view' },
    { name: 'read the audit trail', method: 'GET', path: '/v1/audit', need: 'payroll.view' },
    { name: 'export a run', method: 'GET', path: '/v1/exports/ecr?runId=00000000-0000-4000-8000-000000000000', need: 'payroll.export' },
  ];

  for (const route of ROUTES) {
    it(`refuses "${route.name}" to a caller without ${route.need}`, async () => {
      // A caller holding only the OTHER roles.
      const wrongRoles = ['hr.view', 'hr.write', 'payroll.view', 'payroll.run', 'payroll.approve', 'payroll.bank', 'payroll.export'].filter(
        (r) => r !== route.need,
      );
      const response = await h.call(route.path, {
        method: route.method,
        userId: h.seeded.user1,
        roles: wrongRoles,
        body: route.body,
      });
      // 403 (forbidden) — never the success the missing role should have
      // prevented. A 400 would also be a refusal, but a 2xx would not be.
      expect([200, 201, 202, 204]).not.toContain(response.status);
      expect(response.status).toBe(403);
    });
  }

  it('refuses a caller with no roles at all', async () => {
    const response = await h.call('/v1/payroll/runs', {
      userId: h.seeded.user1,
      roles: [],
    });
    expect(response.status).toBe(403);
  });

  it('refuses a caller with no identity at all', async () => {
    const response = await h.call('/v1/payroll/runs', { roles: ['payroll.view'] });
    expect(response.status).toBe(401);
  });
});
