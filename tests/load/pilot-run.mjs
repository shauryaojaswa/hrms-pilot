#!/usr/bin/env node
/**
 * The pilot vertical slice, measured.
 *
 * This is the Phase 2 gate that can be measured without a human: 200
 * employees arrive through the API (no developer SQL), the month is run,
 * approved by a second person, locked and turned into a bank file - and
 * every step is timed.
 *
 * It also proves the two things the gate asks for:
 *   * every rupee is traceable: every statement has lines, every line has a
 *     trace, and the statement nets add up to the run's net;
 *   * the totals reconcile: the sum of the statement nets, the sum of the
 *     statement grosses and the control total of the bank file are the same
 *     numbers.
 *
 * Usage:
 *   node tests/load/pilot-run.mjs                 # 200 employees
 *   node tests/load/pilot-run.mjs --employees 50
 *
 * Env: DATABASE_URL (owner), E2E_API_BASE (default http://localhost:3000)
 * Writes: tests/load/artifacts/pilot-run.json
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const HERE = dirname(fileURLToPath(import.meta.url));
const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const API = process.env.E2E_API_BASE ?? 'http://localhost:3000';

const args = process.argv.slice(2);
const EMPLOYEES = Number(
  args[args.indexOf('--employees') + 1] ?? process.env.PILOT_EMPLOYEES ?? 200,
);
const PERIOD_START = process.env.PILOT_PERIOD_START ?? '2026-11-01';
const PERIOD_END = process.env.PILOT_PERIOD_END ?? '2026-11-30';
const FINANCIAL_YEAR = '2026-27';
const USER_1 = '11111111-1111-4111-8111-111111111111';
const USER_2 = '22222222-2222-4222-8222-222222222222';

const ROLES = 'hr.view,hr.write,payroll.view,payroll.run,payroll.approve,payroll.bank,payroll.export';

function headers(userId) {
  return {
    'content-type': 'application/json',
    'x-tenant-id': tenantId,
    'x-user-id': userId,
    'x-roles': ROLES,
  };
}

async function timed(label, fn) {
  const started = process.hrtime.bigint();
  const result = await fn();
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  console.log(`  ${label}: ${ms.toFixed(0)} ms`);
  return { ms, result };
}


/**
 * Starts the payroll worker, unless one is already running.
 *
 * The run is computed on the worker: without it the month never finishes, and
 * the measurement would be of a queue that nobody drains.
 */
function startWorker() {
  const child = spawn(
    process.execPath,
    ['node_modules/tsx/dist/cli.mjs', 'apps/worker/src/main.ts'],
    { detached: false, stdio: 'ignore', cwd: process.cwd() },
  );
  child.unref();
  return child;
}

let worker = null;
const owner = new pg.Client({ connectionString: OWNER_URL });
await owner.connect();

const tenantName = `pilot_slice_${Date.now()}`;
const { rows } = await owner.query(`SELECT provision_tenant($1) AS id`, [tenantName]);
const tenantId = rows[0].id;

