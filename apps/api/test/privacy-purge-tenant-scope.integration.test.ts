/**
 * The sanctioned biometric purge is tenant-scoped.
 *
 * `privacy_purge_employee_biometric(p_tenant, p_employee)` is SECURITY
 * DEFINER — it is the ONLY path that may delete a row from the append-only
 * `attendance_punches` table, and it is granted to the app role.
 *
 * That made it a cross-tenant deletion path: it took the tenant id FROM THE
 * CALLER and never compared it with the tenant in context, so a caller in
 * tenant A could name tenant B's employee and tenant B's biometric punches
 * were deleted. A tenant's biometric data is that tenant's data.
 *
 * This file proves, at the storage layer:
 *   1. a purge for ANOTHER tenant is refused - nothing is deleted, and the
 *      refusal is a hard error the caller cannot ignore;
 *   2. a purge for the CALLER'S OWN tenant still works — the sanctioned path
 *      is not broken by the guard;
 *   3. the function keeps its signature (its callers do not change) and pins
 *      its search_path, so nothing in the caller's session can decide which
 *      `attendance_punches` the function touches.
 *
 * The row counts are read as the PLATFORM role on purpose: the app role in
 * tenant A's context cannot see tenant B's punches at all (that is what
 * tenant isolation means), so a count taken from there would be 0 whether the
 * row had been deleted or not, and would prove nothing.
 *
 * Requires: docker compose -f db/docker-compose.yml up -d
 *           npm run db:migrate
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const APP_URL =
  process.env.APP_DATABASE_URL ?? 'postgres://hrms_app:hrms_app_dev_only@localhost:55432/hrms';

const owner = new pg.Client({ connectionString: OWNER_URL });
const app = new pg.Client({ connectionString: APP_URL });

let tenantA: string;
let tenantB: string;
let employeeA: string;
let employeeB: string;
let punchA: string;
let punchB: string;

/** Run a statement as the APP role inside a transaction with a tenant context. */
async function asTenant(
  tenantId: string | null,
  fn: (client: pg.PoolClient) => Promise<void>,
  options: { commit?: boolean } = {},
): Promise<{ warnings: string[] }> {
  const warnings: string[] = [];
  const pool = new pg.Pool({ connectionString: APP_URL, max: 1 });
  const c = await pool.connect();
  c.on('notice', (msg) => warnings.push(String(msg.message)));
  try {
    await c.query('BEGIN');
    if (tenantId !== null) {
      await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
    }
    await fn(c);
    if (options.commit) await c.query('COMMIT');
  } finally {
    if (!options.commit) await c.query('ROLLBACK').catch(() => undefined);
    c.release();
    await pool.end();
  }
  return { warnings };
}

/** How many punch rows exist for a punch id — read as the platform role. */
async function punchCount(punchId: string): Promise<number> {
  const { rows } = await owner.query(
    `SELECT count(*)::int AS n FROM attendance_punches WHERE id = $1`,
    [punchId],
  );
  return Number(rows[0]?.n ?? 0);
}

beforeAll(async () => {
  await owner.connect();
  await app.connect();

  tenantA = (await owner.query(`SELECT provision_tenant('it_purge_a') AS id`)).rows[0].id;
  tenantB = (await owner.query(`SELECT provision_tenant('it_purge_b') AS id`)).rows[0].id;

  for (const [tenantId, code] of [
    [tenantA, 'PA1'],
    [tenantB, 'PB1'],
  ] as const) {
    const entityId = (
      await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, $2) RETURNING id`, [
        tenantId,
        `${code} Ltd`,
      ])
    ).rows[0].id;
    const locationId = (
      await owner.query(
        `INSERT INTO work_locations (tenant_id, entity_id, name, state_code)
         VALUES ($1, $2, $3, 'MH') RETURNING id`,
        [tenantId, entityId, `${code} Loc`],
      )
    ).rows[0].id;
    const employeeId = (
      await owner.query(
        `INSERT INTO employees
           (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id)
         VALUES ($1, $2, $3, '1990-01-01', 'MALE', '2020-01-01', $4) RETURNING id`,
        [tenantId, code, `Purge ${code}`, locationId],
      )
    ).rows[0].id;
    const punchId = (
      await owner.query(
        `INSERT INTO attendance_punches (tenant_id, employee_id, device_punch_id, occurred_at)
         VALUES ($1, $2, $3, now()) RETURNING id`,
        [tenantId, employeeId, `punch-${code}`],
      )
    ).rows[0].id;
    if (tenantId === tenantA) {
      employeeA = employeeId;
      punchA = punchId;
    } else {
      employeeB = employeeId;
      punchB = punchId;
    }
  }
}, 120_000);

afterAll(async () => {
  await owner.query('SELECT purge_tenant($1)', [tenantA]).catch(() => undefined);
  await owner.query('SELECT purge_tenant($1)', [tenantB]).catch(() => undefined);
  await app.end().catch(() => undefined);
  await owner.end().catch(() => undefined);
});

describe('the biometric purge is tenant-scoped', () => {
  it('refuses to purge another tenant\'s biometric data, and refuses loudly', async () => {
    expect(await punchCount(punchB)).toBe(1);

    let refusal: unknown = null;
    await asTenant(tenantA, async (c) => {
      await c
        .query('SELECT privacy_purge_employee_biometric($1, $2) AS deleted', [
          tenantB,
          employeeB,
        ])
        .then(() => {
          refusal = null;
        })
        .catch((e: unknown) => {
          refusal = e;
        });
    });

    // Tenant B's punch is still there.
    expect(await punchCount(punchB)).toBe(1);

    // And the caller is STOPPED, not warned and waved past. An erasure request
    // against another tenant is an attempt to destroy a different customer's
    // biometric data: the only safe answer is an error the caller cannot
    // ignore, so no compliance workflow can record a purge that never happened.
    expect(String((refusal as Error)?.message ?? '')).toMatch(/refus/i);
  });

  it('still purges the caller\'s OWN tenant', async () => {
    expect(await punchCount(punchA)).toBe(1);

    await asTenant(
      tenantA,
      async (c) => {
        const purged = await c.query(
          'SELECT privacy_purge_employee_biometric($1, $2) AS deleted',
          [tenantA, employeeA],
        );
        expect(Number(purged.rows[0]?.deleted ?? 0)).toBe(1);
      },
      { commit: true },
    );

    expect(await punchCount(punchA)).toBe(0);
  });

  it('refuses a purge with no tenant context at all', async () => {
    await expect(
      asTenant(null, async (c) => {
        await c.query('SELECT privacy_purge_employee_biometric($1, $2)', [tenantA, employeeA]);
      }),
    ).rejects.toThrow(/refus/i);
  });

  it('keeps its signature and pins its search_path', async () => {
    const { rows } = await owner.query(
      `SELECT p.proname,
              pg_get_function_identity_arguments(p.oid) AS args,
              p.prosecdef AS security_definer,
              p.proconfig AS config
         FROM pg_proc p
        WHERE p.oid = 'privacy_purge_employee_biometric(uuid, uuid)'::regprocedure`,
    );
    const fn = rows[0];
    expect(fn).toBeDefined();
    // The signature is unchanged: the callers do not have to change.
    expect(fn.args).toBe('p_tenant uuid, p_employee uuid');
    expect(fn.security_definer).toBe(true);
    // The search_path is pinned, so nothing in the caller's session can
    // decide which `attendance_punches` the function touches.
    expect(Array.isArray(fn.config) ? fn.config.join(',') : String(fn.config)).toMatch(/search_path/);
  });
});
