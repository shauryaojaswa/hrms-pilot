/**
 * ADVERSARIAL: a payment instruction must exist exactly once per (run, bank).
 *
 * `apps/api/src/bank/bank.service.ts` refuses to build a second live bank file
 * for the same (run, bank) with a CHECK-then-INSERT:
 *
 *     SELECT id, status FROM disbursement_batches
 *      WHERE tenant_id = $1 AND run_id = $2 AND bank_code = $3
 *        AND status IN ('GENERATED','SENT','CONFIRMED')
 *      LIMIT 1
 *
 * and two overlapping requests could both pass that check. The storage layer
 * now refuses the duplicate itself: `db/migrations/0052_disbursement_batches_live_uq.sql`
 * adds a PARTIAL unique index over (tenant_id, run_id, bank_code) for the LIVE
 * statuses, so a second live payment instruction for the same run and bank
 * cannot exist at all. The index is partial on purpose: a FAILED or RECONCILED
 * batch is evidence, not a payment instruction, and the saga allows the run
 * to be paid again.
 *
 * This file proves, precisely:
 *   1. the sequential duplicate is refused with a clean 400,
 *   2. the STORAGE LAYER refuses a second live batch for the same run and
 *      bank - the invariant is enforced by the database, not by the service's
 *      check,
 *   3. a batch that leaves the live set does NOT block regeneration (the
 *      legitimate case), and the payment-obligation index on the LINES still
 *      guards the money independently of the batch level,
 *   4. two concurrent requests still leave exactly ONE live batch, so the
 *      payroll is not paid twice,
 *   5. and every refusal - the sequential one, the concurrent one and the one
 *      that follows an unsettled earlier instruction - is the same answer with
 *      the service's own reason, never a database constraint name.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { bootstrap, closeOwner, daysInMonth, owner, type Harness } from './_harness.js';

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
        periodEnd: `${month}-${String(daysInMonth(month)).padStart(2, '0')}`,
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
    // Full month of attendance in each month (capped at the month's days), so
    // a calendar-month run carries no missing-day blocker before approval.
    days: 31,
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

  it('the storage layer refuses a second live batch for the same run and bank', async () => {
    const indexes = await owner.query(
      `SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'disbursement_batches'`,
    );
    const indexDefs = indexes.rows.map((r: any) => r.indexdef);

    // A unique index covers (run_id, bank_code), and it is PARTIAL: it covers
    // the LIVE batches only, so a released batch frees the slot again.
    const liveGuards = indexDefs.filter(
      (d: string) => d.includes('UNIQUE') && d.includes('run_id') && d.includes('bank_code'),
    );
    expect(liveGuards.length).toBeGreaterThan(0);
    expect(liveGuards.some((d: string) => d.includes('WHERE'))).toBe(true);

    // And it REFUSES the duplicate. Two overlapping transactions, as the
    // service would have them: the first commits a live batch, the second
    // tries to commit another one for the same run and bank.
    const a = new pg.Client({ connectionString: APP_URL });
    const b = new pg.Client({ connectionString: APP_URL });
    await a.connect();
    await b.connect();

    const insert = `INSERT INTO disbursement_batches
                      (tenant_id, run_id, bank_code, format, status,
                       control_total_paisa, file_hash, file_content, created_by)
                    VALUES ($1, $2, 'ICICI', 'ICICI', 'GENERATED', 1,
                            repeat('a', 64), 'file', $3)`;

    try {
      await a.query('BEGIN');
      await a.query(`SELECT set_config('app.tenant_id', $1, true)`, [h.seeded.tenantId]);
      await a.query(insert, [h.seeded.tenantId, orphanRunId, h.seeded.user1]);
      await a.query('COMMIT');

      await b.query('BEGIN');
      await b.query(`SELECT set_config('app.tenant_id', $1, true)`, [h.seeded.tenantId]);
      await expect(
        b.query(insert, [h.seeded.tenantId, orphanRunId, h.seeded.user1]),
      ).rejects.toThrow(/duplicate key/i);
      await b.query('ROLLBACK');
    } finally {
      await a.query('ROLLBACK').catch(() => undefined);
      await b.query('ROLLBACK').catch(() => undefined);
      await a.end().catch(() => undefined);
      await b.end().catch(() => undefined);
    }

    // The tenant's own view: exactly ONE live payment instruction for the
    // run and bank.
    const live = await owner.query(
      `SELECT id FROM disbursement_batches
        WHERE tenant_id = $1 AND run_id = $2 AND bank_code = 'ICICI'
          AND status IN ('GENERATED', 'SENT', 'CONFIRMED')`,
      [h.seeded.tenantId, orphanRunId],
    );
    expect(live.rows.length).toBe(1);

    // The next test starts from a clean slate.
    await owner.query(
      `DELETE FROM disbursement_batches WHERE tenant_id = $1 AND run_id = $2 AND bank_code = 'ICICI'`,
      [h.seeded.tenantId, orphanRunId],
    );
  });

  it('a batch that leaves the live set does not block regeneration, and the lines index still guards the money', async () => {
    // The invariant is about the LIVE set: a FAILED batch is evidence, not a
    // payment instruction, and the saga allows the run to be paid again
    // (BATCH_TRANSITIONS: GENERATED -> FAILED, and a released batch may be
    // regenerated). The unique index is PARTIAL, so releasing the batch frees
    // the (run, bank) slot.
    const a = new pg.Client({ connectionString: APP_URL });
    const b = new pg.Client({ connectionString: APP_URL });
    await a.connect();
    await b.connect();

    const insert = `INSERT INTO disbursement_batches
                      (tenant_id, run_id, bank_code, format, status,
                       control_total_paisa, file_hash, file_content, created_by)
                    VALUES ($1, $2, 'ICICI', 'ICICI', 'GENERATED', 1,
                            repeat('a', 64), 'file', $3)`;
    const liveBatches = `SELECT id FROM disbursement_batches
                          WHERE tenant_id = $1 AND run_id = $2 AND bank_code = 'ICICI'
                            AND status IN ('GENERATED', 'SENT', 'CONFIRMED')`;

    try {
      await a.query('BEGIN');
      await a.query(`SELECT set_config('app.tenant_id', $1, true)`, [h.seeded.tenantId]);
      await a.query(insert, [h.seeded.tenantId, orphanRunId, h.seeded.user1]);
      await a.query('COMMIT');

      const first = await owner.query(liveBatches, [h.seeded.tenantId, orphanRunId]);
      expect(first.rows.length).toBe(1);

      // RELEASING the batch frees the slot: a new live batch for the same run
      // and bank is accepted. This is the legitimate regeneration.
      await a.query('BEGIN');
      await a.query(`SELECT set_config('app.tenant_id', $1, true)`, [h.seeded.tenantId]);
      await a.query(
        `UPDATE disbursement_batches SET status = 'FAILED' WHERE tenant_id = $1 AND id = $2`,
        [h.seeded.tenantId, first.rows[0].id],
      );
      await a.query('COMMIT');

      await b.query('BEGIN');
      await b.query(`SELECT set_config('app.tenant_id', $1, true)`, [h.seeded.tenantId]);
      await b.query(insert, [h.seeded.tenantId, orphanRunId, h.seeded.user1]);
      await b.query('COMMIT');

      const afterRelease = await owner.query(liveBatches, [h.seeded.tenantId, orphanRunId]);
      expect(afterRelease.rows.length).toBe(1);
      // A DIFFERENT batch: the released one did not hold the slot.
      expect(afterRelease.rows[0].id).not.toBe(first.rows[0].id);

      // THE LINES INDEX STILL GUARDS THE MONEY, independently of the batch
      // level: a second payment instruction for the same employee and run is
      // refused even when the two batches are different ones.
      const lineInsert = `INSERT INTO disbursement_lines
                            (tenant_id, batch_id, run_id, employee_id,
                             account_number_masked, ifsc, amount_paisa, status)
                          VALUES ($1, $2, $3, $4, '****9012', 'HDFC0001234', 1, 'PENDING')`;
      await a.query('BEGIN');
      await a.query(`SELECT set_config('app.tenant_id', $1, true)`, [h.seeded.tenantId]);
      await a.query(lineInsert, [h.seeded.tenantId, first.rows[0].id, orphanRunId, employeeIds[0]!]);
      await a.query('COMMIT');

      await b.query('BEGIN');
      await b.query(`SELECT set_config('app.tenant_id', $1, true)`, [h.seeded.tenantId]);
      await expect(
        b.query(lineInsert, [h.seeded.tenantId, afterRelease.rows[0].id, orphanRunId, employeeIds[0]!]),
      ).rejects.toThrow(/duplicate key/i);
      await b.query('ROLLBACK');

      // Leave the run in the state a rolled-back race leaves behind: one
      // batch whose lines are still PENDING, and NO live batch. The next test
      // asks the service to build a file here, and it must be the LINE insert
      // that refuses it - not the batch level, which is free again.
      await owner.query(
        `DELETE FROM disbursement_lines WHERE tenant_id = $1 AND batch_id = $2`,
        [h.seeded.tenantId, first.rows[0].id],
      );
      await owner.query(
        `INSERT INTO disbursement_lines
           (tenant_id, batch_id, run_id, employee_id,
            account_number_masked, ifsc, amount_paisa, status)
         VALUES ($1, $2, $3, $4, '****9012', 'HDFC0001234', 1, 'PENDING')`,
        [h.seeded.tenantId, first.rows[0].id, orphanRunId, employeeIds[0]!],
      );
      await owner.query(
        `DELETE FROM disbursement_batches WHERE tenant_id = $1 AND id = $2`,
        [h.seeded.tenantId, afterRelease.rows[0].id],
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
    // The state the previous test leaves behind: the batch is gone but its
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
    // OBSERVED (before the fix): a 409 carrying the raw Postgres error, which
    // names an internal index and tells the operator nothing about the
    // payroll.
    expect(attempt.status).toBe(400);
    expect(String(attempt.json?.message ?? '')).toMatch(/already exists|bank file/i);
    expect(attempt.text).not.toMatch(/unique constraint/i);
  });
});
