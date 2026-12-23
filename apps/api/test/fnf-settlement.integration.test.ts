/**
 * FULL-AND-FINAL SETTLEMENT: NOTICE PERIOD MASTER DATA, SETTLEMENT DECISIONS
 * AND THE TERMINAL DUES THEY PRODUCE.
 *
 * The engine has always been able to pay leave encashment and notice pay on a
 * settlement run - but nothing supplied the days, so every full-and-final run
 * warned LEAVE_ENCASHMENT_DATA_MISSING / NOTICE_PAY_DATA_MISSING and paid
 * neither. These tests prove, over HTTP and through the worker, against a real
 * Postgres:
 *
 *   1. the employee master stores the contractual notice period
 *      (`noticePeriodDays`), accepts 0 and null, and refuses negative,
 *      fractional, over-365 or non-numeric values;
 *   2. a settlement run must NAME its employees (never the whole payroll), and
 *      settlementInputs are refused on a non-settlement run, for an employee
 *      outside the run, duplicated, or with an invalid day quantity;
 *   3. leave encashment days are derived from the append-only leave ledger:
 *      only encashable leave types count, rows after the employee's exit date
 *      are excluded, a manual ENCASHMENT row inside the period reduces the
 *      balance (leave already paid is not paid twice), and a non-encashable
 *      type is ignored;
 *   4. an explicit leaveEncashmentDays override wins over the derived balance;
 *   5. notice pay is a recorded decision, never assumed from the contractual
 *      notice period: a recorded number pays, 0 suppresses the warning and pays
 *      nothing, and a missing number still warns NOTICE_PAY_DATA_MISSING;
 *   6. the settlement decision is part of the request hash (a replay returns
 *      the same run; a different decision computes a different run);
 *   7. the WORKER path reads `run_kind` from the run and carries runKind and
 *      settlementInputs from the queued job into every snapshot, so an
 *      asynchronous settlement run pays the same terminal dues as a
 *      synchronous one.
 *
 * Requires: docker compose -f db/docker-compose.yml up -d
 *           npm run db:migrate
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { AppModule } from '../src/app.module.js';
import { WorkerDatabase, processNextJob } from '../../worker/src/main.js';
import { testUserId } from './test-ids.js';

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const APP_URL =
  process.env.APP_DATABASE_URL ?? 'postgres://hrms_app:hrms_app_dev_only@localhost:55432/hrms';

const owner = new pg.Client({ connectionString: OWNER_URL });
const QUEUE = `payroll.run.fnf.${Date.now()}.${Math.floor(Math.random() * 1e6)}`;
process.env.PAYROLL_QUEUE = QUEUE;
const workerDb = new WorkerDatabase(APP_URL, { queue: QUEUE });

let app: INestApplication;
let baseUrl: string;
let tenantId: string;
let entityId: string;
let locationId: string;
let USER_ADMIN: string;

let empA: string;
let empB: string;
let empC: string;

let elType: string;
let slType: string;

const COMPONENTS = {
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
  ],
  monthly: { BASIC: '3000000' },
};

// ₹30,000 monthly basic, no PF/ESI/PT/LWF/gratuity noise: last drawn wages are
// exactly 30,000.00 and one day's wages are exactly 1,000.00 (paise 100000).
const ONE_DAY = 100_000;

const FLAGS = {
  pf: false,
  esi: false,
  ptExempt: true,
  ptExemptReason: 'test fixture',
  lwfExempt: true,
  gratuityEligible: false,
  bonusDaysWorkedInYear: 0,
};

async function call(
  path: string,
  opts: {
    method?: string;
    userId?: string;
    roles?: string[];
    body?: unknown;
  } = {},
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-tenant-id': tenantId,
  };
  if (opts.userId) headers['x-user-id'] = opts.userId;
  if (opts.roles) headers['x-roles'] = opts.roles.join(',');
  const response = await fetch(`${baseUrl}${path}`, {
    method: opts.method ?? 'GET',
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await response.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, json };
}

async function seedAttendance(employeeId: string, year: number, month: number, days: number) {
  const mm = String(month).padStart(2, '0');
  for (let day = 1; day <= days; day++) {
    const date = `${year}-${mm}-${String(day).padStart(2, '0')}`;
    await owner.query(
      `INSERT INTO attendance_days
         (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version)
       VALUES ($1, $2, $3, 'PRESENT', 480, 0, 'test')`,
      [tenantId, employeeId, date],
    );
  }
}

async function seedEmployee(args: {
  code: string;
  name: string;
  exitDate: string;
  noticePeriodDays: number | null;
  status: 'ACTIVE' | 'NOTICE' | 'EXITED';
}): Promise<string> {
  const id = (
    await owner.query(
      `INSERT INTO employees
         (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining,
          date_of_exit, notice_period_days, status, location_id, statutory_flags)
       VALUES ($1, $2, $3, '1990-01-01', 'MALE', '2023-04-01', $4, $5, $6, $7, $8::jsonb)
       RETURNING id`,
      [
        tenantId,
        args.code,
        args.name,
        args.exitDate,
        args.noticePeriodDays,
        args.status,
        locationId,
        JSON.stringify(FLAGS),
      ],
    )
  ).rows[0].id;
  const structure = (
    await owner.query(
      `INSERT INTO salary_structures (tenant_id, name, status)
       VALUES ($1, $2, 'PUBLISHED') RETURNING id`,
      [tenantId, `${args.code} Standard`],
    )
  ).rows[0].id;
  await owner.query(
    `INSERT INTO employee_salary_versions
       (tenant_id, employee_id, structure_id, ctc_paisa, components, valid_from)
     VALUES ($1, $2, $3, 3600000, $4::jsonb, '2026-01-01')`,
    [tenantId, id, structure, JSON.stringify(COMPONENTS)],
  );
  return id;
}

async function seedLeaveType(code: string, encashable: boolean): Promise<string> {
  return (
    await owner.query(
      `INSERT INTO leave_types
         (tenant_id, code, name, is_paid, annual_quota, carry_forward, leave_kind,
          accrual_frequency, encashable)
       VALUES ($1, $2, $2, true, 12, true, 'EARNED', 'YEARLY', $3)
       RETURNING id`,
      [tenantId, code, encashable],
    )
  ).rows[0].id;
}

async function addLedger(
  employeeId: string,
  leaveTypeId: string,
  dayDate: string,
  qty: number,
  referenceType: string,
) {
  await owner.query(
    `INSERT INTO leave_ledger
       (tenant_id, employee_id, leave_type_id, day_date, qty, reference_type, note)
     VALUES ($1, $2, $3, $4, $5, $6, 'fnf test')`,
    [tenantId, employeeId, leaveTypeId, dayDate, qty, referenceType],
  );
}

interface LineRow {
  component_code: string;
  amount_paisa: string;
  trace: Record<string, any>;
}

async function linesFor(runId: string, employeeId: string): Promise<LineRow[]> {
  const { rows } = await owner.query<LineRow>(
    `SELECT component_code, amount_paisa::text AS amount_paisa, trace
       FROM payroll_lines
      WHERE tenant_id = $1 AND run_id = $2 AND employee_id = $3
      ORDER BY seq`,
    [tenantId, runId, employeeId],
  );
  return rows;
}

async function exceptionsFor(runId: string, employeeId: string): Promise<{ code: string; severity: string }[]> {
  const { rows } = await owner.query<{ result: Record<string, any> | null }>(
    `SELECT result FROM payroll_statements
      WHERE tenant_id = $1 AND run_id = $2 AND employee_id = $3`,
    [tenantId, runId, employeeId],
  );
  const exceptions = rows[0]?.result?.['exceptions'];
  return Array.isArray(exceptions) ? exceptions : [];
}

async function snapshotPayload(runId: string, employeeId: string): Promise<Record<string, any>> {
  const { rows } = await owner.query<{ payload: Record<string, any> }>(
    `SELECT payload FROM payroll_inputs_snapshot
      WHERE tenant_id = $1 AND run_id = $2 AND employee_id = $3 AND input_rev = 1`,
    [tenantId, runId, employeeId],
  );
  return rows[0]?.payload ?? {};
}

async function runRequestHash(runId: string): Promise<string | null> {
  const { rows } = await owner.query<{ request_hash: string | null }>(
    `SELECT request_hash FROM payroll_runs WHERE tenant_id = $1 AND id = $2`,
    [tenantId, runId],
  );
  return rows[0]?.request_hash ?? null;
}

function aprilRun(overrides: Record<string, unknown> = {}) {
  return {
    period: { periodStart: '2026-04-01', periodEnd: '2026-04-30', financialYear: '2026-27' },
    ...overrides,
  };
}

beforeAll(async () => {
  await owner.connect();
  tenantId = (
    await owner.query(`SELECT provision_tenant($1) AS id`, [`it_fnf_settle_${Date.now()}`])
  ).rows[0].id;
  USER_ADMIN = testUserId(tenantId, 1);

  await owner.query(
    `INSERT INTO users (tenant_id, id, full_name, email) VALUES ($1, $2, 'Payroll Admin', 'admin@fnf.test')`,
    [tenantId, USER_ADMIN],
  );
  await owner.query(`INSERT INTO memberships (tenant_id, user_id, roles) VALUES ($1,$2,$3)`, [
    tenantId,
    USER_ADMIN,
    ['hr.view', 'hr.write', 'payroll.view', 'payroll.run', 'payroll.approve'],
  ]);

  // This file deliberately exercises many settlement-run refusals and computes
  // in one window; raise the tenant's payroll_run bucket so the limiter does
  // not mask the behaviour under test (the default limit is 10 POSTs/minute).
  await owner.query(
    `UPDATE tenants SET feature_flags = jsonb_set(COALESCE(feature_flags, '{}'::jsonb), '{rate_limits}', '{"payroll_run": 100}'::jsonb, true) WHERE id = $1`,
    [tenantId],
  );

  entityId = (
    await owner.query(
      `INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'Settle Ltd') RETURNING id`,
      [tenantId],
    )
  ).rows[0].id;
  locationId = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code)
       VALUES ($1, $2, 'Pune', 'MH') RETURNING id`,
      [tenantId, entityId],
    )
  ).rows[0].id;

  empA = await seedEmployee({
    code: 'FN-A',
    name: 'Asha Leaver',
    exitDate: '2026-04-20',
    noticePeriodDays: 30,
    status: 'EXITED',
  });
  empB = await seedEmployee({
    code: 'FN-B',
    name: 'Bharat Leaver',
    exitDate: '2026-04-30',
    noticePeriodDays: 60,
    status: 'NOTICE',
  });
  empC = await seedEmployee({
    code: 'FN-C',
    name: 'Chitra Leaver',
    exitDate: '2026-05-15',
    noticePeriodDays: 30,
    status: 'NOTICE',
  });

  // Asha left on 20 April; the sheet covers her service window (1..20 April).
  await seedAttendance(empA, 2026, 4, 20);
  // Bharat works the whole of April.
  await seedAttendance(empB, 2026, 4, 30);
  // Chitra works 1..15 May.
  await seedAttendance(empC, 2026, 5, 15);

  elType = await seedLeaveType('EL', true);
  slType = await seedLeaveType('SL', false);

  // Asha's encashable balance:
  //   +12 EL accrual on 1 Apr
  //   +5  SL accrual (NOT encashable -> ignored)
  //   -2  EL leave taken on 10 Apr
  //   -3  EL already encashed on 28 Apr (after exit, inside the period -> counted
  //       so the run does not pay those days a second time)
  //   +1  EL accrual on 25 Apr (AFTER the exit date -> excluded)
  //   +4  EL accrual on 2 May (after the period -> excluded)
  // Derived encashable balance = 12 - 2 - 3 = 7 days.
  await addLedger(empA, elType, '2026-04-01', 12, 'ACCRUAL');
  await addLedger(empA, slType, '2026-04-01', 5, 'ACCRUAL');
  await addLedger(empA, elType, '2026-04-10', -2, 'REQUEST');
  await addLedger(empA, elType, '2026-04-28', -3, 'ENCASHMENT');
  await addLedger(empA, elType, '2026-04-25', 1, 'ACCRUAL');
  await addLedger(empA, elType, '2026-05-02', 4, 'ACCRUAL');

  // Bharat has no encashable leave at all.
  await addLedger(empB, slType, '2026-04-01', 8, 'ACCRUAL');

  // Chitra: +6 EL on 1 May, +2 EL on 20 May (after her 15 May exit -> excluded).
  // Derived encashable balance = 6 days.
  await addLedger(empC, elType, '2026-05-01', 6, 'ACCRUAL');
  await addLedger(empC, elType, '2026-05-20', 2, 'ACCRUAL');

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 120_000);

afterAll(async () => {
  await app?.close();
  await workerDb.close();
  await owner.query('SELECT purge_tenant($1)', [tenantId]).catch(() => undefined);
  await owner.end();
}, 120_000);

describe('the employee notice-period master field', () => {
  it('stores a whole number of days, accepts 0 and null, and returns it on read/list', async () => {
    const created = await call('/v1/employees', {
      method: 'POST',
      userId: USER_ADMIN,
      roles: ['hr.write'],
      body: {
        employeeCode: 'FN-API',
        fullName: 'Api Employee',
        dateOfBirth: '1991-01-01',
        gender: 'MALE',
        dateOfJoining: '2025-01-01',
        locationId,
        noticePeriodDays: 30,
      },
    });
    expect(created.status).toBe(201);
    expect(created.json.noticePeriodDays).toBe(30);
    const apiId = created.json.id;

    const patchedZero = await call(`/v1/employees/${apiId}`, {
      method: 'PATCH',
      userId: USER_ADMIN,
      roles: ['hr.write'],
      body: { noticePeriodDays: 0 },
    });
    expect(patchedZero.status).toBe(200);
    expect(patchedZero.json.noticePeriodDays).toBe(0);

    const patchedNull = await call(`/v1/employees/${apiId}`, {
      method: 'PATCH',
      userId: USER_ADMIN,
      roles: ['hr.write'],
      body: { noticePeriodDays: null },
    });
    expect(patchedNull.status).toBe(200);
    expect(patchedNull.json.noticePeriodDays).toBeUndefined();
    const stored = await owner.query(
      `SELECT notice_period_days FROM employees WHERE tenant_id = $1 AND id = $2`,
      [tenantId, apiId],
    );
    expect(stored.rows[0].notice_period_days).toBeNull();

    // The exited leaver's 30 days is visible on the list the wizard reads.
    const exited = await call('/v1/employees?status=EXITED&pageSize=200', {
      userId: USER_ADMIN,
      roles: ['hr.view'],
    });
    expect(exited.status).toBe(200);
    const asha = exited.json.items.find((e: any) => e.id === empA);
    expect(asha?.noticePeriodDays).toBe(30);
  });

  it('refuses negative, fractional, over-365 and non-numeric notice periods', async () => {
    for (const bad of [-1, 1.5, 400, '30']) {
      const res = await call(`/v1/employees/${empA}`, {
        method: 'PATCH',
        userId: USER_ADMIN,
        roles: ['hr.write'],
        body: { noticePeriodDays: bad },
      });
      expect(res.status).toBe(400);
      // ValidationError is serialised by the API's exception filter into the
      // `error` field; BadRequestException responses carry `message`. Accept
      // either shape, but still require the field name in the text.
      expect(String(res.json?.message ?? res.json?.error ?? '')).toMatch(/noticePeriodDays/);
    }
    // The stored value is untouched by the refused patches.
    const stored = await owner.query(
      `SELECT notice_period_days FROM employees WHERE tenant_id = $1 AND id = $2`,
      [tenantId, empA],
    );
    expect(stored.rows[0].notice_period_days).toBe(30);
  });
});

describe('settlement request guards', () => {
  it('refuses a settlement run with no named employees', async () => {
    const res = await call('/v1/payroll/runs?sync=true', {
      method: 'POST',
      userId: USER_ADMIN,
      roles: ['payroll.run'],
      body: aprilRun({ runKind: 'FULL_AND_FINAL' }),
    });
    expect(res.status).toBe(400);
    expect(String(res.json?.message ?? '')).toMatch(/settlement run must name the employees/i);
  });

  it('refuses settlementInputs on a non-settlement run and an unknown run kind', async () => {
    const regular = await call('/v1/payroll/runs?sync=true', {
      method: 'POST',
      userId: USER_ADMIN,
      roles: ['payroll.run'],
      body: aprilRun({
        runKind: 'REGULAR',
        employeeIds: [empA],
        settlementInputs: [{ employeeId: empA, noticePayDays: 0 }],
      }),
    });
    expect(regular.status).toBe(400);
    expect(String(regular.json?.message ?? '')).toMatch(/settlementInputs is only valid/i);

    const unknownKind = await call('/v1/payroll/runs?sync=true', {
      method: 'POST',
      userId: USER_ADMIN,
      roles: ['payroll.run'],
      body: aprilRun({ runKind: 'NOT_A_KIND', employeeIds: [empA] }),
    });
    expect(unknownKind.status).toBe(400);
    expect(String(unknownKind.json?.message ?? '')).toMatch(/runKind must be one of/i);
  });

  it('refuses duplicate, out-of-run and malformed settlementInputs', async () => {
    const duplicate = await call('/v1/payroll/runs?sync=true', {
      method: 'POST',
      userId: USER_ADMIN,
      roles: ['payroll.run'],
      body: aprilRun({
        runKind: 'FULL_AND_FINAL',
        employeeIds: [empA],
        settlementInputs: [
          { employeeId: empA, noticePayDays: 10 },
          { employeeId: empA, noticePayDays: 20 },
        ],
      }),
    });
    expect(duplicate.status).toBe(400);
    expect(String(duplicate.json?.message ?? '')).toMatch(/more than once/i);

    const outOfRun = await call('/v1/payroll/runs?sync=true', {
      method: 'POST',
      userId: USER_ADMIN,
      roles: ['payroll.run'],
      body: aprilRun({
        runKind: 'FULL_AND_FINAL',
        employeeIds: [empA],
        settlementInputs: [{ employeeId: empB, noticePayDays: 0 }],
      }),
    });
    expect(outOfRun.status).toBe(400);
    expect(String(outOfRun.json?.message ?? '')).toMatch(/not in this run/i);

    for (const bad of [-1, 1.234, 'ten']) {
      const res = await call('/v1/payroll/runs?sync=true', {
        method: 'POST',
        userId: USER_ADMIN,
        roles: ['payroll.run'],
        body: aprilRun({
          runKind: 'FULL_AND_FINAL',
          employeeIds: [empA],
          settlementInputs: [{ employeeId: empA, noticePayDays: bad }],
        }),
      });
      expect(res.status).toBe(400);
      expect(String(res.json?.message ?? '')).toMatch(/noticePayDays/i);
    }
  });
});

describe('full-and-final settlement pays terminal dues from recorded decisions and the leave ledger', () => {
  let runId: string;

  it('computes leave encashment from the ledger and notice pay from the recorded days', async () => {
    const created = await call('/v1/payroll/runs?sync=true', {
      method: 'POST',
      userId: USER_ADMIN,
      roles: ['payroll.run'],
      body: aprilRun({
        runKind: 'FULL_AND_FINAL',
        employeeIds: [empA, empB],
        settlementInputs: [
          { employeeId: empA, noticePayDays: 30 },
          { employeeId: empB, noticePayDays: 0 },
        ],
      }),
    });
    expect(created.status).toBe(201);
    expect(created.json.status).toBe('COMPUTED');
    expect(created.json.runKind).toBe('FULL_AND_FINAL');
    runId = created.json.runId;

    // Asha: 7 encashable days derived from the ledger, 30 notice days recorded.
    const ashaSnapshot = await snapshotPayload(runId, empA);
    expect(ashaSnapshot.settlement).toBe(true);
    expect(ashaSnapshot.runKind).toBe('FULL_AND_FINAL');
    expect(ashaSnapshot.leaveEncashmentDays).toBe(7);
    expect(ashaSnapshot.noticePayDays).toBe(30);

    const ashaLines = await linesFor(runId, empA);
    const leave = ashaLines.find((l) => l.component_code === 'LEAVE_ENCASHMENT');
    const notice = ashaLines.find((l) => l.component_code === 'NOTICE_PAY');
    expect(leave?.amount_paisa).toBe(String(7 * ONE_DAY));
    expect(leave?.trace.inputs.leaveDays).toBe(7);
    expect(notice?.amount_paisa).toBe(String(30 * ONE_DAY));
    expect(notice?.trace.inputs.noticeDays).toBe(30);
    expect(Number(leave?.amount_paisa ?? 0) + Number(notice?.amount_paisa ?? 0)).toBe(
      37 * ONE_DAY,
    );

    const ashaExceptions = (await exceptionsFor(runId, empA)).map((e) => e.code);
    expect(ashaExceptions).not.toContain('LEAVE_ENCASHMENT_DATA_MISSING');
    expect(ashaExceptions).not.toContain('NOTICE_PAY_DATA_MISSING');

    // Bharat: no encashable leave (balance 0) and notice served (0 days) -
    // neither terminal line is paid, and neither warning fires.
    const bharatSnapshot = await snapshotPayload(runId, empB);
    expect(bharatSnapshot.settlement).toBe(true);
    expect(bharatSnapshot.leaveEncashmentDays).toBe(0);
    expect(bharatSnapshot.noticePayDays).toBe(0);
    const bharatLines = await linesFor(runId, empB);
    expect(bharatLines.some((l) => l.component_code === 'LEAVE_ENCASHMENT')).toBe(false);
    expect(bharatLines.some((l) => l.component_code === 'NOTICE_PAY')).toBe(false);
    const bharatExceptions = (await exceptionsFor(runId, empB)).map((e) => e.code);
    expect(bharatExceptions).not.toContain('LEAVE_ENCASHMENT_DATA_MISSING');
    expect(bharatExceptions).not.toContain('NOTICE_PAY_DATA_MISSING');

    // The run detail and list carry the kind and the honest warning list.
    const detail = await call(`/v1/payroll/runs/${runId}`, {
      userId: USER_ADMIN,
      roles: ['payroll.view'],
    });
    expect(detail.status).toBe(200);
    expect(detail.json.run.runKind).toBe('FULL_AND_FINAL');
    const warningCodes = (detail.json.run.warnings ?? []).map((w: any) => `${w.employeeCode}:${w.code}`);
    expect(warningCodes).not.toContain('FN-A:LEAVE_ENCASHMENT_DATA_MISSING');
    expect(warningCodes).not.toContain('FN-A:NOTICE_PAY_DATA_MISSING');
    expect(warningCodes).not.toContain('FN-B:LEAVE_ENCASHMENT_DATA_MISSING');
    expect(warningCodes).not.toContain('FN-B:NOTICE_PAY_DATA_MISSING');

    const list = await call('/v1/payroll/runs?year=2026&month=4', {
      userId: USER_ADMIN,
      roles: ['payroll.view'],
    });
    expect(list.status).toBe(200);
    expect(list.json.items.find((r: any) => r.runId === runId)?.runKind).toBe('FULL_AND_FINAL');
  });

  it('replays the same settlement request to the same run without adding rows', async () => {
    const replay = await call('/v1/payroll/runs?sync=true', {
      method: 'POST',
      userId: USER_ADMIN,
      roles: ['payroll.run'],
      body: aprilRun({
        runKind: 'FULL_AND_FINAL',
        employeeIds: [empA, empB],
        settlementInputs: [
          { employeeId: empA, noticePayDays: 30 },
          { employeeId: empB, noticePayDays: 0 },
        ],
      }),
    });
    expect(replay.status).toBe(201);
    expect(replay.json.runId).toBe(runId);
    const statements = await owner.query(
      `SELECT count(*)::int AS c FROM payroll_statements WHERE tenant_id = $1 AND run_id = $2`,
      [tenantId, runId],
    );
    expect(statements.rows[0].c).toBe(2);
    const ashaLines = await linesFor(runId, empA);
    expect(ashaLines.filter((l) => l.component_code === 'NOTICE_PAY')).toHaveLength(1);
  });

  it('lets an explicit leaveEncashmentDays override the derived balance', async () => {
    const created = await call('/v1/payroll/runs?sync=true', {
      method: 'POST',
      userId: USER_ADMIN,
      roles: ['payroll.run'],
      body: aprilRun({
        runKind: 'FNF',
        employeeIds: [empA],
        settlementInputs: [
          { employeeId: empA, noticePayDays: 10, leaveEncashmentDays: 2.5 },
        ],
      }),
    });
    expect(created.status).toBe(201);
    expect(created.json.status).toBe('COMPUTED');
    const run = created.json.runId;
    const snapshot = await snapshotPayload(run, empA);
    expect(snapshot.leaveEncashmentDays).toBe(2.5);
    expect(snapshot.noticePayDays).toBe(10);
    const lines = await linesFor(run, empA);
    expect(lines.find((l) => l.component_code === 'LEAVE_ENCASHMENT')?.amount_paisa).toBe(
      String(2.5 * ONE_DAY),
    );
    expect(lines.find((l) => l.component_code === 'NOTICE_PAY')?.amount_paisa).toBe(
      String(10 * ONE_DAY),
    );
  });

  it('still warns NOTICE_PAY_DATA_MISSING when notice pay days are not recorded', async () => {
    const created = await call('/v1/payroll/runs?sync=true', {
      method: 'POST',
      userId: USER_ADMIN,
      roles: ['payroll.run'],
      body: aprilRun({
        runKind: 'FINAL_SETTLEMENT',
        employeeIds: [empA],
      }),
    });
    expect(created.status).toBe(201);
    expect(created.json.status).toBe('COMPUTED');
    const run = created.json.runId;

    const snapshot = await snapshotPayload(run, empA);
    expect(snapshot.leaveEncashmentDays).toBe(7);
    expect(snapshot.noticePayDays).toBeNull();

    const lines = await linesFor(run, empA);
    expect(lines.some((l) => l.component_code === 'NOTICE_PAY')).toBe(false);
    expect(lines.find((l) => l.component_code === 'LEAVE_ENCASHMENT')?.amount_paisa).toBe(
      String(7 * ONE_DAY),
    );

    const codes = (await exceptionsFor(run, empA)).map((e) => e.code);
    expect(codes).toContain('NOTICE_PAY_DATA_MISSING');
    expect(codes).not.toContain('LEAVE_ENCASHMENT_DATA_MISSING');
  });

  it('hashes the settlement decision: a changed noticePayDays computes a different run', async () => {
    const first = await call('/v1/payroll/runs?sync=true', {
      method: 'POST',
      userId: USER_ADMIN,
      roles: ['payroll.run'],
      body: aprilRun({
        runKind: 'SETTLEMENT',
        employeeIds: [empB],
        settlementInputs: [{ employeeId: empB, noticePayDays: 0 }],
      }),
    });
    expect(first.status).toBe(201);
    const firstRunId = first.json.runId;
    const firstHash = await runRequestHash(firstRunId);
    expect(firstHash).toBeTruthy();

    // A voided run frees the one-active-run-per-kind slot so a DIFFERENT
    // settlement decision for the same employee and period can be computed.
    await owner.query(`UPDATE payroll_runs SET status = 'VOIDED', voided_at = now() WHERE tenant_id = $1 AND id = $2`, [
      tenantId,
      firstRunId,
    ]);

    const second = await call('/v1/payroll/runs?sync=true', {
      method: 'POST',
      userId: USER_ADMIN,
      roles: ['payroll.run'],
      body: aprilRun({
        runKind: 'SETTLEMENT',
        employeeIds: [empB],
        settlementInputs: [{ employeeId: empB, noticePayDays: 5 }],
      }),
    });
    expect(second.status).toBe(201);
    const secondRunId = second.json.runId;
    expect(secondRunId).not.toBe(firstRunId);
    const secondHash = await runRequestHash(secondRunId);
    expect(secondHash).toBeTruthy();
    expect(secondHash).not.toBe(firstHash);

    const lines = await linesFor(secondRunId, empB);
    expect(lines.find((l) => l.component_code === 'NOTICE_PAY')?.amount_paisa).toBe(
      String(5 * ONE_DAY),
    );

    // Replaying the changed decision returns the changed run, not the voided one.
    const replay = await call('/v1/payroll/runs?sync=true', {
      method: 'POST',
      userId: USER_ADMIN,
      roles: ['payroll.run'],
      body: aprilRun({
        runKind: 'SETTLEMENT',
        employeeIds: [empB],
        settlementInputs: [{ employeeId: empB, noticePayDays: 5 }],
      }),
    });
    expect(replay.status).toBe(201);
    expect(replay.json.runId).toBe(secondRunId);
  });

  it('carries runKind and settlementInputs through the worker path', async () => {
    const created = await call('/v1/payroll/runs', {
      method: 'POST',
      userId: USER_ADMIN,
      roles: ['payroll.run'],
      body: {
        period: { periodStart: '2026-05-01', periodEnd: '2026-05-31', financialYear: '2026-27' },
        runKind: 'FULL_AND_FINAL',
        employeeIds: [empC],
        settlementInputs: [{ employeeId: empC, noticePayDays: 15 }],
      },
    });
    expect(created.status).toBe(201);
    expect(created.json.status).toBe('COMPUTING');
    expect(created.json.runKind).toBe('FULL_AND_FINAL');
    const runId = created.json.runId;

    // The queued job carries the decision.
    const job = await owner.query<{ payload: Record<string, any> }>(
      `SELECT payload FROM jobs WHERE tenant_id = $1 AND queue = $2 ORDER BY id DESC LIMIT 1`,
      [tenantId, QUEUE],
    );
    expect(job.rows[0]?.payload.runKind).toBe('FULL_AND_FINAL');
    expect(job.rows[0]?.payload.settlementInputs).toEqual([
      { employeeId: empC, noticePayDays: 15 },
    ]);

    for (let i = 0; i < 10; i++) {
      const status = await owner.query<{ status: string }>(
        `SELECT status FROM payroll_runs WHERE tenant_id = $1 AND id = $2`,
        [tenantId, runId],
      );
      if (status.rows[0]?.status === 'COMPUTED') break;
      await processNextJob(workerDb);
    }
    const status = await owner.query<{ status: string; run_kind: string; manifest: any }>(
      `SELECT status, run_kind, manifest FROM payroll_runs WHERE tenant_id = $1 AND id = $2`,
      [tenantId, runId],
    );
    expect(status.rows[0]?.status).toBe('COMPUTED');
    expect(status.rows[0]?.run_kind).toBe('FULL_AND_FINAL');
    expect(status.rows[0]?.manifest?.runKind).toBe('FULL_AND_FINAL');
    expect(status.rows[0]?.manifest?.settlementInputs).toEqual([
      { employeeId: empC, noticePayDays: 15 },
    ]);

    // Chitra: 6 encashable days (the +2 after her 15 May exit is excluded),
    // 15 notice days recorded on the run.
    const snapshot = await snapshotPayload(runId, empC);
    expect(snapshot.settlement).toBe(true);
    expect(snapshot.runKind).toBe('FULL_AND_FINAL');
    expect(snapshot.leaveEncashmentDays).toBe(6);
    expect(snapshot.noticePayDays).toBe(15);

    const lines = await linesFor(runId, empC);
    const leave = lines.find((l) => l.component_code === 'LEAVE_ENCASHMENT');
    const notice = lines.find((l) => l.component_code === 'NOTICE_PAY');
    expect(leave?.amount_paisa).toBe(String(6 * ONE_DAY));
    expect(notice?.amount_paisa).toBe(String(15 * ONE_DAY));

    const codes = (await exceptionsFor(runId, empC)).map((e) => e.code);
    expect(codes).not.toContain('LEAVE_ENCASHMENT_DATA_MISSING');
    expect(codes).not.toContain('NOTICE_PAY_DATA_MISSING');
  });
});
