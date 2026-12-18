/**
 * The holiday calendar against the LIVE Postgres 17 container.
 *
 * A public holiday the attendance sheet does not carry must not cost the
 * employee a day's pay: the day is a HOLIDAY, not an absence. Before this,
 * the calendar was reference data that nothing read, so a month with two
 * public holidays was short two days - and the run said the sheet and the
 * period disagreed, instead of paying the employee.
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

let app: INestApplication;
let baseUrl: string;
let tenant: string;
let employee: string;
let location: string;

const PERIOD_START = '2026-05-01';
const PERIOD_END = '2026-05-31';
const HOLIDAY = '2026-05-15';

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
  tenant = (await owner.query(`SELECT provision_tenant('it_holiday_a') AS id`)).rows[0].id;
  // This file's own users, derived from the tenant: no two test files claim
  // the same id, so they cannot quietly interfere with each other.
  USER_1 = testUserId(tenant, 1);

  const entity = (
    await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'Holiday Test Ltd') RETURNING id`, [tenant])
  ).rows[0].id;
  location = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code)
       VALUES ($1, $2, 'Holiday Location', 'MH') RETURNING id`,
      [tenant, entity],
    )
  ).rows[0].id;
  employee = (
    await owner.query(
      `INSERT INTO employees
         (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, status, statutory_flags)
       VALUES ($1, 'HT-E1', 'Holiday Employee', '1990-01-01', 'MALE', '2026-05-01', $2, 'ACTIVE',
               '{"pf": true, "pfEps": true, "esi": false, "bonusDaysWorkedInYear": 240}'::jsonb)
       RETURNING id`,
      [tenant, location],
    )
  ).rows[0].id;
  const structure = (
    await owner.query(
      `INSERT INTO salary_structures (tenant_id, name, status) VALUES ($1, 'Holiday Standard', 'PUBLISHED') RETURNING id`,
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
        ],
        monthly: { BASIC: '24000000' },
      }),
    ],
  );

  // The sheet carries every day of the month EXCEPT the public holiday: the
  // device was off, so nothing was punched.
  for (let day = 1; day <= 31; day++) {
    const date = `2026-05-${String(day).padStart(2, '0')}`;
    if (date === HOLIDAY) continue;
    await owner.query(
      `INSERT INTO attendance_days
         (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version)
       VALUES ($1, $2, $3, 'PRESENT', 480, 0, 'test')`,
      [tenant, employee, date],
    );
  }

  // The tenant's holiday calendar.
  await owner.query(
    `INSERT INTO holidays (tenant_id, location_id, holiday_date, name, kind)
     VALUES ($1, $2, $3, 'Test Public Holiday', 'PUBLIC')`,
    [tenant, location, HOLIDAY],
  );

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

describe('the holiday calendar', () => {
  it('pays the employee for a public holiday the sheet does not carry', async () => {
    const run = await call('/v1/payroll/runs?sync=true', {
      method: 'POST',
      userId: USER_1,
      roles: ['payroll.run'],
      body: {
        period: { periodStart: PERIOD_START, periodEnd: PERIOD_END, financialYear: '2026-27' },
        employeeIds: [employee],
      },
    });
    expect(run.status, JSON.stringify(run.json)).toBe(201);
    expect(run.json.status).toBe('COMPUTED');

    // The sheet and the period agree: the holiday is a day, not an absence.
    const mismatch = (run.json.blockers ?? []).filter(
      (b: any) => b.code === 'ATTENDANCE_DAY_MISMATCH',
    );
    expect(mismatch).toEqual([]);

    // Every day of the month is paid, holiday included.
    const detail = await call(`/v1/payroll/runs/${run.json.runId}`, {
      userId: USER_1,
      roles: ['payroll.view'],
    });
    const statement = detail.json.results?.[0] ?? detail.json.statements?.[0];
    expect(String(statement.payableDays)).toBe('31');
    // A full month of pay, not 30 days of it.
    expect(statement.grossPaise).toBe('24000000');
  });
});
