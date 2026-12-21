/**
 * The client's own attendance shape, imported.
 *
 * The client sends a MATRIX: one row per employee, a column per day, the
 * status of the day in the cell, and the sheet is called whatever the month
 * was called (`Attendence`, `Attendance`, `Sheet1`, `Sheet2`).
 *
 * What is proved here:
 *
 *   • a wide workbook imports: the days are written, with the statuses the
 *     client's letters mean;
 *   • the sheet is found BY ITS SHAPE, whatever it is called;
 *   • a letter nobody knows is REPORTED, and that day is never read as
 *     "present";
 *   • a total that disagrees with the cells it counts is REPORTED;
 *   • a row that names an employee who does not exist is REPORTED, and it
 *     creates NO employee;
 *   • the long format still behaves exactly as it always has.
 *
 * The workbooks here are SYNTHETIC: the client's shape, made-up codes. No
 * employee of the client's is in this file.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import writeXlsxFile from 'write-excel-file/node';
import { AppModule } from '../src/app.module.js';
import { testUserId } from './test-ids.js';

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';

const owner = new pg.Client({ connectionString: OWNER_URL });

/** The dates the synthetic sheets carry. */
const DATES = ['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04'];

/** One employee of a synthetic wide sheet. */
interface SyntheticEmployee {
  name: string;
  code: string;
  days: string[];
  /** What the sheet's own totals say about this row. */
  totals?: unknown[];
}

let app: INestApplication;
let baseUrl: string;
let tenantId: string;
let userId: string;
let employeeOne: string;
let employeeTwo: string;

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

/**
 * A workbook in the client's shape.
 *
 * The sheets are given as they are wanted: the attendance sheet may be the
 * first, the second, or the last, and it may be called anything.
 */
async function workbook(sheets: { name: string; rows: unknown[][] }[]): Promise<Buffer> {
  return writeXlsxFile(
    sheets.map((sheet) => ({
      sheet: sheet.name,
      data: sheet.rows,
      dateFormat: 'yyyy-mm-dd',
    })) as never,
  ).toBuffer();
}

/** The rows of a wide sheet: identity columns, a column per day, the totals. */
function wideRows(
  employees: SyntheticEmployee[],
  options: { dates?: string[]; summaries?: string[]; codeHeader?: string } = {},
): unknown[][] {
  const dates = options.dates ?? DATES;
  const summaries = options.summaries ?? ['Total P', 'Total A', 'Total O', 'Total H'];
  const header = ['Name', options.codeHeader ?? 'Emp Code', ...dates, ...summaries];
  return [
    header,
    ...employees.map((employee) => [
      employee.name,
      employee.code,
      ...employee.days,
      ...(employee.totals ?? []),
    ]),
  ];
}

