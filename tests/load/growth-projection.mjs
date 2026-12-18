#!/usr/bin/env node
/**
 * Drill: how fast the data grows, and when a table needs a different plan.
 *
 * The master brief's Phase 5 item 3 asks for a projection of the data
 * growth and for each trigger - partitioning, rollups, a read replica - to
 * be written down in an ADR. This is the projection.
 *
 * It does NOT guess. The per-tenant rates are MEASURED from the database
 * that exists (audit rows per employee, payroll lines per statement,
 * attendance days per employee per month), and the only assumptions are the
 * ones a human has to state: how many employees the client will have, how
 * many tenants the service will carry, and how many years ahead to look.
 *
 * Usage: node tests/load/growth-projection.mjs
 * Env: DATABASE_URL (owner)
 * Writes: tests/load/artifacts/growth-projection.json
 * Exit code 1 when a trigger in ADR-017 is already crossed.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const HERE = dirname(fileURLToPath(import.meta.url));
const OWNER_URL = process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';

/** The assumptions a human has to state. */
const EMPLOYEES_PER_TENANT = Number(process.env.GROWTH_EMPLOYEES ?? 200);
const TENANTS = Number(process.env.GROWTH_TENANTS ?? 10);
const YEARS = Number(process.env.GROWTH_YEARS ?? 3);
/**
 * Audit rows per employee per month: salary changes, attendance
 * regularisations, joiners and leavers. Nothing in the database measures
 * this - the seeded tenants are test fixtures, not a year of a client's life -
 * so it is stated here, and it is small: an employee is changed a few times
 * a year, not a few times a month.
 */
const AUDIT_ROWS_PER_EMPLOYEE_MONTH = Number(process.env.GROWTH_AUDIT_PER_EMPLOYEE ?? 0.2);

/**
 * The triggers from ADR-017. Each one is a number with a reason behind it.
 */
const TRIGGERS = {
  attendance_days: {
    rows: 20_000_000,
    action: 'partition by month',
    why: 'the attendance sheet is the one table that grows with every employee every day; a month per partition keeps a partition small enough for its index to stay in cache',
  },
  audit_log: {
    rows: 10_000_000,
    action: 'partition by month',
    why: 'the trail is append-only and never queried across more than a quarter; a month per partition also makes the chain check a per-partition job',
  },
  payroll_lines: {
    rows: 20_000_000,
    action: 'roll up the old runs and archive them',
    why: 'a payslip is read once and then kept; the lines of a closed run are evidence, not a hot path',
  },
  payroll_statements: {
    rows: 5_000_000,
    action: 'roll up the old runs',
    why: 'one row per employee per run; a decade of payroll is a lot of rows that are read once',
  },
};

const owner = new pg.Client({ connectionString: OWNER_URL });
await owner.connect();

async function rows(table) {
  const { rows: r } = await owner.query(
    `SELECT count(*)::int AS n FROM ${table}`,
  );
  return r[0].n;
}

async function maxPerTenant(table) {
  const { rows: r } = await owner.query(
    `SELECT coalesce(max(n), 0)::int AS n FROM (SELECT tenant_id, count(*) AS n FROM ${table} GROUP BY tenant_id) s`,
  );
  return r[0].n;
}

/** The measured rates, taken from the data that exists. */
const attendance = {
  table: 'attendance_days',
  now: await rows('attendance_days'),
  perTenantMax: await maxPerTenant('attendance_days'),
  // attendance days per employee per month: the busiest tenant's days
  // divided by its employees.
  perEmployeeMonth: await (async () => {
    const { rows: r } = await owner.query(
      `SELECT a.n::float / greatest(e.n, 1) AS rate
         FROM (SELECT tenant_id, count(*) AS n FROM attendance_days GROUP BY tenant_id ORDER BY n DESC LIMIT 1) a
         JOIN (SELECT tenant_id, count(*) AS n FROM employees GROUP BY tenant_id) e USING (tenant_id)`,
    );
    return Math.round((r[0]?.rate ?? 0) * 10) / 10;
  })(),
};

const audit = {
  table: 'audit_log',
  now: await rows('audit_log'),
  perTenantMax: await maxPerTenant('audit_log'),
  // audit rows per PAYROLL MONTH for a tenant: the steady state of a tenant
  // that runs payroll - the run is computed, approved, locked, and the bank
  // file is generated. Measured as the busiest tenant's month, because that
  // is a whole month of a tenant's life.
  perTenantMonth: await (async () => {
    const { rows: r } = await owner.query(
      `SELECT coalesce(max(n), 0)::float AS rate
         FROM (
           SELECT tenant_id, count(*) AS n
             FROM audit_log
            WHERE action IN ('payroll.run.computed', 'payroll.run.approved', 'payroll.run.locked', 'bank.file.generated')
            GROUP BY tenant_id
         ) s`,
    );
    return Math.round((r[0]?.rate ?? 0) * 10) / 10;
  })(),
  perEmployeeMonth: AUDIT_ROWS_PER_EMPLOYEE_MONTH,
  perEmployeeMonthIsAssumption: true,
};

