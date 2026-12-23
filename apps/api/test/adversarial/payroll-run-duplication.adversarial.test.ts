/**
 * ADVERSARIAL: one payroll period must be payable exactly once, for the right
 * entity, with the right kind of run.
 *
 * `POST /v1/payroll/runs` is idempotent on a `request_hash` — the same
 * request returns the existing run instead of creating a second one — and the
 * database carries a partial unique index `payroll_runs_active_uq` on
 * (tenant, period, entity, run_kind). This file attacks the INPUTS of that
 * hash:
 *
 *   1. The employee list is hashed in the CALLER'S ORDER, so a retry that
 *      carries the same employees in a different order does not match the
 *      existing run. The unique index then turns the retry into a 409 with a
 *      raw Postgres error instead of the original run.
 *
 *   2. The run kind is NOT part of the hash on the asynchronous (default)
 *      path. An ARREARS run for a period that already has a REGULAR run
 *      returns the REGULAR run: the arrears are never computed and never
 *      paid, and the caller is told a run exists. The unique index would have
 *      allowed both (the run_kind is part of the key), so the hash is the
 *      only thing standing in the way.
 *
 *   3. The legal entity is NOT part of the hash at all, on either path. A run
 *      for the tenant's SECOND legal entity returns the run of the FIRST
 *      entity — the money of one entity is presented as the money of the
 *      other. Worse: the entity-scope check runs AFTER the idempotency
 *      lookup, so on the replay path it is skipped entirely and an
 *      entity-scoped manager is handed a run for an entity they may not
 *      touch.
 *
 * Every test states the EXPECTED behaviour. Where the product disagrees the
 * test fails, and the failure IS the defect.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootstrap, closeOwner, daysInMonth, owner, type Harness } from './_harness.js';

let h: Harness;

beforeAll(async () => {
  h = await bootstrap({
    tenantName: 'it_adv_rundup',
    employees: ['ADV-R1', 'ADV-R2'],
    month: '2026-10',
    extraMonths: ['2026-11', '2026-12'],
    days: 30,
    secondEntity: true,
  });
}, 120_000);

afterAll(async () => {
  await h?.cleanup();
  await closeOwner();
});

function runBody(
  employeeIds: string[],
  month: string,
  extra: Record<string, unknown> = {},
) {
  return {
    period: {
      // The real end of the month: October and December have 31 days, and a
      // company on the calendar-month cycle is not paid on 1..30 October.
      periodStart: `${month}-01`,
      periodEnd: `${month}-${String(daysInMonth(month)).padStart(2, '0')}`,
      financialYear: '2026-27',
    },
    employeeIds,
    ...extra,
  };
}

describe('adversarial: a payroll period can only be run once', () => {
  it('a retry with the same employees in a different order returns the ORIGINAL run', async () => {
    const [a, b] = h.seeded.employeeIds;

    const first = await h.call('/v1/payroll/runs?sync=true', {
      method: 'POST',
      userId: h.seeded.user1,
      roles: ['payroll.run'],
      body: runBody([a!, b!], '2026-11'),
    });
    expect(first.status, first.text).toBe(201);

    // The SAME request — only the order of the ids differs.
    const second = await h.call('/v1/payroll/runs?sync=true', {
      method: 'POST',
      userId: h.seeded.user1,
      roles: ['payroll.run'],
      body: runBody([b!, a!], '2026-11'),
    });

    // EXPECTED: 201 and the original run (the run already exists for this
    // period and entity, and the money must not be paid twice).
    // OBSERVED: 409 with the raw database error, because the request hash is
    // order-sensitive and the lookup therefore missed the existing run.
    expect(second.status, second.text).toBe(201);
    expect(second.json.runId).toBe(first.json.runId);
  });

  it('the unique index keeps the money safe: one live run, one set of statements', async () => {
    const [a, b] = h.seeded.employeeIds;

    const first = await h.call('/v1/payroll/runs?sync=true', {
      method: 'POST',
      userId: h.seeded.user1,
      roles: ['payroll.run'],
      body: runBody([a!, b!], '2026-12'),
    });
    expect(first.status, first.text).toBe(201);

    const second = await h.call('/v1/payroll/runs?sync=true', {
      method: 'POST',
      userId: h.seeded.user1,
      roles: ['payroll.run'],
      body: runBody([b!, a!], '2026-12'),
    });
    // The second attempt must NOT create a second run.
    //
    // The way to say that is not "the status is not 201" - a correct
    // idempotent replay ANSWERS 201 with the ORIGINAL run id, which is what
    // the sibling test above demands and what a retry of the same request
    // must do. Asserting `not.toBe(201)` here was written against the
    // observed 409 (the old order-sensitive hash missing the existing run)
    // rather than against the intended behaviour, and no implementation can
    // satisfy both that line and the sibling at the same time.
    //
    // The property that actually keeps the money safe is below: the SAME run
    // comes back, there is exactly ONE live run for the period, and exactly
    // one set of obligations - so the employee cannot be paid twice whatever
    // the API answers. That is the assertion, and it is stronger than a
    // status code.
    expect(second.status, second.text).toBe(201);
    expect(second.json.runId).toBe(first.json.runId);

    const runs = await owner.query(
      `SELECT id FROM payroll_runs
        WHERE tenant_id = $1
          AND period_id = (SELECT id FROM payroll_periods
                            WHERE tenant_id = $1 AND year = 2026 AND month = 12)`,
      [h.seeded.tenantId],
    );
    expect(runs.rows.length).toBe(1);

    const obligations = await owner.query(
      `SELECT count(*)::int AS n FROM payment_obligations WHERE tenant_id = $1 AND run_id = $2`,
      [h.seeded.tenantId, first.json.runId],
    );
    // Exactly one payment obligation per employee — no double payment.
    expect(obligations.rows[0].n).toBe(2);
  });

  it('an arrears run is not silently replaced by the regular run of the same period', async () => {
    const [a, b] = h.seeded.employeeIds;

    const regular = await h.call('/v1/payroll/runs', {
      method: 'POST',
      userId: h.seeded.user1,
      roles: ['payroll.run'],
      body: runBody([a!, b!], '2026-10', { runKind: 'REGULAR' }),
    });
    expect(regular.status, regular.text).toBe(201);

    const arrears = await h.call('/v1/payroll/runs', {
      method: 'POST',
      userId: h.seeded.user1,
      roles: ['payroll.run'],
      body: runBody([a!, b!], '2026-10', { runKind: 'ARREARS' }),
    });
    expect(arrears.status, arrears.text).toBe(201);

    // EXPECTED: a NEW run, of kind ARREARS (the unique index permits it: the
    // run_kind is part of the key). OBSERVED: the REGULAR run again — the
    // arrears are never computed and never paid.
    expect(arrears.json.runId).not.toBe(regular.json.runId);

    const kind = await owner.query(
      `SELECT run_kind FROM payroll_runs WHERE tenant_id = $1 AND id = $2`,
      [h.seeded.tenantId, arrears.json.runId],
    );
    expect(kind.rows[0]?.run_kind).toBe('ARREARS');
  });

  it('a run for the second legal entity is not replaced by the run of the first', async () => {
    const [a, b] = h.seeded.employeeIds;
    expect(h.seeded.entityId2).toBeTruthy();

    const first = await h.call('/v1/payroll/runs?sync=true', {
      method: 'POST',
      userId: h.seeded.user1,
      roles: ['payroll.run'],
      body: runBody([a!, b!], '2026-11', { entityId: h.seeded.entityId }),
    });
    expect(first.status, first.text).toBe(201);

    const second = await h.call('/v1/payroll/runs?sync=true', {
      method: 'POST',
      userId: h.seeded.user1,
      roles: ['payroll.run'],
      body: runBody([a!, b!], '2026-11', { entityId: h.seeded.entityId2! }),
    });
    expect(second.status, second.text).toBe(201);

    // EXPECTED: a different run, on the second entity. OBSERVED: the run of
    // the FIRST entity, so the second entity is never paid.
    expect(second.json.runId).not.toBe(first.json.runId);

    const entity = await owner.query(`SELECT entity_id FROM payroll_runs WHERE tenant_id = $1 AND id = $2`, [
      h.seeded.tenantId,
      second.json.runId,
    ]);
    expect(entity.rows[0]?.entity_id).toBe(h.seeded.entityId2);
  });

  it('an entity-scoped manager is refused when they ask for another entity', async () => {
    const [a, b] = h.seeded.employeeIds;
    expect(h.seeded.entityId2).toBeTruthy();

    // A manager bound to the FIRST legal entity only.
    const scopedUser = (await owner.query(`SELECT gen_random_uuid() AS id`)).rows[0].id;
    await owner.query(
      `INSERT INTO users (id, tenant_id, full_name, email, status) VALUES ($1, $2, $3, $4, 'ACTIVE')`,
      [scopedUser, h.seeded.tenantId, 'Scoped Manager', `scoped-${scopedUser}@example.test`],
    );
    await owner.query(
      `INSERT INTO memberships (tenant_id, user_id, entity_id, roles, scopes)
       VALUES ($1, $2, $3, $4, '{}'::jsonb)`,
      [
        h.seeded.tenantId,
        scopedUser,
        h.seeded.entityId,
        ['payroll.view', 'payroll.run', 'payroll.approve'],
      ],
    );

    // The manager runs their own entity first, so the idempotency lookup for
    // the next request finds it.
    const own = await h.call('/v1/payroll/runs?sync=true', {
      method: 'POST',
      userId: scopedUser,
      roles: ['payroll.run'],
      body: runBody([a!, b!], '2026-12', { entityId: h.seeded.entityId }),
    });
    expect(own.status, own.text).toBe(201);

    // Now the manager asks for the OTHER entity, with the same employees and
    // the same period.
    const foreign = await h.call('/v1/payroll/runs?sync=true', {
      method: 'POST',
      userId: scopedUser,
      roles: ['payroll.run'],
      body: runBody([a!, b!], '2026-12', { entityId: h.seeded.entityId2! }),
    });

    // EXPECTED: 403 — the manager may not run payroll for an entity they are
    // not bound to. OBSERVED: 201, and the first entity's run.
    expect(foreign.status).toBe(403);
  });
});
