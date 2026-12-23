/**
 * A PERIOD THAT STRADDLES TWO WAGE MONTHS HAS NO STATUTORY EXPORT (O7).
 *
 * Proves over HTTP that ECR, ESI, PT and LWF (and esi.xlsx) are refused with
 * 400 for an anchor-day period 26 Jan .. 25 Feb, and the message names both
 * wage months (2027-01 and 2027-02), while the employee register (internal,
 * not a wage filing) still answers and a normal single-month run exports fine.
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
let straddleRun: string;
let normalRun: string;

async function call(path: string): Promise<{ status: number; body: any }> {
  const response = await fetch(`${baseUrl}${path}`, {
    headers: {
      'x-tenant-id': tenant,
      'x-user-id': user,
      'x-roles': 'payroll.export,payroll.view',
    },
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}

async function makeRun(year: number, month: number, start: string, end: string): Promise<string> {
  const entity = (
    await owner.query(`SELECT id FROM legal_entities WHERE tenant_id = $1 LIMIT 1`, [tenant])
  ).rows[0].id;
  const period = (
    await owner.query(
      `INSERT INTO payroll_periods (tenant_id, year, month, start_date, end_date) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
      [tenant, year, month, start, end],
    )
  ).rows[0].id;
  const run = (
    await owner.query(
      `INSERT INTO payroll_runs (tenant_id, period_id, entity_id, status, engine_version) VALUES ($1,$2,$3,'COMPUTED','test') RETURNING id`,
      [tenant, period, entity],
    )
  ).rows[0].id;
  const emp = (
    await owner.query(`SELECT id FROM employees WHERE tenant_id = $1 LIMIT 1`, [tenant])
  ).rows[0].id;
  await owner.query(
    `INSERT INTO payroll_statements (tenant_id, run_id, employee_id, gross_paisa, deductions_paisa, net_paisa, output_hash)
     VALUES ($1,$2,$3,3000000,50000,2950000,'h')`,
    [tenant, run, emp],
  );
  await owner.query(
    `INSERT INTO payroll_lines (tenant_id, run_id, employee_id, seq, component_code, kind, amount_paisa, trace)
     VALUES ($1,$2,$3,1,'BASIC','EARNING',3000000,'{"inputs":{}}'::jsonb)`,
    [tenant, run, emp],
  );
  return run;
}

beforeAll(async () => {
  await owner.connect();
  tenant = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_straddle_${Date.now()}`])).rows[0].id;
  user = testUserId(tenant, 1);
  const entity = (
    await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'Straddle Ltd') RETURNING id`, [tenant])
  ).rows[0].id;
  const location = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1, $2, 'Pune', 'MH') RETURNING id`,
      [tenant, entity],
    )
  ).rows[0].id;
  await owner.query(
    `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id)
     VALUES ($1, 'ST-1', 'Straddle Person', '1990-01-01', 'FEMALE', '2020-01-01', $2)`,
    [tenant, location],
  );
  straddleRun = await makeRun(2027, 1, '2027-01-26', '2027-02-25');
  normalRun = await makeRun(2027, 3, '2027-03-01', '2027-03-31');

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 60_000);

afterAll(async () => {
  await app?.close();
  await owner.query('SELECT purge_tenant($1)', [tenant]).catch(() => undefined);
  await owner.end();
}, 60_000);

describe('statutory exports of a straddling period', () => {
  it('refuses ECR, ESI, PT and LWF with a message naming both wage months', async () => {
    for (const kind of ['ecr', 'esi', 'pt', 'lwf']) {
      const res = await call(`/v1/exports/${kind}?runId=${straddleRun}`);
      expect(res.status, `${kind}: ${JSON.stringify(res.body)}`).toBe(400);
      const message = String(res.body?.message ?? '');
      expect(message).toContain('2027-01');
      expect(message).toContain('2027-02');
      expect(message).toMatch(/straddles two wage months/);
    }
  });

  it('allows a single-month run and the internal employee register on the straddling run', async () => {
    const okEcr = await call(`/v1/exports/ecr?runId=${normalRun}`);
    expect(okEcr.status, JSON.stringify(okEcr.body)).toBe(200);
    const register = await call(`/v1/exports/employee-register?runId=${straddleRun}`);
    expect(register.status, JSON.stringify(register.body)).toBe(200);
  });
});
