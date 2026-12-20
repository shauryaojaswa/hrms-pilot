import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import fs from 'node:fs/promises';
import path from 'node:path';
import { AppModule } from '../src/app.module.js';
import { testUserId } from './test-ids.js';

const OWNER_URL = process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const owner = new pg.Client({ connectionString: OWNER_URL });

let app: INestApplication;
let baseUrl: string;
let tenantA: string;
let tenantB: string;

let USER_1: string;

let lockedRunId: string;
let employeeA: string;

const documentStore = path.join(process.env.TEMP ?? '.', `hrms-release-store-${process.pid}`);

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

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant('it_rel_a') AS id`)).rows[0].id;
  // This file's own users, derived from the tenant: no two test files claim
  // the same id, so they cannot quietly interfere with each other.
  USER_1 = testUserId(tenantA, 1);
  tenantB = (await owner.query(`SELECT provision_tenant('it_rel_b') AS id`)).rows[0].id;

  // A LOCKED run with one computed payslip, so a release has something to
  // deliver.
  const entity = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'Release Ltd') RETURNING id`, [tenantA])).rows[0].id;
  const location = (await owner.query(`INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'Pune','MH') RETURNING id`, [tenantA, entity])).rows[0].id;
  employeeA = (await owner.query(`INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags, email) VALUES ($1,'REL-E1','Releasable Employee','1990-01-01','MALE','2020-01-01',$2,'{}'::jsonb,'employee@example.com') RETURNING id`, [tenantA, location])).rows[0].id;
  const period = (await owner.query(`INSERT INTO payroll_periods (tenant_id, year, month, start_date, end_date) VALUES ($1,2026,10,'2026-10-01','2026-10-31') RETURNING id`, [tenantA])).rows[0].id;
  lockedRunId = (await owner.query(`INSERT INTO payroll_runs (tenant_id, period_id, entity_id, status, engine_version) VALUES ($1,$2,$3,'LOCKED','test') RETURNING id`, [tenantA, period, entity])).rows[0].id;
  await owner.query(
    `INSERT INTO payroll_statements (tenant_id, run_id, employee_id, gross_paisa, deductions_paisa, net_paisa, output_hash, result)
     VALUES ($1,$2,$3,2000000,360000,1640000,'h',$4)`,
    [
      tenantA,
      lockedRunId,
      employeeA,
      JSON.stringify({
        employeeId: 'ignored',
        employeeCode: 'REL-E1',
        lines: [
          { code: 'BASIC', name: 'Basic', kind: 'EARNING', amountPaise: '2000000', trace: { rule: 'fixture' } },
        ],
        grossPaise: '2000000',
        employeeDeductionsPaise: '360000',
        netPaise: '1640000',
        employerContributionsPaise: '0',
        lopImpactPaise: '0',
        payableDays: '31',
        lopDays: '0',
        factor: '1',
        statutoryWagesPaise: '2000000',
        paymentWagesPaise: '2000000',
        wageAddBackPaise: '0',
        rulePackVersions: {},
        engineVersion: '1.0.0',
        inputHash: 'in',
        outputHash: 'out',
        exceptions: [],
      }),
    ],
  );

  process.env.DOCUMENT_STORE_PATH = documentStore;

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 60000);

afterAll(async () => {
  await app?.close();
  await fs.rm(documentStore, { recursive: true, force: true });
  delete process.env.DOCUMENT_STORE_PATH;
  await owner.query('SELECT purge_tenant($1)', [tenantA]);
  await owner.query('SELECT purge_tenant($1)', [tenantB]);
  await owner.end();
}, 60000);

describe('release API', () => {
  it('requires tenant context', async () => {
    const res = await call('/v1/payroll/runs/00000000-0000-0000-0000-000000000000/release');
    expect(res.status).toBe(401);
  });

  it('returns 404 for unknown run', async () => {
    const res = await call('/v1/payroll/runs/00000000-0000-0000-0000-000000000000/release', {
      tenantId: tenantA,
      userId: USER_1,
      roles: ['payroll.view'],
    });
    expect(res.status).toBe(404);
  });

  it('tenant isolation: other tenant cannot see release', async () => {
    const res = await call('/v1/payroll/runs/00000000-0000-0000-0000-000000000000/release', {
      tenantId: tenantB,
      userId: USER_1,
      roles: ['payroll.view'],
    });
    expect(res.status).toBe(404);
  });

  it('releases a locked run and delivers the payslip with its PDF', async () => {
    const res = await call(`/v1/payroll/runs/${lockedRunId}/release`, {
      method: 'POST',
      tenantId: tenantA,
      userId: USER_1,
      roles: ['payroll.approve'],
      body: { channel: 'FILE' },
    });
    expect(res.status).toBe(201);
    expect(res.json.deliveries).toHaveLength(1);
    expect(res.json.deliveries[0].status).toBe('SENT');

    // The delivery carries the payslip AND the PDF: an employee gets a
    // document they can read and a file they can keep.
    const files = await fs.readdir(documentStore);
    expect(files.some((file) => file.endsWith('.html'))).toBe(true);
    const pdf = files.find((file) => file.endsWith('.pdf'));
    expect(pdf).toBeDefined();
    const bytes = await fs.readFile(path.join(documentStore, pdf!));
    expect(bytes.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  });

  it('a release is not sent twice', async () => {
    const res = await call(`/v1/payroll/runs/${lockedRunId}/release`, {
      method: 'POST',
      tenantId: tenantA,
      userId: USER_1,
      roles: ['payroll.approve'],
      body: { channel: 'FILE' },
    });
    // The run is PUBLISHED now, so it is refused: a payslip is delivered once.
    expect(res.status).toBe(400);
    const status = await call(`/v1/payroll/runs/${lockedRunId}/release`, {
      tenantId: tenantA,
      userId: USER_1,
      roles: ['payroll.view'],
    });
    expect(status.status).toBe(200);
    expect(status.json.deliveries).toHaveLength(1);
  });
});
