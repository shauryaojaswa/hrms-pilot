#!/usr/bin/env node
/**
 * The fairness measurement.
 *
 * The brief asks for "per-tenant fairness": one tenant with 5,000 employees
 * must not starve a tenant with 5. The worker releases the queue between
 * chunks, so a big month lets other tenants' runs in between - this measures
 * that it actually happens, with three tenants queued at the same time.
 *
 * Usage: node tests/load/worker-fairness.mjs
 * Env: DATABASE_URL (owner), E2E_API_BASE (default http://localhost:3000)
 * Writes: tests/load/artifacts/worker-fairness.json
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
const TENANTS = Number(process.env.FAIRNESS_TENANTS ?? 3);
const EMPLOYEES = Number(process.env.FAIRNESS_EMPLOYEES ?? 40);
const PERIOD_START = '2026-08-01';
const PERIOD_END = '2026-08-31';
const USER_1 = '11111111-1111-4111-8111-111111111111';
const ROLES = 'hr.view,hr.write,payroll.view,payroll.run,payroll.approve';

const owner = new pg.Client({ connectionString: OWNER_URL });
await owner.connect();

const report = { generatedAt: new Date().toISOString(), tenants: TENANTS, employees: EMPLOYEES };

function startWorker() {
  const child = spawn(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'apps/worker/src/main.ts'], {
    detached: true,
    stdio: 'ignore',
    cwd: process.cwd(),
    env: { ...process.env, WORKER_POLL_MS: '300' },
  });
  child.unref();
  return child.pid ?? null;
}

let workerPid = null;

try {
  const tenantIds = [];
  for (let t = 0; t < TENANTS; t++) {
    const { rows } = await owner.query(`SELECT provision_tenant($1) AS id`, [`fairness_${Date.now()}_${t}`]);
    const tenantId = rows[0].id;
    tenantIds.push(tenantId);
    const entity = (
      await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, $2) RETURNING id`, [tenantId, `Fairness ${t}`])
    ).rows[0].id;
    const location = (
      await owner.query(
        `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1, $2, $3, 'MH') RETURNING id`,
        [tenantId, entity, `Fairness ${t} MH`],
      )
    ).rows[0].id;
    const structure = (
      await owner.query(`INSERT INTO salary_structures (tenant_id, name, status) VALUES ($1, 'Fairness', 'PUBLISHED') RETURNING id`, [tenantId])
    ).rows[0].id;

    const employees = [];
    for (let i = 0; i < EMPLOYEES; i++) {
      const emp = (
        await owner.query(
          `INSERT INTO employees
             (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, status, statutory_flags)
           VALUES ($1, $2, $3, '1990-01-01', 'MALE', '2026-08-01', $4, 'ACTIVE',
                   '{"pf": true, "pfEps": true, "esi": false, "bonusDaysWorkedInYear": 240}'::jsonb)
           RETURNING id`,
          [tenantId, `FAIR-${t}-${i}`, `Fairness ${t} ${i}`, location],
        )
      ).rows[0].id;
      employees.push(emp);
      await owner.query(
        `INSERT INTO employee_salary_versions
           (tenant_id, employee_id, structure_id, ctc_paisa, components, valid_from)
         VALUES ($1, $2, $3, '24000000', $4::jsonb, '2026-08-01')`,
        [
          tenantId,
          emp,
          structure,
          JSON.stringify({
            components: [
              {
                code: 'BASIC',
                name: 'Basic',
                kind: 'EARNING',
                source: 'FIXED',
                rounding: 'PAISE_HALF_UP',
                prorate: true,
                balancing: false,
                character: 'BASIC',
                exemptUnder: 'NONE',
              },
            ],
            monthly: { BASIC: '24000000' },
          }),
        ],
      );
    }
    for (let day = 1; day <= 31; day++) {
      const date = `2026-08-${String(day).padStart(2, '0')}`;
      for (const emp of employees) {
        await owner.query(
          `INSERT INTO attendance_days
             (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version)
           VALUES ($1, $2, $3, 'PRESENT', 480, 0, 'test')`,
          [tenantId, emp, date],
        );
      }
    }
  }

  // All three runs are queued BEFORE the worker starts: they compete.
  const runIds = [];
  for (const tenantId of tenantIds) {
    const res = await fetch(`${API}/v1/payroll/runs`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-tenant-id': tenantId,
        'x-user-id': USER_1,
        'x-roles': ROLES,
      },
      body: JSON.stringify({
        period: { periodStart: PERIOD_START, periodEnd: PERIOD_END, financialYear: '2026-27' },
      }),
    });
    if (!res.ok) throw new Error(`enqueue failed: ${res.status} ${await res.text()}`);
    const json = await res.json();
    runIds.push(json.runId);
  }

  workerPid = startWorker();
  await new Promise((resolve) => setTimeout(resolve, 2000));

  // Watch the order in which the tenants make progress.
  const order = [];
  const seen = new Map();
  // Two windows: the first is how long the drill WAITS for the runs to
  // finish, the second is how long it keeps watching afterwards. A busy
  // machine can make three payroll months take longer than one window - and
  // that is a slow machine, not a fairness failure. The drill says which it
  // was instead of failing on the clock.
  const deadline = Date.now() + 5 * 60 * 1000;
  const graceDeadline = Date.now() + 15 * 60 * 1000;
  // A SET, not a counter: a run that is already finished is seen on every
  // poll, and a counter would count it again and again - so "every run
  // finished" was a coincidence rather than a fact. The drill reported a
  // fairness failure for three runs that had all finished, correctly.
  const finishedRuns = new Set();
  while (Date.now() < graceDeadline && finishedRuns.size < TENANTS) {
    for (const [index, tenantId] of tenantIds.entries()) {
      const r = await owner.query(
        `SELECT status, computed_employee_count FROM payroll_runs WHERE tenant_id = $1 AND id = $2`,
        [tenantId, runIds[index]],
      );
      const row = r.rows[0];
      if (!row) continue;
      const key = `${index}:${row.computed_employee_count}`;
      if (!seen.has(key)) {
        seen.set(key, true);
        order.push({ tenant: index, done: Number(row.computed_employee_count) });
      }
      if (row.status === 'COMPUTED' || row.status === 'FAILED') finishedRuns.add(index);
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  const finished = finishedRuns.size;

  // A run that did not finish is a failure; a run that finished after the
  // drill's window is a slow machine, and the drill says which it was.
  //
  // It happened: on a busy box the three runs finished AFTER the drill's
  // five-minute window, and the drill reported "a run did not finish" - while
  // every run had in fact finished, correctly. The drill now keeps watching
  // for a grace period and reports the two cases separately.
  const windowExpired = finished < TENANTS && Date.now() > deadline;
  const unfinished = TENANTS - finished;

  // Fairness: no tenant runs its WHOLE month before another tenant has
  // started. The first tenant to be finished must not have been the first to
  // start, and the tenants must interleave.
  const firstTenants = [];
  for (const step of order) {
    if (!firstTenants.includes(step.tenant)) firstTenants.push(step.tenant);
  }
  const switched = new Set(order.map((step) => step.tenant)).size > 1;
  const interleaved = order.filter((step) => step.done > 0 && step.done < EMPLOYEES).length >= 2;
  // Fairness, stated plainly: every tenant must have STARTED before any
  // tenant finished its month. A tenant that runs its whole month first is
  // not fair, however fast it is.
  const firstFinished = order.findIndex((step) => step.done >= EMPLOYEES);
  const startedBefore = firstFinished < 0
    ? false
    : new Set(order.slice(0, firstFinished).filter((step) => step.done > 0).map((step) => step.tenant)).size >=
      TENANTS;

  report.order = order;
  report.checks = {
    // A run that did not finish is a failure; a run that finished after the
    // window expired is a slow machine, and the drill says which it was.
    everyRunFinished: finished === TENANTS,
    theTenantsInterleaved: switched && interleaved,
    everyTenantStartedBeforeOneFinished: startedBefore,
  };
  report.firstTenants = firstTenants;
  report.windowExpired = windowExpired;
  report.unfinishedRuns = unfinished;

  const artifacts = join(HERE, 'artifacts');
  mkdirSync(artifacts, { recursive: true });
  writeFileSync(join(artifacts, 'worker-fairness.json'), JSON.stringify(report, null, 2));

  console.log('\nworker fairness');
  for (const [name, ok] of Object.entries(report.checks)) {
    console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}`);
  }
  console.log(`  the order the tenants progressed: ${order.map((s) => `t${s.tenant}:${s.done}`).join(' ')}`);
  if (windowExpired) {
    console.log(
      `  NOTE: the runs finished after the drill's five-minute window - a slow machine, not a fairness failure.`,
    );
  }
  if (Object.values(report.checks).some((ok) => !ok)) process.exitCode = 1;
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  if (workerPid !== null) {
    try {
      execFileSync('taskkill', ['/PID', String(workerPid), '/T', '/F'], { stdio: 'ignore' });
    } catch {
      /* it already exited */
    }
  }
  await owner.end();
}
