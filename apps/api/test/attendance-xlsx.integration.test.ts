/**
 * Attendance from a file, without phantom employees.
 *
 * What is proved here:
 *
 *   • an attendance row that names an employee who does not exist is an ERROR
 *     naming the row - and it creates NO employee;
 *   • the same attendance in a CSV and in a workbook gives the SAME answer;
 *   • the attendance the importer writes is the attendance the payroll engine
 *     reads: the absences it carries cost the employee exactly what the
 *     engine's loss-of-pay says they cost;
 *   • the generic importer does not create an employee out of an attendance
 *     row either - that is where a mistyped code became a person.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import writeXlsxFile from 'write-excel-file/node';
import { computeEmployeePayroll, computePeriodMath, VERIFIED_RULE_PACKS } from '@hrms/payroll-engine';
import { assembleSnapshots } from '@hrms/payroll-runner';
import { AppModule } from '../src/app.module.js';
import { testUserId } from './test-ids.js';

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';

const owner = new pg.Client({ connectionString: OWNER_URL });

const PERIOD_START = '2026-06-01';
const PERIOD_END = '2026-06-30';

/** The engine's policy, as the payroll API sets it. */
const POLICY = {
  lopModel: 'FIXED_DIVISOR' as const,
  lopDivisor: 30,
  otDivisorDays: 26,
  otHoursPerDay: 8,
  otMultiplier: '2',
  wageFloorEnabled: true,
  gratuityProvisionRate: '0.0481',
  bonusProvisionRate: '0.0833',
  minimumNetPaise: null,
};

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
  // 30,00,000 paise a month: exactly 1,00,000 paise for each of the 30 days
  // of the period, so a lost day is exactly 1,00,000 paise of pay.
  monthly: { BASIC: '3000000' },
};

let app: INestApplication;
let baseUrl: string;
let tenantA: string;
let tenantB: string;
let userA: string;
let userB: string;
let employeeA: string;
let employeeParityA: string;
let employeeParityB: string;
let structureA: string;

