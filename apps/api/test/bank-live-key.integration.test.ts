/**
 * One LIVE payment instruction per (run, bank), and ONE answer when there
 * cannot be one.
 *
 * The defect this pins: the service checked for a live bank file and then
 * inserted one, so two overlapping requests could both pass the check. The
 * loser aborted on the LINES table and the operator was told about a database
 * constraint - a 409 naming an internal index - while the sequential case
 * answered 400 with the service's own reason. The same logical condition, two
 * different answers.
 *
 * What is proved here:
 *   1. the DATABASE refuses a second live instruction for the same run and
 *      bank (disbursement_batches_live_uq), so the check is a fast path and
 *      not the only guard;
 *   2. a batch that leaves the live set RELEASES the key, so the run can be
 *      paid again;
 *   3. six concurrent requests leave exactly one bank file, and every
 *      refusal is the same 400 with the same reason - no constraint name, no
 *      409.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { AppModule } from '../src/app.module.js';
import { testUserId } from './test-ids.js';

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';

const owner = new pg.Client({ connectionString: OWNER_URL });

let app: INestApplication;
let baseUrl: string;
let tenant: string;
let user: string;
let runId: string;
let employee: string;

async function call(path: string, options: any = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (options.tenantId) headers['x-tenant-id'] = options.tenantId;
  if (options.userId) headers['x-user-id'] = options.userId;
  if (options.roles) headers['x-roles'] = options.roles.join(',');
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  return { status: response.status, text, json: text.length > 0 ? JSON.parse(text) : null };
}

/** A batch row, written the way the service writes one. */
const insertBatch = `
  INSERT INTO disbursement_batches
    (id, tenant_id, run_id, bank_code, format, status,
     control_total_paisa, file_hash, file_content, created_by, live_key)
  VALUES ($1, $2, $3, 'CSV', 'CSV', 'GENERATED', 1,
          repeat('a', 64), 'file', $4, $5)`;

beforeAll(async () => {
  await owner.connect();
  tenant = (await owner.query(`SELECT provision_tenant('it_bank_live_key') AS id`)).rows[0].id;
  user = testUserId(tenant, 1);

  const entity = (
    await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'Live Key Ltd') RETURNING id`, [tenant])
  ).rows[0].id;
  const location = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code)
       VALUES ($1,$2,'Pune','MH') RETURNING id`,
      [tenant, entity],
    )
  ).rows[0].id;
  employee = (
    await owner.query(
      `INSERT INTO employees
         (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, status, statutory_flags)
       VALUES ($1,'LK-E1','Live Key Employee','1990-01-01','MALE','2020-01-01',$2,'ACTIVE','{}'::jsonb)
       RETURNING id`,
      [tenant, location],
    )
  ).rows[0].id;
  await owner.query(
    `INSERT INTO employee_bank_accounts
       (tenant_id, employee_id, account_holder, account_number, ifsc, bank_name, is_primary, status, valid_from)
     VALUES ($1,$2,'Live Key Employee','123456789012','HDFC0001234','HDFC Bank',true,'ACTIVE','2026-01-01')`,
    [tenant, employee],
  );

  const period = (
    await owner.query(
      `INSERT INTO payroll_periods (tenant_id, year, month, start_date, end_date)
       VALUES ($1,2026,9,'2026-09-01','2026-09-30') RETURNING id`,
      [tenant],
    )
  ).rows[0].id;
  runId = (
    await owner.query(
      `INSERT INTO payroll_runs (tenant_id, period_id, entity_id, status, engine_version)
       VALUES ($1,$2,$3,'APPROVED','test') RETURNING id`,
      [tenant, period, entity],
    )
  ).rows[0].id;
  await owner.query(
    `INSERT INTO payroll_statements (tenant_id, run_id, employee_id, gross_paisa, deductions_paisa, net_paisa, output_hash)
     VALUES ($1,$2,$3,2000000,0,2000000,'h')`,
    [tenant, runId, employee],
  );

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 60_000);

