const { Client } = require('pg');
const { createHmac } = require('crypto');

/**
 * Two probes against the DEPLOYED database, run from inside the VPC.
 *
 * PROBE 1 - can a failed payroll run actually record that it failed?
 *
 *   Migration 0035 re-created the payroll_runs status constraint and dropped
 *   FAILED from it, so when the worker exhausted its attempts and tried to
 *   mark the run failed, the UPDATE was refused by the constraint and the run
 *   sat in COMPUTING forever with the reason lost. Migration 0048 restores the
 *   state. This probe writes the row for real - against an existing run - and
 *   rolls it back, because a CHECK constraint is evaluated per row written and
 *   a write of no row would prove nothing.
 *
 * PROBE 2 - is the session cookie refused by the server, or dropped by the
 *   browser?
 *
 *   A signed-in browser was observed to stop sending hrms_session. The API
 *   has exactly two places that touch the cookie (set on the OAuth callback,
 *   cleared on sign-out) and it is host-only, Secure, HttpOnly, SameSite=Lax,
 *   Path=/ - and the web app and the API share one hostname, so a cross-host
 *   explanation cannot apply. This takes a live session row, mints the cookie
 *   exactly the way SessionService.signSessionCookie mints it, and asks the
 *   DEPLOYED API who it is.
 *
 *   If the API accepts it, the server is sound and the browser is dropping the
 *   cookie. If it refuses it, the expiry comparison in resolveFromCookie is
 *   the bug.
 *
 * The session secret arrives in an environment variable and is NEVER printed.
 */
const API = process.env.PROBE_API_URL;
const SECRET = process.env.PROBE_SESSION_SECRET;

(async () => {
  const c = new Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();

  // --- PROBE 1: the FAILED status -----------------------------------------
  const def = await c.query(
    "select pg_get_constraintdef(oid) as d from pg_constraint where conname='payroll_runs_status_check'",
  );
  console.log('PROBE 1  payroll_runs_status_check:', def.rows[0] ? def.rows[0].d : 'NOT FOUND');

  const applied = await c.query("select id from schema_migrations where id >= '0048' order by id");
  console.log('PROBE 1  migrations >= 0048:', JSON.stringify(applied.rows.map((r) => r.id)));

  const target = await c.query('select tenant_id, id, status from payroll_runs limit 1');
  if (target.rows.length === 0) {
    console.log('PROBE 1  no payroll_runs row exists to exercise the constraint');
  } else {
    const row = target.rows[0];
    console.log('PROBE 1  target run:', row.id, 'currently', row.status);
    try {
      await c.query('BEGIN');
      await c.query(
        "update payroll_runs set status='FAILED', failed_at=now(), failure_reason='constraint probe (rolled back)' where tenant_id=$1 and id=$2",
        [row.tenant_id, row.id],
      );
      await c.query('ROLLBACK');
      console.log("PROBE 1  RESULT: FAILED is ACCEPTED (rolled back, nothing changed)");
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      console.log('PROBE 1  RESULT: FAILED is REJECTED -', e.message);
    }
  }

  // --- PROBE 2: the session cookie ----------------------------------------
  if (!API || !SECRET) {
    console.log('PROBE 2  skipped: PROBE_API_URL / PROBE_SESSION_SECRET not set');
    await c.end();
    return;
  }

  const live = await c.query(
    `SELECT session_id, expires_at::text AS expires_text,
            (EXTRACT(EPOCH FROM expires_at) * 1000)::bigint AS expires_ms
       FROM app_sessions
      WHERE revoked_at IS NULL AND expires_at > now()
      ORDER BY created_at DESC
      LIMIT 3`,
  );
  console.log('PROBE 2  live sessions:', live.rows.length);

  for (const row of live.rows) {
    const ms = Number(row.expires_ms);
    const payload = `${row.session_id}.${ms}`;
    const sig = createHmac('sha256', SECRET).update(payload).digest('hex');
    const cookie = `hrms_session=${payload}.${sig}`;
    const res = await fetch(`${API}/v1/auth/me`, { headers: { cookie } });
    const body = await res.text();
    console.log('PROBE 2  ---');
    console.log('PROBE 2  expires_at (text)   :', row.expires_text);
    console.log('PROBE 2  expires_at (epoch ms):', ms, '| whole ms:', Number.isInteger(ms));
    console.log('PROBE 2  API /v1/auth/me     :', res.status, body.slice(0, 140));
  }
  if (live.rows.length === 0) {
    console.log('PROBE 2  no live session to test with');
  }

  await c.end();
})().catch((e) => {
  console.error('ERR:', e.message);
  process.exit(1);
});
