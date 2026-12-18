#!/usr/bin/env node
/**
 * The kit's own proof.
 *
 * The incumbent's file will NOT be in our format: its columns will be named
 * the way their vendor names them, and its amounts may be in rupees. So this
 * check builds a file in a DELIBERATELY FOREIGN format - "Basic Salary" in
 * rupees, "PF Contribution" in paise - with one amount wrong, and proves:
 *
 *   1. the PROFILE says which of our components the file does not cover and
 *      which of ITS columns we do not recognise - before anything is imported;
 *   2. without a mapping, the tool says so and refuses to pretend it
 *      compared more than it did;
 *   3. with a mapping, the difference is found, classified, and the tool
 *      exits ZERO - the gate is "zero unexplained differences";
 *   4. the signed report carries the difference and the classification.
 *
 * Usage: node tools/reconcile-kit-check.mjs
 * Env: DATABASE_URL (owner), E2E_API_BASE (default http://localhost:3000)
 */
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..');
const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const API = process.env.E2E_API_BASE ?? 'http://localhost:3000';
const USER_1 = '11111111-1111-4111-8111-111111111111';
const ROLES = 'hr.view,hr.write,payroll.view,payroll.run,payroll.approve';


/** The API the check runs against - started here if it is not already up. */
async function ensureApi() {
  const alive = async () => {
    try {
      const res = await fetch(`${API}/health`);
      return res.ok;
    } catch {
      return false;
    }
  };
  if (await alive()) return null;
  const child = spawn(
    process.execPath,
    ['node_modules/tsx/dist/cli.mjs', 'apps/api/src/main.ts'],
    { cwd: REPO, stdio: 'ignore', windowsHide: true },
  );
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 500));
    if (await alive()) return child;
  }
  child.kill();
  throw new Error('the API did not become healthy within 45 s');
}

const work = mkdtempSync(join(tmpdir(), 'reconcile-kit-'));
const owner = new pg.Client({ connectionString: OWNER_URL });
await owner.connect();