afterAll(async () => {
  await app?.close();
  await owner.query('SELECT purge_tenant($1)', [tenant]);
  await owner.end();
}, 60_000);

describe('the live payment instruction', () => {
  it('the database refuses a second live instruction for the same run and bank', async () => {
    const key = `${runId}:CSV`;
    await owner.query(insertBatch, [
      '11111111-1111-4111-8111-111111111111',
      tenant,
      runId,
      user,
      key,
    ]);

    // The same run, the same bank, the same live key: refused by the DATABASE.
    await expect(
      owner.query(insertBatch, [
        '22222222-2222-4222-8222-222222222222',
        tenant,
        runId,
        user,
        key,
      ]),
    ).rejects.toThrow(/disbursement_batches_live_uq/);

    // The tenant's own view: still one live instruction.
    const live = await owner.query(
      `SELECT count(*)::int AS n FROM disbursement_batches
        WHERE tenant_id = $1 AND run_id = $2 AND live_key IS NOT NULL`,
      [tenant, runId],
    );
    expect(live.rows[0].n).toBe(1);
  });

  it('a batch that leaves the live set releases the key, so the run can be paid again', async () => {
    // The batch the first test wrote is FAILED: it no longer holds the run's
    // payment instruction, and the key must go with it.
    await owner.query(
      `UPDATE disbursement_batches SET status = 'FAILED'
        WHERE tenant_id = $1 AND id = '11111111-1111-4111-8111-111111111111'`,
      [tenant],
    );
    const released = await owner.query(
      `SELECT live_key FROM disbursement_batches
        WHERE tenant_id = $1 AND id = '11111111-1111-4111-8111-111111111111'`,
      [tenant],
    );
    expect(released.rows[0].live_key).toBeNull();

    // And the key is free again.
    await owner.query(insertBatch, [
      '33333333-3333-4333-8333-333333333333',
      tenant,
      runId,
      user,
      `${runId}:CSV`,
    ]);
    const live = await owner.query(
      `SELECT count(*)::int AS n FROM disbursement_batches
        WHERE tenant_id = $1 AND run_id = $2 AND live_key IS NOT NULL`,
      [tenant, runId],
    );
    expect(live.rows[0].n).toBe(1);
  });

  it('six concurrent requests leave ONE bank file and the same answer for the rest', async () => {
    // The run of the previous tests already holds a live instruction, so the
    // race below starts from a clean slate.
    await owner.query(
      `UPDATE disbursement_batches SET status = 'FAILED'
        WHERE tenant_id = $1 AND run_id = $2`,
      [tenant, runId],
    );

    const attempts = await Promise.all(
      Array.from({ length: 6 }, () =>
        call('/v1/bank-files', {
          method: 'POST',
          tenantId: tenant,
          userId: user,
          roles: ['payroll.bank'],
          body: { runId, format: 'CSV' },
        }),
      ),
    );

    const created = attempts.filter((attempt) => attempt.status === 201);
    const refused = attempts.filter((attempt) => attempt.status === 400);
    expect(created).toHaveLength(1);
    expect(refused).toHaveLength(5);

    // EVERY refusal says the same thing, and says it in the service's words:
    // no status code that means "your request conflicted with an internal
    // index", and no constraint name.
    for (const attempt of refused) {
      expect(String(attempt.json?.message ?? '')).toMatch(/already exists/i);
      expect(attempt.text).not.toMatch(/unique constraint/i);
      expect(attempt.text).not.toMatch(/duplicate key/i);
    }

    // And the money is safe: one live instruction, one line per employee.
    const batches = await owner.query(
      `SELECT id FROM disbursement_batches
        WHERE tenant_id = $1 AND run_id = $2 AND status IN ('GENERATED','SENT','CONFIRMED')`,
      [tenant, runId],
    );
    expect(batches.rows).toHaveLength(1);
    const lines = await owner.query(
      `SELECT count(*)::int AS n FROM disbursement_lines
        WHERE tenant_id = $1 AND run_id = $2`,
      [tenant, runId],
    );
    expect(lines.rows[0].n).toBe(1);
  });
});
