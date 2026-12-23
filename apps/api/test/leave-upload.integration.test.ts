/**
 * Leave upload over HTTP, against a real database.
 *
 * The acceptance pattern of the brief is proven here on real rows:
 *
 *   "A leave upload for 40 employees matches 37 by code, flags 3 name matches
 *    for confirmation, converts one overdraw to LWP, and the payable-day
 *    preview changes exactly as the leave ledger says."
 *
 * The tenants are this file's own (`it_lvup_*`) and are purged afterwards.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import express from 'express';
import pg from 'pg';
import writeXlsxFile from 'write-excel-file/node';
import { computeAttendanceLopDays, lopWeight, type DayStatus } from '@hrms/payroll-engine';
import { summariseAttendance } from '@hrms/payroll-runner';
import { AppModule } from '../src/app.module.js';
import { testUserId } from './test-ids.js';

const OWNER_URL = process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const owner = new pg.Client({ connectionString: OWNER_URL });
let app: INestApplication;
let baseUrl: string;
let tenantA: string;
let tenantB: string;
let userA: string;
let userB: string;
let leaveTypeIdA: string;
let leaveTypeIdB: string;
let locationA: string;
let locationB: string;

/** The 40 employees of the main test, by index (0-based). */
const employeeIds: string[] = [];
const extraIds: Record<string, string> = {};
const EMPLOYEE_COUNT = 40;

const FIRST_NAMES = [
  'Aarav', 'Vivaan', 'Aditya', 'Ananya', 'Diya', 'Ishaan', 'Kavya', 'Kabir', 'Meera', 'Rohan',
  'Saanvi', 'Arjun', 'Tara', 'Vihaan', 'Zoya', 'Kiran', 'Neha', 'Pranav', 'Riya', 'Siddharth',
  'Aisha', 'Dev', 'Nisha', 'Om', 'Pooja', 'Rahul', 'Sneha', 'Tejas', 'Uma', 'Varun',
  'Yash', 'Anika', 'Bhavna', 'Chetan', 'Farah', 'Gaurav', 'Hina', 'Imran', 'Jaya', 'Kunal',
];
const LAST_NAMES = [
  'Sharma', 'Patel', 'Rao', 'Iyer', 'Nair', 'Gupta', 'Mehta', 'Singh', 'Reddy', 'Das',
  'Bose', 'Jain', 'Kulkarni', 'Menon', 'Chopra', 'Shetty', 'Bhat', 'Mishra', 'Verma', 'Khan',
];

function employeeCode(index: number): string {
  return `LVUP-${String(index + 1).padStart(3, '0')}`;
}

function employeeName(index: number): string {
  return `${FIRST_NAMES[index]} ${LAST_NAMES[index % LAST_NAMES.length]}`;
}

/** A name one edit away from the real one - the fuzzy case. */
function misspelled(name: string): string {
  const [first, ...rest] = name.split(' ');
  const broken = first!.length > 3 ? first!.slice(0, 1) + first!.slice(2) : first!.slice(0, -1);
  return [broken, ...rest].join(' ');
}

async function call(path: string, options: any = {}) {
  const headers: Record<string, string> = {};
  if (options.tenantId) headers['x-tenant-id'] = options.tenantId;
  if (options.userId) headers['x-user-id'] = options.userId;
  if (options.roles) headers['x-roles'] = options.roles.join(',');
  let body: any;
  if (options.body instanceof FormData) {
    body = options.body;
  } else if (Buffer.isBuffer(options.body)) {
    body = options.body;
    headers['content-type'] = options.contentType ?? XLSX_TYPE;
  } else if (options.body !== undefined) {
    body = JSON.stringify(options.body);
    headers['content-type'] = 'application/json';
  }
  const response = await fetch(`${baseUrl}${path}`, { method: options.method ?? 'GET', headers, body });
  const text = await response.text();
  let json: any = null;
  if (text.length > 0) {
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
  }
  return { status: response.status, json, text };
}

async function seedEmployee(tenantId: string, locationId: string, code: string, name: string): Promise<string> {
  return (
    await owner.query(
      `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id)
       VALUES ($1,$2,$3,'1990-01-01','MALE','2020-01-01',$4) RETURNING id`,
      [tenantId, code, name, locationId],
    )
  ).rows[0].id;
}