const payrollLines = {
  table: 'payroll_lines',
  now: await rows('payroll_lines'),
  perTenantMax: await maxPerTenant('payroll_lines'),
  // payroll lines per STATEMENT.
  //
  // Per RUN was the wrong unit: a run is many statements, so the rate came
  // out 36 times too high and the projection crossed the archiving trigger
  // for a table that has no reason to be archived yet. A statement is one
  // employee's payslip, which is the thing the rows describe.
  perStatement: await (async () => {
    const { rows: r } = await owner.query(
      `SELECT count(*)::float / greatest(count(DISTINCT (tenant_id, run_id, employee_id)), 1) AS rate FROM payroll_lines`,
    );
    return Math.round((r[0]?.rate ?? 0) * 10) / 10;
  })(),
};

const statementsNow = await rows('payroll_statements');

await owner.end();

/** The projection: what a tenant of EMPLOYEES_PER_TENANT people writes in a year. */
const attendancePerTenantYear = EMPLOYEES_PER_TENANT * attendance.perEmployeeMonth * 12;
const auditPerTenantYear = (EMPLOYEES_PER_TENANT * audit.perEmployeeMonth + audit.perTenantMonth) * 12;
const payrollLinesPerTenantYear = EMPLOYEES_PER_TENANT * payrollLines.perStatement * 12;

const projection = [
  {
    table: 'attendance_days',
    rowsToday: attendance.now,
    rowsPerTenantYear: attendancePerTenantYear,
    rowsAtScale: attendancePerTenantYear * TENANTS * YEARS,
    trigger: TRIGGERS.attendance_days,
  },
  {
    table: 'audit_log',
    rowsToday: audit.now,
    rowsPerTenantYear: auditPerTenantYear,
    rowsAtScale: auditPerTenantYear * TENANTS * YEARS,
    trigger: TRIGGERS.audit_log,
  },
  {
    table: 'payroll_lines',
    rowsToday: payrollLines.now,
    rowsPerTenantYear: payrollLinesPerTenantYear,
    rowsAtScale: payrollLinesPerTenantYear * TENANTS * YEARS,
    trigger: TRIGGERS.payroll_lines,
  },
  {
    table: 'payroll_statements',
    rowsToday: statementsNow,
    rowsPerTenantYear: EMPLOYEES_PER_TENANT * 12,
    rowsAtScale: EMPLOYEES_PER_TENANT * 12 * TENANTS * YEARS,
    trigger: TRIGGERS.payroll_statements,
  },
];

console.log(`assumptions: ${EMPLOYEES_PER_TENANT} employees per tenant, ${TENANTS} tenants, ${YEARS} years`);
console.log(
  `measured rates: attendance ${attendance.perEmployeeMonth} days/employee/month, ` +
    `audit ${audit.perTenantMonth} rows/tenant/payroll-month, payroll ${payrollLines.perStatement} lines/statement`,
);
console.log(`stated assumption: ${audit.perEmployeeMonth} audit rows per employee per month (changes, not payroll)`);
console.log('');
console.log('table                rows today   rows/tenant/year   rows at scale   trigger        status');
const crossed = [];
for (const p of projection) {
  const hit = p.rowsAtScale >= p.trigger.rows;
  const status = hit ? `CROSSED - ${p.trigger.action}` : 'not crossed';
  if (hit) crossed.push(`${p.table}: ${p.rowsAtScale} rows >= ${p.trigger.rows} (${p.trigger.action})`);
  console.log(
    `${p.table.padEnd(20)} ${String(p.rowsToday).padStart(10)} ${String(p.rowsPerTenantYear).padStart(17)} ${String(p.rowsAtScale).padStart(14)}   ${String(p.trigger.rows).padStart(10)}   ${status}`,
  );
}

console.log('');
for (const p of projection) {
  console.log(`${p.table}: ${p.trigger.action} at ${p.trigger.rows.toLocaleString('en-IN')} rows.`);
  console.log(`  ${p.trigger.why}.`);
}

mkdirSync(join(HERE, 'artifacts'), { recursive: true });
writeFileSync(
  join(HERE, 'artifacts', 'growth-projection.json'),
  JSON.stringify(
    {
      measuredAt: new Date().toISOString(),
      assumptions: { employeesPerTenant: EMPLOYEES_PER_TENANT, tenants: TENANTS, years: YEARS },
      measured: { attendance, audit, payrollLines },
      projection,
      crossed,
    },
    null,
    2,
  ),
);

if (crossed.length > 0) {
  console.log('');
  console.log(`${crossed.length} trigger(s) already crossed:`);
  for (const c of crossed) console.log(`  - ${c}`);
  process.exit(1);
}
console.log('');
console.log('no trigger is crossed at the projected scale');
