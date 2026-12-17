#!/usr/bin/env node
// Seed a demo tenant for local exploration and UI testing.
//
//   node db/scripts/seed-demo.mjs            create (idempotent — re-running reuses it)
//   node db/scripts/seed-demo.mjs --reset    purge and recreate
//
// Prints the tenant id and a user id to paste into the web app's dev sign-in.
import pg from 'pg';

const OWNER =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const RESET = process.argv.includes('--reset');
const USER_ID = '11111111-1111-4111-8111-111111111111';

const client = new pg.Client({ connectionString: OWNER });
await client.connect();

try {
  const existing = await client.query(`SELECT id FROM tenants WHERE name = 'Demo Company Pvt Ltd'`);
  if (existing.rows.length > 0 && !RESET) {
    console.log('demo tenant already exists — re-running with --reset to recreate it');
    console.log(`tenant_id: ${existing.rows[0].id}`);
    console.log(`user_id:   ${USER_ID}`);
    process.exit(0);
  }
  if (existing.rows.length > 0) {
    await client.query('SELECT purge_tenant($1, true)', [existing.rows[0].id]);
  }

  const tenant = (await client.query(`SELECT provision_tenant('Demo Company Pvt Ltd') AS id`)).rows[0].id;
  const entity = (
    await client.query(
      `INSERT INTO legal_entities (tenant_id, name, pan, pf_code)
       VALUES ($1, 'Demo Company Pvt Ltd', 'AAACD1234E', 'MH/BOM/54321') RETURNING id`,
      [tenant],
    )
  ).rows[0].id;
  const location = (
    await client.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code)
       VALUES ($1, $2, 'Mumbai HQ', 'MH') RETURNING id`,
      [tenant, entity],
    )
  ).rows[0].id;
  const department = (
    await client.query(
      `INSERT INTO departments (tenant_id, name) VALUES ($1, 'Engineering') RETURNING id`,
      [tenant],
    )
  ).rows[0].id;
  const designation = (
    await client.query(
      `INSERT INTO designations (tenant_id, name) VALUES ($1, 'Senior Engineer') RETURNING id`,
      [tenant],
    )
  ).rows[0].id;
  const structure = (
    await client.query(
      `INSERT INTO salary_structures (tenant_id, name, status)
       VALUES ($1, 'Standard', 'PUBLISHED') RETURNING id`,
      [tenant],
    )
  ).rows[0].id;

  const people = [
    ['DEMO-001', 'Aarav Sharma', 'MALE', '1988-04-12', '1500000'],
    ['DEMO-002', 'Diya Nair', 'FEMALE', '1991-09-03', '1800000'],
    ['DEMO-003', 'Kabir Verma', 'MALE', '1985-12-20', '2400000'],
    ['DEMO-004', 'Meera Iyer', 'FEMALE', '1993-06-30', '1200000'],
    ['DEMO-005', 'Rohan Gupta', 'MALE', '1990-02-18', '2000000'],
  ];

  const components = (ctc) => {
    const monthly = BigInt(ctc) / 12n;
    const basic = monthly / 2n;
    return {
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
        {
          code: 'SPECIAL_ALLOWANCE',
          name: 'Special Allowance',
          kind: 'EARNING',
          source: 'FIXED',
          rounding: 'PAISE_HALF_UP',
          prorate: true,
          balancing: false,
          character: 'SPECIAL_ALLOWANCE',
          exemptUnder: 'NONE',
        },
      ],
      monthly: { BASIC: basic.toString(), SPECIAL_ALLOWANCE: (monthly - basic).toString() },
    };
  };

  for (const [code, name, gender, dob, ctc] of people) {
    const employee = (
      await client.query(
        `INSERT INTO employees
           (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining,
            location_id, department_id, designation_id, status, statutory_flags)
         VALUES ($1,$2,$3,$4::date,$5,'2023-04-03',$6,$7,$8,'ACTIVE',
                 '{"pf":true,"pfEps":true,"esi":false,"gratuityEligible":true,"bonusDaysWorkedInYear":240}'::jsonb)
         RETURNING id`,
        [tenant, code, name, dob, gender, location, department, designation],
      )
    ).rows[0].id;

    await client.query(
      `INSERT INTO employee_salary_versions
         (tenant_id, employee_id, structure_id, ctc_paisa, components, valid_from)
       VALUES ($1,$2,$3,$4,$5::jsonb,'2026-04-01')`,
      [tenant, employee, structure, ctc, JSON.stringify(components(ctc))],
    );

    // A month of attendance: 22 present days, 8 weekly offs.
    for (let day = 1; day <= 30; day++) {
      const present = day <= 22;
      await client.query(
        `INSERT INTO attendance_days
           (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version)
         VALUES ($1,$2,$3::date,$4,$5,0,'seed')
         ON CONFLICT (tenant_id, employee_id, day_date) DO NOTHING`,
        [tenant, employee, `2026-11-${String(day).padStart(2, '0')}`, present ? 'PRESENT' : 'WEEKLY_OFF', present ? 480 : 0],
      );
    }
  }

  console.log('demo tenant created with 5 employees and November 2026 attendance.');
  console.log(`tenant_id: ${tenant}`);
  console.log(`user_id:   ${USER_ID}`);
  console.log('roles:     hr.view,hr.write,payroll.view,payroll.run,payroll.approve,payroll.export,payroll.bank');
} finally {
  await client.end();
}