async function credit(tenantId: string, employeeId: string, typeId: string, days: number): Promise<void> {
  await owner.query(
    `INSERT INTO leave_ledger (tenant_id, employee_id, leave_type_id, day_date, qty, reference_type)
     VALUES ($1,$2,$3,'2025-12-31',$4,'OPENING')`,
    [tenantId, employeeId, typeId, days],
  );
}

async function balanceOf(tenantId: string, employeeId: string, typeId: string): Promise<number> {
  const r = await owner.query(
    `SELECT COALESCE(SUM(qty),0)::float8 AS q FROM leave_ledger WHERE tenant_id=$1 AND employee_id=$2 AND leave_type_id=$3`,
    [tenantId, employeeId, typeId],
  );
  return Number(r.rows[0].q);
}

async function uploadedDebits(tenantId: string, employeeId: string): Promise<number> {
  const r = await owner.query(
    `SELECT COALESCE(SUM(qty),0)::float8 AS q FROM leave_ledger WHERE tenant_id=$1 AND employee_id=$2 AND reference_type='LEAVE_UPLOAD'`,
    [tenantId, employeeId],
  );
  return Number(r.rows[0].q);
}

beforeAll(async () => {
  await owner.connect();
  // A previous crashed run must not poison this one.
  const leftovers = await owner.query(`SELECT id FROM tenants WHERE name = ANY($1::text[])`, [
    ['it_lvup_a', 'it_lvup_b'],
  ]);
  for (const row of leftovers.rows) await owner.query('SELECT purge_tenant($1)', [row.id]);

  tenantA = (await owner.query(`SELECT provision_tenant('it_lvup_a') AS id`)).rows[0].id;
  tenantB = (await owner.query(`SELECT provision_tenant('it_lvup_b') AS id`)).rows[0].id;
  userA = testUserId(tenantA, 1);
  userB = testUserId(tenantB, 1);

  const entityA = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'LVUP A') RETURNING id`, [tenantA])).rows[0].id;
  locationA = (await owner.query(`INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'LVUP A Mumbai','MH') RETURNING id`, [tenantA, entityA])).rows[0].id;
  const entityB = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'LVUP B') RETURNING id`, [tenantB])).rows[0].id;
  locationB = (await owner.query(`INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'LVUP B Mumbai','MH') RETURNING id`, [tenantB, entityB])).rows[0].id;

  leaveTypeIdA = (
    await owner.query(
      `INSERT INTO leave_types (tenant_id, code, name, annual_quota, accrual_frequency)
       VALUES ($1,'PL','Paid Leave',15,'YEARLY') RETURNING id`,
      [tenantA],
    )
  ).rows[0].id;
  leaveTypeIdB = (
    await owner.query(
      `INSERT INTO leave_types (tenant_id, code, name, annual_quota, accrual_frequency)
       VALUES ($1,'PL','Paid Leave',15,'YEARLY') RETURNING id`,
      [tenantB],
    )
  ).rows[0].id;

  // The 40 employees of the main test, seeded in one statement.
  const codes = Array.from({ length: EMPLOYEE_COUNT }, (_, index) => employeeCode(index));
  const names = codes.map((_, index) => employeeName(index));
  await owner.query(
    `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id)
     SELECT $1, code, name, '1990-01-01', 'MALE', '2020-01-01', $2
       FROM unnest($3::text[], $4::text[]) AS t(code, name)`,
    [tenantA, locationA, codes, names],
  );
  const seeded = await owner.query(
    `SELECT id, employee_code FROM employees WHERE tenant_id=$1 AND employee_code = ANY($2::text[])`,
    [tenantA, codes],
  );
  const idByCode = new Map(seeded.rows.map((row: any) => [row.employee_code, row.id]));
  for (const code of codes) employeeIds.push(idByCode.get(code));
  await owner.query(
    `INSERT INTO leave_ledger (tenant_id, employee_id, leave_type_id, day_date, qty, reference_type)
     SELECT $1, id, $2, '2025-12-31', 5, 'OPENING'
       FROM employees WHERE tenant_id=$1 AND employee_code = ANY($3::text[])`,
    [tenantA, leaveTypeIdA, codes],
  );

  // The employees of the focused tests.
  extraIds.ov = await seedEmployee(tenantA, locationA, 'LVUP-OV-1', 'Ovi Overdraw');
  await credit(tenantA, extraIds.ov, leaveTypeIdA, 1.5);
  extraIds.cl = await seedEmployee(tenantA, locationA, 'LVUP-CL-1', 'Clara Clash');
  await credit(tenantA, extraIds.cl, leaveTypeIdA, 2);
  extraIds.hd = await seedEmployee(tenantA, locationA, 'LVUP-HD-1', 'Hema Halfday');
  await credit(tenantA, extraIds.hd, leaveTypeIdA, 1);
  extraIds.hd0 = await seedEmployee(tenantA, locationA, 'LVUP-HD-2', 'Hari Halfday');
  extraIds.idem = await seedEmployee(tenantA, locationA, 'LVUP-ID-1', 'Ida Idem');
  await credit(tenantA, extraIds.idem, leaveTypeIdA, 3);
  extraIds.xl = await seedEmployee(tenantA, locationA, 'LVUP-XL-1', 'Xavi Workbook');
  await credit(tenantA, extraIds.xl, leaveTypeIdA, 2);
  extraIds.otherTenant = await seedEmployee(tenantB, locationB, 'B-ONLY-1', 'Bee Only');
  await credit(tenantB, extraIds.otherTenant, leaveTypeIdB, 3);

  app = await NestFactory.create(AppModule, { logger: ['error'], bodyParser: false });
  // The API's own body parsers (see apps/api/src/main.ts): a workbook arrives
  // as BYTES, JSON rows as JSON.
  app.use(express.json({ limit: '2mb' }));
  app.use(express.text({ type: ['text/csv', 'text/plain'], limit: '20mb' }));
  app.use(express.raw({ type: XLSX_TYPE, limit: '20mb' }));
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 60_000);

