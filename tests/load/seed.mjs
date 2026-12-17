#!/usr/bin/env node
/**
 * Seed (or re-seed) the load-test tenant.
 *
 *   node tests/load/seed.mjs            create or recreate the tenant
 *   node tests/load/seed.mjs --keep     reuse the tenant if it already exists
 *
 * Creates, through the owner role:
 *   - the tenant `load_tenant` via provision_tenant()
 *   - 1 legal entity, 3 work locations (MH / KA / TN-GCC), 5 departments, 8 designations
 *   - 300 active employees, one bank account each
 *   - 2 salary versions per employee (one closed, one open) with 4 components
 *   - one month of attendance: 22 PRESENT days + the remaining days as WEEKLY_OFF
 *   - one dev sign-in user + membership with every payroll role
 *
 * Writes `tests/load/.load-state.json` (tenant id, user id, employee ids, period)
 * which load.mjs reads. Re-running without --keep purges the tenant first:
 * purge_tenant() only whitelists `it_` / `__verify_` names, so this script calls
 * it with the explicit force flag (p_allow_real => true), exactly like
 * db/scripts/seed-demo.mjs does.
 *
 * Owner connection: DATABASE_URL (default local Docker Postgres on :55432).
 */
import pg from 'pg';
import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const STATE_PATH = join(HERE, '.load-state.json');

const OWNER = process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const TENANT_NAME = process.env.LOAD_TENANT_NAME ?? 'load_tenant';
const EMPLOYEE_COUNT = Number(process.env.LOAD_EMPLOYEES ?? 300);
const PERIOD_START = process.env.LOAD_PERIOD_START ?? '2026-11-01';
const PERIOD_END = process.env.LOAD_PERIOD_END ?? '2026-11-30';
const PRESENT_DAYS = 22;
const USER_ID = '22222222-2222-4222-8222-222222222222';
const KEEP = process.argv.includes('--keep');

const firstNames = ['Aarav', 'Diya', 'Kabir', 'Meera', 'Rohan', 'Ananya', 'Vikram', 'Priya', 'Arjun', 'Sneha', 'Karan', 'Isha', 'Rahul', 'Neha', 'Aditya', 'Pooja'];
const lastNames = ['Sharma', 'Nair', 'Verma', 'Iyer', 'Gupta', 'Reddy', 'Patel', 'Kulkarni', 'Singh', 'Das', 'Mehta', 'Rao'];
const STATES = [
  { name: 'Mumbai HQ', state: 'MH', localBody: null },
  { name: 'Bengaluru Office', state: 'KA', localBody: null },
  { name: 'Chennai Office', state: 'TN', localBody: 'GCC' },
];
const DEPARTMENTS = ['Engineering', 'Payroll', 'Human Resources', 'Finance', 'Operations'];
const DESIGNATIONS = ['Engineer', 'Senior Engineer', 'Payroll Executive', 'HR Manager', 'Analyst', 'Team Lead', 'Director', 'Intern'];

function componentsFor(monthlyPaise) {
  const basic = Math.floor(monthlyPaise / 2);
  const hra = Math.floor(monthlyPaise / 5);
  const conveyance = Math.floor(monthlyPaise / 20);
  const special = monthlyPaise - basic - hra - conveyance;
  return {
    components: [
      { code: 'BASIC', name: 'Basic', kind: 'EARNING', source: 'FIXED', rounding: 'PAISE_HALF_UP', prorate: true, balancing: false, character: 'BASIC', exemptUnder: 'NONE' },
      { code: 'HRA', name: 'House Rent Allowance', kind: 'EARNING', source: 'FIXED', rounding: 'PAISE_HALF_UP', prorate: true, balancing: false, character: 'HRA', exemptUnder: 'HRA' },
      { code: 'CONVEYANCE', name: 'Conveyance', kind: 'EARNING', source: 'FIXED', rounding: 'PAISE_HALF_UP', prorate: false, balancing: false, character: 'CONVEYANCE', exemptUnder: 'NONE' },
      { code: 'SPECIAL_ALLOWANCE', name: 'Special Allowance', kind: 'EARNING', source: 'FIXED', rounding: 'PAISE_HALF_UP', prorate: true, balancing: false, character: 'SPECIAL_ALLOWANCE', exemptUnder: 'NONE' },
    ],
    monthly: { BASIC: String(basic), HRA: String(hra), CONVEYANCE: String(conveyance), SPECIAL_ALLOWANCE: String(special) },
  };
}

const client = new pg.Client({ connectionString: OWNER });
await client.connect();