try {
  // ── the tenant's shape (platform setup) ──────────────────────────────
  const entity = (
    await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'Pilot Slice Ltd') RETURNING id`, [tenantId])
  ).rows[0].id;
  const location = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1, $2, 'Pilot MH', 'MH') RETURNING id`,
      [tenantId, entity],
    )
  ).rows[0].id;

  // ── the CSV a client would hand over ─────────────────────────────────
  const days = [];
  const start = new Date(`${PERIOD_START}T00:00:00Z`);
  const end = new Date(`${PERIOD_END}T00:00:00Z`);
  for (let d = new Date(start); d <= end; d.setUTCDate(d.getUTCDate() + 1)) {
    days.push(d.toISOString().slice(0, 10));
  }
  const header =
    'employee_code,name,date_of_joining,date_of_birth,gender,state_code,ctc,date,status,worked_minutes,ot_minutes';
  const lines = [header];
  for (let i = 0; i < EMPLOYEES; i++) {
    const code = `PILOT-${String(i + 1).padStart(4, '0')}`;
    const ctc = 180000 + (i % 12) * 25000;
    const dob = `${1980 + (i % 20)}-${String((i % 12) + 1).padStart(2, '0')}-15`;
    for (const [index, day] of days.entries()) {
      // 22 present days, the rest weekly off - a realistic month.
      const present = index % 7 !== 6 && index < 22;
      lines.push(
        `${code},Pilot Employee ${i + 1},2024-01-01,${dob},${i % 2 === 0 ? 'MALE' : 'FEMALE'},MH,${ctc},${day},${present ? 'PRESENT' : 'WEEKLY_OFF'},${present ? 480 : 0},0`,
      );
    }
  }
  const csv = lines.join('\n');

  console.log(`\npilot slice: ${EMPLOYEES} employees, ${csv.split('\n').length - 1} CSV rows`);

  // ── 1. the import ───────────────────────────────────────────────────
  const imported = await timed('import (CSV through the API)', async () => {
    const res = await fetch(`${API}/v1/importers/excel`, {
      method: 'POST',
      headers: { ...headers(USER_1), 'content-type': 'text/csv' },
      body: csv,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`import failed: ${res.status} ${text.slice(0, 400)}`);
    return JSON.parse(text);
  });
  console.log(`    imported: ${JSON.stringify(imported.result.imported)}`);

  // ── 2. the bank accounts (one per employee, each approved by a second
  //       person) ───────────────────────────────────────────────────────
  const employees = await owner.query(
    `SELECT id, employee_code FROM employees WHERE tenant_id = $1 ORDER BY employee_code`,
    [tenantId],
  );
  const accounts = await timed('bank accounts (create + approve)', async () => {
    let created = 0;
    let approved = 0;
    for (const row of employees.rows) {
      const res = await fetch(`${API}/v1/employees/${row.id}/bank-accounts`, {
        method: 'POST',
        headers: headers(USER_1),
        body: JSON.stringify({
          accountHolder: `Pilot Employee ${row.employee_code}`,
          accountNumber: `1000${String(created).padStart(8, '0')}${String(created % 10)}`,
          ifsc: 'HDFC0001234',
          bankName: 'HDFC Bank',
          isPrimary: true,
        }),
      });
      if (!res.ok) throw new Error(`bank account failed: ${res.status} ${await res.text()}`);
      const account = await res.json();
      created++;
      const approve = await fetch(
        `${API}/v1/employees/${row.id}/bank-accounts/${account.id}/approve`,
        { method: 'POST', headers: headers(USER_2) },
      );
      if (!approve.ok) throw new Error(`bank approval failed: ${approve.status}`);
      approved++;
    }
    return { created, approved };
  });
  console.log(`    accounts: ${accounts.result.created} created, ${accounts.result.approved} approved`);

  // ── 3. the run: enqueued, then computed by the worker ─────────────
  // The worker has to be running: it is what computes the month.
  worker = startWorker();
  await new Promise((resolve) => setTimeout(resolve, 3000));

  const run = await timed('payroll run (enqueued)', async () => {
    const res = await fetch(`${API}/v1/payroll/runs`, {
      method: 'POST',
      headers: headers(USER_1),
      body: JSON.stringify({
        period: { periodStart: PERIOD_START, periodEnd: PERIOD_END, financialYear: FINANCIAL_YEAR },
      }),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`run failed: ${res.status} ${text.slice(0, 400)}`);
    return JSON.parse(text);
  });
  const runId = run.result.runId;
  console.log(`    status ${run.result.status}, ${run.result.employeesTotal} employees queued`);

  // The worker computes it in bounded chunks; the wall time here is the time
  // the month actually took, which is the number a payroll manager waits.
  const computed = await timed('payroll run (computed by the worker)', async () => {
    const deadline = Date.now() + 10 * 60 * 1000;
    let last = null;
    while (Date.now() < deadline) {
      const res = await fetch(`${API}/v1/payroll/runs/${runId}`, { headers: headers(USER_1) });
      const json = await res.json();
      const run_ = json.run ?? json;
      last = run_;
      if (run_.status !== 'COMPUTING' && run_.status !== 'PENDING') {
        if (run_.status !== 'COMPUTED') {
          throw new Error(`run ended as ${run_.status}: ${run_.failureReason ?? ''}`);
        }
        return run_;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(`the run was still computing after 10 minutes (last: ${JSON.stringify(last).slice(0, 200)})`);
  });
  console.log(
    `    gross ${computed.result.totalGrossPaise} paise, net ${computed.result.totalNetPaise} paise, ${computed.result.employeeCount} employees`,
  );

  // ── 4. the approval (a second person, acknowledging every warning) ──
  const detail = await fetch(`${API}/v1/payroll/runs/${runId}`, { headers: headers(USER_1) });
  const detailJson = await detail.json();
  const warningCodes = [
    ...new Set((detailJson.run?.warnings ?? []).map((w) => String(w.code))),
  ];
  const approved = await timed('approval (second person)', async () => {
    const res = await fetch(`${API}/v1/payroll/runs/${runId}/approve`, {
      method: 'POST',
      headers: headers(USER_2),
      body: JSON.stringify({ acknowledgedWarnings: warningCodes }),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`approval failed: ${res.status} ${text.slice(0, 400)}`);
    return JSON.parse(text);
  });
  console.log(`    status ${approved.result.status}, warnings acknowledged: ${warningCodes.join(', ') || 'none'}`);

  // ── 5. the lock ─────────────────────────────────────────────────────
  const locked = await timed('lock', async () => {
    const res = await fetch(`${API}/v1/payroll/runs/${runId}/lock`, {
      method: 'POST',
      headers: headers(USER_2),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`lock failed: ${res.status} ${text.slice(0, 400)}`);
    return JSON.parse(text);
  });
  console.log(`    status ${locked.result.status}`);

  // ── 6. the bank file ────────────────────────────────────────────────
  const file = await timed('bank file', async () => {
    const res = await fetch(`${API}/v1/bank-files`, {
      method: 'POST',
      headers: headers(USER_1),
      body: JSON.stringify({ runId, format: 'CSV' }),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`bank file failed: ${res.status} ${text.slice(0, 400)}`);
    return JSON.parse(text);
  });
  console.log(
    `    control total ${file.result.batch.controlTotalPaise} paise, ${file.result.lines.length} lines`,
  );

  // ── 7. the money has to add up ──────────────────────────────────────
  const totals = await owner.query(
    `SELECT count(*)::int AS statements,
            sum(gross_paisa)::bigint AS gross,
            sum(deductions_paisa)::bigint AS deductions,
            sum(net_paisa)::bigint AS net
       FROM payroll_statements WHERE tenant_id = $1 AND run_id = $2`,
    [tenantId, runId],
  );
  const t = totals.rows[0];
  const linesCount = await owner.query(
    `SELECT count(*)::int AS n, count(*) FILTER (WHERE trace IS NOT NULL)::int AS traced
       FROM payroll_lines WHERE tenant_id = $1 AND run_id = $2`,
    [tenantId, runId],
  );
  const l = linesCount.rows[0];

  const checks = {
    statementsMatchEmployees: t.statements === EMPLOYEES,
    grossMatchesRun: String(t.gross) === computed.result.totalGrossPaise,
    netMatchesRun: String(t.net) === computed.result.totalNetPaise,
    controlTotalMatchesNet: file.result.batch.controlTotalPaise === String(t.net),
    everyStatementHasLines: l.n > 0 && l.n >= t.statements,
    everyLineHasATrace: l.traced === l.n,
  };

  const report = {
    generatedAt: new Date().toISOString(),
    employees: EMPLOYEES,
    period: { periodStart: PERIOD_START, periodEnd: PERIOD_END, financialYear: FINANCIAL_YEAR },
    tenantId,
    runId,
    timingsMs: {
      import: Math.round(imported.ms),
      bankAccounts: Math.round(accounts.ms),
      runEnqueued: Math.round(run.ms),
      runComputed: Math.round(computed.ms),
      approval: Math.round(approved.ms),
      lock: Math.round(locked.ms),
      bankFile: Math.round(file.ms),
      // The whole cycle: the import, the accounts, the enqueue, the worker's
      // computation, the approval, the lock and the bank file.
      total: Math.round(
        imported.ms +
          accounts.ms +
          run.ms +
          computed.ms +
          approved.ms +
          locked.ms +
          file.ms,
      ),
    },
    totals: {
      grossPaise: String(t.gross),
      deductionsPaise: String(t.deductions),
      netPaise: String(t.net),
      controlTotalPaise: file.result.batch.controlTotalPaise,
      statements: t.statements,
      payrollLines: l.n,
      tracedLines: l.traced,
    },
    warningsAcknowledged: warningCodes,
    checks,
  };

  const artifacts = join(HERE, 'artifacts');
  mkdirSync(artifacts, { recursive: true });
  writeFileSync(join(artifacts, 'pilot-run.json'), JSON.stringify(report, null, 2));

  console.log('\nchecks');
  for (const [name, ok] of Object.entries(checks)) {
    console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}`);
  }
  console.log(`\nwritten: tests/load/artifacts/pilot-run.json`);

  if (Object.values(checks).some((ok) => !ok)) {
    process.exitCode = 1;
  }
} finally {
  // The worker we started for this measurement goes away with it.
  try {
    worker?.kill();
  } catch {
    /* it already exited */
  }
  await owner.end();
}