async function call(path: string, opts: any = {}) {
  const headers: Record<string, string> = {};
  if (opts.tenantId) headers['x-tenant-id'] = opts.tenantId;
  if (opts.userId) headers['x-user-id'] = opts.userId;
  if (opts.roles) headers['x-roles'] = opts.roles.join(',');
  if (opts.contentType) headers['content-type'] = opts.contentType;
  const res = await fetch(`${baseUrl}${path}`, {
    method: opts.method ?? 'GET',
    headers,
    body: opts.body,
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = text.length > 0 ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, text, json };
}

function file(form: FormData, name: string, bytes: Buffer, type: string): FormData {
  form.append('file', new Blob([new Uint8Array(bytes)], { type }), name);
  return form;
}

async function workbook(rows: Array<Array<string | number | null>>): Promise<Buffer> {
  return writeXlsxFile(rows as never, { sheet: 'Attendance' }).toBuffer();
}

async function seedEmployee(tenant: string, code: string, name: string) {
  const entity = (await owner.query(
    `INSERT INTO legal_entities (tenant_id, name) VALUES ($1, $2) RETURNING id`,
    [tenant, `Att ${code}`],
  )).rows[0].id;
  const location = (await owner.query(
    `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1, $2, $3, 'MH') RETURNING id`,
    [tenant, entity, `Loc ${code}`],
  )).rows[0].id;
  const employee = (await owner.query(
    `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags)
     VALUES ($1, $2, $3, '1990-01-01', 'FEMALE', '2020-01-01', $4, '{}'::jsonb) RETURNING id`,
    [tenant, code, name, location],
  )).rows[0].id;
  return { employee, entity, location };
}

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant('it_att_a') AS id`)).rows[0].id;
  tenantB = (await owner.query(`SELECT provision_tenant('it_att_b') AS id`)).rows[0].id;
  userA = testUserId(tenantA, 1);
  userB = testUserId(tenantB, 1);

  const a = await seedEmployee(tenantA, 'ATT-EXISTS', 'Existing Employee');
  employeeA = a.employee;
  const b = await seedEmployee(tenantB, 'ATT-EXISTS', 'Existing Employee');
  expect(b.employee).toBeTruthy();
  // A pair of employees of their own, so the CSV/workbook comparison below
  // is not confused by the days another test wrote.
  employeeParityA = (await seedEmployee(tenantA, 'ATT-PARITY', 'Parity Employee')).employee;
  employeeParityB = (await seedEmployee(tenantB, 'ATT-PARITY', 'Parity Employee')).employee;

  // A salary version for the loss-of-pay proof: 30,00,000 paise a month.
  structureA = (await owner.query(
    `INSERT INTO salary_structures (tenant_id, name, status) VALUES ($1, 'Default', 'PUBLISHED') RETURNING id`,
    [tenantA],
  )).rows[0].id;
  await owner.query(
    `INSERT INTO employee_salary_versions (tenant_id, employee_id, structure_id, ctc_paisa, components, valid_from)
     VALUES ($1, $2, $3, 36000000, $4::jsonb, '2026-01-01')`,
    [tenantA, employeeA, structureA, JSON.stringify(COMPONENTS)],
  );

  app = await NestFactory.create(AppModule, { logger: ['error'], bodyParser: false });
  // The body parsers are the API's own (see apps/api/src/main.ts): a workbook
  // arrives as BYTES, not as text.
  const express = (await import('express')).default;
  app.use(express.json({ limit: '2mb' }));
  app.use(express.text({ type: ['text/csv', 'text/plain'], limit: '20mb' }));
  app.use(
    express.raw({
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      limit: '20mb',
    }),
  );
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

describe('attendance from a workbook', () => {
  it('an attendance row that names no employee is an ERROR, and creates NO employee', async () => {
    const book = await workbook([
      ['employee_code', 'date', 'status'],
      ['ATT-EXISTS', '2026-06-01', 'PRESENT'],
      ['ATT-TYPO', '2026-06-01', 'PRESENT'],
    ]);

    const res = await call('/v1/attendance/import/xlsx', {
      method: 'POST',
      tenantId: tenantA,
      userId: userA,
      roles: ['hr.write'],
      body: file(new FormData(), 'attendance.xlsx', book,
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'),
    });

    expect(res.status, res.text).toBe(201);
    // The good row was written.
    expect(res.json.inserted).toBe(1);
    // The bad row was refused, and the refusal names the row and the code.
    expect(res.json.rejected).toBe(1);
    expect(res.json.errors).toHaveLength(1);
    expect(res.json.errors[0].row).toBe(3);
    expect(res.json.errors[0].message).toContain('ATT-TYPO');

    // NO EMPLOYEE WAS CREATED. This is the whole point of the feature: a
    // mistyped code in a spreadsheet must not become a person who then joins
    // the payroll.
    const employees = await owner.query(
      `SELECT id, full_name FROM employees WHERE tenant_id = $1 AND employee_code = 'ATT-TYPO'`,
      [tenantA],
    );
    expect(employees.rows).toHaveLength(0);

    // The employees of the tenant are exactly the ones that were there: the
    // mistyped code added nobody.
    const all = await owner.query(
      `SELECT employee_code FROM employees WHERE tenant_id = $1 ORDER BY employee_code`,
      [tenantA],
    );
    expect(all.rows.map((r) => r.employee_code)).toEqual(['ATT-EXISTS', 'ATT-PARITY']);

    // The good row IS there.
    const day = await owner.query(
      `SELECT status FROM attendance_days WHERE tenant_id = $1 AND employee_id = $2 AND day_date = '2026-06-01'`,
      [tenantA, employeeA],
    );
    expect(day.rows).toHaveLength(1);
    expect(day.rows[0].status).toBe('PRESENT');
  });

  it('the same attendance in a CSV and in a workbook gives the same answer', async () => {
    const rows = [
      ['employee_code', 'date', 'status'],
      ['ATT-PARITY', '2026-06-02', 'PRESENT'],
      ['ATT-TYPO', '2026-06-02', 'ABSENT'],
      ['ATT-PARITY', '2026-06-03', 'PRESENT'],
    ];
    const csv = rows.map((row) => row.join(',')).join('\n');
    const book = await workbook(rows);

    // The CSV goes to one tenant, the workbook to another: the same rows,
    // the same employees, the same answer - and neither import can see the
    // other's days.
    const fromCsv = await call('/v1/attendance/import', {
      method: 'POST',
      tenantId: tenantA,
      userId: userA,
      roles: ['hr.write'],
      body: file(new FormData(), 'attendance.csv', Buffer.from(csv, 'utf8'), 'text/csv'),
    });
    const fromWorkbook = await call('/v1/attendance/import/xlsx', {
      method: 'POST',
      tenantId: tenantB,
      userId: userB,
      roles: ['hr.write'],
      body: file(new FormData(), 'attendance.xlsx', book,
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'),
    });

    expect(fromCsv.status, fromCsv.text).toBe(201);
    expect(fromWorkbook.status, fromWorkbook.text).toBe(201);
    expect(fromWorkbook.json).toEqual(fromCsv.json);

    // And the days they wrote are the same days, in their own tenants.
    const daysA = await owner.query(
      `SELECT day_date, status FROM attendance_days WHERE tenant_id = $1 AND employee_id = $2 ORDER BY day_date`,
      [tenantA, employeeParityA],
    );
    const daysB = await owner.query(
      `SELECT day_date, status FROM attendance_days WHERE tenant_id = $1 AND employee_id = $2 ORDER BY day_date`,
      [tenantB, employeeParityB],
    );
    expect(daysA.rows).toHaveLength(2);
    expect(daysB.rows).toEqual(daysA.rows);
  });

  it('the attendance it writes is the attendance the engine reads, and absences cost a day', async () => {
    // 30 days for the period: 28 present, 2 absent.
    const rows: Array<Array<string | number | null>> = [['employee_code', 'date', 'status']];
    for (let day = 1; day <= 30; day += 1) {
      const date = `2026-06-${String(day).padStart(2, '0')}`;
      const status = day === 7 || day === 8 ? 'ABSENT' : 'PRESENT';
      rows.push(['ATT-EXISTS', date, status]);
    }
    const book = await workbook(rows);

    const res = await call('/v1/attendance/import/xlsx', {
      method: 'POST',
      tenantId: tenantA,
      userId: userA,
      roles: ['hr.write'],
      body: file(new FormData(), 'attendance.xlsx', book,
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'),
    });
    expect(res.status, res.text).toBe(201);
    expect(res.json.rejected).toBe(0);
    expect(res.json.inserted + res.json.updated + res.json.duplicates).toBe(30);

    // The engine's own bridge: the rows in the database become the snapshot
    // the engine consumes.
    const pool = new pg.Pool({ connectionString: OWNER_URL });
    const client = await pool.connect();
    try {
      const snapshots = await assembleSnapshots(client, [employeeA], {
        periodStart: PERIOD_START,
        periodEnd: PERIOD_END,
      });
      expect(snapshots).toHaveLength(1);
      const snapshot = snapshots[0]!;

      // The days the importer wrote are the days the engine reads.
      expect(snapshot.days).not.toBeNull();
      expect(snapshot.days).toHaveLength(30);
      const absent = snapshot.days!.filter((day) => day.status === 'ABSENT');
      expect(absent).toHaveLength(2);

      // The loss of pay: two absent days cost two days of a 30-day month.
      const math = computePeriodMath(
        { periodStart: PERIOD_START, periodEnd: PERIOD_END, financialYear: '2026-27' },
        snapshot,
        POLICY,
      );
      expect(math.daysInPeriod).toBe(30);
      expect(math.lopDays.toString()).toBe('2');
      expect(math.effectiveLopDays.toString()).toBe('2');
      expect(math.payableDays.toString()).toBe('28');
      // The factor is 1 - 2/30: the engine's own loss-of-pay model, to six
      // places (a Decimal carries thirty-four, which is why this is rounded
      // before it is compared).
      expect(math.factor.toDecimalPlaces(6).toString()).toBe('0.933333');
      expect(math.attendanceMatches).toBe(true);

      // And the money: 30,00,000 paise a month, less two days of it.
      const result = computeEmployeePayroll({
        snapshot,
        period: { periodStart: PERIOD_START, periodEnd: PERIOD_END, financialYear: '2026-27' },
        policy: POLICY,
        rulePacks: VERIFIED_RULE_PACKS,
      });
      const basic = result.lines.find((line) => line.code === 'BASIC');
      expect(basic).toBeDefined();
      // 30,00,000 x (1 - 2/30) = 28,00,000 paise, to the paisa.
      expect(String(basic!.amountPaise)).toBe('2800000');
    } finally {
      client.release();
      await pool.end();
    }
  });

  it('a corrected cell is an UPDATE, and the change is audited', async () => {
    // The same file as the parity import, with one day corrected.
    const book = await workbook([
      ['employee_code', 'date', 'status'],
      ['ATT-PARITY', '2026-06-02', 'ABSENT'],
      ['ATT-PARITY', '2026-06-03', 'PRESENT'],
    ]);

    const res = await call('/v1/attendance/import/xlsx', {
      method: 'POST',
      tenantId: tenantA,
      userId: userA,
      roles: ['hr.write'],
      body: file(new FormData(), 'attendance.xlsx', book,
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'),
    });

    expect(res.status, res.text).toBe(201);
    // The corrected day was updated; the other was left alone.
    expect(res.json.updated).toBe(1);
    expect(res.json.inserted).toBe(0);
    expect(res.json.duplicates).toBe(1);

    const day = await owner.query(
      `SELECT status FROM attendance_days WHERE tenant_id = $1 AND employee_id = $2 AND day_date = '2026-06-02'`,
      [tenantA, employeeParityA],
    );
    expect(day.rows[0].status).toBe('ABSENT');

    // A day that changed is money that changed: it is audited.
    const audit = await owner.query(
      `SELECT after FROM audit_log WHERE tenant_id = $1 AND action = 'attendance.import.applied'`,
      [tenantA],
    );
    expect(audit.rows.length).toBeGreaterThan(0);
    expect(JSON.stringify(audit.rows[0].after)).toContain('ATT-PARITY');
  });

  it('a row that names an employee and describes nothing is REPORTED', async () => {
    // A file whose rows carry an employee code and nothing else used to
    // create an employee named after the code. It creates none now - and it
    // says so, because importing nothing quietly is not an answer an operator
    // can act on.
    const book = await workbook([['employee_code'], ['ONLY-A-CODE']]);

    const res = await call('/v1/importers/xlsx', {
      method: 'POST',
      tenantId: tenantA,
      userId: userA,
      roles: ['hr.write'],
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      body: book,
    });

    expect(res.status, res.text).toBe(201);
    expect(res.json.imported.employees).toBe(0);

    const employees = await owner.query(
      `SELECT id FROM employees WHERE tenant_id = $1 AND employee_code = 'ONLY-A-CODE'`,
      [tenantA],
    );
    expect(employees.rows).toHaveLength(0);

    expect(res.json.errors.some((e: any) => e.message.includes('ONLY-A-CODE'))).toBe(true);
  });

  it('the generic importer does not create an employee out of an attendance row', async () => {
    const book = await workbook([
      ['employee_code', 'date', 'status'],
      ['NEW-TYPO', '2026-06-01', 'PRESENT'],
      ['NEW-TYPO', '2026-06-02', 'PRESENT'],
    ]);

    const res = await call('/v1/importers/xlsx', {
      method: 'POST',
      tenantId: tenantA,
      userId: userA,
      roles: ['hr.write'],
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      body: book,
    });

    expect(res.status, res.text).toBe(201);
    // No employee was created for the attendance rows.
    expect(res.json.imported.employees).toBe(0);
    expect(res.json.imported.attendanceDays).toBe(0);

    const employees = await owner.query(
      `SELECT id FROM employees WHERE tenant_id = $1 AND employee_code = 'NEW-TYPO'`,
      [tenantA],
    );
    expect(employees.rows).toHaveLength(0);

    // And the rows are reported, with the row they are on.
    expect(res.json.errors.length).toBeGreaterThan(0);
    expect(res.json.errors.some((e: any) => e.message.includes('NEW-TYPO'))).toBe(true);
  });
});
