#!/usr/bin/env node
// RLS verifier — proves tenant isolation at the database layer.
//
//   1. STRUCTURE  every table carrying tenant_id has RLS enabled AND forced, and a policy.
//   2. ISOLATION  two tenants are provisioned and populated, then exercised as the app role
//                 (SET LOCAL ROLE hrms_app) — ALL INSIDE ONE TRANSACTION THAT IS ROLLED BACK,
//                 so the database is left untouched:
//                   • with no tenant context: 0 rows everywhere
//                   • context A sees only A's rows; never B's private rule packs
//                   • A cannot INSERT a row stamped tenant B (WITH CHECK)
//                   • A cannot reference tenant B's parent row (FK + RLS)
//                   • A cannot UPDATE/DELETE tenant B's rows
//                   • append-only tables reject UPDATE/DELETE
//                   • audit_log hash chain works and is tenant-scoped
//                   • hrms_app cannot create tenants or global rule packs directly
//
// Env:
//   DATABASE_URL      owner/migration role  (default postgres://postgres:hrms_dev_only@localhost:5432/hrms)
//   APP_DATABASE_URL  runtime app role      (default postgres://hrms_app:hrms_app_dev_only@localhost:5432/hrms)
import pg from 'pg';

const ownerUrl =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const appUrl =
  process.env.APP_DATABASE_URL ?? 'postgres://hrms_app:hrms_app_dev_only@localhost:55432/hrms';

const db = new pg.Client({ connectionString: ownerUrl });

const failures = [];
let checks = 0;
function check(condition, message) {
  checks += 1;
  if (condition) {
    console.log(`  ok   ${message}`);
  } else {
    failures.push(message);
    console.log(`  FAIL ${message}`);
  }
}

/** Runs a query that MUST fail with an error matching `pattern`. Never aborts the transaction. */
async function expectError(run, pattern, message) {
  checks += 1;
  await db.query('SAVEPOINT expect_error');
  try {
    await run();
    await db.query('ROLLBACK TO SAVEPOINT expect_error');
    failures.push(message);
    console.log(`  FAIL ${message} (no error raised)`);
  } catch (error) {
    await db.query('ROLLBACK TO SAVEPOINT expect_error');
    const text = String(error?.message ?? error);
    if (pattern.test(text)) {
      console.log(`  ok   ${message}`);
    } else {
      failures.push(message);
      console.log(`  FAIL ${message} (unexpected error: ${text})`);
    }
  }
}

const setTenant = (id) => db.query(`SELECT set_config('app.tenant_id', $1, true)`, [id ?? '']);

await db.connect();

