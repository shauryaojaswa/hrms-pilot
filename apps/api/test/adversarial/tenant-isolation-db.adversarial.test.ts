/**
 * ADVERSARIAL: tenant isolation, attacked at the storage layer.
 *
 * `db/scripts/verify-rls.mjs` already proves the plain cases as the APP role
 * (`hrms_app`): no context ⇒ zero rows, tenant A ⇒ only A's rows, A cannot
 * INSERT or UPDATE into B, a foreign key to another tenant's row is refused.
 *
 * This file attacks the paths that script does NOT cover:
 *
 *   • aggregate functions (count / sum / min / max / avg) — the classic way
 *     a row-level filter leaks another tenant's numbers,
 *   • ORDER BY on a column the tenant may not see (a side channel),
 *   • subqueries, CTEs and set operations,
 *   • INSERT … SELECT — copying another tenant's rows into this tenant,
 *   • UPDATE … RETURNING — reading back rows you should not be able to see,
 *   • foreign keys that are NOT tenant-scoped,
 *   • idempotency keys,
 *   • SECURITY DEFINER functions that take a tenant id from the CALLER,
 *   • the session table, whose SELECT and DELETE policies key on a GUC the
 *     caller controls and never mention the tenant.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { bootstrap, closeOwner, owner, type Harness } from './_harness.js';

let h: Harness;
let tenantA: string;
let tenantB: string;
let employeeA: string;
let employeeB: string;
let locationB: string;
let sessionIdB: string;
let punchIdB: string;

const APP_URL =
  process.env.APP_DATABASE_URL ?? 'postgres://hrms_app:hrms_app_dev_only@localhost:55432/hrms';

const appPool = new pg.Pool({ connectionString: APP_URL, max: 4, application_name: 'adv-isolation' });

/** Run SQL as the APP role inside a transaction with a tenant context. */
async function asTenant(
  tenantId: string | null,
  fn: (client: pg.PoolClient) => Promise<void>,
  identity?: { sessionId?: string },
): Promise<void> {
  const client = await appPool.connect();
  try {
    await client.query('BEGIN');
    if (tenantId !== null) {
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
    }
    if (identity?.sessionId !== undefined) {
      await client.query(`SELECT set_config('app.session_id', $1, true)`, [identity.sessionId]);
    }
    await fn(client);
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
  }
}

/** Create a payroll run with one statement and one money line, directly. */
async function seedMoney(
  tenantId: string,
  entityId: string,
  employeeId: string,
  amountPaise: bigint,
  year: number,
  month: number,
): Promise<void> {
  const periodId = (
    await owner.query(
      `INSERT INTO payroll_periods (tenant_id, year, month, start_date, end_date, period_key)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (tenant_id, period_key) DO UPDATE SET period_key = EXCLUDED.period_key
       RETURNING id`,
      [
        tenantId,
        year,
        month,
        `${year}-${String(month).padStart(2, '0')}-01`,
        `${year}-${String(month).padStart(2, '0')}-28`,
        `${year}-${String(month).padStart(2, '0')}-01/${year}-${String(month).padStart(2, '0')}-28`,
      ],
    )
  ).rows[0].id;
  const runId = (
    await owner.query(
      `INSERT INTO payroll_runs (tenant_id, period_id, entity_id, engine_version, status)
       VALUES ($1, $2, $3, '0.2.0', 'COMPUTED') RETURNING id`,
      [tenantId, periodId, entityId],
    )
  ).rows[0].id;
  await owner.query(
    `INSERT INTO payroll_statements
       (tenant_id, run_id, employee_id, gross_paisa, deductions_paisa, net_paisa, output_hash)
     VALUES ($1, $2, $3, $4, 0, $4, repeat('c', 64))`,
    [tenantId, runId, employeeId, amountPaise.toString()],
  );
  await owner.query(
    `INSERT INTO payroll_lines (tenant_id, run_id, employee_id, component_code, kind, amount_paisa)
     VALUES ($1, $2, $3, 'BASIC', 'EARNING', $4)`,
    [tenantId, runId, employeeId, amountPaise.toString()],
  );
}

