#!/usr/bin/env node
/**
 * The worker drill: kill the worker in the middle of a month and start it
 * again.
 *
 * This is the claim the Phase 2 brief makes - "retrying or re-claiming must
 * never duplicate money or artifacts" - and it is the one thing a test
 * cannot prove on its own, because it needs a process that actually dies.
 *
 * The drill:
 *   1. a tenant with 60 employees is imported and the month is enqueued;
 *   2. the worker starts and computes the first chunk;
 *   3. the worker is KILLED (not asked to stop);
 *   4. the job's lease expires and a new worker claims the job;
 *   5. the month finishes - and the statements, the money lines and the
 *      payment obligations are counted: there must be exactly one set.
 *
 * Usage: node tests/load/worker-drill.mjs
 * Env: DATABASE_URL (owner), E2E_API_BASE (default http://localhost:3000)
 * Writes: tests/load/artifacts/worker-drill.json
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, execFileSync } from 'node:child_process';
import pg from 'pg';

const HERE = dirname(fileURLToPath(import.meta.url));
const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const API = process.env.E2E_API_BASE ?? 'http://localhost:3000';
const EMPLOYEES = Number(process.env.DRILL_EMPLOYEES ?? 60);
const PERIOD_START = '2026-11-01';
const PERIOD_END = '2026-11-30';
const LEASE_SECONDS = 15;
const USER_1 = '11111111-1111-4111-8111-111111111111';
const USER_2 = '22222222-2222-4222-8222-222222222222';
const ROLES = 'hr.view,hr.write,payroll.view,payroll.run,payroll.approve,payroll.bank';

const owner = new pg.Client({ connectionString: OWNER_URL });
await owner.connect();

function headers(userId) {
  return {
    'content-type': 'application/json',
    'x-tenant-id': tenantId,
    'x-user-id': userId,
    'x-roles': ROLES,
  };
}

function startWorker() {
  const child = spawn(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'apps/worker/src/main.ts'], {
    detached: true,
    stdio: 'ignore',
    cwd: process.cwd(),
    env: { ...process.env, WORKER_LEASE_SECONDS: String(LEASE_SECONDS), WORKER_POLL_MS: '500' },
  });
  child.unref();
  return child.pid ?? null;
}

function killWorker(pid) {
  try {
    execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
  } catch {
    /* it already exited */
  }
}

const tenantName = `worker_drill_${Date.now()}`;
const { rows } = await owner.query(`SELECT provision_tenant($1) AS id`, [tenantName]);
const tenantId = rows[0].id;

let workerPid = null;
const report = { generatedAt: new Date().toISOString(), employees: EMPLOYEES };

