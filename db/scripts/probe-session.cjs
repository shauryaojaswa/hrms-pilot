const { Client } = require('pg');
const { createHmac } = require('crypto');

/**
 * The session-cookie bisection, against the LIVE deployment.
 *
 * THE BUG
 *
 * A signed-in browser stops sending `hrms_session`, and the API answers 401.
 * The cookie is host-only, Secure, HttpOnly, SameSite=Lax, Path=/, eight
 * hours, and the web app and the API share ONE hostname - so a cross-host
 * explanation cannot apply, and the API never clears the cookie except on
 * sign-out. Two things could still be wrong:
 *
 *   A. THE SERVER refuses a cookie it should accept. `resolveFromCookie`
 *      compares the expiry in the COOKIE with the expiry in the ROW, and the
 *      row is written through `to_timestamp(ms / 1000)`. If that round trip
 *      is lossy, every cookie is refused while the row looks perfectly fine -
 *      which is exactly what was observed ("sessions rows exist, unrevoked,
 *      8h TTL", and the cookie is not sent).
 *
 *   B. THE BROWSER stops sending a cookie the server would accept. Then the
 *      server is sound and the problem is on the client side.
 *
 * This probe answers which one it is, without needing a browser:
 *
 *   1. It writes a session row exactly the way the API does, reads it back,
 *      and compares the expiry the API would have signed with the expiry the
 *      API will read. Any difference is the bug, and it is server-side.
 *   2. It creates a REAL session row for a real user of a real tenant, mints
 *      the cookie exactly the way `signSessionCookie` mints it, and asks the
 *      DEPLOYED API who it is. The row is deleted afterwards.
 *
 * The session secret arrives in an environment variable and is NEVER printed.
 */
const API = process.env.PROBE_API_URL;
const SECRET = process.env.PROBE_SESSION_SECRET;

function sign(sessionId, expiresAt) {
  const payload = `${sessionId}.${expiresAt}`;
  return `${payload}.${createHmac('sha256', SECRET).update(payload).digest('hex')}`;
}

(async () => {
  const c = new Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();

  // --- A. Does the expiry survive the round trip? -------------------------
  // The API signs the cookie with a JavaScript millisecond value and stores
  // it with to_timestamp(ms / 1000). If those disagree, every cookie is
  // refused.
  const probeMs = Date.now() + 8 * 60 * 60 * 1000;
  await c.query('BEGIN');
  const written = await c.query(
    `INSERT INTO app_sessions (session_id, tenant_id, user_id, roles, expires_at)
     VALUES ('probe-roundtrip', (SELECT id FROM tenants LIMIT 1),
             '00000000-0000-0000-0000-000000000000', '[]'::jsonb,
             to_timestamp($1::double precision / 1000))
     RETURNING expires_at::text AS txt,
               (EXTRACT(EPOCH FROM expires_at) * 1000)::bigint AS ms`,
    [probeMs],
  );
  const back = await c.query(
    `SELECT expires_at::text AS txt, (EXTRACT(EPOCH FROM expires_at) * 1000)::bigint AS ms
       FROM app_sessions WHERE session_id = 'probe-roundtrip'`,
  );
  await c.query('ROLLBACK');

  const row = back.rows[0];
  const readBack = row ? Number(row.ms) : null;
  const drift = readBack === null ? null : readBack - probeMs;
  console.log('A. THE EXPIRY ROUND TRIP');
  console.log('   signed value (ms) :', probeMs);
  console.log('   read back   (ms)  :', readBack, '|', row ? row.txt : 'no row');
  console.log('   DRIFT            :', drift, drift === 0 ? '(exact)' : '<<< MISMATCH');
  console.log(
    drift === 0
      ? '   VERDICT: the server stores and reads the expiry exactly. A cookie is NOT refused for its expiry.'
      : '   VERDICT: THE SERVER LOSES THE EXPIRY. Every cookie is refused even though the row looks valid.',
  );

  // --- B. Does the deployed API accept a cookie minted from its own row? ---
  if (!API || !SECRET) {
    console.log('B. skipped: PROBE_API_URL / PROBE_SESSION_SECRET not set');
    await c.end();
    return;
  }

  const who = await c.query(
    `SELECT u.id AS user_id, u.tenant_id
       FROM users u
      WHERE u.status = 'ACTIVE'
      ORDER BY u.created_at
      LIMIT 1`,
  );
  const tenant = await c.query('SELECT id FROM tenants ORDER BY created_at LIMIT 1');
  if (tenant.rows.length === 0) {
    console.log('B. no tenant exists to open a session for');
    await c.end();
    return;
  }
  // The users table may be empty on a fresh deployment - the Cognito identity
  // is not the same thing as a tenant user. The scope resolver treats an
  // unknown user as unrestricted, so a synthetic id is a valid probe and the
  // session row is deleted afterwards either way.
  const user = who.rows[0] ?? {
    user_id: '00000000-0000-0000-0000-0000000000ff',
    tenant_id: tenant.rows[0].id,
  };
  if (who.rows.length === 0) console.log('   (no ACTIVE user; using a synthetic identity)');
  // The roles live on the session row itself, so the probe can carry the
  // read-only ones a reader needs - and nothing that could move money.
  const roles = ['hr.view', 'payroll.view'];
  const sessionId = `probe-${Date.now()}`;
  const expiresAt = Date.now() + 8 * 60 * 60 * 1000;

  const inserted = await c.query(
    `INSERT INTO app_sessions (session_id, tenant_id, user_id, roles, expires_at)
     VALUES ($1, $2, $3, $4::jsonb, to_timestamp($5::double precision / 1000))
     RETURNING session_id`,
    [sessionId, user.tenant_id, user.user_id, JSON.stringify(roles), expiresAt],
  );
  console.log('B. THE DEPLOYED API');
  console.log('   opened session   :', inserted.rows[0]?.session_id);

  try {
    const cookie = `hrms_session=${sign(sessionId, expiresAt)}`;
    const res = await fetch(`${API}/v1/auth/me`, { headers: { cookie } });
    const body = await res.text();
    console.log('   API /v1/auth/me :', res.status, body.slice(0, 160));
    console.log(
      res.status === 200
        ? '   VERDICT: THE SERVER ACCEPTS THE COOKER. The server is sound, so the BROWSER is dropping it.'
        : '   VERDICT: THE SERVER REFUSES A COOKER MINTED FROM ITS OWN ROW - the server-side session path is broken.',
    );
  } finally {
    await c.query('DELETE FROM app_sessions WHERE session_id = $1', [sessionId]);
    console.log('   probe session deleted');
  }

  await c.end();
})().catch((e) => {
  console.error('ERR:', e.message);
  process.exit(1);
});