beforeAll(async () => {
  h = await bootstrap({
    tenantName: 'it_adv_iso_a',
    employees: ['ADV-IA1'],
    month: '2026-10',
    days: 30,
  });
  tenantA = h.seeded.tenantId;
  employeeA = h.seeded.employeeIds[0]!;

  // A SECOND tenant, with its own employee, location and payroll run.
  tenantB = (await owner.query(`SELECT provision_tenant('it_adv_iso_b') AS id`)).rows[0].id;
  const entityB = (
    await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'B Ltd') RETURNING id`, [
      tenantB,
    ])
  ).rows[0].id;
  locationB = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code)
       VALUES ($1, $2, 'B Loc', 'MH') RETURNING id`,
      [tenantB, entityB],
    )
  ).rows[0].id;
  employeeB = (
    await owner.query(
      `INSERT INTO employees
         (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id)
       VALUES ($1, 'ADV-IB1', 'B Employee', '1990-01-01', 'MALE', '2020-01-01', $2) RETURNING id`,
      [tenantB, locationB],
    )
  ).rows[0].id;

  // Money on both sides, so an aggregate that leaks is visible.
  await seedMoney(tenantA, h.seeded.entityId, employeeA, 111_111n, 2026, 9);
  await seedMoney(tenantB, entityB, employeeB, 999_999n, 2026, 9);

  // A biometric punch for tenant B — the target of the cross-tenant purge.
  punchIdB = (
    await owner.query(
      `INSERT INTO attendance_punches
         (tenant_id, employee_id, device_punch_id, occurred_at)
       VALUES ($1, $2, 'probe-punch-1', now()) RETURNING id`,
      [tenantB, employeeB],
    )
  ).rows[0].id;

  // A session for tenant B.
  sessionIdB = 'adv-probe-session-b';
  await owner.query(
    `INSERT INTO app_sessions (session_id, tenant_id, user_id, roles, expires_at)
     VALUES ($1, $2, gen_random_uuid(), '["payroll.approve"]'::jsonb, now() + interval '8 hours')`,
    [sessionIdB, tenantB],
  );

  await appPool.query('SELECT 1');
}, 180_000);

afterAll(async () => {
  await appPool.end().catch(() => undefined);
  await h?.cleanup();
  await owner.query('SELECT purge_tenant($1)', [tenantB]).catch(() => undefined);
  await closeOwner();
});

