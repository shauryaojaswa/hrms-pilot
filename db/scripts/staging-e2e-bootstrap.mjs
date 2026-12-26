#!/usr/bin/env node
/**
 * Synthetic staging E2E bootstrap helper — runs ONLY as a one-off task on the
 * isolated hrms-staging ECS cluster (inside the private VPC, using the db-tools
 * image). Never run against production; refuses tenants not starting with it_stg_.
 *
 * Modes:
 *   node db/scripts/staging-e2e-bootstrap.mjs fixture
 *     → provisions two fresh synthetic tenants (it_stg_<nonce>_a, it_stg_<nonce>_b)
 *       and app_sessions rows for adminA, makerA, checkerA (tenant A) and adminB
 *       (tenant B), signs real hrms_session cookies with SESSION_SECRET (injected
 *       from Secrets Manager by ECS — never printed), and prints ONE machine
 *       line `STAGING_FIXTURE_JSON=<json>` (captured by the local runner and
 *       redacted from human-readable logs).
 *
 *   node db/scripts/staging-e2e-bootstrap.mjs set-pan-missing <tenantId> <employeeId>
 *     → sets statutory_flags.panMissing=true on ONE employee in that tenant.
 *
 *   node db/scripts/staging-e2e-bootstrap.mjs void-run <tenantId> <runId>
 *     → marks one COMPUTED/DRAFT/COMPUTING run VOIDED (frees payroll_runs_active_uq
 *       for a subsequent test run in the same period, exactly like test helpers).
 */
import pg from 'pg';
import { createHmac, randomUUID, randomBytes } from 'node:crypto';

const OWNER = process.env.DATABASE_URL;
const SECRET = process.env.SESSION_SECRET;
const MODE = process.argv[2] ?? 'fixture';

if (!OWNER) {
  console.error('DATABASE_URL is required');
  process.exit(2);
}
const ALL_ROLES = [
  'hr.view',
  'hr.write',
  'payroll.view',
  'payroll.run',
  'payroll.approve',
  'payroll.rules.publish',
  'payroll.export',
  'payroll.bank',
];

function signSession(sessionId, expiresAtMs) {
  if (!SECRET || SECRET.length < 16) throw new Error('SESSION_SECRET not injected');
  const payload = `${sessionId}.${expiresAtMs}`;
  const sig = createHmac('sha256', SECRET).update(payload).digest('hex');
  return `${payload}.${sig}`;
}

const client = new pg.Client({ connectionString: OWNER });

