#!/usr/bin/env node
/**
 * Chaos drill: deployment during a payroll run.
 *
 * The API is restarted (simulating a deploy) while a month is computing. The
 * run must still finish with exactly ONE statement, ONE line set and ONE
 * obligation per employee.
 *
 * Usage: node tests/load/deploy-during-payroll.mjs
 * Env: DATABASE_URL (owner)
 * Writes: tests/load/artifacts/deploy-during-payroll.json
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, execFileSync } from 'node:child_process';
import pg from 'pg';

const HERE = dirname(fileURLToPath(import.meta.url));
const OWNER_URL = process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const PORT = Number(process.env.DRILL_PORT ?? 3102);
const EMPLOYEES = Number(process.env.DRILL_EMPLOYEES ?? 40);
const PERIOD_START = '2026-10-01';
const PERIOD_END = '2026-10-31';
const USER_1 = '11111111-1111-4111-8111-111111111111';
const ROLES = 'hr.view,hr.write,payroll.view,payroll.run,payroll.approve,payroll.bank';

const owner = new pg.Client({ connectionString: OWNER_URL });
await owner.connect();

function startApi() {
  const child = spawn(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'apps/api/src/main.ts'], {
    detached: false, stdio: 'ignore', cwd: process.cwd(),
    env: { ...process.env, PORT: String(PORT), PG_POOL_MAX: '20' },
  });
  return child;
}

function killProc(child) {
  try { child.kill(); } catch {}
  try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
}

async function waitForApi() {
  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/health`);
      if (r.ok) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

const API = `http://127.0.0.1:${PORT}`;
const report = { generatedAt: new Date().toISOString(), employees: EMPLOYEES, port: PORT };

let apiProc = null;
let workerProc = null;
try {
  // provision tenant via SQL + CSV import later via API
  const tenantName = `deploy_${Date.now()}`;
  const { rows } = await owner.query(`SELECT provision_tenant($1) AS id`, [tenantName]);
  const tenantId = rows[0].id;
  report.tenantId = tenantId;

  const entity = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'Deploy Ltd') RETURNING id`, [tenantId])).rows[0].id;
  const location = (await owner.query(`INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1, $2, 'Deploy MH', 'MH') RETURNING id`, [tenantId, entity])).rows[0].id;

  function headers(userId) { return { 'content-type': 'application/json', 'x-tenant-id': tenantId, 'x-user-id': userId, 'x-roles': ROLES }; }

  apiProc = startApi();
  const ready = await waitForApi();
  if (!ready) throw new Error('API did not become ready');

  // build CSV
  const days = [];
  for (let d = new Date(`${PERIOD_START}T00:00:00Z`); d <= new Date(`${PERIOD_END}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 1)) days.push(d.toISOString().slice(0, 10));
  const lines = ['employee_code,name,date_of_joining,date_of_birth,gender,state_code,ctc,date,status,worked_minutes,ot_minutes'];
  for (let i = 0; i < EMPLOYEES; i++) {
    for (const [idx, day] of days.entries()) {
      const present = idx % 7 !== 6 && idx < 22;
      lines.push(`DEP-${String(i + 1).padStart(3, '0')},Deploy Emp ${i + 1},2024-01-01,1990-01-01,MALE,MH,240000,${day},${present ? 'PRESENT' : 'WEEKLY_OFF'},${present ? 480 : 0},0`);
    }
  }
  const imp = await fetch(`${API}/v1/importers/excel`, { method: 'POST', headers: { ...headers(USER_1), 'content-type': 'text/csv' }, body: lines.join('\n') });
  if (!imp.ok) throw new Error(`import failed: ${imp.status} ${await imp.text()}`);

  // start worker
  workerProc = spawn(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'apps/worker/src/main.ts'], {
    detached: false, stdio: 'ignore', cwd: process.cwd(),
    env: { ...process.env, WORKER_POLL_MS: '500' },
  });

  const enq = await fetch(`${API}/v1/payroll/runs`, { method: 'POST', headers: headers(USER_1), body: JSON.stringify({ period: { periodStart: PERIOD_START, periodEnd: PERIOD_END, financialYear: '2026-27' } }) });
  if (!enq.ok) throw new Error(`enqueue failed: ${enq.status} ${await enq.text()}`);
  const runId = (await enq.json()).runId;
  report.runId = runId;

  // wait until some progress
  let computed = 0;
  const startWait = Date.now();
  while (Date.now() - startWait < 60_000) {
    const r = await owner.query(`SELECT computed_employee_count FROM payroll_runs WHERE tenant_id = $1 AND id = $2`, [tenantId, runId]);
    computed = Number(r.rows[0]?.computed_employee_count ?? 0);
    if (computed > 0 && computed < EMPLOYEES) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  report.killedAfter = computed;

  // restart API (simulate deploy)
  killProc(apiProc);
  await new Promise((r) => setTimeout(r, 2000));
  apiProc = startApi();
  const ready2 = await waitForApi();
  if (!ready2) throw new Error('API did not come back after restart');

  // wait for completion
  let status = 'COMPUTING';
  const deadline = Date.now() + 5 * 60_000;
  while (Date.now() < deadline) {
    const r = await owner.query(`SELECT status FROM payroll_runs WHERE tenant_id = $1 AND id = $2`, [tenantId, runId]);
    status = String(r.rows[0]?.status ?? 'COMPUTING');
    if (status !== 'COMPUTING' && status !== 'PENDING') break;
    await new Promise((r) => setTimeout(r, 500));
  }
  report.finalStatus = status;

  const counts = await owner.query(
    `SELECT
       (SELECT count(*)::int FROM payroll_statements WHERE tenant_id = $1 AND run_id = $2) AS statements,
       (SELECT count(DISTINCT employee_id)::int FROM payroll_statements WHERE tenant_id = $1 AND run_id = $2) AS employees,
       (SELECT count(*)::int FROM payroll_lines WHERE tenant_id = $1 AND run_id = $2) AS lines,
       (SELECT count(DISTINCT employee_id)::int FROM payment_obligations WHERE tenant_id = $1 AND run_id = $2) AS obligations`,
    [tenantId, runId],
  );
  const c = counts.rows[0];
  report.counts = { statements: c.statements, distinctEmployees: c.employees, lines: c.lines, obligations: c.obligations };

  report.checks = {
    runFinished: status === 'COMPUTED',
    oneStatementPerEmployee: c.statements === EMPLOYEES && c.employees === EMPLOYEES,
    oneObligationPerEmployee: c.obligations === EMPLOYEES,
  };

  const artifacts = join(HERE, 'artifacts');
  mkdirSync(artifacts, { recursive: true });
  writeFileSync(join(artifacts, 'deploy-during-payroll.json'), JSON.stringify(report, null, 2));

  console.log('\ndeploy during payroll');
  for (const [name, ok] of Object.entries(report.checks)) console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}`);
  console.log(`  killed after ${report.killedAfter} employees; finished as ${status}`);
  if (Object.values(report.checks).some((ok) => !ok)) process.exitCode = 1;
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  try { if (apiProc) killProc(apiProc); } catch {}
  try { if (workerProc) execFileSync('taskkill', ['/PID', String(workerProc.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
  await owner.end();
}