async function seedEmployee(tenant: string, code: string, name: string) {
  const entity = (await owner.query(
    `INSERT INTO legal_entities (tenant_id, name) VALUES ($1, $2) RETURNING id`,
    [tenant, `Wide ${code}`],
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
  return employee;
}

/** The days of an employee, as the database holds them. */
async function daysOf(employee: string) {
  const { rows } = await owner.query(
    `SELECT day_date, status FROM attendance_days
      WHERE tenant_id = $1 AND employee_id = $2 ORDER BY day_date`,
    [tenantId, employee],
  );
  return rows.map((row) => `${String(row.day_date)} ${row.status}`);
}

beforeAll(async () => {
  await owner.connect();
  tenantId = (await owner.query(`SELECT provision_tenant('it_wide_a') AS id`)).rows[0].id;
  userId = testUserId(tenantId, 1);
  employeeOne = await seedEmployee(tenantId, 'WIDE-001', 'First Employee');
  employeeTwo = await seedEmployee(tenantId, 'WIDE-002', 'Second Employee');

  app = await NestFactory.create(AppModule, { logger: ['error'], bodyParser: false });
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
  await owner.query('SELECT purge_tenant($1)', [tenantId]);
  await owner.end();
}, 60_000);

describe('attendance from a wide workbook', () => {
  it('imports a matrix of days: one row per employee, a column per day', async () => {
    const book = await workbook([
      {
        name: 'Attendence',
        rows: wideRows([
          { name: 'First Employee', code: 'WIDE-001', days: ['P', 'A', 'O', 'H'], totals: [1, 1, 1, 1] },
          { name: 'Second Employee', code: 'WIDE-002', days: ['P', 'P', 'HD', 'V'], totals: [2, 0, 0, 0] },
        ]),
      },
    ]);

    const res = await call('/v1/attendance/import/xlsx', {
      method: 'POST',
      tenantId,
      userId,
      roles: ['hr.write'],
      body: file(new FormData(), 'attendance.xlsx', book,
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'),
    });

    expect(res.status, res.text).toBe(201);
    // The file was read as the wide format, and it says which sheet.
    expect(res.json.format).toBe('wide');
    expect(res.json.sheet).toBe('Attendence');
    expect(res.json.rows).toBe(2);
    expect(res.json.rowsImported).toBe(2);
    expect(res.json.rejected).toBe(0);
    expect(res.json.unreadableCells).toBe(0);
    expect(res.json.summaryMismatches).toBe(0);
    expect(res.json.errors).toHaveLength(0);
    // Four days for each of the two employees.
    expect(res.json.inserted).toBe(8);

    // And the days are in the database, with the statuses the letters mean.
    expect(await daysOf(employeeOne)).toEqual([
      '2026-11-01 PRESENT',
      '2026-11-02 ABSENT',
      '2026-11-03 WEEKLY_OFF',
      '2026-11-04 HOLIDAY',
    ]);
    expect(await daysOf(employeeTwo)).toEqual([
      '2026-11-01 PRESENT',
      '2026-11-02 PRESENT',
      '2026-11-03 HALF_DAY',
      '2026-11-04 LOP_LEAVE',
    ]);
  });

  it('finds the attendance sheet BY ITS SHAPE, whatever it is called', async () => {
    const book = await workbook([
      { name: 'Notes', rows: [['about the month'], ['nothing else']] },
      {
        name: 'Sheet2',
        rows: wideRows(
          [{ name: 'First Employee', code: 'WIDE-001', days: ['P', 'P', 'P', 'P'], totals: [4, 0, 0, 0] }],
          { dates: ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04'] },
        ),
      },
      // A payroll sheet: a code column and a column per month, but the cells
      // are amounts. It must not be mistaken for the attendance.
      {
        name: 'Payroll',
        rows: [['Emp Code', '2026-11-01', '2026-11-02', '2026-11-03'], ['WIDE-001', 1000, 2000, 3000]],
      },
    ]);

    const res = await call('/v1/attendance/import/xlsx', {
      method: 'POST',
      tenantId,
      userId,
      roles: ['hr.write'],
      body: file(new FormData(), 'attendance.xlsx', book,
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'),
    });

    expect(res.status, res.text).toBe(201);
    expect(res.json.format).toBe('wide');
    expect(res.json.sheet).toBe('Sheet2');
    expect(res.json.inserted).toBe(4);
    // The December days are the ones that were written.
    const { rows } = await owner.query(
      `SELECT day_date, status FROM attendance_days
        WHERE tenant_id = $1 AND employee_id = $2 AND day_date >= '2026-12-01' ORDER BY day_date`,
      [tenantId, employeeOne],
    );
    expect(rows).toHaveLength(4);
    expect(rows.every((row) => row.status === 'PRESENT')).toBe(true);
  });

  it('reads the employee code under any of the client spellings', async () => {
    const book = await workbook([
      {
        name: 'Sheet1',
        rows: wideRows(
          [{ name: 'Second Employee', code: 'WIDE-002', days: ['A', 'A', 'A', 'A'], totals: [0, 4, 0, 0] }],
          { codeHeader: 'EMP Code', dates: ['2027-01-01', '2027-01-02', '2027-01-03', '2027-01-04'] },
        ),
      },
    ]);

    const res = await call('/v1/attendance/import/xlsx', {
      method: 'POST',
      tenantId,
      userId,
      roles: ['hr.write'],
      body: file(new FormData(), 'attendance.xlsx', book,
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'),
    });

    expect(res.status, res.text).toBe(201);
    expect(res.json.rowsImported).toBe(1);
    expect(res.json.rejected).toBe(0);
    const { rows } = await owner.query(
      `SELECT status FROM attendance_days
        WHERE tenant_id = $1 AND employee_id = $2 AND day_date = '2027-01-01'`,
      [tenantId, employeeTwo],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('ABSENT');
  });

  it('REPORTS a letter nobody knows, and never reads it as present', async () => {
    const book = await workbook([
      {
        name: 'Attendence',
        rows: wideRows([
          // The third day carries a letter that is not one of the client's.
          { name: 'First Employee', code: 'WIDE-001', days: ['P', 'P', 'Z', 'P'], totals: [3, 0, 0, 0] },
        ], { dates: ['2027-02-01', '2027-02-02', '2027-02-03', '2027-02-04'] }),
      },
    ]);

    const res = await call('/v1/attendance/import/xlsx', {
      method: 'POST',
      tenantId,
      userId,
      roles: ['hr.write'],
      body: file(new FormData(), 'attendance.xlsx', book,
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'),
    });

    expect(res.status, res.text).toBe(201);
    expect(res.json.unreadableCells).toBe(1);
    expect(res.json.errors.length).toBeGreaterThan(0);
    const error = res.json.errors.find((e: any) => e.message.includes('unreadable status "Z"'));
    expect(error).toBeDefined();
    // The error names the row of the sheet, as a spreadsheet counts.
    expect(error.row).toBe(2);
    expect(error.message).toContain('2027-02-03');
    // Three days were written; the unreadable one was NOT.
    expect(res.json.inserted).toBe(3);
    const { rows } = await owner.query(
      `SELECT day_date, status FROM attendance_days
        WHERE tenant_id = $1 AND employee_id = $2 AND day_date BETWEEN '2027-02-01' AND '2027-02-04'
        ORDER BY day_date`,
      [tenantId, employeeOne],
    );
    expect(rows).toHaveLength(3);
    expect(rows.map((row) => String(row.day_date))).toEqual([
      '2027-02-01',
      '2027-02-02',
      '2027-02-04',
    ]);
  });

  it('REPORTS a total that disagrees with the cells it counts', async () => {
    const book = await workbook([
      {
        name: 'Attendence',
        rows: wideRows([
          // The sheet says one present and one absent; the cells say one
          // present and three absent.
          { name: 'First Employee', code: 'WIDE-001', days: ['P', 'A', 'A', 'A'], totals: [1, 1, 0, 0] },
        ], { dates: ['2027-03-01', '2027-03-02', '2027-03-03', '2027-03-04'] }),
      },
    ]);

    const res = await call('/v1/attendance/import/xlsx', {
      method: 'POST',
      tenantId,
      userId,
      roles: ['hr.write'],
      body: file(new FormData(), 'attendance.xlsx', book,
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'),
    });

    expect(res.status, res.text).toBe(201);
    expect(res.json.summaryMismatches).toBe(1);
    const error = res.json.errors.find((e: any) => e.message.includes('Total A'));
    expect(error).toBeDefined();
    expect(error.row).toBe(2);
    expect(error.message).toContain('says 1');
    expect(error.message).toContain('count 3');
    // The days are still imported: the totals are a CHECK, not an input.
    expect(res.json.inserted).toBe(4);
  });

  it('REPORTS a row that names an employee who does not exist, and creates NOTHING', async () => {
    const before = await owner.query(
      `SELECT employee_code FROM employees WHERE tenant_id = $1 ORDER BY employee_code`,
      [tenantId],
    );

    const book = await workbook([
      {
        name: 'Attendence',
        rows: wideRows([
          { name: 'First Employee', code: 'WIDE-001', days: ['P', 'P', 'P', 'P'], totals: [4, 0, 0, 0] },
          { name: 'A Mistake', code: 'WIDE-TYPO', days: ['P', 'P', 'P', 'P'], totals: [4, 0, 0, 0] },
        ], { dates: ['2027-04-01', '2027-04-02', '2027-04-03', '2027-04-04'] }),
      },
    ]);

    const res = await call('/v1/attendance/import/xlsx', {
      method: 'POST',
      tenantId,
      userId,
      roles: ['hr.write'],
      body: file(new FormData(), 'attendance.xlsx', book,
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'),
    });

    expect(res.status, res.text).toBe(201);
    expect(res.json.rows).toBe(2);
    expect(res.json.rowsImported).toBe(1);
    expect(res.json.rejected).toBe(1);
    const error = res.json.errors.find((e: any) => e.message.includes('WIDE-TYPO'));
    expect(error).toBeDefined();
    expect(error.row).toBe(3);
    expect(error.message).toContain('no employee was created');
    // Only the good row was written.
    expect(res.json.inserted).toBe(4);

    // NO EMPLOYEE WAS CREATED. The tenant's employees are exactly the ones
    // that were there before the import.
    const after = await owner.query(
      `SELECT employee_code FROM employees WHERE tenant_id = $1 ORDER BY employee_code`,
      [tenantId],
    );
    expect(after.rows.map((r) => r.employee_code)).toEqual(before.rows.map((r) => r.employee_code));
    const created = await owner.query(
      `SELECT id FROM employees WHERE tenant_id = $1 AND employee_code = 'WIDE-TYPO'`,
      [tenantId],
    );
    expect(created.rows).toHaveLength(0);
  });

  it('the LONG format still behaves exactly as before', async () => {
    const csv = [
      'employee_code,date,status',
      'WIDE-001,2027-05-01,PRESENT',
      'WIDE-002,2027-05-01,ABSENT',
    ].join('\n');
    const book = await workbook([
      {
        name: 'Attendance',
        rows: [
          ['employee_code', 'date', 'status'],
          ['WIDE-001', '2027-06-01', 'PRESENT'],
          ['WIDE-002', '2027-06-01', 'ABSENT'],
        ],
      },
    ]);

    const fromCsv = await call('/v1/attendance/import', {
      method: 'POST',
      tenantId,
      userId,
      roles: ['hr.write'],
      body: file(new FormData(), 'attendance.csv', Buffer.from(csv, 'utf8'), 'text/csv'),
    });
    const fromBook = await call('/v1/attendance/import/xlsx', {
      method: 'POST',
      tenantId,
      userId,
      roles: ['hr.write'],
      body: file(new FormData(), 'attendance.xlsx', book,
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'),
    });

    expect(fromCsv.status, fromCsv.text).toBe(201);
    expect(fromBook.status, fromBook.text).toBe(201);
    // The same answer, whichever way the file arrives.
    expect(fromBook.json).toEqual(fromCsv.json);
    // And the long format answers with exactly the five fields it always
    // answered with - no "format", no wide-only counters.
    expect(Object.keys(fromBook.json).sort()).toEqual([
      'duplicates',
      'errors',
      'inserted',
      'rejected',
      'updated',
    ]);
    expect(fromBook.json.inserted).toBe(2);
    expect(fromBook.json.rejected).toBe(0);
  });
});
