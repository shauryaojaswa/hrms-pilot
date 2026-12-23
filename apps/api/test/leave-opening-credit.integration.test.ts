/**
 * Opening leave balances (maker-checker) and the company monthly credit rule,
 * over HTTP against a real database.
 *
 * Proven here:
 *   • a proposed opening import stages NOTHING in the ledger until approved;
 *   • the proposer cannot approve their own batch (maker-checker), and the
 *     refusal leaves the batch PENDING with no ledger row;
 *   • a second person's approval credits exact 2-decimal quantities once;
 *   • two simultaneous approvals of one batch resolve to exactly one apply;
 *   • a second batch for the same employee+type is refused a second opening
 *     credit (ALREADY_OPENING), so a balance is never doubled;
 *   • cross-tenant batch ids are 404, hr.view cannot propose, bad day counts
 *     write nothing;
 *   • the company rule (1.25 PL / 1 CL a month) is what accrual credits when
 *     asked for it, idempotently and once under concurrency, while the
 *     default accrual keeps annual_quota / 12.
 *
 * The tenants are this file's own (`it_lop_*`) and are purged afterwards.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { AppModule } from '../src/app.module.js';
import { testUserId } from './test-ids.js';

const OWNER_URL = process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const owner = new pg.Client({ connectionString: OWNER_URL });
let app: INestApplication;
let baseUrl: string;
let tenantA: string;
let tenantB: string;
let employee1: string;
let employee2: string;
let employee3: string;
let userA: string;
let userB: string;
let userC: string;
let plTypeId: string;
let clTypeId: string;

const TENANT_NAMES = ['it_lop_tenant_a', 'it_lop_tenant_b'];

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
  return { status: response.status, json: text.length > 0 ? JSON.parse(text) : null };
}

/** Sum of the ledger for one employee and leave type (optionally one reference type/day). */
async function ledgerSum(
  employeeId: string,
  leaveTypeId: string,
  referenceType?: string,
  day?: string,
): Promise<number> {
  const r = await owner.query(
    `SELECT COALESCE(SUM(qty), 0) AS qty FROM leave_ledger
      WHERE tenant_id=$1 AND employee_id=$2 AND leave_type_id=$3
        ${referenceType ? 'AND reference_type=$4' : ''}
        ${day ? `AND day_date=$5` : ''}`,
    referenceType
      ? day
        ? [tenantA, employeeId, leaveTypeId, referenceType, day]
        : [tenantA, employeeId, leaveTypeId, referenceType]
      : [tenantA, employeeId, leaveTypeId],
  );
  return Number(r.rows[0].qty);
}

async function openingRows(employeeId: string, leaveTypeId: string): Promise<number> {
  const r = await owner.query(
    `SELECT count(*) AS n FROM leave_ledger
      WHERE tenant_id=$1 AND employee_id=$2 AND leave_type_id=$3 AND reference_type='OPENING_BALANCE'`,
    [tenantA, employeeId, leaveTypeId],
  );
  return Number(r.rows[0].n);
}

async function batchStatus(batchId: string): Promise<string> {
  const r = await owner.query(`SELECT status FROM leave_opening_imports WHERE tenant_id=$1 AND id=$2`, [tenantA, batchId]);
  return r.rows[0]?.status;
}

async function batchCount(): Promise<number> {
  const r = await owner.query(`SELECT count(*) AS n FROM leave_opening_imports WHERE tenant_id=$1`, [tenantA]);
  return Number(r.rows[0].n);
}