try {
  const existing = await client.query('SELECT id FROM tenants WHERE name = $1', [TENANT_NAME]);
  if (existing.rows.length > 0) {
    if (KEEP && existsSync(STATE_PATH)) {
      const state = JSON.parse(readFileSync(STATE_PATH, 'utf8'));
      if (state.tenantId === existing.rows[0].id) {
        console.log(`load tenant already seeded (${existing.rows[0].id}) — keeping it`);
        process.exit(0);
      }
    }
    console.log(`purging previous load tenant ${existing.rows[0].id} ...`);
    await client.query('SELECT purge_tenant($1, true)', [existing.rows[0].id]);
  }

  const tenantId = (await client.query('SELECT provision_tenant($1) AS id', [TENANT_NAME])).rows[0].id;
  console.log(`tenant ${TENANT_NAME} = ${tenantId}`);

  await client.query('BEGIN');
  await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);

  // ── reference data ────────────────────────────────────────────────
  const entityId = (await client.query(
    `INSERT INTO legal_entities (tenant_id, name, pan, pf_code, esic_code)
     VALUES ($1, 'Load Test Industries Pvt Ltd', 'AAACL1234F', 'MH/BOM/99999', '34000123450000999')
     RETURNING id`, [tenantId])).rows[0].id;

  const locationIds = [];
  for (const loc of STATES) {
    const r = await client.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code, local_body, statutory)
       VALUES ($1, $2, $3, $4, $5, '{"pt":true,"lwf":true}'::jsonb) RETURNING id`,
      [tenantId, entityId, loc.name, loc.state, loc.localBody]);
    locationIds.push(r.rows[0].id);
  }

  const departmentIds = [];
  for (const name of DEPARTMENTS) {
    departmentIds.push((await client.query(
      'INSERT INTO departments (tenant_id, name) VALUES ($1, $2) RETURNING id', [tenantId, name])).rows[0].id);
  }
  const designationIds = [];
  for (const name of DESIGNATIONS) {
    designationIds.push((await client.query(
      'INSERT INTO designations (tenant_id, name) VALUES ($1, $2) RETURNING id', [tenantId, name])).rows[0].id);
  }
  const structureId = (await client.query(
    `INSERT INTO salary_structures (tenant_id, name, status) VALUES ($1, 'Load Standard', 'PUBLISHED') RETURNING id`,
    [tenantId])).rows[0].id;

  // ── employees ─────────────────────────────────────────────────────
  // Monthly wages spread from ₹18,000 to ₹1,50,000 so both ESI-eligible and
  // above-limit employees exist (the engine's ESI branch actually runs).
  const people = [];
  for (let i = 0; i < EMPLOYEE_COUNT; i++) {
    const monthlyPaise = 1_800_000 + Math.floor((i / Math.max(1, EMPLOYEE_COUNT - 1)) * (15_000_000 - 1_800_000));
    people.push({
      employee_code: `LOAD-${String(i + 1).padStart(4, '0')}`,
      full_name: `${firstNames[i % firstNames.length]} ${lastNames[i % lastNames.length]}`,
      date_of_birth: `${1975 + (i % 25)}-${String((i % 12) + 1).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}`,
      gender: i % 2 === 0 ? 'MALE' : 'FEMALE',
      date_of_joining: `202${i % 4}-04-${String((i % 27) + 1).padStart(2, '0')}`,
      location_id: locationIds[i % locationIds.length],
      department_id: departmentIds[i % departmentIds.length],
      designation_id: designationIds[i % designationIds.length],
      pan: `AAAPL${String(1000 + i).padStart(4, '0')}K`,
      uan: `10000000${String(1000 + i)}`,
      statutory_flags: {
        pf: true, pfEps: true, esi: monthlyPaise < 2_100_000, gratuityEligible: true, bonusDaysWorkedInYear: 240,
      },
      monthly_paise: monthlyPaise,
    });
  }

  await client.query(
    `INSERT INTO employees
       (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining,
        location_id, department_id, designation_id, status, statutory_flags, pan, uan)
     SELECT $1, x.employee_code, x.full_name, x.date_of_birth::date, x.gender, x.date_of_joining::date,
            x.location_id::uuid, x.department_id::uuid, x.designation_id::uuid, 'ACTIVE',
            x.statutory_flags::jsonb, x.pan, x.uan
       FROM jsonb_to_recordset($2::jsonb) AS x(
         employee_code text, full_name text, date_of_birth text, gender text, date_of_joining text,
         location_id text, department_id text, designation_id text, statutory_flags jsonb, pan text, uan text)`,
    [tenantId, JSON.stringify(people)]);

  const employees = (await client.query(
    `SELECT id, employee_code FROM employees WHERE tenant_id = $1 ORDER BY employee_code`, [tenantId])).rows;
  const idByCode = new Map(employees.map((e) => [e.employee_code, e.id]));

  // ── bank accounts (one ACTIVE account each) ──────────────────────
  await client.query(
    `INSERT INTO employee_bank_accounts
       (tenant_id, employee_id, account_holder, account_number, ifsc, bank_name, is_primary, status)
     SELECT $1, e.id, e.full_name, lpad((('x' || substr(md5(e.employee_code), 1, 12))::bit(48)::bigint)::text, 12, '0'),
            'HDFC0001234', 'HDFC Bank', true, 'ACTIVE'
       FROM employees e WHERE e.tenant_id = $1`, [tenantId]);

  // ── salary versions: one closed (FY 25-26), one open (FY 26-27) ──
  const salaryRows = [];
  for (const p of people) {
    const employeeId = idByCode.get(p.employee_code);
    const ctc = p.monthly_paise * 12;
    const old = componentsFor(Math.floor(p.monthly_paise * 0.92));
    const current = componentsFor(p.monthly_paise);
    salaryRows.push({ employee_id: employeeId, ctc: String(Math.floor(ctc * 0.92)), components: old, valid_from: '2025-04-01', valid_to: '2026-03-31' });
    salaryRows.push({ employee_id: employeeId, ctc: String(ctc), components: current, valid_from: '2026-04-01', valid_to: null });
  }
  await client.query(
    `INSERT INTO employee_salary_versions
       (tenant_id, employee_id, structure_id, ctc_paisa, components, valid_from, valid_to)
     SELECT $1, x.employee_id::uuid, $2, x.ctc::bigint, x.components::jsonb, x.valid_from::date, x.valid_to::date
       FROM jsonb_to_recordset($3::jsonb) AS x(
         employee_id text, ctc text, components jsonb, valid_from text, valid_to text)`,
    [tenantId, structureId, JSON.stringify(salaryRows)]);

  // ── attendance: 22 PRESENT days, the rest WEEKLY_OFF ─────────────
  const attendance = await client.query(
    `INSERT INTO attendance_days
       (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version, computed_at)
     SELECT $1, e.id, ($2::date + (d - 1)),
            CASE WHEN d <= $4 THEN 'PRESENT' ELSE 'WEEKLY_OFF' END,
            CASE WHEN d <= $4 THEN 480 ELSE 0 END, 0, 'seed', now()
       FROM employees e CROSS JOIN generate_series(1, ($3::date - $2::date) + 1) AS d
      WHERE e.tenant_id = $1
     ON CONFLICT (tenant_id, employee_id, day_date) DO NOTHING`,
    [tenantId, PERIOD_START, PERIOD_END, PRESENT_DAYS]);

  // ── dev sign-in user + membership ────────────────────────────────
  await client.query(
    `INSERT INTO users (id, tenant_id, email, full_name, status)
     VALUES ($1, $2, 'load-user@example.com', 'Load Test User', 'ACTIVE')
     ON CONFLICT (id) DO NOTHING`, [USER_ID, tenantId]);
  await client.query(
    `INSERT INTO memberships (tenant_id, user_id, roles)
     VALUES ($1, $2, ARRAY['hr.view','hr.write','payroll.view','payroll.run','payroll.approve','payroll.export','payroll.bank'])
     ON CONFLICT (tenant_id, user_id) DO UPDATE SET roles = EXCLUDED.roles`, [tenantId, USER_ID]);

  await client.query('COMMIT');

  const state = {
    tenantId,
    userId: USER_ID,
    employeeIds: people.map((p) => idByCode.get(p.employee_code)),
    locationIds,
    entityId,
    periodStart: PERIOD_START,
    periodEnd: PERIOD_END,
    financialYear: '2026-27',
    seededAt: new Date().toISOString(),
  };
  mkdirSync(HERE, { recursive: true });
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));

  console.log(`employees:          ${employees.length}`);
  console.log(`salary versions:    ${salaryRows.length}`);
  console.log(`attendance days:    ${attendance.rowCount}`);
  console.log(`state written to:   ${STATE_PATH}`);
} catch (error) {
  await client.query('ROLLBACK').catch(() => undefined);
  throw error;
} finally {
  await client.end();
}