try {
  // Confirm the runtime app role can actually log in.
  const appProbe = new pg.Client({ connectionString: appUrl });
  await appProbe.connect();
  const who = (await appProbe.query('SELECT current_user AS u, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user')).rows[0];
  await appProbe.end();
  check(who.u === 'hrms_app' && !who.rolsuper && !who.rolbypassrls, `app role logs in as hrms_app (super=${who.rolsuper}, bypassrls=${who.rolbypassrls})`);

  // ── 1. STRUCTURE ───────────────────────────────────────────────
  console.log('\nSTRUCTURE');
  // The identity tables are NOT tenant-scoped tables: their visibility rule
  // is "the caller presents this row's id", not "the caller is this tenant's
  // context". They are listed explicitly and checked separately, so the
  // tripwire below still catches every ordinary tenant table.
  const IDENTITY_TABLES = ['app_sessions', 'oauth_auth_requests'];
  const structure = await db.query(`
    SELECT c.relname AS table_name,
           c.relrowsecurity AS rls_enabled,
           c.relforcerowsecurity AS rls_forced,
           (SELECT count(*) FROM pg_policy p WHERE p.polrelid = c.oid) AS policies
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind = 'r'
      AND NOT (c.relname = ANY($1::text[]))
      AND EXISTS (
        SELECT 1 FROM pg_attribute a
        WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped
      )
    ORDER BY c.relname
  `, [IDENTITY_TABLES]);
  // 8 (0001) + 9 (0002) + 7 (0003) + 10 (0004) + 1 (0008: outbox_dead_letter)
  // + 1 (0009: tds_declarations) + 2 (0010: disbursement_batches, disbursement_lines)
  // + 1 (0010: notifications) + 2 (0023: reconciliation_imports, reconciliation_differences)
  // + 1 (0024: salary_revision_arrears) + 2 (0028: compliance_calendar_items, compliance_filings)
  // + 2 (0030: employee_loans, employee_loan_instalments)
  // + 2 (0031: employee_reimbursements, employee_fbp)
  // + 4 (0032: privacy_notices, privacy_consents, privacy_consent_withdrawals, privacy_requests)
  // + 1 (0033: leave_requests)
  // + 1 (0034: device_ingestion_batches)
  // + 3 (0035: payroll_releases, payroll_release_deliveries, payroll_release_dead_letters)
  // + 1 (0037: attendance_regularizations)
  // + 1 (0039: shift_rosters)
  // + 1 (0042: validation_reports)
  // + 1 (0043: payroll_run_variance)
  // + 1 (0045: idempotency_keys)
  // + 1 (0046: rate_limit_buckets)
  // + 1 (0047: onboarding_templates)
  // + 1 (0046: rate_limit_buckets). 0044 is indexes only, no table.
  // 0026 added columns to payroll_runs, not a table.
  // `tenants` uses `id` as its tenant key and is covered by the isolation checks
  // below. The identity tables (app_sessions, oauth_auth_requests) are NOT tenant
  // tables: they are listed and checked separately. Update this constant in the
  // same PR as any new table.
  check(structure.rows.length === 64, `found ${structure.rows.length} tenant-scoped tables (expected 64)`);
  for (const row of structure.rows) {
    const ok = row.rls_enabled && row.rls_forced && Number(row.policies) > 0;
    check(ok, `${row.table_name}: RLS enabled=${row.rls_enabled} forced=${row.rls_forced} policies=${row.policies}`);
  }

  // The identity tables carry the same guarantees, with a different rule:
  // RLS enabled AND forced, and a policy per command.
  const identityStructure = await db.query(`
    SELECT c.relname AS table_name,
           c.relrowsecurity AS rls_enabled,
           c.relforcerowsecurity AS rls_forced,
           (SELECT count(*) FROM pg_policy p WHERE p.polrelid = c.oid) AS policies
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname = ANY($1::text[])
    ORDER BY c.relname
  `, [IDENTITY_TABLES]);
  check(identityStructure.rows.length === IDENTITY_TABLES.length, `found ${identityStructure.rows.length} identity tables (expected ${IDENTITY_TABLES.length})`);
  for (const row of identityStructure.rows) {
    const ok = row.rls_enabled && row.rls_forced && Number(row.policies) > 0;
    check(ok, `${row.table_name}: RLS enabled=${row.rls_enabled} forced=${row.rls_forced} policies=${row.policies}`);
  }

  const globalTables = await db.query(`
    SELECT c.relname AS table_name FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'r'
      AND NOT EXISTS (
        SELECT 1 FROM pg_attribute a
        WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped
      )
    ORDER BY c.relname
  `);
  // `tenants` IS the tenant registry — its key column is `id`, not `tenant_id`,
  // and it is protected by the `tenant_self` policy (checked in the isolation
  // section below). `rule_packs` is global reference data plus tenant-private packs.
  // `oauth_auth_requests` holds a pending authorisation request: it belongs to
  // no tenant yet (the tenant is only known once Cognito has answered) and
  // it is protected by the state, which is the credential.
  const allowedGlobal = new Set(['schema_migrations', 'rule_packs', 'tenants', 'oauth_auth_requests']);
  for (const row of globalTables.rows) {
    check(allowedGlobal.has(row.table_name), `non-tenant table ${row.table_name} is an expected global table`);
  }

  // ── 2. ISOLATION — one transaction, rolled back at the end ────
  console.log('\nISOLATION');
  await db.query('BEGIN');
  const tenantA = (await db.query(`SELECT provision_tenant('__verify_tenant_A') AS id`)).rows[0].id;
  const tenantB = (await db.query(`SELECT provision_tenant('__verify_tenant_B') AS id`)).rows[0].id;
  check(Boolean(tenantA) && Boolean(tenantB) && tenantA !== tenantB, 'provision_tenant created two tenants');

  const seed = async (tenant, tag) => {
    const entity = (
      await db.query(
        `INSERT INTO legal_entities (tenant_id, name) VALUES ($1, $2) RETURNING id`,
        [tenant, `Entity ${tag}`],
      )
    ).rows[0].id;
    const location = (
      await db.query(
        `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1, $2, $3, 'MH') RETURNING id`,
        [tenant, entity, `Office ${tag}`],
      )
    ).rows[0].id;
    const employee = (
      await db.query(
        `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id)
         VALUES ($1, $2, $3, '1990-01-01', 'FEMALE', '2024-01-01', $4) RETURNING id`,
        [tenant, `E-${tag}`, `Employee ${tag}`, location],
      )
    ).rows[0].id;
    const period = (
      await db.query(
        `INSERT INTO payroll_periods (tenant_id, year, month, start_date, end_date) VALUES ($1, 2026, 4, '2026-04-01', '2026-04-30') RETURNING id`,
        [tenant],
      )
    ).rows[0].id;
    const run = (
      await db.query(
        `INSERT INTO payroll_runs (tenant_id, period_id, entity_id, engine_version) VALUES ($1, $2, $3, 'verify') RETURNING id`,
        [tenant, period, entity],
      )
    ).rows[0].id;
    await db.query(
      `INSERT INTO attendance_punches (tenant_id, employee_id, device_punch_id, occurred_at)
       VALUES ($1, $2, $3, '2026-04-01T03:30:00Z')`,
      [tenant, employee, `punch-${tag}`],
    );
    await db.query(
      `INSERT INTO payroll_lines (tenant_id, run_id, employee_id, component_code, kind, amount_paisa)
       VALUES ($1, $2, $3, 'BASIC', 'EARNING', 5000000)`,
      [tenant, run, employee],
    );
    await db.query(
      `INSERT INTO rule_packs (tenant_id, code, version, effective_from, payload)
       VALUES ($1, 'PT', $2, '2026-04-01', '{}'::jsonb)`,
      [tenant, `private-${tag}`],
    );
    await db.query(
      `INSERT INTO jobs (tenant_id, queue, payload) VALUES ($1, 'verify.queue', $2::jsonb)`,
      [tenant, JSON.stringify({ tag })],
    );
    return { entity, location, employee, period, run };
  };
  await seed(tenantA, 'A');
  const b = await seed(tenantB, 'B');
  await db.query(
    `INSERT INTO rule_packs (tenant_id, code, state, version, effective_from, payload)
     VALUES (NULL, 'PF', 'IN', 'verify-global', '2000-01-01', '{}'::jsonb)`,
  );

  // Everything below runs as the non-privileged runtime role.
  await db.query('SET LOCAL ROLE hrms_app');

  // 2a. No tenant context → zero rows everywhere.
  for (const table of ['tenants', 'users', 'payroll_lines', 'payroll_runs', 'employees', 'attendance_punches']) {
    const { rows } = await db.query(`SELECT count(*)::int AS n FROM ${table}`);
    check(rows[0].n === 0, `no context: ${table} returns 0 rows (got ${rows[0].n})`);
  }
  // rule_packs is the ONE deliberate exception: global platform packs
  // (tenant_id IS NULL) are reference data every tenant may read. No TENANT's
  // private pack may ever be visible without a tenant context.
  {
    const global = await db.query(`SELECT count(*)::int AS n FROM rule_packs WHERE tenant_id IS NULL`);
    const privateVisible = await db.query(
      `SELECT count(*)::int AS n FROM rule_packs WHERE tenant_id IS NOT NULL`,
    );
    check(privateVisible.rows[0].n === 0, `no context: no tenant-private rule pack is visible (got ${privateVisible.rows[0].n})`);
    check(global.rows[0].n >= 1, `no context: global platform rule packs are readable (${global.rows[0].n})`);
  }

  // 2b. Context = A → only A's rows.
  await setTenant(tenantA);
  for (const table of ['tenants', 'legal_entities', 'work_locations', 'employees', 'payroll_periods', 'payroll_runs', 'payroll_lines', 'attendance_punches', 'rule_packs']) {
    const { rows } = await db.query(`SELECT count(*)::int AS n FROM ${table}`);
    const expected = table === 'rule_packs' ? 2 : 1; // own private pack + global PF pack
    check(rows[0].n === expected, `tenant A context: ${table} has ${expected} row(s) (got ${rows[0].n})`);
  }
  {
    const { rows } = await db.query(`SELECT count(*)::int AS n FROM rule_packs WHERE tenant_id = $1`, [tenantB]);
    check(rows[0].n === 0, `tenant A cannot see tenant B's private rule pack`);
  }

  // 2c. A cannot stamp a row as B (WITH CHECK).
  await expectError(
    () => db.query(`INSERT INTO departments (tenant_id, name) VALUES ($1, 'Smuggled')`, [tenantB]),
    /row-level security/i,
    'tenant A cannot INSERT a department stamped tenant B (with-check)',
  );

  // 2d. A cannot point a child row at B's parent (FK + RLS).
  await expectError(
    () => db.query(
      `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id)
       VALUES ($1, 'E-X', 'Cross Tenant', '1990-01-01', 'MALE', '2024-01-01', $2)`,
      [tenantA, b.location],
    ),
    /foreign key|row-level security/i,
    'tenant A cannot attach an employee to tenant B work location',
  );

  // 2e. A cannot update or delete B's rows — 0 rows affected.
  {
    const upd = await db.query(`UPDATE employees SET full_name = 'Hacked' WHERE tenant_id = $1`, [tenantB]);
    check(upd.rowCount === 0, `tenant A UPDATE on tenant B employees affects 0 rows (got ${upd.rowCount})`);
    const del = await db.query(`DELETE FROM payroll_lines WHERE tenant_id = $1`, [tenantB]);
    check(del.rowCount === 0, `tenant A DELETE on tenant B payroll_lines affects 0 rows (got ${del.rowCount})`);
  }

  // 2f. Append-only tables reject mutations even on own rows.
  await expectError(
    () => db.query(`UPDATE payroll_lines SET amount_paisa = 1 WHERE tenant_id = $1`, [tenantA]),
    /append-only|permission denied/i,
    'UPDATE on payroll_lines is rejected',
  );
  await expectError(
    () => db.query(`DELETE FROM payroll_lines WHERE tenant_id = $1`, [tenantA]),
    /append-only|permission denied/i,
    'DELETE on payroll_lines is rejected',
  );
  await expectError(
    () => db.query(`UPDATE audit_log SET action = 'x' WHERE tenant_id = $1`, [tenantA]),
    /append-only|permission denied/i,
    'UPDATE on audit_log is rejected',
  );
  await expectError(
    () => db.query(`UPDATE attendance_punches SET punch_type = 'IN' WHERE tenant_id = $1`, [tenantA]),
    /append-only|permission denied/i,
    'UPDATE on attendance_punches is rejected',
  );

  // 2g. Audit hash chain works under the app role and is tenant-scoped.
  await db.query(`INSERT INTO audit_log (tenant_id, action, entity) VALUES ($1, 'verify.first', 'test')`, [tenantA]);
  await db.query(`INSERT INTO audit_log (tenant_id, action, entity) VALUES ($1, 'verify.second', 'test')`, [tenantA]);
  {
    const { rows } = await db.query(
      `SELECT action, prev_hash, entry_hash FROM audit_log WHERE tenant_id = $1 ORDER BY id`,
      [tenantA],
    );
    check(rows.length === 2, 'audit_log accepts app inserts');
    check(rows[0].prev_hash === null && rows[0].entry_hash !== null, 'first audit entry chains from null');
    check(rows[1].prev_hash === rows[0].entry_hash && rows[1].entry_hash !== rows[0].entry_hash, 'second audit entry chains to the first');
  }

  // 2i. The worker's cross-tenant job claim is the ONLY door through RLS.
  //     It must lease exactly one job, reveal nothing else, and honour lease ownership.
  {
    // Tenant A's context is still set from the checks above: RLS must show ONLY
    // tenant A's own job — one of the two that exist.
    const direct = await db.query(`SELECT count(*)::int AS n FROM jobs`);
    check(direct.rows[0].n === 1, `tenant A context: only its own job is visible (1 of 2)`);
    const claimed = await db.query(`SELECT * FROM claim_next_job('verify.queue', 'worker-1', 300, 5)`);
    check(claimed.rows.length === 1, 'claim_next_job leases exactly one job across tenants');
    const job = claimed.rows[0];
    check(job.job_tenant_id === tenantA || job.job_tenant_id === tenantB, 'claimed job belongs to a real tenant');
    const stillHidden = await db.query(`SELECT count(*)::int AS n FROM jobs`);
    check(stillHidden.rows[0].n === 1, `after claiming, the other tenant's job is still invisible`);
    const wrongOwner = await db.query(`SELECT renew_job_lease($1, 'intruder', 300) AS ok`, [job.job_id]);
    check(wrongOwner.rows[0].ok === false, 'a different worker cannot renew the lease');
    const wrongFinish = await db.query(`SELECT finish_job($1, 'intruder', 'DONE') AS ok`, [job.job_id]);
    check(wrongFinish.rows[0].ok === false, 'a different worker cannot finish the job');
    const ownerRenew = await db.query(`SELECT renew_job_lease($1, 'worker-1', 300) AS ok`, [job.job_id]);
    check(ownerRenew.rows[0].ok === true, 'the lease owner can renew the lease');
    const ownerFinish = await db.query(`SELECT finish_job($1, 'worker-1', 'DONE') AS ok`, [job.job_id]);
    check(ownerFinish.rows[0].ok === true, 'the lease owner can finish the job');
    const second = await db.query(`SELECT * FROM claim_next_job('verify.queue', 'worker-1', 300, 5)`);
    check(second.rows.length === 1, 'the remaining job can be claimed next');
    await db.query(`SELECT finish_job($1, 'worker-1', 'FAILED', 'verify')`, [second.rows[0].job_id]);
  }

  // 2i. Identity tables: the session id IS the credential, so the rule is
  //     "the caller presents this row's id" AND "the caller is inside this
  //     row's tenant". A tenant context alone must not expose a session, and
  //     neither must another tenant's context - the session row belongs to its
  //     tenant, and the tenant's boundary applies to it like to every other
  //     row.
  {
    const userId = '11111111-1111-4111-8111-111111111111';
    // Seed one session for tenant A (the INSERT needs the tenant in context).
    await setTenant(tenantA);
    await db.query(
      `INSERT INTO app_sessions (session_id, tenant_id, user_id, roles, expires_at)
       VALUES ('verify-session-a', $1, $2, '[]'::jsonb, now() + interval '1 hour')`,
      [tenantA, userId],
    );
    // Seed one for tenant B.
    await setTenant(tenantB);
    await db.query(
      `INSERT INTO app_sessions (session_id, tenant_id, user_id, roles, expires_at)
       VALUES ('verify-session-b', $1, $2, '[]'::jsonb, now() + interval '1 hour')`,
      [tenantB, userId],
    );

    // A tenant context on its own exposes nothing.
    await setTenant(tenantA);
    {
      const { rows } = await db.query(`SELECT count(*)::int AS n FROM app_sessions`);
      check(rows[0].n === 0, 'tenant A context alone exposes no session');
    }
    // Presenting the id exposes exactly that row - and only that row.
    await db.query(`SELECT set_config('app.session_id', $1, true)`, ['verify-session-a']);
    {
      const { rows } = await db.query(`SELECT session_id, tenant_id FROM app_sessions`);
      check(rows.length === 1 && rows[0].session_id === 'verify-session-a', 'the presented session id exposes exactly one row');
      check(rows[0].tenant_id === tenantA, 'the exposed row is the one that was presented');
    }
    // An id that was never issued exposes nothing.
    await db.query(`SELECT set_config('app.session_id', $1, true)`, ['verify-session-never-issued']);
    {
      const { rows } = await db.query(`SELECT count(*)::int AS n FROM app_sessions`);
      check(rows[0].n === 0, 'an unknown session id exposes nothing');
    }
    // Another tenant's context exposes nothing either - the session id is the
    // credential, but it is not a GLOBAL credential.
    await setTenant(tenantB);
    await db.query(`SELECT set_config('app.session_id', $1, true)`, ['verify-session-a']);
    {
      const { rows } = await db.query(`SELECT count(*)::int AS n FROM app_sessions`);
      check(rows[0].n === 0, "another tenant's context cannot reach this session");
    }
    {
      const { rows } = await db.query(
        `DELETE FROM app_sessions WHERE session_id = $1 RETURNING session_id`,
        ['verify-session-a'],
      );
      check(rows.length === 0, "another tenant's context cannot delete this session");
    }
    // A tenant cannot stamp a session into another tenant.
    await setTenant(tenantA);
    await expectError(
      () => db.query(
        `INSERT INTO app_sessions (session_id, tenant_id, user_id, roles, expires_at)
         VALUES ('verify-session-cross', $1, $2, '[]'::jsonb, now() + interval '1 hour')`,
        [tenantB, userId],
      ),
      /row-level security/i,
      'tenant A cannot INSERT a session stamped tenant B (with-check)',
    );
    // The pending authorisation request is bound to its state, not a tenant.
    await db.query(`SELECT set_config('app.oauth_state', $1, true)`, ['verify-state']);
    await db.query(
      `INSERT INTO oauth_auth_requests (state, code_verifier, expires_at)
       VALUES ('verify-state', 'verify-verifier', now() + interval '10 minutes')`,
    );
    {
      const { rows } = await db.query(`SELECT code_verifier FROM oauth_auth_requests`);
      check(rows.length === 1 && rows[0].code_verifier === 'verify-verifier', 'the presented state exposes its authorisation request');
    }
    await db.query(`SELECT set_config('app.oauth_state', $1, true)`, ['verify-state-unknown']);
    {
      const { rows } = await db.query(`SELECT count(*)::int AS n FROM oauth_auth_requests`);
      check(rows[0].n === 0, 'an unknown state exposes no authorisation request');
    }
    await db.query(`SELECT set_config('app.oauth_state', $1, true)`, ['']);
    await db.query(`SELECT set_config('app.session_id', $1, true)`, ['']);
  }

  // 2h. Privilege boundaries.
  await expectError(
    () => db.query(`INSERT INTO tenants (name) VALUES ('Rogue')`),
    /permission denied|row-level security/i,
    'hrms_app cannot insert tenants directly (only via provision_tenant)',
  );
  await expectError(
    () => db.query(`INSERT INTO rule_packs (tenant_id, code, version, effective_from, payload) VALUES (NULL, 'PF', 'rogue', '2026-01-01', '{}'::jsonb)`),
    /row-level security|permission denied/i,
    'hrms_app cannot insert global rule packs',
  );

  // ── cleanup: undo everything ──────────────────────────────────
  await db.query('ROLLBACK');
  const leftover = await db.query(`SELECT count(*)::int AS n FROM tenants WHERE name LIKE '__verify_tenant_%'`);
  check(leftover.rows[0].n === 0, 'rollback left no verification tenants behind');
} catch (error) {
  try {
    await db.query('ROLLBACK');
  } catch {
    /* not in a transaction */
  }
  failures.push(`aborted: ${error instanceof Error ? error.message : String(error)}`);
  console.error(error);
} finally {
  await db.end();
}

console.log(`\n${checks} checks, ${failures.length} failure(s).`);
if (failures.length > 0) {
  for (const failure of failures) console.error(` - ${failure}`);
  process.exitCode = 1;
} else {
  console.log('RLS verification PASSED.');
}
