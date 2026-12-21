/**
 * THE TDS STATEMENT, END TO END, OVER HTTP.
 *
 * The salary TDS statement changed its form and its section on 1 April 2026:
 * Form 24Q under section 192 became Form 138 under section 392(1) of the
 * Income-tax Act 2025 (docs/INDIAN-HRMS-CONVENTIONS.md §3.2 [S15][S19][S20];
 * docs/research/PRODUCT-RESEARCH-2026-12-17.md R5/R6).
 *
 * This test proves the WHOLE path for a run that really is in the database:
 *
 *   - the period of the run decides the form, not a label anybody typed in;
 *   - a FY 2025-26 run downloads Form 24Q under section 192;
 *   - a FY 2026-27 run downloads Form 138 under section 392(1);
 *   - the run the screen reads carries the same answer, so the menu cannot
 *     name a different form from the file.
 *
 * Requires: docker compose -f db/docker-compose.yml up -d
 *           npm run db:migrate
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { AppModule } from '../src/app.module.js';
import { encryptIdentifier } from '../src/common/crypto.js';
import { testUserId } from './test-ids.js';

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';

const owner = new pg.Client({ connectionString: OWNER_URL });

let app: INestApplication;
let baseUrl: string;
let tenant: string;
let user: string;
let runOld: string;
let runNew: string;

/** The trace the engine writes for a TDS line: the annual projection. */
const TDS_TRACE = {
  rule: 'TDS_ON_SALARY',
  inputs: { taxableIncomePaise: '120000000' },
  children: [
    {
      rule: 'ANNUAL_PROJECTION',
      inputs: {
        slabTaxPaise: '6500000',
        rebatePaise: '0',
        marginalReliefPaise: '0',
        surchargePaise: '0',
        surchargeReliefPaise: '0',
        cessPaise: '260000',
      },
    },
  ],
};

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

async function makeRun(
  entity: string,
  employee: string,
  year: number,
  month: number,
  start: string,
  end: string,
): Promise<string> {
  const period = (
    await owner.query(
      `INSERT INTO payroll_periods (tenant_id, year, month, start_date, end_date)
       VALUES ($1,$2,$3,$4,$5) RETURNING id`,
      [tenant, year, month, start, end],
    )
  ).rows[0].id;
  const run = (
    await owner.query(
      `INSERT INTO payroll_runs (tenant_id, period_id, entity_id, status, engine_version)
       VALUES ($1,$2,$3,'COMPUTED','test') RETURNING id`,
      [tenant, period, entity],
    )
  ).rows[0].id;
  await owner.query(
    `INSERT INTO payroll_statements (tenant_id, run_id, employee_id, gross_paisa, deductions_paisa, net_paisa, output_hash)
     VALUES ($1,$2,$3,3000000,50000,2950000,'h')`,
    [tenant, run, employee],
  );
  await owner.query(
    `INSERT INTO payroll_lines (tenant_id, run_id, employee_id, seq, component_code, kind, amount_paisa, trace)
     VALUES ($1,$2,$3,1,'TDS','DEDUCTION',50000,$4::jsonb)`,
    [tenant, run, employee, JSON.stringify(TDS_TRACE)],
  );
  return run;
}

beforeAll(async () => {
  await owner.connect();
  tenant = (await owner.query(`SELECT provision_tenant('it_tds_export') AS id`)).rows[0].id;
  user = testUserId(tenant, 1);

  const entity = (
    await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'TDS Ltd') RETURNING id`, [
      tenant,
    ])
  ).rows[0].id;
  const location = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'Pune','MH') RETURNING id`,
      [tenant, entity],
    )
  ).rows[0].id;
  const employee = (
    await owner.query(
      `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags, pan)
       VALUES ($1,'TDS-1','Bhavna Rao','1990-01-01','FEMALE','2020-01-01',$2,'{}'::jsonb,$3) RETURNING id`,
      [tenant, location, encryptIdentifier('BBBBB2222B')],
    )
  ).rows[0].id;

  // June 2025 is FY 2025-26 (section 192, Form 24Q). June 2026 is FY 2026-27
  // (section 392(1), Form 138): the run pays the month, the month pays the tax
  // year.
  runOld = await makeRun(entity, employee, 2025, 6, '2025-06-01', '2025-06-30');
  runNew = await makeRun(entity, employee, 2026, 6, '2026-06-01', '2026-06-30');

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

describe('the TDS statement of a run in the database', () => {
  it('is Form 24Q under section 192 for a FY 2025-26 run', async () => {
    const res = await call(`/v1/exports/24q?runId=${runOld}`);
    expect(res.status).toBe(200);
    expect(res.body.filename).toBe('24q-feed_2025-06.csv');
    expect(res.body.content).toContain('# Form 24Q (FY 2025-26) salary data feed');
    expect(res.body.content).toContain('# TDS section: 192 of the Income-tax Act 1961.');
    expect(res.body.content).toContain('BBBBB2222B,Bhavna Rao,192,1200000.00,65000.00,2600.00,500.00,30062025');
    // And the response says what the file is.
    expect(res.body.verification.status).toBe('UNVERIFIED');
    expect(res.body.verification.note).toContain('DATA FEED');
  });

  it('is Form 138 under section 392(1) for a FY 2026-27 run', async () => {
    const res = await call(`/v1/exports/24q?runId=${runNew}`);
    expect(res.status).toBe(200);
    expect(res.body.filename).toBe('138-feed_2026-06.csv');
    expect(res.body.content).toContain('# Form 138 (FY 2026-27) salary data feed');
    expect(res.body.content).toContain('# TDS section: 392(1) of the Income-tax Act 2025.');
    expect(res.body.content).toContain('BBBBB2222B,Bhavna Rao,392(1),1200000.00,65000.00,2600.00,500.00,30062026');
    // The file says it is not a return and has never been FVU-validated.
    expect(res.body.content).toContain('NOT FVU-validated');
    expect(res.body.verification.note).toContain('not the quarterly TDS statement');
  });

  it('gives the screen the same answer as the file', async () => {
    const oldRun = await call(`/v1/payroll/runs/${runOld}`);
    expect(oldRun.status).toBe(200);
    expect(oldRun.body.run.financialYear).toBe('2025-26');
    expect(oldRun.body.run.tdsForm).toEqual({
      form: '24Q',
      label: 'Form 24Q',
      section: '192',
      financialYear: '2025-26',
    });

    const newRun = await call(`/v1/payroll/runs/${runNew}`);
    expect(newRun.status).toBe(200);
    expect(newRun.body.run.financialYear).toBe('2026-27');
    expect(newRun.body.run.tdsForm).toEqual({
      form: '138',
      label: 'Form 138',
      section: '392(1)',
      financialYear: '2026-27',
    });
  });
});
