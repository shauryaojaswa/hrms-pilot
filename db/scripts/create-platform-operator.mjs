#!/usr/bin/env node
/**
 * Create (or refresh) a platform operator and bind it to companies.
 *
 * A platform operator is one human who may enter many companies. The record
 * is created here, with the OWNER connection, because there is deliberately
 * no endpoint that can mint an operator: an operator is the only identity
 * that can create companies, so it must not be creatable from inside one.
 *
 * USAGE
 *   node db/scripts/create-platform-operator.mjs \
 *     --sub <cognito-sub> --email <email> --name "Display Name" \
 *     [--tenant "Company A"] [--tenant "Company B"]
 *
 * Binding is idempotent: running it twice for the same operator and company
 * leaves one user row, one membership and one access row.
 *
 * Env: DATABASE_URL (owner connection; default the local Docker Postgres).
 */
import pg from 'pg';

const ROLES = [
  'hr.view',
  'hr.write',
  'payroll.view',
  'payroll.run',
  'payroll.approve',
  'payroll.rules.publish',
  'payroll.export',
  'payroll.bank',
];

function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1 || index === process.argv.length - 1) return fallback;
  return process.argv[index + 1];
}

function args(name) {
  const values = [];
  process.argv.forEach((value, index) => {
    if (value === `--${name}` && index < process.argv.length - 1) values.push(process.argv[index + 1]);
  });
  return values;
}

const sub = arg('sub');
const email = arg('email');
const displayName = arg('name');
const tenantNames = args('tenant');

if (!sub || !email || !displayName) {
  console.error('usage: --sub <cognito-sub> --email <email> --name "Display Name" [--tenant "Company"]');
  process.exit(2);
}

const databaseUrl =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';

const client = new pg.Client({ connectionString: databaseUrl });
await client.connect();

try {
  const operator = await client.query(
    `INSERT INTO platform_operators (cognito_sub, email, display_name)
     VALUES ($1, $2, $3)
     ON CONFLICT (cognito_sub)
     DO UPDATE SET email = EXCLUDED.email, display_name = EXCLUDED.display_name, status = 'ACTIVE', updated_at = now()
     RETURNING id`,
    [sub, email, displayName],
  );
  const operatorId = operator.rows[0].id;
  console.log(`operator ${operatorId} (${email})`);

  for (const name of tenantNames) {
    const tenant = await client.query('SELECT id FROM tenants WHERE name = $1', [name]);
    if (!tenant.rows[0]) {
      console.error(`  no tenant named "${name}" - skipped`);
      continue;
    }
    const bound = await client.query(
      'SELECT app_operator_bind_tenant($1, $2, $3, $4) AS user_id',
      [operatorId, tenant.rows[0].id, ROLES, null],
    );
    console.log(`  bound to "${name}" as user ${bound.rows[0].user_id}`);
  }

  const companies = await client.query(
    'SELECT tenant_id, tenant_name, user_id, headcount FROM app_operator_tenants($1)',
    [operatorId],
  );
  console.log(`companies this operator may enter: ${companies.rows.length}`);
  for (const row of companies.rows) {
    console.log(`  ${row.tenant_name} (${row.tenant_id}) - headcount ${row.headcount}`);
  }
} finally {
  await client.end();
}
