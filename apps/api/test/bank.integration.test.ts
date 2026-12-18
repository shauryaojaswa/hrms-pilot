/**
 * The disbursement chain against the LIVE Postgres 17 container.
 *
 * It proves the money path end to end: an approved run becomes a bank file,
 * the file cannot be sent by the person who built it (maker-checker), a
 * second person sends it, the bank confirms it, and the account numbers never
 * come back in full to a caller that is not allowed to see them.
 *
 * Requires: docker compose -f db/docker-compose.yml up -d
 *           npm run db:migrate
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

let USER_1: string;
let USER_2: string;

let app: INestApplication;
let baseUrl: string;
let tenant: string;
let employee: string;
/** The file the first test built, used by the maker-checker test. */
let batch: { id: string; lines: { id: string; amountPaisa: string }[] };

async function call(
  path: string,
  options: { method?: string; userId?: string; roles?: string[]; body?: unknown } = {},
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  headers['x-tenant-id'] = tenant;
  if (options.userId) headers['x-user-id'] = options.userId;
  if (options.roles) headers['x-roles'] = options.roles.join(',');
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  return { status: response.status, json: text.length > 0 ? JSON.parse(text) : null };
}

beforeAll(async () => {
  await owner.connect();
  tenant = (await owner.query(`SELECT provision_tenant('it_bank_a') AS id`)).rows[0].id;
  // This file's own users, derived from the tenant: no two test files claim
  // the same id, so they cannot quietly interfere with each other.
  USER_1 = testUserId(tenant, 1);
  USER_2 = testUserId(tenant, 2);

  const entity = (
    await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'Bank Test Ltd') RETURNING id`, [tenant])
  ).rows[0].id;
  const location = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code)
       VALUES ($1, $2, 'Bank Test Location', 'MH') RETURNING id`,
      [tenant, entity],
    )
  ).rows[0].id;
  employee = (
    await owner.query(
      `INSERT INTO employees
         (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, status, statutory_flags)
       VALUES ($1, 'BT-E1', 'Bank Test Employee', '1990-01-01', 'MALE', '2026-05-01', $2, 'ACTIVE',
               '{"pf": true, "pfEps": true, "esi": false, "bonusDaysWorkedInYear": 240}'::jsonb)
       RETURNING id`,
      [tenant, location],
    )
  ).rows[0].id;
  const structure = (
    await owner.query(
      `INSERT INTO salary_structures (tenant_id, name, status) VALUES ($1, 'Bank Standard', 'PUBLISHED') RETURNING id`,
      [tenant],
    )
  ).rows[0].id;
  await owner.query(
    `INSERT INTO employee_salary_versions
       (tenant_id, employee_id, structure_id, ctc_paisa, components, valid_from)
     VALUES ($1, $2, $3, '24000000', $4::jsonb, '2026-05-01')`,
    [
      tenant,
      employee,
      structure,
      JSON.stringify({
        components: [
          {
            code: 'BASIC',
            name: 'Basic',
            kind: 'EARNING',
            source: 'FIXED',
            rounding: 'PAISE_HALF_UP',
            prorate: true,
            balancing: false,
            character: 'BASIC',
            exemptUnder: 'NONE',
          },
          {
            code: 'SPECIAL_ALLOWANCE',
            name: 'Special allowance',
            kind: 'EARNING',
            source: 'FIXED',
            rounding: 'PAISE_HALF_UP',
            prorate: true,
            balancing: false,
            character: 'SPECIAL_ALLOWANCE',
            exemptUnder: 'NONE',
          },
        ],
        monthly: { BASIC: '12000000', SPECIAL_ALLOWANCE: '12000000' },
      }),
    ],
  );
  // A month of attendance: the engine refuses a sheet that does not cover
  // every day the employee was in service.
  for (let day = 1; day <= 31; day++) {
    await owner.query(
      `INSERT INTO attendance_days
         (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version)
       VALUES ($1, $2, $3, 'PRESENT', 480, 0, 'test')`,
      [tenant, employee, `2026-05-${String(day).padStart(2, '0')}`],
    );
  }

  app = await NestFactory.create(AppModule, { logger: false });
  await app.listen(0);
  const address = app.getHttpServer().address() as { port: number };
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 60_000);

afterAll(async () => {
  await owner.query('SELECT purge_tenant($1)', [tenant]).catch(() => undefined);
  await app?.close();
  await owner.end();
});

