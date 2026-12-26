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
  // The platform registry (0074). `operator_tenant_access` DOES carry a
  // tenant_id column - it names a company the operator may enter - but it is
  // not a tenant table: a tenant must never be able to read which operators
  // hold access to it. It is excluded here and checked on its own below
  // (RLS enabled AND forced with NO policy, and no privilege for the app role).
  const PLATFORM_TABLES = ['platform_operators', 'operator_tenant_access'];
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
      AND NOT (c.relname = ANY($2::text[]))
      AND EXISTS (
        SELECT 1 FROM pg_attribute a
        WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped
      )
    ORDER BY c.relname
  `, [IDENTITY_TABLES, PLATFORM_TABLES]);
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
  // 0055 (the self principal) added NO table: it added a setting, a reader
  // and four narrowed policies.
  // + 4 (0057-0059: document_requirements, employee_documents,
  //      employee_document_events, document_verification_evidence)
  // + 1 (0060: onboarding_overrides)
  // + 2 (0062: employee_letters, letter_acceptances)
  // + 1 (0064: employee_invites)
  // + 1 (0077: employee_field_definitions)
  // + 2 (0080: employee_import_batches, employee_import_rows)
  // + 1 (0084: document_types)
  // + 1 (0086: salary_components)
  // + 1 (0087: payroll_cycles)
  // + 1 (0089: employee_import_mappings)
  // + 2 (0090: leave_opening_imports, leave_opening_import_rows)
  // `tenants` uses `id` as its tenant key and is covered by the isolation checks
  // below. The identity tables (app_sessions, oauth_auth_requests) are NOT tenant
  // tables: they are listed and checked separately. Update this constant in the
  // same PR as any new table.
  // 81 (base) + 4 (0093/0094 ledgers) + 2 (0102: employee_perquisite_inputs, ecr_filing_records) = 87.
  check(structure.rows.length === 87, `found ${structure.rows.length} tenant-scoped tables (expected 87 after 0093/0094 + 0102 tables)`);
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
  // `platform_operators` and `operator_tenant_access` (0074) are the platform's
  // own registry: they span tenants by definition, so they carry no tenant_id.
  // They are reachable ONLY through the SECURITY DEFINER doors checked below,
  // they have RLS enabled AND forced with no policy, and the app role holds no
  // privilege on them at all.
  const allowedGlobal = new Set([
    'schema_migrations',
    'rule_packs',
    'tenants',
    'oauth_auth_requests',
    'platform_operators',
    'operator_tenant_access',
  ]);
  for (const row of globalTables.rows) {
    check(allowedGlobal.has(row.table_name), `non-tenant table ${row.table_name} is an expected global table`);
  }

  // The platform registry (0074): deny-by-default, door-only.
  {
    const { rows } = await db.query(
      `SELECT c.relname AS table_name,
              c.relrowsecurity AS rls_enabled,
              c.relforcerowsecurity AS rls_forced,
              (SELECT count(*) FROM pg_policy p WHERE p.polrelid = c.oid) AS policies
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relname IN ('platform_operators', 'operator_tenant_access')
        ORDER BY c.relname`,
    );
    check(rows.length === 2, `found ${rows.length} platform registry tables (expected 2)`);
    for (const row of rows) {
      check(
        row.rls_enabled && row.rls_forced && Number(row.policies) === 0,
        `${row.table_name}: RLS enabled=${row.rls_enabled} forced=${row.rls_forced} policies=${row.policies} (no policy is the point)`,
      );
      for (const privilege of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
        const granted = await db.query(
          `SELECT has_table_privilege('hrms_app', $1, $2) AS ok`,
          [row.table_name, privilege],
        );
        check(granted.rows[0].ok === false, `hrms_app has no ${privilege} on ${row.table_name}`);
      }
    }

    // The operator binding on a tenant user row is written by the door only.
    // A column-level REVOKE cannot express that (the app role holds the
    // table-level privilege, which implies the column), so 0076 enforces it
    // with a trigger: the check is that the guard exists on `users`.
    {
      const guard = await db.query(
        `SELECT t.tgname
           FROM pg_trigger t
           JOIN pg_class c ON c.oid = t.tgrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relname = 'users' AND t.tgname = 'users_operator_id_guard'`,
      );
      check(guard.rows.length === 1, 'users.operator_id is guarded by users_operator_id_guard (0076)');
    }

    for (const [name, args] of [
      ['app_operator_by_sub', 'text'],
      ['app_operator_of_user', 'uuid,uuid'],
      ['app_operator_tenants', 'uuid'],
      ['app_operator_tenant_user', 'uuid,uuid'],
      ['app_operator_bind_tenant', 'uuid,uuid,text[],uuid'],
      ['app_operator_last_tenant', 'uuid'],
      ['app_operator_set_last_tenant', 'uuid,uuid'],
    ]) {
      const signature = `${name}(${args})`;
      const fn = (
        await db.query(
          `SELECT p.prosecdef, COALESCE(p.proacl::text, '') AS acl
             FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = 'public' AND p.oid = to_regprocedure($1)`,
          [signature],
        )
      ).rows[0];
      check(Boolean(fn), `${signature} exists`);
      check(fn?.prosecdef === true, `${signature} is SECURITY DEFINER`);
      check(
        !/(^|,)=X\//.test(String(fn?.acl ?? '')),
        `${signature} is not executable by PUBLIC (acl: ${fn?.acl})`,
      );
      const permitted = await db.query(
        `SELECT has_function_privilege('hrms_app', $1, 'EXECUTE') AS ok`,
        [signature],
      );
      check(permitted.rows[0].ok === true, `hrms_app may execute ${signature}`);
    }
  }

  // The self principal's own objects (0055).
  //
  // The reader is a plain STABLE function, like app_current_tenant(). The
  // tenant lookup is a narrow SECURITY DEFINER function - the one door
  // through row-level security that answers a question about a row in another
  // tenant - so it must NOT be executable by PUBLIC: it returns a tenant id,
  // and the answer is only useful to somebody who is already inside a
  // tenant. A PUBLIC grant appears in the ACL as `=X/owner` (an empty
  // grantee).
  {
    const { rows } = await db.query(
      `SELECT p.proname, p.prosecdef, p.provolatile, COALESCE(p.proacl::text, '') AS acl
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
          AND p.proname IN ('app_current_employee', 'app_employee_tenant')`,
    );
    const byName = new Map(rows.map((r) => [r.proname, r]));
    const reader = byName.get('app_current_employee');
    check(Boolean(reader), 'app_current_employee() exists');
    check(reader?.provolatile === 's', `app_current_employee() is STABLE (got ${reader?.provolatile})`);
    const lookup = byName.get('app_employee_tenant');
    check(Boolean(lookup), 'app_employee_tenant(uuid) exists');
    check(
      lookup?.prosecdef === true,
      'app_employee_tenant(uuid) is SECURITY DEFINER - it has to see across tenants to answer',
    );
    check(
      !/(^|,)=X\//.test(String(lookup?.acl ?? '')),
      `app_employee_tenant(uuid) is not executable by PUBLIC (acl: ${lookup?.acl})`,
    );
    const granted = await db.query(
      `SELECT has_function_privilege('hrms_app', 'app_employee_tenant(uuid)', 'EXECUTE') AS ok`,
    );
    check(granted.rows[0].ok === true, 'hrms_app may execute app_employee_tenant(uuid)');
  }

  // The invite's own objects (0064).
  //
  //   app_current_invite()    the reader for a presented invite code.
  //   app_invite_tenant(hash) the credential exchange: WHICH TENANT owns this
  //                           code. It has to see across the boundary it is
  //                           answering - the caller does not know the tenant
  //                           yet - so it is SECURITY DEFINER, and it must NOT
  //                           be executable by PUBLIC: it answers with a
  //                           tenant id, and a tenant id is only useful to
  //                           somebody already inside a tenant.
  //   app_user_employees(id)  the other half of the redemption rule: which
  //                           employee is this account already bound to. Same
  //                           shape, same reason.
  {
    const { rows } = await db.query(
      `SELECT p.proname, p.prosecdef, p.provolatile, COALESCE(p.proacl::text, '') AS acl
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
          AND p.proname IN ('app_current_invite', 'app_invite_tenant', 'app_user_employees')`,
    );
    const byName = new Map(rows.map((r) => [r.proname, r]));
    const reader = byName.get('app_current_invite');
    check(Boolean(reader), 'app_current_invite() exists');
    check(reader?.provolatile === 's', `app_current_invite() is STABLE (got ${reader?.provolatile})`);

    for (const [name, args] of [
      ['app_invite_tenant', 'text'],
      ['app_user_employees', 'uuid'],
    ]) {
      const fn = byName.get(name);
      check(Boolean(fn), `${name}(${args}) exists`);
      check(
        fn?.prosecdef === true,
        `${name}(${args}) is SECURITY DEFINER - it has to see across tenants to answer`,
      );
      check(
        !/(^|,)=X\//.test(String(fn?.acl ?? '')),
        `${name}(${args}) is not executable by PUBLIC (acl: ${fn?.acl})`,
      );
      const permitted = await db.query(
        `SELECT has_function_privilege('hrms_app', '${name}(${args})', 'EXECUTE') AS ok`,
      );
      check(permitted.rows[0].ok === true, `hrms_app may execute ${name}(${args})`);
    }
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
    // One document per employee, so the vault has rows to isolate.
    const document = (
      await db.query(
        `INSERT INTO employee_documents (tenant_id, employee_id, document_type, status, s3_key, sha256)
         VALUES ($1, $2, 'AADHAAR', 'UPLOADED', $3, 'verify-sha') RETURNING id`,
        [tenant, employee, `documents/${tenant}/${employee}/verify/aadhaar.pdf`],
      )
    ).rows[0].id;
    await db.query(
      `INSERT INTO employee_document_events (tenant_id, document_id, employee_id, event, detail)
       VALUES ($1, $2, $3, 'UPLOADED', '{}'::jsonb)`,
      [tenant, document, employee],
    );
    // One audited override per tenant, so the override table has rows to
    // isolate. The audit row is written first: the override points at it.
    const audit = (
      await db.query(
        `INSERT INTO audit_log (tenant_id, action, entity, entity_id)
         VALUES ($1, 'onboarding.override.granted', 'employee', $2) RETURNING id`,
        [tenant, employee],
      )
    ).rows[0].id;
    await db.query(
      `INSERT INTO onboarding_overrides (tenant_id, employee_id, gate, decision, reason, actor_id, audit_id)
       VALUES ($1, $2, 'DOCUMENTS_INCOMPLETE', 'ALLOW_PAYROLL', 'verify: the document is with the notary', $3, $4)`,
      [tenant, employee, '00000000-0000-4000-8000-000000000001', audit],
    );
    // One offer letter per tenant.
    const letter = (
      await db.query(
        `INSERT INTO employee_letters
           (tenant_id, employee_id, kind, letter_number, content, content_sha256, render_sha256,
            signature_method, signature_digest, signature_signer_id, signature_signer_role,
            signature_signed_at, generated_by)
         VALUES ($1, $2, 'OFFER', $3, '{}'::jsonb, 'content-sha', 'render-sha',
                 'TAMPER_EVIDENT_HASH_V1', 'signature-sha',
                 '00000000-0000-4000-8000-000000000001', 'hr.write', now(), '00000000-0000-4000-8000-000000000001')
         RETURNING id`,
        [tenant, employee, `OFF-VERIFY-${tag}`],
      )
    ).rows[0].id;
    await db.query(
      `INSERT INTO letter_acceptances (tenant_id, letter_id, employee_id, actor_user_id, signer_name, letter_sha256)
       VALUES ($1, $2, $3, '00000000-0000-4000-8000-000000000001', 'Verify Employee', 'render-sha')`,
      [tenant, letter, employee],
    );
    // One outstanding invite per tenant: the credential that lets an
    // employee make their own account, bound to this tenant's employee.
    await db.query(
      `INSERT INTO employee_invites
         (tenant_id, employee_id, code_hash, status, issued_by, expires_at)
       VALUES ($1, $2, $3, 'PENDING', '00000000-0000-4000-8000-000000000001', now() + interval '7 days')`,
      [tenant, employee, `verify-invite-hash-${tag}`],
    );
    return { entity, location, employee, period, run, document, audit, letter };
  };
  const a = await seed(tenantA, 'A');
  const b = await seed(tenantB, 'B');
  await db.query(
    `INSERT INTO rule_packs (tenant_id, code, state, version, effective_from, payload)
     VALUES (NULL, 'PF', 'IN', 'verify-global', '2000-01-01', '{}'::jsonb)`,
  );

  // Everything below runs as the non-privileged runtime role.
  await db.query('SET LOCAL ROLE hrms_app');

  // 2a. No tenant context → zero rows everywhere.
  for (const table of ['tenants', 'users', 'payroll_lines', 'payroll_runs', 'employees', 'attendance_punches', 'employee_documents', 'employee_document_events', 'document_requirements', 'document_verification_evidence', 'onboarding_overrides', 'employee_letters', 'letter_acceptances', 'employee_invites']) {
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
  const expectedRows = {
    // own private pack + global PF pack
    rule_packs: 2,
    // the requirement catalogue is tenant data and nothing has created one
    document_requirements: 0,
    // no provider has ever verified anything, so there is no evidence
    document_verification_evidence: 0,
  };
  for (const table of ['tenants', 'legal_entities', 'work_locations', 'employees', 'payroll_periods', 'payroll_runs', 'payroll_lines', 'attendance_punches', 'rule_packs', 'employee_documents', 'employee_document_events', 'document_requirements', 'document_verification_evidence', 'onboarding_overrides', 'employee_letters', 'letter_acceptances', 'employee_invites']) {
    const { rows } = await db.query(`SELECT count(*)::int AS n FROM ${table}`);
    const expected = expectedRows[table] ?? 1;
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
    check(rows.length >= 2, 'audit_log accepts app inserts');
    // Every entry chains to the one before it, and the first chains from
    // null. The whole chain is checked, not just the two rows this section
    // wrote: a break anywhere is a break.
    let previous = null;
    for (const entry of rows) {
      check(entry.prev_hash === previous, `audit entry '${entry.action}' chains to the one before it`);
      previous = entry.entry_hash;
    }
    check(rows[rows.length - 1].entry_hash !== rows[0].entry_hash, 'the chain has more than one distinct entry');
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

  // 2j. THE SELF PRINCIPAL: employee A vs employee B, one level down from
  //     the tenant proof above.
  //
  //     The tenant proof shows that tenant A cannot see tenant B. It says
  //     NOTHING about employee A vs employee B inside ONE tenant - and that
  //     is the boundary the self-service surface depends on: an employee
  //     acting on their own record must reach their own row and no other.
  //
  //     The narrowing is carried by a transaction-local setting,
  //     `app.employee_id`. When it is SET, the policies see one employee; when
  //     it is NOT set, they reduce to the ordinary tenant policy and an
  //     administrator sees the tenant exactly as before.
  console.log('\nSELF PRINCIPAL');
  {
    // A second employee in tenant A, with a row of their own in one of the
    // narrowed tables. The seed above already made employee A's row.
    const colleague = (
      await db.query(
        `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id)
         VALUES ($1, 'E-A2', 'Employee A2', '1990-01-01', 'MALE', '2024-01-01', $2) RETURNING id`,
        [tenantA, a.location],
      )
    ).rows[0].id;
    await db.query(
      `INSERT INTO payroll_statements (tenant_id, run_id, employee_id, gross_paisa, deductions_paisa, net_paisa, output_hash)
       VALUES ($1, $2, $3, 7000000, 700000, 6300000, 'colleague')`,
      [tenantA, a.run, colleague],
    );
    // Employee A's own statement on the same run: the seed above creates
    // payroll LINES, not statements, so the two rows are made here.
    await db.query(
      `INSERT INTO payroll_statements (tenant_id, run_id, employee_id, gross_paisa, deductions_paisa, net_paisa, output_hash)
       VALUES ($1, $2, $3, 5000000, 500000, 4500000, 'self')`,
      [tenantA, a.run, a.employee],
    );

    await setTenant(tenantA);

    // The ADMIN case: no employee in context. The narrowing is inert, and the
    // tenant is whole. This is the "an admin sees exactly what it saw
    // before" property, proved at the database layer.
    {
      const { rows } = await db.query(`SELECT count(*)::int AS n FROM employees`);
      check(rows[0].n === 2, `no employee in context: the tenant still shows both employees (got ${rows[0].n})`);
      const statements = await db.query(`SELECT count(*)::int AS n FROM payroll_statements`);
      check(statements.rows[0].n === 2, `no employee in context: the tenant still shows both statements (got ${statements.rows[0].n})`);
    }

    // The SELF case: the transaction names employee A. Only employee A's rows
    // are visible - the colleague's are not.
    await db.query(`SELECT set_config('app.employee_id', $1, true)`, [a.employee]);
    {
      const { rows } = await db.query(`SELECT id FROM employees`);
      check(
        rows.length === 1 && rows[0].id === a.employee,
        'employee A in context: exactly one employee is visible, and it is employee A',
      );
      const statements = await db.query(`SELECT employee_id FROM payroll_statements`);
      check(
        statements.rows.length === 1 && statements.rows[0].employee_id === a.employee,
        'employee A in context: only employee A\'s statement is visible',
      );
      const others = await db.query(`SELECT count(*)::int AS n FROM payroll_statements WHERE employee_id <> $1`, [a.employee]);
      check(others.rows[0].n === 0, `employee A in context: the colleague's statement is invisible (got ${others.rows[0].n})`);
    }

    // The narrowing is not "the first employee": naming the colleague shows
    // the colleague and hides employee A.
    await db.query(`SELECT set_config('app.employee_id', $1, true)`, [colleague]);
    {
      const { rows } = await db.query(`SELECT id FROM employees`);
      check(
        rows.length === 1 && rows[0].id === colleague,
        'the colleague in context: exactly one employee is visible, and it is the colleague',
      );
      const statements = await db.query(`SELECT employee_id FROM payroll_statements`);
      check(
        statements.rows.length === 1 && statements.rows[0].employee_id === colleague,
        'the colleague in context: only the colleague\'s statement is visible',
      );
    }

    // The two dimensions AND each other: employee B's id in tenant A's
    // context sees NOTHING. A cross-tenant employee is not a widening.
    await db.query(`SELECT set_config('app.employee_id', $1, true)`, [b.employee]);
    {
      const { rows } = await db.query(`SELECT count(*)::int AS n FROM employees`);
      check(rows[0].n === 0, `tenant A context + tenant B's employee: no employee is visible (got ${rows[0].n})`);
      const statements = await db.query(`SELECT count(*)::int AS n FROM payroll_statements`);
      check(statements.rows[0].n === 0, `tenant A context + tenant B's employee: no statement is visible (got ${statements.rows[0].n})`);
    }

    // A self transaction cannot WRITE a row for somebody else: the narrowing
    // is in WITH CHECK too, not only in USING.
    await db.query(`SELECT set_config('app.employee_id', $1, true)`, [a.employee]);
    await expectError(
      () => db.query(
        `INSERT INTO payroll_statements (tenant_id, run_id, employee_id, gross_paisa, deductions_paisa, net_paisa, output_hash)
         VALUES ($1, $2, $3, 1, 1, 1, 'smuggled')`,
        [tenantA, a.run, colleague],
      ),
      /row-level security/i,
      'a self transaction cannot INSERT a statement for another employee (with-check)',
    );

    // Unsetting the setting restores the administrator's view. The setting is
    // transaction-local, so a pooled connection cannot carry it over.
    await db.query(`SELECT set_config('app.employee_id', '', true)`);
    {
      const { rows } = await db.query(`SELECT count(*)::int AS n FROM employees`);
      check(rows[0].n === 2, `the employee setting cleared: the tenant is whole again (got ${rows[0].n})`);
    }

    // The one sanctioned question about an employee id: which tenant owns it.
    {
      const { rows } = await db.query(`SELECT app_employee_tenant($1) AS tenant_id`, [a.employee]);
      check(rows[0].tenant_id === tenantA, 'app_employee_tenant() names the owner of an employee');
      const foreign = await db.query(`SELECT app_employee_tenant($1) AS tenant_id`, [b.employee]);
      check(
        foreign.rows[0].tenant_id === tenantB,
        'app_employee_tenant() names the OTHER tenant for another tenant\'s employee',
      );
      const unknown = await db.query(`SELECT app_employee_tenant($1) AS tenant_id`, [
        '00000000-0000-4000-8000-000000000000',
      ]);
      check(unknown.rows[0].tenant_id === null, 'app_employee_tenant() answers NULL for an id that owns nothing');
    }

    // The binding itself is tenant-safe: a membership may not name another
    // tenant's employee. This is the first line of defence; the self
    // principal refusing to follow such a binding is the second.
    {
      const user = (
        await db.query(
          `INSERT INTO users (tenant_id, full_name, email) VALUES ($1, 'Cross Tenant Binding', 'cross@verify.test')
           RETURNING id`,
          [tenantA],
        )
      ).rows[0].id;
      await expectError(
        () => db.query(
          `INSERT INTO memberships (tenant_id, user_id, employee_id) VALUES ($1, $2, $3)`,
          [tenantA, user, b.employee],
        ),
        /foreign key|row-level security/i,
        'a membership cannot be bound to another tenant\'s employee',
      );
    }
  }

  // 2k. THE DOCUMENT VAULT: the tenant boundary AND the employee boundary.
  //
  //     A document belongs to a tenant AND an employee. The tenant proof
  //     above shows tenant A cannot reach tenant B's rows; this section
  //     shows the same for the vault, and then goes ONE LEVEL DOWN and shows
  //     that employee A cannot reach employee B's documents inside tenant A.
  //
  //     It also proves the VERIFICATION LOCK at the database layer: a
  //     VERIFIED document cannot be written without a real provider id, not
  //     even by raw SQL. That is the lock that makes the seam incapable of
  //     claiming a verification nobody performed.
  console.log('\nDOCUMENT VAULT');
  {
    await db.query(`SELECT set_config('app.employee_id', '', true)`);
    await setTenant(tenantA);

    // The requirement catalogue is tenant data: one ACTIVE requirement per
    // document type.
    await db.query(
      `INSERT INTO document_requirements (tenant_id, document_type, label, required)
       VALUES ($1, 'AADHAAR', 'Aadhaar', true)`,
      [tenantA],
    );
    await expectError(
      () => db.query(
        `INSERT INTO document_requirements (tenant_id, document_type, label, required)
         VALUES ($1, 'AADHAAR', 'Aadhaar again', true)`,
        [tenantA],
      ),
      /duplicate key|unique/i,
      'a tenant cannot have two active requirements for the same document type',
    );

    // Tenant A cannot stamp a document as tenant B.
    await expectError(
      () => db.query(
        `INSERT INTO employee_documents (tenant_id, employee_id, document_type, status, s3_key, sha256)
         VALUES ($1, $2, 'PAN', 'UPLOADED', 'documents/x', 'sha')`,
        [tenantB, a.employee],
      ),
      /row-level security/i,
      'tenant A cannot INSERT a document stamped tenant B (with-check)',
    );

    // Tenant A cannot attach a document to tenant B's employee.
    await expectError(
      () => db.query(
        `INSERT INTO employee_documents (tenant_id, employee_id, document_type, status, s3_key, sha256)
         VALUES ($1, $2, 'PAN', 'UPLOADED', 'documents/x', 'sha')`,
        [tenantA, b.employee],
      ),
      /foreign key|row-level security/i,
      "tenant A cannot attach a document to tenant B's employee",
    );

    // Tenant A cannot read, update or delete tenant B's documents.
    {
      const seen = await db.query(`SELECT count(*)::int AS n FROM employee_documents WHERE tenant_id = $1`, [tenantB]);
      check(seen.rows[0].n === 0, "tenant A cannot see tenant B's documents");
      const upd = await db.query(`UPDATE employee_documents SET file_name = 'hacked' WHERE tenant_id = $1`, [tenantB]);
      check(upd.rowCount === 0, 'tenant A UPDATE on tenant B documents affects 0 rows');
    }

    // The ledger is append-only, and the application cannot delete a
    // document at all - in either tenant: a document is evidence, and the
    // erasure path is the sanctioned privacy workflow.
    await expectError(
      () => db.query(`UPDATE employee_document_events SET event = 'UPLOADED' WHERE tenant_id = $1`, [tenantA]),
      /append-only|permission denied/i,
      'UPDATE on employee_document_events is rejected',
    );
    await expectError(
      () => db.query(`DELETE FROM employee_documents WHERE tenant_id = $1`, [tenantB]),
      /permission denied/i,
      'the application cannot DELETE a document',
    );

    // THE VERIFICATION LOCK, by raw SQL.
    await expectError(
      () => db.query(
        `INSERT INTO employee_documents (tenant_id, employee_id, document_type, status, verification_status, s3_key, sha256)
         VALUES ($1, $2, 'PAN', 'UPLOADED', 'VERIFIED', 'documents/x', 'sha')`,
        [tenantA, a.employee],
      ),
      /check constraint/i,
      'a VERIFIED document cannot be written without a provider id',
    );
    await expectError(
      () => db.query(
        `INSERT INTO employee_documents (tenant_id, employee_id, document_type, status, verification_status, provider_id, s3_key, sha256)
         VALUES ($1, $2, 'PAN', 'UPLOADED', 'VERIFIED', 'none', 'documents/x', 'sha')`,
        [tenantA, a.employee],
      ),
      /check constraint/i,
      "the noop's provider id ('none') cannot verify a document",
    );
    await expectError(
      () => db.query(
        `INSERT INTO document_verification_evidence (tenant_id, document_id, employee_id, provider_id, outcome)
         SELECT $1, id, employee_id, 'none', 'VERIFIED' FROM employee_documents WHERE tenant_id = $1 LIMIT 1`,
        [tenantA],
      ),
      /check constraint/i,
      "evidence from the noop's provider id is refused",
    );

    // THE EMPLOYEE BOUNDARY, one level down.
    {
      const colleague = (
        await db.query(
          `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id)
           VALUES ($1, 'E-A3', 'Employee A3', '1990-01-01', 'MALE', '2024-01-01', $2) RETURNING id`,
          [tenantA, a.location],
        )
      ).rows[0].id;
      await db.query(
        `INSERT INTO employee_documents (tenant_id, employee_id, document_type, status, s3_key, sha256)
         VALUES ($1, $2, 'PAN', 'UPLOADED', 'documents/y', 'sha')`,
        [tenantA, colleague],
      );

      // With employee A in context, the colleague's document is invisible -
      // even though the query names no employee at all.
      await db.query(`SELECT set_config('app.employee_id', $1, true)`, [a.employee]);
      {
        const { rows } = await db.query(`SELECT employee_id FROM employee_documents`);
        check(
          rows.length === 1 && rows[0].employee_id === a.employee,
          "employee A in context: only employee A's document is visible",
        );
      }
      // With the colleague in context, employee A's document is invisible.
      await db.query(`SELECT set_config('app.employee_id', $1, true)`, [colleague]);
      {
        const { rows } = await db.query(`SELECT employee_id FROM employee_documents`);
        check(
          rows.length === 1 && rows[0].employee_id === colleague,
          "the colleague in context: only the colleague's document is visible",
        );
      }
      // A cross-tenant employee id sees nothing at all.
      await db.query(`SELECT set_config('app.employee_id', $1, true)`, [b.employee]);
      {
        const { rows } = await db.query(`SELECT count(*)::int AS n FROM employee_documents`);
        check(rows[0].n === 0, "tenant A context + tenant B's employee: no document is visible");
      }
      // Clearing the setting restores the administrator's view.
      await db.query(`SELECT set_config('app.employee_id', '', true)`);
      {
        const { rows } = await db.query(`SELECT count(*)::int AS n FROM employee_documents`);
        check(rows[0].n === 2, `the employee setting cleared: the tenant's documents are whole again (got ${rows[0].n})`);
      }
    }
  }

  // 2l. THE OVERRIDE AND THE LETTER: the same tenant boundary, and the same
  //     employee boundary one level down.
  //
  //     The override is a decision about an employee, and the letter is a
  //     record about an employee. Both carry the employee dimension (design
  //     §2.1), so the same two questions are asked of them: can tenant A
  //     reach tenant B's rows, and can employee A reach employee B's rows
  //     inside tenant A?
  console.log('\nTHE OVERRIDE AND THE LETTER');
  {
    await db.query(`SELECT set_config('app.employee_id', '', true)`);
    await setTenant(tenantA);

    // Tenant A cannot see tenant B's override, letter or acceptance.
    {
      const overrides = await db.query(
        `SELECT count(*)::int AS n FROM onboarding_overrides WHERE tenant_id = $1`,
        [tenantB],
      );
      check(overrides.rows[0].n === 0, "tenant A cannot see tenant B's overrides");
      const letters = await db.query(
        `SELECT count(*)::int AS n FROM employee_letters WHERE tenant_id = $1`,
        [tenantB],
      );
      check(letters.rows[0].n === 0, "tenant A cannot see tenant B's letters");
      const acceptances = await db.query(
        `SELECT count(*)::int AS n FROM letter_acceptances WHERE tenant_id = $1`,
        [tenantB],
      );
      check(acceptances.rows[0].n === 0, "tenant A cannot see tenant B's acceptances");
    }

    // Tenant A cannot stamp an override as tenant B. The row-level policy
    // refuses it, and the audit-link trigger refuses it first with its own
    // message - both are refusals, and the test accepts either.
    await expectError(
      () => db.query(
        `INSERT INTO onboarding_overrides (tenant_id, employee_id, gate, decision, reason, actor_id, audit_id)
         VALUES ($1, $2, 'DOCUMENTS_INCOMPLETE', 'ALLOW_PAYROLL', 'a reason long enough to pass', $3, $4)`,
        [tenantB, b.employee, '00000000-0000-4000-8000-000000000001', b.audit],
      ),
      /row-level security|not a row of this tenant/i,
      'tenant A cannot INSERT an override stamped tenant B (with-check)',
    );

    // Tenant A cannot attach an override to tenant B's employee.
    await expectError(
      () => db.query(
        `INSERT INTO onboarding_overrides (tenant_id, employee_id, gate, decision, reason, actor_id, audit_id)
         VALUES ($1, $2, 'DOCUMENTS_INCOMPLETE', 'ALLOW_PAYROLL', 'a reason long enough to pass', $3, $4)`,
        [tenantA, b.employee, '00000000-0000-4000-8000-000000000001', a.audit],
      ),
      /foreign key|row-level security/i,
      "tenant A cannot attach an override to tenant B's employee",
    );

    // The override may not point at another tenant's audit row. The trigger
    // reads the audit log through row-level security, so the answer comes
    // from the same boundary every other read uses.
    await expectError(
      () => db.query(
        `INSERT INTO onboarding_overrides (tenant_id, employee_id, gate, decision, reason, actor_id, audit_id)
         VALUES ($1, $2, 'DOCUMENTS_INCOMPLETE', 'ALLOW_PAYROLL', 'a reason long enough to pass', $3, $4)`,
        [tenantA, a.employee, '00000000-0000-4000-8000-000000000001', b.audit],
      ),
      /not a row of this tenant/i,
      "an override may not point at another tenant's audit row",
    );

    // The override is evidence: it is not edited, and it is not deleted.
    await expectError(
      () => db.query(
        `UPDATE onboarding_overrides SET reason = 'a different reason entirely' WHERE tenant_id = $1`,
        [tenantA],
      ),
      /evidence/i,
      'an override cannot be edited',
    );
    await expectError(
      () => db.query(`DELETE FROM onboarding_overrides WHERE tenant_id = $1`, [tenantA]),
      /permission denied/i,
      'the application cannot DELETE an override',
    );

    // The acceptance record is append-only.
    await expectError(
      () => db.query(
        `UPDATE letter_acceptances SET signer_name = 'Someone Else' WHERE tenant_id = $1`,
        [tenantA],
      ),
      /append-only|permission denied/i,
      'UPDATE on letter_acceptances is rejected',
    );

    // THE EMPLOYEE BOUNDARY, one level down: a colleague in tenant A with an
    // override and a letter of their own.
    const colleague = (
      await db.query(
        `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id)
         VALUES ($1, 'E-A4', 'Employee A4', '1990-01-01', 'MALE', '2024-01-01', $2) RETURNING id`,
        [tenantA, a.location],
      )
    ).rows[0].id;
    const colleagueAudit = (
      await db.query(
        `INSERT INTO audit_log (tenant_id, action, entity, entity_id)
         VALUES ($1, 'onboarding.override.granted', 'employee', $2) RETURNING id`,
        [tenantA, colleague],
      )
    ).rows[0].id;
    await db.query(
      `INSERT INTO onboarding_overrides (tenant_id, employee_id, gate, decision, reason, actor_id, audit_id)
       VALUES ($1, $2, 'DOCUMENTS_INCOMPLETE', 'ALLOW_PAYROLL', 'verify: the colleague is missing a document', $3, $4)`,
      [tenantA, colleague, '00000000-0000-4000-8000-000000000001', colleagueAudit],
    );
    await db.query(
      `INSERT INTO employee_letters
         (tenant_id, employee_id, kind, letter_number, content, content_sha256, render_sha256,
          signature_method, signature_digest, signature_signer_id, signature_signer_role,
          signature_signed_at, generated_by)
       VALUES ($1, $2, 'OFFER', 'OFF-VERIFY-COLLEAGUE', '{}'::jsonb, 'content-sha', 'render-sha',
               'TAMPER_EVIDENT_HASH_V1', 'signature-sha',
               '00000000-0000-4000-8000-000000000001', 'hr.write', now(), '00000000-0000-4000-8000-000000000001')`,
      [tenantA, colleague],
    );

    // With employee A in context, the colleague's override and letter are
    // invisible - even though the query names no employee at all.
    await db.query(`SELECT set_config('app.employee_id', $1, true)`, [a.employee]);
    {
      const overrides = await db.query(`SELECT employee_id FROM onboarding_overrides`);
      check(
        overrides.rows.length === 1 && overrides.rows[0].employee_id === a.employee,
        "employee A in context: only employee A's override is visible",
      );
      const letters = await db.query(`SELECT employee_id FROM employee_letters`);
      check(
        letters.rows.length === 1 && letters.rows[0].employee_id === a.employee,
        "employee A in context: only employee A's letter is visible",
      );
    }
    // And with the colleague in context, employee A's rows are invisible.
    await db.query(`SELECT set_config('app.employee_id', $1, true)`, [colleague]);
    {
      const overrides = await db.query(`SELECT employee_id FROM onboarding_overrides`);
      check(
        overrides.rows.length === 1 && overrides.rows[0].employee_id === colleague,
        "the colleague in context: only the colleague's override is visible",
      );
      const letters = await db.query(`SELECT employee_id FROM employee_letters`);
      check(
        letters.rows.length === 1 && letters.rows[0].employee_id === colleague,
        "the colleague in context: only the colleague's letter is visible",
      );
    }
    // A cross-tenant employee id sees nothing at all.
    await db.query(`SELECT set_config('app.employee_id', $1, true)`, [b.employee]);
    {
      const overrides = await db.query(`SELECT count(*)::int AS n FROM onboarding_overrides`);
      check(overrides.rows[0].n === 0, "tenant A context + tenant B's employee: no override is visible");
      const letters = await db.query(`SELECT count(*)::int AS n FROM employee_letters`);
      check(letters.rows[0].n === 0, "tenant A context + tenant B's employee: no letter is visible");
    }
    // Clearing the setting restores the administrator's view.
    await db.query(`SELECT set_config('app.employee_id', '', true)`);
    {
      const overrides = await db.query(`SELECT count(*)::int AS n FROM onboarding_overrides`);
      check(overrides.rows[0].n === 2, `the employee setting cleared: the tenant's overrides are whole again (got ${overrides.rows[0].n})`);
      const letters = await db.query(`SELECT count(*)::int AS n FROM employee_letters`);
      check(letters.rows[0].n === 2, `the employee setting cleared: the tenant's letters are whole again (got ${letters.rows[0].n})`);
    }
  }

  // 2m. THE EMPLOYEE INVITE: the same tenant boundary, and the same
  //     employee boundary one level down.
  //
  //     The invite is the credential that lets an employee make their own
  //     account. It is bound to ONE employee of ONE tenant by a composite
  //     foreign key, it is evidence (it is never edited and never deleted),
  //     and the narrow function that resolves its tenant answers with a
  //     tenant id and nothing else.
  console.log('\nTHE EMPLOYEE INVITE');
  {
    await db.query(`SELECT set_config('app.employee_id', '', true)`);
    await setTenant(tenantA);

    // Tenant A cannot see tenant B's invite.
    {
      const invites = await db.query(
        `SELECT count(*)::int AS n FROM employee_invites WHERE tenant_id = $1`,
        [tenantB],
      );
      check(invites.rows[0].n === 0, "tenant A cannot see tenant B's invites");
    }

    // Tenant A cannot stamp an invite as tenant B.
    await expectError(
      () => db.query(
        `INSERT INTO employee_invites (tenant_id, employee_id, code_hash, status, issued_by, expires_at)
         VALUES ($1, $2, 'verify-smuggled', 'PENDING', '00000000-0000-4000-8000-000000000001', now() + interval '1 day')`,
        [tenantB, b.employee],
      ),
      /row-level security/i,
      'tenant A cannot INSERT an invite stamped tenant B (with-check)',
    );

    // Tenant A cannot attach an invite to tenant B's employee.
    await expectError(
      () => db.query(
        `INSERT INTO employee_invites (tenant_id, employee_id, code_hash, status, issued_by, expires_at)
         VALUES ($1, $2, 'verify-cross-employee', 'PENDING', '00000000-0000-4000-8000-000000000001', now() + interval '1 day')`,
        [tenantA, b.employee],
      ),
      /foreign key|row-level security/i,
      "tenant A cannot attach an invite to tenant B's employee",
    );

    // The invite is evidence: it is not edited, and it is never deleted.
    await expectError(
      () => db.query(`UPDATE employee_invites SET code_hash = 'verify-hijacked' WHERE tenant_id = $1`, [tenantA]),
      /evidence/i,
      'an invite cannot be edited',
    );
    await expectError(
      () => db.query(`DELETE FROM employee_invites WHERE tenant_id = $1`, [tenantA]),
      /permission denied/i,
      'the application cannot DELETE an invite',
    );

    // THE EMPLOYEE BOUNDARY, one level down: a colleague in tenant A with an
    // invite of their own.
    const colleague = (
      await db.query(
        `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id)
         VALUES ($1, 'E-A5', 'Employee A5', '1990-01-01', 'MALE', '2024-01-01', $2) RETURNING id`,
        [tenantA, a.location],
      )
    ).rows[0].id;
    await db.query(
      `INSERT INTO employee_invites (tenant_id, employee_id, code_hash, status, issued_by, expires_at)
       VALUES ($1, $2, 'verify-colleague-invite', 'PENDING', '00000000-0000-4000-8000-000000000001', now() + interval '1 day')`,
      [tenantA, colleague],
    );

    // With employee A in context, the colleague's invite is invisible.
    await db.query(`SELECT set_config('app.employee_id', $1, true)`, [a.employee]);
    {
      const { rows } = await db.query(`SELECT employee_id FROM employee_invites`);
      check(
        rows.length === 1 && rows[0].employee_id === a.employee,
        "employee A in context: only employee A's invite is visible",
      );
    }
    // With the colleague in context, employee A's invite is invisible.
    await db.query(`SELECT set_config('app.employee_id', $1, true)`, [colleague]);
    {
      const { rows } = await db.query(`SELECT employee_id FROM employee_invites`);
      check(
        rows.length === 1 && rows[0].employee_id === colleague,
        "the colleague in context: only the colleague's invite is visible",
      );
    }
    // Clearing the setting restores the administrator's view.
    await db.query(`SELECT set_config('app.employee_id', '', true)`);
    {
      const { rows } = await db.query(`SELECT count(*)::int AS n FROM employee_invites`);
      check(
        rows[0].n === 2,
        `the employee setting cleared: the tenant's invites are whole again (got ${rows[0].n})`,
      );
    }

    // THE CREDENTIAL EXCHANGE: the narrow function answers with a tenant id
    // and nothing else.
    {
      const { rows } = await db.query(`SELECT app_invite_tenant($1) AS tenant_id`, [
        'verify-invite-hash-A',
      ]);
      check(rows[0].tenant_id === tenantA, 'app_invite_tenant() names the owner of an invite');
      const foreign = await db.query(`SELECT app_invite_tenant($1) AS tenant_id`, [
        'verify-invite-hash-B',
      ]);
      check(
        foreign.rows[0].tenant_id === tenantB,
        "app_invite_tenant() names the OTHER tenant for another tenant's invite",
      );
      const unknown = await db.query(`SELECT app_invite_tenant($1) AS tenant_id`, ['verify-nothing']);
      check(
        unknown.rows[0].tenant_id === null,
        'app_invite_tenant() answers NULL for a code that owns nothing',
      );
    }

    // The other half of the redemption rule: which employee is this account
    // already bound to.
    {
      const boundUser = (
        await db.query(
          `INSERT INTO users (tenant_id, full_name, email) VALUES ($1, 'Bound Employee', 'bound@verify.test') RETURNING id`,
          [tenantA],
        )
      ).rows[0].id;
      await db.query(`INSERT INTO memberships (tenant_id, user_id, employee_id) VALUES ($1, $2, $3)`, [
        tenantA,
        boundUser,
        a.employee,
      ]);
      const { rows } = await db.query(`SELECT app_user_employees($1) AS employee_id`, [boundUser]);
      check(
        rows.length === 1 && rows[0].employee_id === a.employee,
        'app_user_employees() names the employee an account is bound to',
      );
      const unbound = await db.query(`SELECT app_user_employees($1) AS employee_id`, [
        '00000000-0000-4000-8000-000000000000',
      ]);
      check(
        unbound.rows.length === 0,
        'app_user_employees() answers nothing for an account that is bound to nothing',
      );
    }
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
