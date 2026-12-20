/**
 * ADVERSARIAL: a payment instruction must exist exactly once per (run, bank).
 *
 * `apps/api/src/bank/bank.service.ts` refuses to build a second live bank
 * file for the same (run, bank) with a CHECK-then-INSERT:
 *
 *     SELECT id, status FROM disbursement_batches
 *      WHERE tenant_id = $1 AND run_id = $2 AND bank_code = $3
 *        AND status IN ('GENERATED','SENT','CONFIRMED')
 *      LIMIT 1
 *
 * and `db/migrations/0010_disbursement_and_notifications.sql` declares only
 * `UNIQUE (tenant_id, id)` on the batch table — so there is NO constraint on
 * the BATCH that could stop a duplicate. The protection that actually exists
 * is one level down: `db/migrations/0015_payment_obligations.sql:26` puts a
 * partial unique index on `disbursement_lines (tenant_id, run_id,
 * employee_id) WHERE status IN ('PENDING','CREDITED')`, and the service
 * inserts the batch and its lines in ONE transaction, so the losing racer's
 * line insert aborts the whole transaction.
 *
 * This file proves, precisely:
 *   1. the sequential duplicate is refused with a clean 400,
 *   2. the batch table carries no constraint that could stop a duplicate,
 *   3. the batch row alone CAN be duplicated — the guard is the line index,
 *   4. two concurrent requests still leave exactly ONE live batch, so the
 *      payroll is not paid twice,
 *   5. but the refusal of the losing racer surfaces as a 409 carrying the
 *      raw Postgres constraint name, and the same happens whenever a PENDING
 *      line outlives its batch — the operator is told about a database
 *      constraint instead of being told that the bank file already exists.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { bootstrap, closeOwner, owner, type Harness } from './_harness.js';

let h: Harness;
let runId: string;
let raceRunId: string;
let orphanRunId: string;
let employeeIds: string[];

const APP_URL =
  process.env.APP_DATABASE_URL ?? 'postgres://hrms_app:hrms_app_dev_only@localhost:55432/hrms';

async function makeApprovedRun(month: string): Promise<string> {
  const run = await h.call('/v1/payroll/runs?sync=true', {
    method: 'POST',
    userId: h.seeded.user1,
    roles: ['payroll.run'],
    body: {
      period: {
        periodStart: `${month}-01`,
        periodEnd: `${month}-30`,
        financialYear: '2026-27',
      },
      employeeIds,
    },
  });
  expect(run.status, run.text).toBe(201);
  const id = run.json.runId as string;

  const detail = await h.call(`/v1/payroll/runs/${id}`, {
    userId: h.seeded.user1,
    roles: ['payroll.view'],
  });
  const warningCodes = [
    ...new Set((detail.json.run?.warnings ?? []).map((w: any) => String(w.code))),
  ];
  const approved = await h.call(`/v1/payroll/runs/${id}/approve`, {
    method: 'POST',
    userId: h.seeded.user2,
    roles: ['payroll.approve'],
    body: { acknowledgedWarnings: warningCodes },
  });
  expect(approved.status, approved.text).toBe(201);
  return id;
}

beforeAll(async () => {
  h = await bootstrap({
    tenantName: 'it_adv_bankdup',
    employees: ['ADV-B1', 'ADV-B2'],
    month: '2026-10',
    extraMonths: ['2026-11', '2026-12'],
    days: 30,
  });
  employeeIds = h.seeded.employeeIds;

  runId = await makeApprovedRun('2026-10');
  raceRunId = await makeApprovedRun('2026-11');
  orphanRunId = await makeApprovedRun('2026-12');

  // Every employee needs an ACTIVE primary bank account.
  for (const employeeId of employeeIds) {
    const account = await h.call(`/v1/employees/${employeeId}/bank-accounts`, {
      method: 'POST',
      userId: h.seeded.user1,
      roles: ['hr.write'],
      body: {
        accountHolder: 'Adversarial Employee',
        accountNumber: '123456789012',
        ifsc: 'HDFC0001234',
        bankName: 'HDFC Bank',
        isPrimary: true,
      },
    });
    expect(account.status, account.text).toBe(201);
    const accountApproved = await h.call(
      `/v1/employees/${employeeId}/bank-accounts/${account.json.id}/approve`,
      { method: 'POST', userId: h.seeded.user2, roles: ['hr.write'] },
    );
    expect(accountApproved.status, accountApproved.text).toBe(201);
  }
}, 180_000);

afterAll(async () => {
  await h?.cleanup();
  await closeOwner();
});

describe('adversarial: one bank file per (run, bank)', () => {
  it('a second, sequential bank file for the same run and bank is refused cleanly', async () => {
    const first = await h.call('/v1/bank-files', {
      method: 'POST',
      userId: h.seeded.user1,
      roles: ['payroll.bank'],
      body: { runId, format: 'CSV' },
    });
    expect(first.status, first.text).toBe(201);
    expect(first.json.batch.status).toBe('GENERATED');

    const second = await h.call('/v1/bank-files', {
      method: 'POST',
      userId: h.seeded.user1,
      roles: ['payroll.bank'],
      body: { runId, format: 'CSV' },
    });
    // The sequential case IS refused — with the service's own message, so the
    // caller learns WHY.
    expect(second.status).toBe(400);
    expect(String(second.json?.message ?? '')).toMatch(/already exists/i);
    expect(second.text).not.toMatch(/unique constraint/i);
  });

  it('the batch table carries no constraint that could stop a duplicate live batch', async () => {
    const constraints = await owner.query(
      `SELECT conname, pg_get_constraintdef(oid) AS def
         FROM pg_constraint
        WHERE conrelid = 'disbursement_batches'::regclass`,
    );
    const defs = constraints.rows.map((r: any) => `${r.conname}: ${r.def}`);
    const indexes = await owner.query(
      `SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'disbursement_batches'`,
    );
    const indexDefs = indexes.rows.map((r: any) => r.indexdef);

    // No unique constraint or unique index covers (tenant_id, run_id,
    // bank_code): nothing at the storage layer stops two live batches.
    const uniqueCovering = [
      ...defs.filter((d: string) => d.includes('UNIQUE')),
      ...indexDefs.filter((d: string) => d.includes('UNIQUE')),
    ].filter((d: string) => d.includes('run_id') && d.includes('bank_code'));
    expect(uniqueCovering).toEqual([]);

    // The guard that actually exists is one level down, on the lines.
    const lineIndexes = await owner.query(
      `SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'disbursement_lines'`,
    );
    const obligationIndex = lineIndexes.rows.find((r: any) =>
      r.indexdef.includes('run_id') && r.indexdef.includes('UNIQUE'),
    );
    expect(obligationIndex).toBeDefined();
  });

  it('the batch row ALONE can be duplicated — the guard is the line index, not the batch', async () => {
    // Two overlapping transactions, running exactly the check the service
    // runs, then inserting exactly what the service inserts for the BATCH —
    // but stopping before the lines, because the lines are what carry the
    // unique index.
    const a = new pg.Client({ connectionString: APP_URL });
    const b = new pg.Client({ connectionString: APP_URL });
    await a.connect();
    await b.connect();

    try {
      await a.query('BEGIN');
      await a.query(`SELECT set_config('app.tenant_id', $1, true)`, [h.seeded.tenantId]);
      await b.query('BEGIN');
      await b.query(`SELECT set_config('app.tenant_id', $1, true)`, [h.seeded.tenantId]);

      const check = `SELECT id, status FROM disbursement_batches
                       WHERE tenant_id = $1 AND run_id = $2 AND bank_code = $3
                         AND status IN ('GENERATED','SENT','CONFIRMED') LIMIT 1`;
      const checkA = await a.query(check, [h.seeded.tenantId, orphanRunId, 'ICICI']);
      const checkB = await b.query(check, [h.seeded.tenantId, orphanRunId, 'ICICI']);
      // Both transactions see "no live batch".
      expect(checkA.rows.length).toBe(0);
      expect(checkB.rows.length).toBe(0);

      const insert = `INSERT INTO disbursement_batches
                        (tenant_id, run_id, bank_code, format, status,
                         control_total_paisa, file_hash, file_content, created_by)
                      VALUES ($1, $2, 'ICICI', 'ICICI', 'GENERATED', 1,
                              repeat('a', 64), 'file', $3)`;
      await a.query(insert, [h.seeded.tenantId, orphanRunId, h.seeded.user1]);
      await b.query(insert, [h.seeded.tenantId, orphanRunId, h.seeded.user1]);
      await a.query('COMMIT');
      await b.query('COMMIT');

      const live = await owner.query(
        `SELECT id FROM disbursement_batches
          WHERE tenant_id = $1 AND run_id = $2 AND bank_code = 'ICICI'
            AND status IN ('GENERATED','SENT','CONFIRMED')`,
        [h.seeded.tenantId, orphanRunId],
      );
      // The batch table itself is unprotected: two live payment instructions
      // for the same payroll.
      expect(live.rows.length).toBe(2);

      // The LINES are what save it: the partial unique index on
      // (tenant_id, run_id, employee_id) refuses the second instruction.
      const lineInsert = `INSERT INTO disbursement_lines
                            (tenant_id, batch_id, run_id, employee_id,
                             account_number_masked, ifsc, amount_paisa, status)
                          VALUES ($1, $2, $3, $4, '****9012', 'HDFC0001234', 1, 'PENDING')`;
      await a.query('BEGIN');
      await a.query(`SELECT set_config('app.tenant_id', $1, true)`, [h.seeded.tenantId]);
      await a.query(lineInsert, [h.seeded.tenantId, live.rows[0].id, orphanRunId, employeeIds[0]]);
      await a.query('COMMIT');

      await b.query('BEGIN');
      await b.query(`SELECT set_config('app.tenant_id', $1, true)`, [h.seeded.tenantId]);
      await expect(
        b.query(lineInsert, [h.seeded.tenantId, live.rows[1].id, orphanRunId, employeeIds[0]]),
      ).rejects.toThrow(/duplicate key/i);
      await b.query('ROLLBACK');

      // Leave the run in the state a rolled-back race leaves behind: one
      // batch whose lines are still PENDING, and the batch itself not live.
      await owner.query(
        `DELETE FROM disbursement_lines WHERE tenant_id = $1 AND batch_id = $2`,
        [h.seeded.tenantId, live.rows[0].id],
      );
      await owner.query(
        `UPDATE disbursement_batches SET status = 'FAILED' WHERE tenant_id = $1 AND id = $2`,
        [h.seeded.tenantId, live.rows[0].id],
      );
      await owner.query(
        `INSERT INTO disbursement_lines
           (tenant_id, batch_id, run_id, employee_id, account_number_masked, ifsc, amount_paisa, status)
         VALUES ($1, $2, $3, $4, '****9012', 'HDFC0001234', 1, 'PENDING')`,
        [h.seeded.tenantId, live.rows[0].id, orphanRunId, employeeIds[0]],
      );
      await owner.query(
        `DELETE FROM disbursement_batches WHERE tenant_id = $1 AND id = $2`,
        [h.seeded.tenantId, live.rows[1].id],
      );
    } finally {
      await a.query('ROLLBACK').catch(() => undefined);
      await b.query('ROLLBACK').catch(() => undefined);
      await a.end().catch(() => undefined);
      await b.end().catch(() => undefined);
    }
  });

  it('two concurrent bank-file requests leave exactly ONE live batch', async () => {
    const attempts = await Promise.all(
      Array.from({ length: 6 }, () =>
        h.call('/v1/bank-files', {
          method: 'POST',
          userId: h.seeded.user1,
          roles: ['payroll.bank'],
          body: { runId: raceRunId, format: 'CSV' },
        }),
      ),
    );
    console.log(
      `[adversarial] bank race statuses: ${attempts.map((a) => a.status).join(',')}`,
    );

    const batches = await owner.query(
      `SELECT id, status, control_total_paisa FROM disbursement_batches
        WHERE tenant_id = $1 AND run_id = $2 AND bank_code = 'CSV'
          AND status IN ('GENERATED','SENT','CONFIRMED')`,
      [h.seeded.tenantId, raceRunId],
    );
    // The payroll is NOT paid twice: exactly one live payment instruction.
    expect(batches.rows.length).toBe(1);

    const lines = await owner.query(
      `SELECT count(*)::int AS n FROM disbursement_lines
        WHERE tenant_id = $1 AND run_id = $2 AND batch_id = ANY($3::uuid[])`,
      [h.seeded.tenantId, raceRunId, batches.rows.map((b: any) => b.id)],
    );
    // Two employees, one line each — NOT two per employee.
    expect(lines.rows[0].n).toBe(2);
  });

  it('a bank file that cannot be regenerated says WHY, not "unique constraint violated"', async () => {
    // The state a rolled-back race leaves behind: the batch is gone but its
    // PENDING line still occupies the (tenant, run, employee) obligation
    // index. The service's own check finds no live batch, so it tries to
    // generate — and the line insert collides.
    const attempt = await h.call('/v1/bank-files', {
      method: 'POST',
      userId: h.seeded.user1,
      roles: ['payroll.bank'],
      body: { runId: orphanRunId, format: 'ICICI' },
    });

    // EXPECTED: the service's own answer — the bank file for this run and
    // bank already exists, or a clear reason why it cannot be built.
    // OBSERVED: a 409 carrying the raw Postgres error, which names an
    // internal index and tells the operator nothing about the payroll.
    expect(attempt.status).toBe(400);
    expect(String(attempt.json?.message ?? '')).toMatch(/already exists|bank file/i);
    expect(attempt.text).not.toMatch(/unique constraint/i);
  });
});
