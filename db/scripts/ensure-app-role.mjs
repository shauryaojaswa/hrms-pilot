#!/usr/bin/env node
// Gives the runtime app role a LOGIN, for environments where the database was
// provisioned without one.
//
// The migrations create `hrms_app` as NOLOGIN (production provisions it with
// real credentials through Secrets Manager and Terraform). A CI database, or a
// fresh container volume, has no login for it - so the integration tests and
// the RLS verifier, which both run AS the app role, cannot connect.
//
// Usage: node db/scripts/ensure-app-role.mjs
// Env: DATABASE_URL     owner role      (default: local Docker Postgres 17)
//       APP_DATABASE_URL runtime role   (default: local Docker Postgres 17)
import pg from 'pg';

const ownerUrl =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const appUrl =
  process.env.APP_DATABASE_URL ?? 'postgres://hrms_app:hrms_app_dev_only@localhost:55432/hrms';

const target = new URL(appUrl);
const role = decodeURIComponent(target.username);
const password = decodeURIComponent(target.password);

const client = new pg.Client({ connectionString: ownerUrl });
await client.connect();
try {
  // The role name and the password travel as settings, never as SQL text, so
  // a password with a quote in it cannot break the statement.
  await client.query(`SELECT set_config('hrms.role_name', $1, false)`, [role]);
  await client.query(`SELECT set_config('hrms.role_password', $1, false)`, [password]);
  const { rows } = await client.query(`
    DO $do$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_setting('hrms.role_name')) THEN
        EXECUTE format(
          'CREATE ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE',
          current_setting('hrms.role_name'), current_setting('hrms.role_password'));
      ELSE
        EXECUTE format(
          'ALTER ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE',
          current_setting('hrms.role_name'), current_setting('hrms.role_password'));
      END IF;
    END
    $do$
  `);
  void rows;
  const check = await client.query('SELECT rolcanlogin, rolbypassrls, rolsuper FROM pg_roles WHERE rolname = $1', [role]);
  const r = check.rows[0];
  console.log(
    `app role "${role}": login=${r?.rolcanlogin} super=${r?.rolsuper} bypassrls=${r?.rolbypassrls}`,
  );
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await client.end();
}
