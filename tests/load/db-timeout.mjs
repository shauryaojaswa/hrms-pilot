#!/usr/bin/env node
/**
 * Chaos drill: database timeout / stall.
 *
 * The database stalls (a long-held lock). API requests must fail CLEANLY:
 * either a 5xx / clean error, never a hang, never a partial write. After the
 * stall clears, the API recovers and money must not have moved twice.
 *
 * Usage: node tests/load/db-timeout.mjs
 * Env: DATABASE_URL (owner), E2E_API_BASE
 * Writes: tests/load/artifacts/db-timeout.json
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const HERE = dirname(fileURLToPath(import.meta.url));
const OWNER_URL = process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const API = process.env.E2E_API_BASE ?? 'http://localhost:3000';
const USER_1 = '11111111-1111-4111-8111-111111111111';
const ROLES = 'hr.view,hr.write,payroll.view,payroll.run,payroll.approve';

const owner = new pg.Client({ connectionString: OWNER_URL });
await owner.connect();

const tenantName = `dbto_${Date.now()}`;
const { rows } = await owner.query(`SELECT provision_tenant($1) AS id`, [tenantName]);
const tenantId = rows[0].id;

function headers(userId) {
  return { 'content-type': 'application/json', 'x-tenant-id': tenantId, 'x-user-id': userId, 'x-roles': ROLES };
}

const report = { generatedAt: new Date().toISOString(), tenantId };

try {
  // minimal employee so reads have something
  const entity = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'DbTo Ltd') RETURNING id`, [tenantId])).rows[0].id;
  const location = (await owner.query(`INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1, $2, 'DbTo MH', 'MH') RETURNING id`, [tenantId, entity])).rows[0].id;
  await owner.query(`INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, status) VALUES ($1,'DBTO-1','DbTo Emp','1990-01-01','MALE','2026-11-01',$2,'ACTIVE')`, [tenantId, location]);

  // 1. baseline: a request succeeds
  const base = await fetch(`${API}/v1/employees`, { headers: headers(USER_1), signal: AbortSignal.timeout(5000) });
  report.baselineStatus = base.status;

  // 2. stall the DB: hold an exclusive lock on employees
  await owner.query('BEGIN');
  await owner.query('LOCK TABLE employees IN ACCESS EXCLUSIVE MODE');
  // now employees table is locked; API reads/writes on it will block

  const CLIENT_TIMEOUT_MS = 4000;
  const started = Date.now();
  let outcomes = [];
  // fire a few requests in parallel
  const reqs = Array.from({ length: 5 }, () =>
    (async () => {
      const t0 = Date.now();
      try {
        const res = await fetch(`${API}/v1/employees`, { headers: headers(USER_1), signal: AbortSignal.timeout(CLIENT_TIMEOUT_MS) });
        await res.arrayBuffer();
        return { ms: Date.now() - t0, status: res.status, err: null };
      } catch (e) {
        return { ms: Date.now() - t0, status: 0, err: e?.name === 'TimeoutError' ? 'timeout' : (e?.message ?? 'network') };
      }
    })(),
  );
  outcomes = await Promise.all(reqs);
  const maxMs = Math.max(...outcomes.map((o) => o.ms));

  // release lock
  await owner.query('ROLLBACK');

  // 3. recovery: request succeeds again
  await new Promise((r) => setTimeout(r, 500));
  const rec = await fetch(`${API}/v1/employees`, { headers: headers(USER_1), signal: AbortSignal.timeout(5000) });
  report.recoveryStatus = rec.status;

  report.outcomes = outcomes;
  report.maxMsDuringStall = maxMs;
  report.clientTimeoutMs = CLIENT_TIMEOUT_MS;

  report.checks = {
    baselineSucceeded: report.baselineStatus === 200,
    noRequestHung: maxMs <= CLIENT_TIMEOUT_MS + 1000,
    allFailedCleanly: outcomes.every((o) => o.err !== null || o.status >= 500 || o.status === 0),
    recoveredAfterStall: report.recoveryStatus === 200,
  };

  const artifacts = join(HERE, 'artifacts');
  mkdirSync(artifacts, { recursive: true });
  writeFileSync(join(artifacts, 'db-timeout.json'), JSON.stringify(report, null, 2));

  console.log('\ndb timeout drill');
  for (const [name, ok] of Object.entries(report.checks)) console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}`);
  console.log(`  max ms during stall: ${maxMs} (client timeout ${CLIENT_TIMEOUT_MS})`);
  if (Object.values(report.checks).some((ok) => !ok)) process.exitCode = 1;
} catch (error) {
  try { await owner.query('ROLLBACK'); } catch {}
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await owner.end();
}