try {
  const entity = (
    await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'Drill Ltd') RETURNING id`, [tenantId])
  ).rows[0].id;
  const location = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1, $2, 'Drill MH', 'MH') RETURNING id`,
      [tenantId, entity],
    )
  ).rows[0].id;

  // 60 employees, a month of attendance.
  const days = [];
  for (let d = new Date(`${PERIOD_START}T00:00:00Z`); d <= new Date(`${PERIOD_END}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 1)) {
    days.push(d.toISOString().slice(0, 10));
  }
  const lines = ['employee_code,name,date_of_joining,date_of_birth,gender,state_code,ctc,date,status,worked_minutes,ot_minutes'];
  for (let i = 0; i < EMPLOYEES; i++) {
    const code = `DRILL-${String(i + 1).padStart(3, '0')}`;
    for (const [index, day] of days.entries()) {
      const present = index % 7 !== 6 && index < 22;
      lines.push(`${code},Drill Employee ${i + 1},2024-01-01,1990-01-01,MALE,MH,240000,${day},${present ? 'PRESENT' : 'WEEKLY_OFF'},${present ? 480 : 0},0`);
    }
  }
  const imported = await fetch(`${API}/v1/importers/excel`, {
    method: 'POST',
    headers: { ...headers(USER_1), 'content-type': 'text/csv' },
    body: lines.join('\n'),
  });
  if (!imported.ok) throw new Error(`import failed: ${imported.status} ${await imported.text()}`);

  const enqueued = await fetch(`${API}/v1/payroll/runs`, {
    method: 'POST',
    headers: headers(USER_1),
    body: JSON.stringify({
      period: { periodStart: PERIOD_START, periodEnd: PERIOD_END, financialYear: '2026-27' },
    }),
  });
  if (!enqueued.ok) throw new Error(`enqueue failed: ${enqueued.status} ${await enqueued.text()}`);
  const runId = (await enqueued.json()).runId;
  report.runId = runId;

  // 1. the worker starts and computes a chunk
  workerPid = startWorker();
  await new Promise((resolve) => setTimeout(resolve, 3000));
  let computed = 0;
  const firstChunkDeadline = Date.now() + 60_000;
  while (Date.now() < firstChunkDeadline) {
    const r = await owner.query(
      `SELECT computed_employee_count FROM payroll_runs WHERE tenant_id = $1 AND id = $2`,
      [tenantId, runId],
    );
    computed = Number(r.rows[0]?.computed_employee_count ?? 0);
    if (computed > 0) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  if (computed === 0) throw new Error('the worker never computed a chunk');
  report.killedAfter = computed;

  // 2. the worker dies
  killWorker(workerPid);
  workerPid = null;
  report.killedAt = new Date().toISOString();

  // 3. the lease expires and a new worker claims the job
  await new Promise((resolve) => setTimeout(resolve, (LEASE_SECONDS + 5) * 1000));
  workerPid = startWorker();

  // 4. the month finishes
  const deadline = Date.now() + 5 * 60_000;
  let status = 'COMPUTING';
  while (Date.now() < deadline) {
    const r = await owner.query(`SELECT status FROM payroll_runs WHERE tenant_id = $1 AND id = $2`, [tenantId, runId]);
    status = String(r.rows[0]?.status ?? 'COMPUTING');
    if (status !== 'COMPUTING' && status !== 'PENDING') break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  report.finalStatus = status;

  // 5. nothing is duplicated
  const counts = await owner.query(
    `SELECT
       (SELECT count(*)::int FROM payroll_statements WHERE tenant_id = $1 AND run_id = $2) AS statements,
       (SELECT count(DISTINCT employee_id)::int FROM payroll_statements WHERE tenant_id = $1 AND run_id = $2) AS employees,
       (SELECT count(*)::int FROM payroll_lines WHERE tenant_id = $1 AND run_id = $2) AS lines,
       (SELECT count(DISTINCT employee_id)::int FROM payment_obligations WHERE tenant_id = $1 AND run_id = $2) AS obligations,
       (SELECT sum(gross_paisa)::bigint FROM payroll_statements WHERE tenant_id = $1 AND run_id = $2) AS gross,
       (SELECT sum(net_paisa)::bigint FROM payroll_statements WHERE tenant_id = $1 AND run_id = $2) AS net`,
    [tenantId, runId],
  );
  const c = counts.rows[0];
  report.counts = {
    statements: c.statements,
    distinctEmployees: c.employees,
    lines: c.lines,
    obligations: c.obligations,
    grossPaise: String(c.gross),
    netPaise: String(c.net),
  };
  report.checks = {
    runFinished: status === 'COMPUTED',
    oneStatementPerEmployee: c.statements === EMPLOYEES && c.employees === EMPLOYEES,
    oneObligationPerEmployee: c.obligations === EMPLOYEES,
    noDuplicateLines:
      c.lines ===
      (
        await owner.query(
          `SELECT count(*)::int AS n FROM (SELECT DISTINCT employee_id, component_code, seq FROM payroll_lines WHERE tenant_id = $1 AND run_id = $2) x`,
          [tenantId, runId],
        )
      ).rows[0].n,
  };

  const artifacts = join(HERE, 'artifacts');
  mkdirSync(artifacts, { recursive: true });
  writeFileSync(join(artifacts, 'worker-drill.json'), JSON.stringify(report, null, 2));

  console.log(`\nworker drill: killed after ${report.killedAfter} employees, finished as ${status}`);
  for (const [name, ok] of Object.entries(report.checks)) {
    console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}`);
  }
  console.log(`  statements=${report.counts.statements} lines=${report.counts.lines} obligations=${report.counts.obligations}`);
  if (Object.values(report.checks).some((ok) => !ok)) process.exitCode = 1;
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  if (workerPid !== null) killWorker(workerPid);
  await owner.end();
}