describe('bank disbursement', () => {
  it('turns an approved run into a bank file', async () => {
    const run = await call('/v1/payroll/runs?sync=true', {
      method: 'POST',
      userId: USER_1,
      roles: ['payroll.run'],
      body: {
        period: { periodStart: '2026-05-01', periodEnd: '2026-05-31', financialYear: '2026-27' },
        employeeIds: [employee],
      },
    });
    expect(run.status, JSON.stringify(run.json)).toBe(201);
    const runId = run.json.runId;

    // Warnings have to be acknowledged before the run can be approved.
    const detail = await call(`/v1/payroll/runs/${runId}`, {
      userId: USER_1,
      roles: ['payroll.view'],
    });
    const warningCodes = [
      ...new Set((detail.json.run?.warnings ?? []).map((w: any) => String(w.code))),
    ];
    const approved = await call(`/v1/payroll/runs/${runId}/approve`, {
      method: 'POST',
      userId: USER_2,
      roles: ['payroll.approve'],
      body: { acknowledgedWarnings: warningCodes },
    });
    expect(approved.status, JSON.stringify(approved.json)).toBe(201);

    // The employee needs an ACTIVE primary bank account.
    const account = await call(`/v1/employees/${employee}/bank-accounts`, {
      method: 'POST',
      userId: USER_1,
      roles: ['hr.write'],
      body: {
        accountHolder: 'Bank Test Employee',
        accountNumber: '123456789012',
        ifsc: 'HDFC0001234',
        bankName: 'HDFC Bank',
        isPrimary: true,
      },
    });
    expect(account.status, JSON.stringify(account.json)).toBe(201);
    // The number never comes back in full.
    expect(account.json.accountNumberMasked).toBe('****9012');
    expect(JSON.stringify(account.json)).not.toContain('123456789012');

    const accountApproved = await call(
      `/v1/employees/${employee}/bank-accounts/${account.json.id}/approve`,
      { method: 'POST', userId: USER_2, roles: ['hr.write'] },
    );
    expect(accountApproved.status, JSON.stringify(accountApproved.json)).toBe(201);
    expect(accountApproved.json.status).toBe('ACTIVE');

    const file = await call('/v1/bank-files', {
      method: 'POST',
      userId: USER_1,
      roles: ['payroll.bank'],
      body: { runId, format: 'CSV' },
    });
    expect(file.status, JSON.stringify(file.json)).toBe(201);
    expect(file.json.batch.status).toBe('GENERATED');
    expect(file.json.lines).toHaveLength(1);
    // Masked, whatever the convention: only the last four digits survive.
    expect(file.json.lines[0].accountNumberMasked).toMatch(/^[*X]+9012$/);
    // The control total is the money that leaves the bank.
    expect(file.json.batch.controlTotalPaise).toBe(file.json.lines[0].amountPaisa);
    expect(Number(file.json.lines[0].amountPaisa)).toBeGreaterThan(0);

    batch = { id: file.json.batch.id, lines: file.json.lines };
  });

  it('will not let the person who built the file send it', async () => {
    const batchId = batch.id;
    const lineId = batch.lines[0]!.id;

    // The file may not leave the building before the bank has confirmed the
    // layout: the format is ours until then.
    const blocked = await call(`/v1/bank-files/${batchId}/send`, {
      method: 'POST',
      userId: USER_2,
      roles: ['payroll.bank'],
    });
    expect(blocked.status).toBe(403);
    expect(String(blocked.json?.message ?? '')).toMatch(/bank_payment|confirmed the file layout/i);

    // The tenant switches the payment on - the bank has confirmed the format.
    await owner.query(
      `UPDATE tenants SET feature_flags = jsonb_set(feature_flags, '{bank_payment}', 'true'::jsonb) WHERE id = $1`,
      [tenant],
    );

    // The generator cannot send their own file: one actor who can both build
    // and send is one actor who can pay the payroll without a second pair of
    // eyes.
    const selfSend = await call(`/v1/bank-files/${batchId}/send`, {
      method: 'POST',
      userId: USER_1,
      roles: ['payroll.bank'],
    });
    expect(selfSend.status).toBe(400);
    expect(String(selfSend.json?.message ?? '')).toMatch(/different user/i);

    // A second person sends it.
    const sent = await call(`/v1/bank-files/${batchId}/send`, {
      method: 'POST',
      userId: USER_2,
      roles: ['payroll.bank'],
    });
    expect(sent.status, JSON.stringify(sent.json)).toBe(201);
    expect(sent.json.batch.status).toBe('SENT');

    // The bank's confirmation is the only path to CONFIRMED.
    const confirmed = await call(`/v1/bank-files/${batchId}/confirm`, {
      method: 'POST',
      userId: USER_2,
      roles: ['payroll.bank'],
      body: { bankReferences: [{ lineId, reference: 'UTR-0001' }] },
    });
    expect(confirmed.status, JSON.stringify(confirmed.json)).toBe(201);
    expect(confirmed.json.batch.status).toBe('CONFIRMED');
    expect(confirmed.json.lines[0].bankReference).toBe('UTR-0001');
  });

  it('never returns the full account number to a caller that may not see it', async () => {
    const batchId = batch.id;

    const asViewer = await call(`/v1/bank-files/${batchId}`, {
      userId: USER_1,
      roles: ['payroll.view'],
    });
    expect(asViewer.status).toBe(200);
    expect(JSON.stringify(asViewer.json)).not.toContain('123456789012');
    expect(asViewer.json.fileContent ?? null).toBeNull();
  });
});