beforeAll(async () => {
  await owner.connect();
  // A failed earlier run may have left its tenants behind; purge by name so a
  // re-run starts clean (the same cleanup this file promises in afterAll).
  const leftovers = await owner.query(`SELECT id FROM tenants WHERE name = ANY($1::text[])`, [TENANT_NAMES]);
  for (const row of leftovers.rows) await owner.query('SELECT purge_tenant($1)', [row.id]);

  tenantA = (await owner.query(`SELECT provision_tenant('it_lop_tenant_a') AS id`)).rows[0].id;
  tenantB = (await owner.query(`SELECT provision_tenant('it_lop_tenant_b') AS id`)).rows[0].id;
  userA = testUserId(tenantA, 1);
  userB = testUserId(tenantA, 2);
  userC = testUserId(tenantA, 3);

  const entity = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'LOP') RETURNING id`, [tenantA])).rows[0].id;
  const location = (await owner.query(`INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'LOP Mumbai','MH') RETURNING id`, [tenantA, entity])).rows[0].id;
  const employee = async (code: string) =>
    (
      await owner.query(
        `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id)
         VALUES ($1,$2,$3,'1990-01-01','MALE','2026-01-01',$4) RETURNING id`,
        [tenantA, code, `Opening Employee ${code}`, location],
      )
    ).rows[0].id;
  employee1 = await employee('LOP-E1');
  employee2 = await employee('LOP-E2');
  employee3 = await employee('LOP-E3');

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;

  // Two types, MONTHLY, quota 12: the default accrual would credit 1 each, so
  // a company-rule credit of 1.25 for PL is visibly different from the default.
  const pl = await call('/v1/leave/types', {
    method: 'POST', tenantId: tenantA, userId: userA, roles: ['hr.write'],
    body: { code: 'PL', name: 'Privilege Leave', leaveKind: 'EARNED', annualQuota: 12, accrualFrequency: 'MONTHLY' },
  });
  expect(pl.status, JSON.stringify(pl.json)).toBe(201);
  plTypeId = pl.json.id;
  const cl = await call('/v1/leave/types', {
    method: 'POST', tenantId: tenantA, userId: userA, roles: ['hr.write'],
    body: { code: 'CL', name: 'Casual Leave', leaveKind: 'CASUAL', annualQuota: 12, accrualFrequency: 'MONTHLY' },
  });
  expect(cl.status, JSON.stringify(cl.json)).toBe(201);
  clTypeId = cl.json.id;
}, 60_000);

afterAll(async () => {
  await app?.close();
  for (const tenantId of [tenantA, tenantB]) {
    if (tenantId) await owner.query('SELECT purge_tenant($1)', [tenantId]);
  }
  // The purge is the cleanup promise: assert it really left nothing behind.
  const left = await owner.query(`SELECT count(*) AS n FROM tenants WHERE name = ANY($1::text[])`, [TENANT_NAMES]);
  expect(Number(left.rows[0].n)).toBe(0);
  await owner.end();
}, 60_000);

describe('opening balances and the monthly credit rule', () => {
  let batch1: string;
  let batch2: string;
  let batch3: string;

  it('proposes opening balances for 2 employees as a PENDING batch and posts nothing yet', async () => {
    const res = await call('/v1/leave/opening-balances', {
      method: 'POST', tenantId: tenantA, userId: userA, roles: ['hr.write'],
      body: {
        note: 'Migration from the owner sheet',
        items: [
          { employeeCode: 'LOP-E1', leaveTypeCode: 'PL', days: 12.5 },
          { employeeCode: 'LOP-E1', leaveTypeCode: 'CL', days: 7.25 },
          { employeeCode: 'LOP-E2', leaveTypeCode: 'pl', days: 12.5 },
          { employeeCode: 'LOP-E2', leaveTypeCode: 'CL', days: '7.25' },
        ],
      },
    });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    expect(res.json.status).toBe('PENDING');
    expect(res.json.count).toBe(4);
    expect(res.json.items).toHaveLength(4);
    batch1 = res.json.batchId;
    expect(await batchStatus(batch1)).toBe('PENDING');
    const staged = await owner.query(`SELECT count(*) AS n FROM leave_opening_import_rows WHERE tenant_id=$1 AND batch_id=$2`, [tenantA, batch1]);
    expect(Number(staged.rows[0].n)).toBe(4);
    // Nothing reaches the ledger before approval.
    expect(await openingRows(employee1, plTypeId)).toBe(0);
    expect(await openingRows(employee1, clTypeId)).toBe(0);
  });

  it('refuses the proposer approving their own batch (maker-checker) and writes nothing', async () => {
    const res = await call(`/v1/leave/opening-balances/${batch1}/approve`, {
      method: 'POST', tenantId: tenantA, userId: userA, roles: ['hr.write'],
    });
    expect(res.status).toBe(400);
    expect(String(res.json?.message ?? '')).toMatch(/Maker-checker/);
    // The exception rolled the whole transaction back: still PENDING, no credit.
    expect(await batchStatus(batch1)).toBe('PENDING');
    expect(await openingRows(employee1, plTypeId)).toBe(0);
    expect(await openingRows(employee1, clTypeId)).toBe(0);
  });

  it('a second person approves it, crediting the exact 2-decimal quantities once', async () => {
    const res = await call(`/v1/leave/opening-balances/${batch1}/approve`, {
      method: 'POST', tenantId: tenantA, userId: userB, roles: ['hr.write'],
    });
    expect([200, 201]).toContain(res.status);
    expect(res.json).toMatchObject({ status: 'APPLIED', alreadyApplied: false, creditedCount: 4, skippedExisting: 0 });
    expect(await batchStatus(batch1)).toBe('APPLIED');
    expect(await ledgerSum(employee1, plTypeId)).toBe(12.5);
    expect(await ledgerSum(employee1, clTypeId)).toBe(7.25);
    expect(await ledgerSum(employee2, plTypeId)).toBe(12.5);
    expect(await ledgerSum(employee2, clTypeId)).toBe(7.25);

    // The ordinary balance endpoint sees the same numbers - its shape is
    // untouched (an array of { leaveType, balanceDays }).
    const balance = await call(`/v1/leave/balance?employeeId=${employee1}&leaveTypeId=${plTypeId}`, {
      tenantId: tenantA, userId: userB, roles: ['hr.view'],
    });
    expect(balance.status).toBe(200);
    expect(balance.json[0].balanceDays).toBe(12.5);

    // The breakdown reads opening/credit/availed/closing from the ledger.
    const breakdown = await call(`/v1/leave/summary-breakdown?employeeId=${employee1}`, {
      tenantId: tenantA, userId: userB, roles: ['hr.view'],
    });
    expect(breakdown.status).toBe(200);
    const pl = breakdown.json.find((row: any) => row.leaveTypeCode === 'PL');
    expect(pl).toMatchObject({ opening: 12.5, credited: 0, availed: 0, closing: 12.5 });
  });

  it('two simultaneous approvals of one batch resolve to exactly one apply', async () => {
    const proposed = await call('/v1/leave/opening-balances', {
      method: 'POST', tenantId: tenantA, userId: userA, roles: ['hr.write'],
      body: {
        items: [
          { employeeCode: 'LOP-E3', leaveTypeCode: 'PL', days: 5 },
          { employeeCode: 'LOP-E3', leaveTypeCode: 'CL', days: 2.5 },
        ],
      },
    });
    expect(proposed.status, JSON.stringify(proposed.json)).toBe(201);
    batch2 = proposed.json.batchId;

    const approve = (userId: string) =>
      call(`/v1/leave/opening-balances/${batch2}/approve`, {
        method: 'POST', tenantId: tenantA, userId, roles: ['hr.write'],
      });
    const [first, second] = await Promise.all([approve(userB), approve(userC)]);
    expect(first.status, JSON.stringify(first.json)).toBe(201);
    expect(second.status, JSON.stringify(second.json)).toBe(201);
    const outcomes = [first.json, second.json];
    expect(outcomes.filter((o) => o.alreadyApplied === false)).toHaveLength(1);
    expect(outcomes.filter((o) => o.alreadyApplied === true)).toHaveLength(1);
    const applied = outcomes.find((o) => o.alreadyApplied === false)!;
    expect(applied.creditedCount).toBe(2);

    // Each row was credited exactly once, whatever the interleaving.
    expect(await ledgerSum(employee3, plTypeId)).toBe(5);
    expect(await ledgerSum(employee3, clTypeId)).toBe(2.5);
    expect(await openingRows(employee3, plTypeId)).toBe(1);
    expect(await openingRows(employee3, clTypeId)).toBe(1);
  });

  it('a second batch for the same employee+type is refused a second opening credit', async () => {
    // Proposed by B, approved by A - a valid maker-checker pair.
    const proposed = await call('/v1/leave/opening-balances', {
      method: 'POST', tenantId: tenantA, userId: userB, roles: ['hr.write'],
      body: { items: [{ employeeCode: 'LOP-E1', leaveTypeCode: 'PL', days: 3 }] },
    });
    expect(proposed.status, JSON.stringify(proposed.json)).toBe(201);
    batch3 = proposed.json.batchId;
    const res = await call(`/v1/leave/opening-balances/${batch3}/approve`, {
      method: 'POST', tenantId: tenantA, userId: userA, roles: ['hr.write'],
    });
    expect([200, 201]).toContain(res.status);
    expect(res.json).toMatchObject({ status: 'APPLIED', alreadyApplied: false, creditedCount: 0, skippedExisting: 1 });
    // NOT doubled: still exactly the original 12.50, one opening row.
    expect(await ledgerSum(employee1, plTypeId)).toBe(12.5);
    expect(await openingRows(employee1, plTypeId)).toBe(1);
  });

  it('re-approving an applied batch is a no-op; cross-tenant ids are 404; hr.view cannot propose', async () => {
    const again = await call(`/v1/leave/opening-balances/${batch1}/approve`, {
      method: 'POST', tenantId: tenantA, userId: userB, roles: ['hr.write'],
    });
    expect([200, 201]).toContain(again.status);
    expect(again.json).toMatchObject({ alreadyApplied: true, creditedCount: 4, skippedExisting: 0 });
    expect(await ledgerSum(employee1, plTypeId)).toBe(12.5);

    const read = await call(`/v1/leave/opening-balances/${batch1}`, {
      tenantId: tenantB, userId: testUserId(tenantB, 1), roles: ['hr.view'],
    });
    expect(read.status).toBe(404);
    const crossApprove = await call(`/v1/leave/opening-balances/${batch1}/approve`, {
      method: 'POST', tenantId: tenantB, userId: testUserId(tenantB, 1), roles: ['hr.write'],
    });
    expect(crossApprove.status).toBe(404);

    const list = await call('/v1/leave/opening-balances', {
      tenantId: tenantA, userId: userB, roles: ['hr.view'],
    });
    expect(list.status).toBe(200);
    expect(list.json).toHaveLength(3);
    const batchView = await call(`/v1/leave/opening-balances/${batch1}`, {
      tenantId: tenantA, userId: userB, roles: ['hr.view'],
    });
    expect(batchView.status).toBe(200);
    expect(batchView.json.rows).toHaveLength(4);
    expect(batchView.json.rows[0].employee_code).toBe('LOP-E1');

    const forbidden = await call('/v1/leave/opening-balances', {
      method: 'POST', tenantId: tenantA, userId: userB, roles: ['hr.view'],
      body: { items: [{ employeeCode: 'LOP-E1', leaveTypeCode: 'PL', days: 1 }] },
    });
    expect(forbidden.status).toBe(403);
  });

  it('refuses bad day counts at propose time and writes nothing', async () => {
    const before = await batchCount();
    for (const days of [0, -1, 'abc', 1.234]) {
      const res = await call('/v1/leave/opening-balances', {
        method: 'POST', tenantId: tenantA, userId: userA, roles: ['hr.write'],
        body: { items: [{ employeeCode: 'LOP-E1', leaveTypeCode: 'PL', days }] },
      });
      expect(res.status, `days ${days}: ${JSON.stringify(res.json)}`).toBe(400);
    }
    // An unknown employee code refuses the whole batch too.
    const unknown = await call('/v1/leave/opening-balances', {
      method: 'POST', tenantId: tenantA, userId: userA, roles: ['hr.write'],
      body: { items: [{ employeeCode: 'NO-SUCH-CODE', leaveTypeCode: 'PL', days: 1 }] },
    });
    expect(unknown.status).toBe(400);
    expect(await batchCount()).toBe(before);
  });

  it('saves the company monthly credit rule and accrues it idempotently, once under concurrency', async () => {
    const saved = await call('/v1/leave/credit-policy', {
      method: 'PUT', tenantId: tenantA, userId: userA, roles: ['hr.write'],
      body: { monthly: { PL: '1.25', CL: '1' } },
    });
    expect(saved.status).toBe(200);
    expect(saved.json.monthly).toEqual({ PL: '1.25', CL: '1' });
    const read = await call('/v1/leave/credit-policy', { tenantId: tenantA, userId: userA, roles: ['hr.view'] });
    expect(read.status).toBe(200);
    expect(read.json.monthly).toEqual({ PL: '1.25', CL: '1' });

    // A typo in a leave type code is refused.
    const typo = await call('/v1/leave/credit-policy', {
      method: 'PUT', tenantId: tenantA, userId: userA, roles: ['hr.write'],
      body: { monthly: { PX: '1' } },
    });
    expect(typo.status).toBe(400);

    const body = { useCompanyRule: true, asOfDate: '2027-01-01', employeeId: employee1 };
    const first = await call('/v1/leave/accrual', {
      method: 'POST', tenantId: tenantA, userId: userA, roles: ['hr.write'], body,
    });
    expect(first.status, JSON.stringify(first.json)).toBe(201);
    expect(first.json).toMatchObject({ granted: 2, skipped: 0, skippedByRule: 0 });
    // The company rule's exact quantities, not annual_quota / 12.
    expect(await ledgerSum(employee1, plTypeId, 'ACCRUAL', '2027-01-01')).toBe(1.25);
    expect(await ledgerSum(employee1, clTypeId, 'ACCRUAL', '2027-01-01')).toBe(1);

    const second = await call('/v1/leave/accrual', {
      method: 'POST', tenantId: tenantA, userId: userA, roles: ['hr.write'], body,
    });
    expect(second.status).toBe(201);
    expect(second.json).toMatchObject({ granted: 0, skipped: 2, skippedByRule: 0 });
    expect(await ledgerSum(employee1, plTypeId, 'ACCRUAL', '2027-01-01')).toBe(1.25);

    // Two concurrent calls for a fresh month: the advisory lock makes the
    // existence check and the insert atomic, so each row is posted once.
    const concurrentBody = { useCompanyRule: true, asOfDate: '2027-02-01', employeeId: employee1 };
    const [one, two] = await Promise.all([
      call('/v1/leave/accrual', { method: 'POST', tenantId: tenantA, userId: userA, roles: ['hr.write'], body: concurrentBody }),
      call('/v1/leave/accrual', { method: 'POST', tenantId: tenantA, userId: userB, roles: ['hr.write'], body: concurrentBody }),
    ]);
    expect(one.status, JSON.stringify(one.json)).toBe(201);
    expect(two.status, JSON.stringify(two.json)).toBe(201);
    expect(one.json.granted + two.json.granted).toBe(2);
    expect(await ledgerSum(employee1, plTypeId, 'ACCRUAL', '2027-02-01')).toBe(1.25);
    expect(await ledgerSum(employee1, clTypeId, 'ACCRUAL', '2027-02-01')).toBe(1);
    const posted = await owner.query(
      `SELECT count(*) AS n FROM leave_ledger
        WHERE tenant_id=$1 AND employee_id=$2 AND day_date='2027-02-01' AND reference_type='ACCRUAL'`,
      [tenantA, employee1],
    );
    expect(Number(posted.rows[0].n)).toBe(2);
  });

  it('keeps the default accrual at annual_quota / 12 when the company rule is not asked for', async () => {
    const res = await call('/v1/leave/accrual', {
      method: 'POST', tenantId: tenantA, userId: userA, roles: ['hr.write'],
      body: { asOfDate: '2027-03-01', employeeId: employee1, leaveTypeId: plTypeId },
    });
    expect(res.status).toBe(201);
    expect(res.json).toEqual({ granted: 1, skipped: 0 });
    expect(await ledgerSum(employee1, plTypeId, 'ACCRUAL', '2027-03-01')).toBe(1);
  });
});
