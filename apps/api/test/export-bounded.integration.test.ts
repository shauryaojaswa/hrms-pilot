/**
 * The export is bounded (live Postgres).
 *
 * The statutory export is built IN the API task: the run's statements, its
 * money lines WITH their traces, and the frozen snapshot all go into memory,
 * and the file is a second copy. The cost per employee is a constant, so an
 * unbounded export is an unbounded API task - and the API task is 1,024 MiB
 * on Fargate (ADR-013).
 *
 * So the export is bounded, and the bound REFUSES rather than degrades: a
 * payroll officer gets a message naming the headcount, the limit and the way
 * out (the worker streams the file to disk, ADR-011) instead of a killed
 * task or an out-of-memory crash halfway through a filing.
 *
 * The limit is read from HRMS_MAX_EXPORT_EMPLOYEES so this test can set it
 * low and prove the refusal end to end.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { AppModule } from '../src/app.module.js';
import { encryptIdentifier } from '../src/common/crypto.js';
import { testUserId } from './test-ids.js';

const OWNER_URL = process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const owner = new pg.Client({ connectionString: OWNER_URL });

/** The bound, set low so the refusal can be proved without a huge run. */
const LIMIT = 2;

let app: INestApplication;
let baseUrl: string;
let tenant: string;
let USER: string;
let employees: string[] = [];

async function call(
  path: string,
  options: { method?: string; tenantId?: string; userId?: string; roles?: string[]; body?: unknown } = {},
): Promise<{ status: number; json: any; text: string }> {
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
  let json: any = null;
  try {
    json = text.length > 0 ? JSON.parse(text) : null;
  } catch {
    /* not json */
  }
  return { status: response.status, json, text };
}

beforeAll(async () => {
  await owner.connect();
  // Before the app is built: the limit is read when the export service is
  // constructed.
  process.env.HRMS_MAX_EXPORT_EMPLOYEES = String(LIMIT);

  tenant = (await owner.query(`SELECT provision_tenant('it_expbound_tenant') AS id`)).rows[0].id;
  USER = testUserId(tenant, 1);

  const entity = (await owner.query(
    `INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'Exp Bound Ltd') RETURNING id`, [tenant],
  )).rows[0].id;
  const location = (await owner.query(
    `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'Exp Bound MH','MH') RETURNING id`,
    [tenant, entity],
  )).rows[0].id;
  const structure = (await owner.query(
    `INSERT INTO salary_structures (tenant_id, name, status) VALUES ($1,'Exp Bound Std','PUBLISHED') RETURNING id`,
    [tenant],
  )).rows[0].id;

  const COMPONENTS = {
    components: [
      {
        code: 'BASIC', name: 'Basic', kind: 'EARNING', source: 'FIXED',
        rounding: 'PAISE_HALF_UP', prorate: true, balancing: false, character: 'BASIC', exemptUnder: 'NONE',
      },
    ],
    monthly: { BASIC: '1200000' },
  };

  for (let i = 1; i <= 3; i++) {
    const employee = (await owner.query(
      `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining,
                             location_id, status, uan)
       VALUES ($1,$2,$3,'1990-01-01','MALE','2026-01-01',$4,'ACTIVE',$5) RETURNING id`,
      [tenant, `EXP-${i}`, `Exp Bound ${i}`, location, encryptIdentifier(String(100000000001n + BigInt(i)))],
    )).rows[0].id;
    employees.push(employee);
    await owner.query(
      `INSERT INTO employee_salary_versions (tenant_id, employee_id, structure_id, ctc_paisa, components, valid_from)
       VALUES ($1,$2,$3,2400000,$4::jsonb,'2026-01-01')`,
      [tenant, employee, structure, JSON.stringify(COMPONENTS)],
    );
    // Two months of attendance, so a run can be made for either month.
    for (const month of ['2026-11', '2026-12']) {
      for (let day = 1; day <= 30; day++) {
        const date = `${month}-${String(day).padStart(2, '0')}`;
        const present = day <= 22;
        await owner.query(
          `INSERT INTO attendance_days (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version)
           VALUES ($1,$2,$3,$4,$5,0,'test') ON CONFLICT DO NOTHING`,
          [tenant, employee, date, present ? 'PRESENT' : 'WEEKLY_OFF', present ? 480 : 0],
        );
      }
    }
  }

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 120_000);

afterAll(async () => {
  await app?.close();
  await owner.query('SELECT purge_tenant($1)', [tenant]).catch(() => undefined);
  await owner.end();
}, 60_000);

/** A run for a period, over the given employees. */
async function runFor(periodStart: string, periodEnd: string, employeeIds: string[]): Promise<string> {
  const res = await call('/v1/payroll/runs?sync=true', {
    method: 'POST',
    tenantId: tenant,
    userId: USER,
    roles: ['payroll.run'],
    body: {
      period: { periodStart, periodEnd, financialYear: '2026-27' },
      employeeIds,
    },
  });
  expect(res.status).toBe(201);
  return res.json.runId;
}

describe('the export is bounded', () => {
  it('refuses a run whose headcount is over the limit, and says why', async () => {
    const runId = await runFor('2026-11-01', '2026-11-30', employees);
    const res = await call(`/v1/exports/ecr?runId=${runId}`, {
      tenantId: tenant,
      userId: USER,
      roles: ['payroll.export'],
    });
    expect(res.status).toBe(413);
    // The message names the headcount, the limit and the way out - a refusal
    // an operator can act on, not "too big".
    expect(res.json.message).toContain('3 employees');
    expect(res.json.message).toContain(String(LIMIT));
    expect(res.json.message).toContain('worker');
  });

  it('exports a run at the limit', async () => {
    const runId = await runFor('2026-12-01', '2026-12-31', employees.slice(0, LIMIT));
    const res = await call(`/v1/exports/ecr?runId=${runId}`, {
      tenantId: tenant,
      userId: USER,
      roles: ['payroll.export'],
    });
    expect(res.status).toBe(200);
    expect(typeof res.json.content).toBe('string');
    // Every statutory file says it has not been validated against the portal.
    expect(res.json.verification?.status).toBe('UNVERIFIED');
  });

  it('the bound is read from the configuration, not hard-coded', async () => {
    const { loadConfig } = await import('../src/config.js');
    const original = process.env.HRMS_MAX_EXPORT_EMPLOYEES;
    delete process.env.HRMS_MAX_EXPORT_EMPLOYEES;
    expect(loadConfig().maxExportEmployees).toBe(2000);
    process.env.HRMS_MAX_EXPORT_EMPLOYEES = '7';
    expect(loadConfig().maxExportEmployees).toBe(7);
    if (original === undefined) delete process.env.HRMS_MAX_EXPORT_EMPLOYEES;
    else process.env.HRMS_MAX_EXPORT_EMPLOYEES = original;
  });
});