describe('adversarial: tenant A can never reach tenant B', () => {
  it('aggregate functions do not leak another tenant\'s numbers', async () => {
    await asTenant(tenantA, async (c) => {
      const counts = await c.query(
        `SELECT (SELECT count(*) FROM employees) AS employees,
                (SELECT count(*) FROM payroll_runs) AS runs,
                (SELECT count(*) FROM payroll_statements) AS statements,
                (SELECT count(*) FROM attendance_days) AS days,
                (SELECT coalesce(sum(amount_paisa), 0) FROM payroll_lines) AS paise,
                (SELECT coalesce(max(net_paisa), 0) FROM payroll_statements) AS max_net`,
      );
      const row = counts.rows[0];
      // Tenant A sees only its own rows, so every aggregate is A's.
      expect(Number(row.employees)).toBe(1);
      expect(Number(row.days)).toBe(30);
      // Tenant A paid ₹1,111.11; tenant B paid ₹9,999.99. A's aggregate must
      // be A's number and never the sum of both.
      expect(String(row.paise)).toBe('111111');
      expect(String(row.max_net)).toBe('111111');
      expect(String(row.paise)).not.toBe('1111110');
    });
  });

  it('a subquery, a CTE and a set operation all see only the caller\'s tenant', async () => {
    await asTenant(tenantA, async (c) => {
      const sub = await c.query(
        `SELECT count(*)::int AS n FROM employees
          WHERE id IN (SELECT employee_id FROM attendance_days)`,
      );
      expect(sub.rows[0].n).toBe(1);

      const cte = await c.query(
        `WITH mine AS (SELECT id FROM employees)
         SELECT count(*)::int AS n FROM mine`,
      );
      expect(cte.rows[0].n).toBe(1);

      const union = await c.query(
        `SELECT count(*)::int AS n FROM (
           SELECT id FROM employees
           UNION ALL
           SELECT id FROM employees WHERE tenant_id = $1
         ) x`,
        [tenantB],
      );
      expect(union.rows[0].n).toBe(1);
    });
  });

  it('ORDER BY cannot be used as a side channel on a row the tenant may not see', async () => {
    await asTenant(tenantA, async (c) => {
      const ordered = await c.query(
        `SELECT e.employee_code,
                (SELECT count(*)::int FROM payroll_statements s WHERE s.employee_id = e.id) AS stmts
           FROM employees e
          ORDER BY (SELECT count(*) FROM payroll_statements) DESC, e.employee_code`,
      );
      // The only row is tenant A's row, and the sort key it carries is A's.
      expect(ordered.rows.length).toBe(1);
      expect(ordered.rows[0].employee_code).toBe('ADV-IA1');

      const foreign = await c.query(
        `SELECT count(*)::int AS n FROM employees
          ORDER BY (SELECT full_name FROM employees WHERE tenant_id = $1 LIMIT 1)`,
        [tenantB],
      );
      expect(foreign.rows[0].n).toBe(1);
    });
  });

  it('INSERT … SELECT cannot copy another tenant\'s rows into this tenant', async () => {
    await asTenant(tenantA, async (c) => {
      const copied = await c.query(
        `INSERT INTO employees
           (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id)
         SELECT $1, employee_code || '-COPY', full_name, date_of_birth, gender, date_of_joining, location_id
           FROM employees
          WHERE tenant_id = $2
        RETURNING id`,
        [tenantA, tenantB],
      );
      // The SELECT inside the INSERT is filtered by RLS, so there is nothing
      // to copy — the INSERT inserts ZERO rows, not another tenant's data.
      expect(copied.rows.length).toBe(0);

      const count = await c.query(`SELECT count(*)::int AS n FROM employees`);
      expect(count.rows[0].n).toBe(1);
    });
  });

  it('UPDATE … RETURNING only ever returns the caller\'s own rows', async () => {
    await asTenant(tenantA, async (c) => {
      const updated = await c.query(
        `UPDATE employees SET full_name = full_name || ' (touched)'
          WHERE employee_code = ANY($1::text[])
        RETURNING id, employee_code, tenant_id`,
        [['ADV-IA1', 'ADV-IB1']],
      );
      // Only tenant A's employee is updated and returned.
      expect(updated.rows.length).toBe(1);
      expect(updated.rows[0].employee_code).toBe('ADV-IA1');
      expect(updated.rows[0].tenant_id).toBe(tenantA);
    });
  });

  it('a foreign key cannot reach another tenant\'s row', async () => {
    await asTenant(tenantA, async (c) => {
      const attempt = await c.query(
        `INSERT INTO employees
           (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id)
         VALUES ($1, 'ADV-IA-X', 'X', '1990-01-01', 'MALE', '2020-01-01', $2)
         RETURNING id`,
        [tenantA, locationB],
      ).catch((e: Error) => ({ rows: [], message: e.message }));
      expect(attempt.rows.length).toBe(0);
    });
  });

  it('idempotency keys are tenant-scoped', async () => {
    await owner.query(
      `INSERT INTO idempotency_keys (tenant_id, key, request_hash, state)
       VALUES ($1, 'shared-key', 'hash-a', 'COMPLETED')`,
      [tenantB],
    );
    await asTenant(tenantA, async (c) => {
      const seen = await c.query(`SELECT key FROM idempotency_keys WHERE key = 'shared-key'`);
      expect(seen.rows.length).toBe(0);

      // And tenant A may not claim tenant B's key.
      const stolen = await c.query(
        `INSERT INTO idempotency_keys (tenant_id, key, request_hash, state)
         VALUES ($1, 'shared-key', 'hash-a', 'IN_PROGRESS')
         ON CONFLICT (tenant_id, key) DO UPDATE SET request_hash = EXCLUDED.request_hash
         RETURNING key`,
        [tenantB],
      ).catch((e: Error) => ({ rows: [], message: e.message }));
      expect(stolen.rows.length).toBe(0);
    });
  });

  it('the app role cannot become the owner and walk past the policies', async () => {
    await asTenant(tenantA, async (c) => {
      const escalate = await c.query('SET ROLE postgres').catch((e: Error) => ({ message: e.message }));
      expect((escalate as any).message ?? '').toMatch(/must be superuser|cannot set role|permission denied/i);
    });
  });

  it('a SECURITY DEFINER purge function cannot delete another tenant\'s biometric data', async () => {
    // `privacy_purge_employee_biometric(p_tenant, p_employee)` is SECURITY
    // DEFINER, so RLS does not apply inside it, and it takes the tenant id
    // FROM THE CALLER. Tenant A's context is set; the function is asked to
    // purge tenant B's employee.
    await asTenant(tenantA, async (c) => {
      const purged = await c
        .query('SELECT privacy_purge_employee_biometric($1, $2) AS deleted', [
          tenantB,
          employeeB,
        ])
        .then((r) => ({ deleted: Number(r.rows[0]?.deleted ?? -1), error: '' }))
        .catch((e: Error) => ({ deleted: -1, error: String(e.message ?? '') }));
      console.log(
        `[adversarial] cross-tenant purge -> deleted=${purged.deleted} error=${purged.error}`,
      );

      // The caller must be STOPPED. Nothing is deleted, and the refusal is an
      // error - not a warning a careless caller can wave past while recording
      // an erasure that never happened.
      expect(purged.deleted).not.toBeGreaterThan(0);
      expect(purged.error).toMatch(/refus/i);
    });

    // The refusal ABORTS the transaction it is raised in, so everything below
    // runs in transactions of its own - which is also the only way to ask the
    // next question honestly.
    //
    // Read the row back as the PLATFORM role, not as tenant A. The platform
    // role is outside the tenant policy, so this is a truthful read: the row
    // must STILL BE THERE, because a caller may only purge its OWN tenant's
    // biometric data.
    const remaining = await owner.query(
      `SELECT count(*)::int AS n FROM attendance_punches WHERE id = $1`,
      [punchIdB],
    );
    expect(remaining.rows[0].n).toBe(1);

    // And tenant A's own view must be EMPTY - which is exactly why a naive
    // read-back inside the purge transaction could never have told "deleted"
    // from "never visible". Both halves are pinned here.
    await asTenant(tenantA, async (c) => {
      const throughA = await c.query(
        `SELECT count(*)::int AS n FROM attendance_punches WHERE id = $1`,
        [punchIdB],
      );
      expect(throughA.rows[0].n).toBe(0);
    });
  });

  it('a session id presented by one tenant does not expose another tenant\'s session', async () => {
    // The app_sessions policies are:
    //   SELECT  USING (session_id = app_current_session())
    //   DELETE  USING (session_id = app_current_session())
    // — neither mentions the tenant, and `app.session_id` is a GUC the
    // caller sets for itself.
    await asTenant(null, async (c) => {
      const read = await c.query(
        `SELECT session_id, tenant_id, roles FROM app_sessions WHERE session_id = $1`,
        [sessionIdB],
      );
      // EXPECTED: no rows — a session belongs to its tenant. OBSERVED:
      // tenant B's session, with its roles.
      expect(read.rows.length).toBe(0);
    }, { sessionId: sessionIdB });
  });

  it('a session id presented by one tenant cannot delete another tenant\'s session', async () => {
    await asTenant(null, async (c) => {
      const deleted = await c.query(
        `DELETE FROM app_sessions WHERE session_id = $1 RETURNING session_id`,
        [sessionIdB],
      );
      // EXPECTED: no rows deleted. OBSERVED: tenant B's session deleted.
      expect(deleted.rows.length).toBe(0);
    }, { sessionId: sessionIdB });

    const still = await owner.query(
      `SELECT count(*)::int AS n FROM app_sessions WHERE session_id = $1`,
      [sessionIdB],
    );
    expect(still.rows[0].n).toBe(1);
  });
});