afterAll(async () => {
  await app?.close();
  await owner.query('SELECT purge_tenant($1)', [tenantA]);
  await owner.query('SELECT purge_tenant($1)', [tenantB]);
  await owner.end();
}, 60_000);

describe('leave upload', () => {
  it('40 rows: 37 match by code, 3 fuzzy rows need a human, and only the 37 post', async () => {
    const rows: Record<string, unknown>[] = [];
    for (let index = 0; index < 37; index += 1) {
      rows.push({ 'Emp Code': employeeCode(index), From: '2026-05-04', To: '2026-05-05', 'Leave Type': 'PL' });
    }
    for (let index = 37; index < EMPLOYEE_COUNT; index += 1) {
      rows.push({
        'Employee Name': misspelled(employeeName(index)),
        From: '2026-05-04',
        To: '2026-05-04',
        'Leave Type': 'PL',
      });
    }
    const auth = { method: 'POST', tenantId: tenantA, userId: userA, roles: ['hr.write'] };

    // ── preview ──
    const preview = await call('/v1/leave/upload', { ...auth, body: { rows } });
    expect(preview.status, preview.text).toBe(201);
    expect(preview.json.totals.ready).toBe(37);
    expect(preview.json.totals.needsDecision).toBe(3);
    expect(preview.json.totals.errors).toBe(0);
    const fuzzy = preview.json.rows.filter((row: any) => row.outcome === 'NEEDS_DECISION');
    expect(fuzzy).toHaveLength(3);
    for (const row of fuzzy) {
      expect(row.matchReason).toBe('FUZZY_CONFIRM_REQUIRED');
      expect(row.suggestedEmployeeId).toBe(employeeIds[row.rowNumber - 1]);
      expect(row.readyToPost).toBe(false);
    }
    // A preview writes no ledger and no attendance.
    const previewLedger = await owner.query(
      `SELECT count(*)::int AS n FROM leave_ledger WHERE tenant_id=$1 AND reference_type='LEAVE_UPLOAD'`,
      [tenantA],
    );
    expect(previewLedger.rows[0].n).toBe(0);
    const previewAudit = await owner.query(
      `SELECT count(*)::int AS n FROM audit_log WHERE tenant_id=$1 AND action='leave.upload_previewed'`,
      [tenantA],
    );
    expect(previewAudit.rows[0].n).toBe(1);

    // ── commit without confirmations ──
    const commit = await call('/v1/leave/upload?commit=true', { ...auth, body: { rows } });
    expect(commit.status, commit.text).toBe(201);
    expect(commit.json.committed.rows).toBe(37);
    const posted = await owner.query(
      `SELECT employee_id, COALESCE(SUM(qty),0)::float8 AS qty
         FROM leave_ledger WHERE tenant_id=$1 AND reference_type='LEAVE_UPLOAD' GROUP BY employee_id`,
      [tenantA],
    );
    expect(posted.rows).toHaveLength(37);
    const postedIds = new Set(posted.rows.map((row: any) => row.employee_id));
    for (let index = 37; index < EMPLOYEE_COUNT; index += 1) {
      expect(postedIds.has(employeeIds[index]), `fuzzy employee ${index + 1} must not post`).toBe(false);
      expect(await balanceOf(tenantA, employeeIds[index]!, leaveTypeIdA)).toBe(5);
    }
    for (let index = 0; index < 37; index += 1) {
      expect(await balanceOf(tenantA, employeeIds[index]!, leaveTypeIdA)).toBe(3);
    }
    // The response's balanceAfter IS the ledger.
    for (const entry of commit.json.employeeRollup) {
      expect(await balanceOf(tenantA, entry.employeeId, leaveTypeIdA)).toBe(entry.balanceAfter);
    }

    // ── commit WITH confirmations, on fresh dates ──
    const confirmRows: Record<string, unknown>[] = [];
    for (let index = 37; index < EMPLOYEE_COUNT; index += 1) {
      confirmRows.push({
        'Employee Name': misspelled(employeeName(index)),
        From: '2026-06-01',
        To: '2026-06-01',
        'Leave Type': 'PL',
      });
    }
    const confirmations: Record<string, string> = {};
    for (let offset = 0; offset < 3; offset += 1) {
      confirmations[String(offset + 1)] = employeeIds[37 + offset]!;
    }
    const confirmed = await call('/v1/leave/upload?commit=true', {
      ...auth,
      body: { rows: confirmRows, confirmations },
    });
    expect(confirmed.status, confirmed.text).toBe(201);
    expect(confirmed.json.committed.rows).toBe(3);
    for (let index = 37; index < EMPLOYEE_COUNT; index += 1) {
      expect(await balanceOf(tenantA, employeeIds[index]!, leaveTypeIdA)).toBe(4);
    }

    // The audit trail carries the batch and the numbers - never a name, never
    // an employee code.
    const audit = await owner.query(
      `SELECT after::text AS after FROM audit_log
        WHERE tenant_id=$1 AND action IN ('leave.upload_previewed','leave.upload_committed')`,
      [tenantA],
    );
    const auditText = audit.rows.map((row: any) => row.after).join('\n');
    expect(auditText).toContain('batchId');
    expect(auditText).not.toContain('LVUP-001');
    expect(auditText).not.toContain(employeeName(0));
  });

  it('overdraw becomes LWP, the balance never goes negative, and the payable-day effect is the engine LOP', async () => {
    const res = await call('/v1/leave/upload?commit=true', {
      method: 'POST',
      tenantId: tenantA,
      userId: userA,
      roles: ['hr.write'],
      body: {
        rows: [{ 'Emp Code': 'LVUP-OV-1', From: '2026-07-06', To: '2026-07-08', Days: 2.5, 'Leave Type': 'PL' }],
      },
    });
    expect(res.status, res.text).toBe(201);
    const row = res.json.rows[0];
    expect(row.paidFromBalanceDays).toBe(1.5);
    expect(row.lwpDays).toBe(1);
    expect(row.balanceAfter).toBe(0);

    expect(await balanceOf(tenantA, extraIds.ov!, leaveTypeIdA)).toBe(0);
    expect(await uploadedDebits(tenantA, extraIds.ov!)).toBe(-1.5);

    // What payroll will actually see on those attendance rows.
    const days = await owner.query(
      `SELECT day_date::text AS date, status FROM attendance_days
        WHERE tenant_id=$1 AND employee_id=$2 ORDER BY day_date`,
      [tenantA, extraIds.ov],
    );
    expect(days.rows.map((r: any) => r.status)).toEqual(['PAID_LEAVE', 'HALF_DAY', 'HALF_DAY']);
    const summary = summariseAttendance(
      days.rows.map((r: any) => ({
        employee_id: extraIds.ov!,
        day_date: r.date,
        status: r.status,
        worked_minutes: 0,
        ot_minutes: 0,
      })),
    );
    // The summary path and the day-rows path the assembler also sends must
    // agree, and both must equal the LWP the upload reported.
    const lopFromSummary = Number(computeAttendanceLopDays(summary).toString());
    const lopFromDays = days.rows.reduce(
      (total: number, r: any) => total + Number(lopWeight(r.status as DayStatus).toString()),
      0,
    );
    expect(lopFromSummary).toBe(1);
    expect(lopFromDays).toBe(1);
    expect(row.payableDaysEffect.lopDaysAdded).toBe(1);
    expect(row.payableDaysEffect.netChangeInPayableDaysUnderFixedDivisor30).toBe(-1);
  });

  it('a clash is reported, the existing PRESENT day is untouched, and only the free day is debited', async () => {
    await owner.query(
      `INSERT INTO attendance_days (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version)
       VALUES ($1,$2,'2026-08-04','PRESENT',480,0,'test')`,
      [tenantA, extraIds.cl],
    );
    const res = await call('/v1/leave/upload?commit=true', {
      method: 'POST',
      tenantId: tenantA,
      userId: userA,
      roles: ['hr.write'],
      body: {
        rows: [{ 'Emp Code': 'LVUP-CL-1', From: '2026-08-04', To: '2026-08-05', 'Leave Type': 'PL' }],
      },
    });
    expect(res.status, res.text).toBe(201);
    const row = res.json.rows[0];
    expect(row.clashDays).toBe(1);
    expect(row.paidFromBalanceDays).toBe(1);
    expect(row.dates[0].action).toBe('CLASH');
    expect(row.dates[0].existingStatus).toBe('PRESENT');

    const worked = await owner.query(
      `SELECT status, worked_minutes FROM attendance_days
        WHERE tenant_id=$1 AND employee_id=$2 AND day_date='2026-08-04'`,
      [tenantA, extraIds.cl],
    );
    expect(worked.rows[0]).toEqual({ status: 'PRESENT', worked_minutes: 480 });
    const free = await owner.query(
      `SELECT status FROM attendance_days
        WHERE tenant_id=$1 AND employee_id=$2 AND day_date='2026-08-05'`,
      [tenantA, extraIds.cl],
    );
    expect(free.rows[0].status).toBe('PAID_LEAVE');
    expect(await balanceOf(tenantA, extraIds.cl!, leaveTypeIdA)).toBe(1);
    expect(await uploadedDebits(tenantA, extraIds.cl!)).toBe(-1);
  });

  it('half days: a paid half day debits 0.5 and costs no LOP; an unpaid one costs 0.5 LOP', async () => {
    const res = await call('/v1/leave/upload?commit=true', {
      method: 'POST',
      tenantId: tenantA,
      userId: userA,
      roles: ['hr.write'],
      body: {
        rows: [
          { 'Emp Code': 'LVUP-HD-1', From: '2026-09-07', 'Half Day': 'Y', 'Leave Type': 'PL' },
          { 'Emp Code': 'LVUP-HD-2', From: '2026-09-07', 'Half Day': 'Y', 'Leave Type': 'PL' },
        ],
      },
    });
    expect(res.status, res.text).toBe(201);
    expect(res.json.rows[0].lwpDays).toBe(0);
    expect(res.json.rows[0].paidFromBalanceDays).toBe(0.5);
    // One attendance row for half a ledger day - reported, not averaged away.
    expect(res.json.rows[0].attendancePaidLeaveRows).toBe(1);
    expect(res.json.rows[0].paidLeaveLedgerDays).toBe(0.5);
    expect(res.json.rows[1].lwpDays).toBe(0.5);
    expect(res.json.rows[1].paidFromBalanceDays).toBe(0);

    expect(await balanceOf(tenantA, extraIds.hd!, leaveTypeIdA)).toBe(0.5);
    expect(await balanceOf(tenantA, extraIds.hd0!, leaveTypeIdA)).toBe(0);

    const days = await owner.query(
      `SELECT employee_id, status FROM attendance_days
        WHERE tenant_id=$1 AND employee_id = ANY($2::uuid[]) AND day_date='2026-09-07'`,
      [tenantA, [extraIds.hd, extraIds.hd0]],
    );
    const statusOf = new Map(days.rows.map((row: any) => [row.employee_id, row.status]));
    expect(statusOf.get(extraIds.hd)).toBe('PAID_LEAVE');
    expect(statusOf.get(extraIds.hd0)).toBe('HALF_DAY');
    const paidLop =
      Number(lopWeight(statusOf.get(extraIds.hd) as DayStatus).toString()) +
      Number(lopWeight(statusOf.get(extraIds.hd0) as DayStatus).toString());
    expect(paidLop).toBe(0.5);
  });

  it('re-importing the same file is idempotent: no new ledger rows, no attendance changes', async () => {
    const payload = {
      rows: [{ 'Emp Code': 'LVUP-ID-1', From: '2026-10-05', To: '2026-10-05', 'Leave Type': 'PL' }],
    };
    const auth = { method: 'POST', tenantId: tenantA, userId: userA, roles: ['hr.write'] };
    const first = await call('/v1/leave/upload?commit=true', { ...auth, body: payload });
    expect(first.status, first.text).toBe(201);
    expect(first.json.committed.ledgerEntries).toBe(1);

    const ledgerBefore = await owner.query(
      `SELECT count(*)::int AS n, COALESCE(SUM(qty),0)::float8 AS q FROM leave_ledger WHERE tenant_id=$1 AND employee_id=$2`,
      [tenantA, extraIds.idem],
    );
    const attendanceBefore = await owner.query(
      `SELECT count(*)::int AS n FROM attendance_days WHERE tenant_id=$1 AND employee_id=$2`,
      [tenantA, extraIds.idem],
    );

    const second = await call('/v1/leave/upload?commit=true', { ...auth, body: payload });
    expect(second.status, second.text).toBe(201);
    expect(second.json.committed.ledgerEntries).toBe(0);
    expect(second.json.committed.attendanceRows).toBe(0);
    expect(second.json.rows[0].alreadyAppliedDays).toBe(1);
    expect(second.json.rows[0].paidFromBalanceDays).toBe(0);

    const ledgerAfter = await owner.query(
      `SELECT count(*)::int AS n, COALESCE(SUM(qty),0)::float8 AS q FROM leave_ledger WHERE tenant_id=$1 AND employee_id=$2`,
      [tenantA, extraIds.idem],
    );
    const attendanceAfter = await owner.query(
      `SELECT count(*)::int AS n FROM attendance_days WHERE tenant_id=$1 AND employee_id=$2`,
      [tenantA, extraIds.idem],
    );
    expect(ledgerAfter.rows[0]).toEqual(ledgerBefore.rows[0]);
    expect(attendanceAfter.rows[0]).toEqual(attendanceBefore.rows[0]);
  });

  it('a workbook uploads too - raw .xlsx bytes with the type from the query', async () => {
    const book = await writeXlsxFile(
      [
        ['Emp Code', 'From', 'To'],
        ['LVUP-XL-1', '2026-12-01', '2026-12-01'],
      ] as never,
      { sheet: 'Leave' },
    ).toBuffer();
    const res = await call('/v1/leave/upload?commit=true&type=PL', {
      method: 'POST',
      tenantId: tenantA,
      userId: userA,
      roles: ['hr.write'],
      body: book,
    });
    expect(res.status, res.text).toBe(201);
    expect(res.json.committed.rows).toBe(1);
    expect(res.json.rows[0].leaveTypeCode).toBe('PL');
    expect(await balanceOf(tenantA, extraIds.xl!, leaveTypeIdA)).toBe(1);
  });

  it('another tenant\'s employee code matches nobody here', async () => {
    const res = await call('/v1/leave/upload', {
      method: 'POST',
      tenantId: tenantA,
      userId: userA,
      roles: ['hr.write'],
      body: {
        rows: [{ 'Emp Code': 'B-ONLY-1', From: '2026-11-02', To: '2026-11-02', 'Leave Type': 'PL' }],
      },
    });
    expect(res.status, res.text).toBe(201);
    expect(res.json.rows[0].matchReason).toBe('CODE_NOT_FOUND');
    expect(res.json.rows[0].readyToPost).toBe(false);
    // Tenant B's employee is untouched.
    expect(await balanceOf(tenantB, extraIds.otherTenant!, leaveTypeIdB)).toBe(3);
    void userB;
  });

  it('a caller without hr.write is refused', async () => {
    const res = await call('/v1/leave/upload', {
      method: 'POST',
      tenantId: tenantA,
      userId: userA,
      roles: ['hr.view'],
      body: { rows: [] },
    });
    expect(res.status).toBe(403);
  });
});