async function main() {
  await client.connect();

  if (MODE === 'fixture') {
    const nonce = randomBytes(3).toString('hex');
    const nameA = `it_stg_${nonce}_a`;
    const nameB = `it_stg_${nonce}_b`;
    const tenantA = (await client.query('SELECT provision_tenant($1) AS id', [nameA])).rows[0].id;
    const tenantB = (await client.query('SELECT provision_tenant($1) AS id', [nameB])).rows[0].id;

    const expiresAtMs = Date.now() + 4 * 60 * 60 * 1000; // 4 hours
    const expiresIso = new Date(expiresAtMs).toISOString();
    const mkSession = async (tenantId, roles) => {
      const sessionId = randomUUID();
      const userId = randomUUID();
      await client.query(
        `INSERT INTO app_sessions (session_id, tenant_id, user_id, roles, expires_at)
         VALUES ($1, $2, $3, $4::jsonb, $5::timestamptz)`,
        [sessionId, tenantId, userId, JSON.stringify(roles), expiresIso],
      );
      // Verify exact round-trip of expires_at (strict equality in SessionService)
      const chk = await client.query(
        `SELECT (EXTRACT(EPOCH FROM expires_at) * 1000)::bigint AS ms FROM app_sessions WHERE session_id = $1`,
        [sessionId],
      );
      const readMs = Number(chk.rows[0].ms);
      if (readMs !== expiresAtMs) {
        throw new Error(`session expiry round-trip mismatch: wrote ${expiresAtMs}, read ${readMs}`);
      }
      return { cookie: `hrms_session=${signSession(sessionId, expiresAtMs)}`, sessionId, userId, expiresAtMs };
    };

    const sessions = {
      adminA: await mkSession(tenantA, ALL_ROLES),
      makerA: await mkSession(tenantA, ALL_ROLES),
      checkerA: await mkSession(tenantA, ALL_ROLES),
      readOnlyA: await mkSession(tenantA, ['payroll.view', 'hr.view']),
      adminB: await mkSession(tenantB, ALL_ROLES),
    };
    // Ensure makerA and checkerA are distinct principals (maker-checker guard)
    if (sessions.makerA.userId === sessions.checkerA.userId) {
      throw new Error('maker/checker collision');
    }

    const out = {
      environment: 'staging',
      synthetic: true,
      bankPayment: false,
      tenants: { A: tenantA, B: tenantB },
      users: {
        adminA: sessions.adminA.userId,
        makerA: sessions.makerA.userId,
        checkerA: sessions.checkerA.userId,
        readOnlyA: sessions.readOnlyA.userId,
        adminB: sessions.adminB.userId,
      },
      sessions,
    };
    console.log(`STAGING_FIXTURE_JSON=${JSON.stringify(out)}`);
    console.log(`fixture created: tenants ${tenantA} and ${tenantB} (5 sessions, expires ${expiresIso})`);
    await client.end();
    return;
  }

  if (MODE === 'job-summary') {
    const [, , , tenantId, runId] = process.argv;
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!uuidRe.test(String(tenantId)) || !uuidRe.test(String(runId))) {
      throw new Error('tenantId and runId must be UUIDs');
    }
    const r = await client.query(
      `SELECT status, attempts::int AS attempts, defer_count::int AS defer_count, fence_token::text AS fence_token
         FROM jobs WHERE tenant_id = $1 AND payload->>'runId' = $2 ORDER BY id`,
      [tenantId, runId],
    );
    const runRow = await client.query(
      `SELECT status, hash_version::int AS hash_version, result_hash, input_hash, snapshot_hash
         FROM payroll_runs WHERE tenant_id = $1 AND id = $2`,
      [tenantId, runId],
    );
    const stmts = await client.query(
      `SELECT hash_version::int AS hash_version, input_hash
         FROM payroll_statements WHERE tenant_id = $1 AND run_id = $2 LIMIT 5`,
      [tenantId, runId],
    );
    const snaps = await client.query(
      `SELECT count(*)::int AS frozen_rows,
              count(*) FILTER (WHERE canonical_snapshot IS NOT NULL)::int AS with_canonical_snapshot
         FROM payroll_inputs_snapshot WHERE tenant_id = $1 AND run_id = $2`,
      [tenantId, runId],
    );
    const summary = { jobs: r.rows, run: runRow.rows[0] ?? null, statementSample: stmts.rows, snapshots: snaps.rows[0] };
    console.log(`STAGING_JSON=${JSON.stringify(summary)}`);
    await client.end();
    return;
  }

  if (MODE === 'set-pan-missing' || MODE === 'void-run') {
    const [, , , tenantId, targetId] = process.argv;
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!uuidRe.test(String(tenantId)) || !uuidRe.test(String(targetId))) {
      throw new Error('tenantId and targetId must be UUIDs');
    }
    const tName = await client.query('SELECT name FROM tenants WHERE id = $1', [tenantId]);
    const name = tName.rows[0]?.name ?? '';
    if (!name.startsWith('it_stg_')) {
      throw new Error(`refusing non-staging tenant ${name}`);
    }
    if (MODE === 'set-pan-missing') {
      const r = await client.query(
        `UPDATE employees SET statutory_flags = statutory_flags || '{"panMissing":true}'::jsonb WHERE tenant_id = $1 AND id = $2`,
        [tenantId, targetId],
      );
      if (r.rowCount !== 1) throw new Error('employee not found');
      console.log(`panMissing=true set on employee ${targetId}`);
    } else {
      const r = await client.query(
        `UPDATE payroll_runs SET status = 'VOIDED', voided_at = now() WHERE tenant_id = $1 AND id = $2 AND status IN ('DRAFT','COMPUTING','COMPUTED')`,
        [tenantId, targetId],
      );
      console.log(`void-run affected ${r.rowCount} row(s)`);
    }
    await client.end();
    return;
  }

  throw new Error(`unknown mode: ${MODE}`);
}

main().catch(async (err) => {
  console.error('staging-e2e-bootstrap failed:', err?.message ?? String(err));
  try { await client.end(); } catch {}
  process.exit(1);
});