const checks = [];
let exitCode = 0;
function check(name, ok, detail = '') {
  checks.push({ name, ok, detail });
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` - ${detail}` : ''}`);
}

let apiProcess = null;
try {
  apiProcess = await ensureApi();
  const tenantId = (
    await owner.query(`SELECT provision_tenant($1) AS id`, [`kit_check_${Date.now()}`])
  ).rows[0].id;
  const headers = {
    'content-type': 'application/json',
    'x-tenant-id': tenantId,
    'x-user-id': USER_1,
    'x-roles': ROLES,
  };

  const entityId = (
    await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'Kit Ltd') RETURNING id`, [tenantId])
  ).rows[0].id;
  const locationId = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'Loc','MH') RETURNING id`,
      [tenantId, entityId],
    )
  ).rows[0].id;
  const employeeId = (
    await owner.query(
      `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, status, statutory_flags)
       VALUES ($1,'KIT-1','Kit Employee','1990-01-01','MALE','2026-04-01',$2,'ACTIVE','{"pf":true}'::jsonb) RETURNING id`,
      [tenantId, locationId],
    )
  ).rows[0].id;
  const structureId = (
    await owner.query(`INSERT INTO salary_structures (tenant_id, name, status) VALUES ($1,'Kit','PUBLISHED') RETURNING id`, [tenantId])
  ).rows[0].id;
  await owner.query(
    `INSERT INTO employee_salary_versions (tenant_id, employee_id, structure_id, ctc_paisa, components, valid_from)
     VALUES ($1,$2,$3,2400000,$4::jsonb,'2026-01-01')`,
    [
      tenantId,
      employeeId,
      structureId,
      JSON.stringify({
        components: [
          { code: 'BASIC', name: 'Basic', kind: 'EARNING', source: 'FIXED', rounding: 'PAISE_HALF_UP', prorate: true, balancing: false, character: 'BASIC', exemptUnder: 'NONE' },
          { code: 'SPECIAL_ALLOWANCE', name: 'Special', kind: 'EARNING', source: 'FIXED', rounding: 'PAISE_HALF_UP', prorate: true, balancing: false, character: 'SPECIAL_ALLOWANCE', exemptUnder: 'NONE' },
        ],
        monthly: { BASIC: '1200000', SPECIAL_ALLOWANCE: '1200000' },
      }),
    ],
  );
  for (let day = 1; day <= 30; day++) {
    const date = `2026-04-${String(day).padStart(2, '0')}`;
    const status = day <= 22 ? 'PRESENT' : 'WEEKLY_OFF';
    await owner.query(
      `INSERT INTO attendance_days (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version)
       VALUES ($1,$2,$3,$4,$5,0,'kit')`,
      [tenantId, employeeId, date, status, status === 'PRESENT' ? 480 : 0],
    );
  }

  const created = await (
    await fetch(`${API}/v1/payroll/runs?sync=true`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        period: { periodStart: '2026-04-01', periodEnd: '2026-04-30', financialYear: '2026-27' },
        employeeIds: [employeeId],
        entityId,
      }),
    })
  ).json();
  const runId = created.runId;
  if (!runId) throw new Error(`the run was not created: ${JSON.stringify(created).slice(0, 300)}`);

  const detail = await (await fetch(`${API}/v1/payroll/runs/${runId}`, { headers })).json();
  const statement = (detail.results ?? detail.statements ?? [])[0];
  const basic = (statement.lines ?? []).find((l) => l.code === 'BASIC');

  // THEIR file: foreign column names, gross and net in RUPEES, one component
  // wrong by a rupee.
  const theirCsv = [
    'Employee Code,Gross (Rs),Net (Rs),Basic Salary,PF Contribution',
    [
      'KIT-1',
      String(Number(statement.grossPaise) / 100),
      String(Number(statement.netPaise) / 100),
      String((Number(basic.amountPaise) - 100) / 100),
      '0',
    ].join(','),
  ].join('\n');
  const theirPath = join(work, 'their-payroll.csv');
  writeFileSync(theirPath, theirCsv);

  console.log('\n--- 1. the profile, before anything is imported -----------------');
  const dry = execFileSync(
    process.execPath,
    [join(REPO, 'tools', 'reconcile-incumbent.mjs'), '--run', runId, '--file', theirPath,
     '--tenant', tenantId, '--user', USER_1, '--roles', ROLES, '--dry-run'],
    { encoding: 'utf8' },
  );
  console.log(dry.trim());
  check('the profile names the columns we do not recognise', /do not recognise/i.test(dry));
  check('the profile says our components the file does not report', /does not report/i.test(dry));

  console.log('\n--- 2. a file with an ambiguous unit is REFUSED ----------------');
  const ambiguousMap = join(work, 'mapping-no-unit.json');
  writeFileSync(ambiguousMap, JSON.stringify({ 'Basic Salary': 'BASIC', 'PF Contribution': 'PF_EMPLOYER_EPF' }));
  let refused = 0;
  let refusalOutput = '';
  try {
    execFileSync(
      process.execPath,
      [join(REPO, 'tools', 'reconcile-incumbent.mjs'), '--run', runId, '--file', theirPath,
       '--tenant', tenantId, '--user', USER_1, '--roles', ROLES,
       '--map', ambiguousMap, '--out', join(work, 'refused.json')],
      { encoding: 'utf8' },
    );
  } catch (error) {
    refused = error.status ?? 0;
    refusalOutput = `${error.stdout ?? ''}${error.stderr ?? ''}`;
  }
  check('it refuses to import when a unit is unknown', refused === 3, `exit ${refused}`);
  check('the refusal names the columns', /Basic Salary/.test(refusalOutput));

  console.log('\n--- 3. with a mapping AND the units, it compares -----------------');
  const mapPath = join(work, 'mapping.json');
  writeFileSync(
    mapPath,
    JSON.stringify({
      'Basic Salary': { code: 'BASIC', unit: 'rupees' },
      'PF Contribution': { code: 'PF_EMPLOYER_EPF', unit: 'rupees' },
    }),
  );
  const rulesPath = join(work, 'rules.json');
  writeFileSync(
    rulesPath,
    JSON.stringify({
      rules: [
        { componentCode: 'BASIC', classification: 'RULE', note: 'The incumbent withheld one day of basic pay.' },
        { componentCode: 'PF_EMPLOYER_EPF', classification: 'DATA', note: 'The incumbent file carries no EPF for this employee.' },
      ],
    }),
  );
  const outPath = join(work, 'report.json');
  let exitCode = 0;
  let output = '';
  try {
    output = execFileSync(
      process.execPath,
      [join(REPO, 'tools', 'reconcile-incumbent.mjs'), '--run', runId, '--file', theirPath,
       '--tenant', tenantId, '--user', USER_1, '--roles', ROLES,
       '--map', mapPath, '--rules', rulesPath, '--out', outPath],
      { encoding: 'utf8' },
    );
  } catch (error) {
    exitCode = error.status ?? 1;
    output = `${error.stdout ?? ''}${error.stderr ?? ''}`;
  }
  console.log(output.trim());
  const report = JSON.parse(readFileSync(outPath, 'utf8'));

  check('the difference was found', report.summary.differences >= 1, `${report.summary.differences} difference(s)`);
  check('every difference is explained', report.summary.unexplained === 0, `${report.summary.unexplained} unexplained`);
  check('the tool exits zero when nothing is unexplained', exitCode === 0, `exit ${exitCode}`);
  check('the report carries a signed hash', typeof report.reportHash === 'string' && report.reportHash.length > 0);
  check(
    'every difference carries its classification',
    report.differences.every((d) => d.classification === 'RULE' || d.classification === 'DATA'),
    report.differences.map((d) => d.classification).join(','),
  );

  const failed = checks.filter((c) => !c.ok);
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
  rmSync(work, { recursive: true, force: true });
  process.exit(failed.length === 0 ? 0 : 1);
} finally {
  await owner.end();
  if (apiProcess) {
    try { apiProcess.kill(); } catch { /* already gone */ }
  }
}
