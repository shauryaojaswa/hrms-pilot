/**
 * IFSC validation over HTTP.
 *
 * The directory lookup is not a curiosity: it is the difference between a
 * salary file the bank accepts and a salary file the bank rejects after the
 * payroll is locked. These tests pin where it refuses and what it says.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import express from 'express';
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
let entity: string;
let location: string;
let employee: string;

/** A real branch of HDFC, as the directory has it. */
const KNOWN_IFSC = 'HDFC0001234';
/** Well-formed, and no such branch. */
const UNKNOWN_IFSC = 'HDFC0000000';

async function call(path: string, options: any = {}) {
  const headers: Record<string, string> = { 'content-type': options.contentType ?? 'application/json' };
  if (options.tenantId) headers['x-tenant-id'] = options.tenantId;
  if (options.userId) headers['x-user-id'] = options.userId;
  if (options.roles) headers['x-roles'] = options.roles.join(',');
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body:
      options.body === undefined
        ? undefined
        : typeof options.body === 'string'
          ? options.body
          : JSON.stringify(options.body),
  });
  const text = await response.text();
  return { status: response.status, text, json: text.length > 0 ? JSON.parse(text) : null };
}

beforeAll(async () => {
  await owner.connect();
  tenant = (await owner.query(`SELECT provision_tenant('it_ifsc') AS id`)).rows[0].id;
  user = testUserId(tenant, 1);
  entity = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'IFSC Ltd') RETURNING id`, [tenant])).rows[0].id;
  location = (await owner.query(`INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'Pune','MH') RETURNING id`, [tenant, entity])).rows[0].id;
  employee = (await owner.query(`INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags) VALUES ($1,'IFSC-E1','Ifsc Employee','1990-01-01','MALE','2020-01-01',$2,'{}'::jsonb) RETURNING id`, [tenant, location])).rows[0].id;

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  // The importer takes the CSV as a text/csv body.
  app.use(express.text({ type: ['text/csv', 'text/plain'], limit: '20mb' }));
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 60_000);

afterAll(async () => {
  await app?.close();
  await owner.query('SELECT purge_tenant($1)', [tenant]);
  await owner.end();
}, 60_000);

describe('adding a bank account', () => {
  it('accepts an IFSC that is in the directory', async () => {
    const res = await call(`/v1/employees/${employee}/bank-accounts`, {
      method: 'POST',
      tenantId: tenant,
      userId: user,
      roles: ['hr.write'],
      body: {
        accountHolder: 'Ifsc Employee',
        accountNumber: '123456789012',
        ifsc: KNOWN_IFSC,
        bankName: 'HDFC Bank',
        isPrimary: true,
      },
    });
    expect(res.status, res.text).toBe(201);
  });

  it('refuses an IFSC that is well-formed but names no branch', async () => {
    const res = await call(`/v1/employees/${employee}/bank-accounts`, {
      method: 'POST',
      tenantId: tenant,
      userId: user,
      roles: ['hr.write'],
      body: {
        accountHolder: 'Ifsc Employee',
        accountNumber: '123456789013',
        ifsc: UNKNOWN_IFSC,
        bankName: 'HDFC Bank',
        isPrimary: false,
      },
    });
    expect(res.status, res.text).toBe(400);
    expect(String(res.json?.message ?? '')).toContain('not a branch');
    expect(String(res.json?.message ?? '')).toContain('HDFC');
    // Nothing was stored.
    const count = (
      await owner.query(`SELECT count(*)::int AS c FROM employee_bank_accounts WHERE tenant_id=$1 AND ifsc=$2`, [tenant, UNKNOWN_IFSC])
    ).rows[0].c;
    expect(count).toBe(0);
  });

  it('refuses a malformed IFSC with the shape, before the directory', async () => {
    const res = await call(`/v1/employees/${employee}/bank-accounts`, {
      method: 'POST',
      tenantId: tenant,
      userId: user,
      roles: ['hr.write'],
      body: {
        accountHolder: 'Ifsc Employee',
        accountNumber: '123456789014',
        ifsc: 'HDFC123',
        bankName: 'HDFC Bank',
        isPrimary: false,
      },
    });
    expect(res.status, res.text).toBe(400);
    expect(String(res.json?.message ?? '')).toBe('ifsc must look like HDFC0001234');
  });
});

describe('creating an employee with a bank account', () => {
  it('refuses a bank account whose IFSC names no branch', async () => {
    const res = await call('/v1/employees', {
      method: 'POST',
      tenantId: tenant,
      userId: user,
      roles: ['hr.write'],
      body: {
        employeeCode: 'IFSC-E2',
        fullName: 'Second Employee',
        dateOfBirth: '1990-01-01',
        gender: 'MALE',
        dateOfJoining: '2020-01-01',
        locationId: location,
        statutoryFlags: { pf: true, pfEps: true, esi: false },
        bankAccounts: [
          {
            accountHolder: 'Second Employee',
            accountNumber: '123456789015',
            ifsc: UNKNOWN_IFSC,
            isPrimary: true,
          },
        ],
      },
    });
    expect(res.status, res.text).toBe(400);
    expect(String(res.json?.message ?? '')).toContain('not a branch');
  });
});

describe('importing a bank account', () => {
  it('reports the row and imports nothing for an unknown IFSC', async () => {
    const csv = `employee_code,name,date_of_joining,ctc,account_number,ifsc,bank_name
IFSC-E3,Imported Employee,2026-05-01,180000,123456789016,${UNKNOWN_IFSC},HDFC Bank`;
    const res = await call('/v1/importers/excel', {
      method: 'POST',
      tenantId: tenant,
      userId: user,
      roles: ['hr.write'],
      contentType: 'text/csv',
      body: csv,
    });
    expect(res.status, res.text).toBeGreaterThanOrEqual(200);
    expect(res.status, res.text).toBeLessThan(300);
    const errors = res.json?.errors ?? [];
    expect(errors.length).toBeGreaterThan(0);
    expect(String(errors[0].message)).toContain('not a branch');
    expect(res.json.imported.bankAccounts).toBe(0);

    const count = (
      await owner.query(`SELECT count(*)::int AS c FROM employee_bank_accounts WHERE tenant_id=$1 AND ifsc=$2`, [tenant, UNKNOWN_IFSC])
    ).rows[0].c;
    expect(count).toBe(0);
  });

  it('imports a bank account whose IFSC is in the directory', async () => {
    const csv = `employee_code,name,date_of_joining,ctc,account_number,ifsc,bank_name
IFSC-E4,Known Employee,2026-05-01,180000,123456789017,${KNOWN_IFSC},HDFC Bank`;
    const res = await call('/v1/importers/excel', {
      method: 'POST',
      tenantId: tenant,
      userId: user,
      roles: ['hr.write'],
      contentType: 'text/csv',
      body: csv,
    });
    expect(res.status, res.text).toBeGreaterThanOrEqual(200);
    expect(res.status, res.text).toBeLessThan(300);
    expect(res.json.imported.bankAccounts).toBe(1);
  });
});

describe('generating a bank file', () => {
  it('refuses to build a file whose IFSC names no branch', async () => {
    // An account that reached the table before the directory was checked -
    // imported from an old file, say - must not travel in a salary file.
    const other = (await owner.query(`INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags) VALUES ($1,'IFSC-E5','Legacy Employee','1990-01-01','MALE','2020-01-01',$2,'{}'::jsonb) RETURNING id`, [tenant, location])).rows[0].id;
    await owner.query(
      `INSERT INTO employee_bank_accounts (tenant_id, employee_id, account_holder, account_number, ifsc, bank_name, is_primary, status, valid_from)
       VALUES ($1,$2,'Legacy Employee','123456789018',$3,'HDFC Bank',true,'ACTIVE','2026-01-01')`,
      [tenant, other, UNKNOWN_IFSC],
    );

    const period = (await owner.query(`INSERT INTO payroll_periods (tenant_id, year, month, start_date, end_date) VALUES ($1,2026,9,'2026-09-01','2026-09-30') RETURNING id`, [tenant])).rows[0].id;
    const run = (await owner.query(`INSERT INTO payroll_runs (tenant_id, period_id, entity_id, status, engine_version) VALUES ($1,$2,$3,'APPROVED','test') RETURNING id`, [tenant, period, entity])).rows[0].id;
    await owner.query(
      `INSERT INTO payroll_statements (tenant_id, run_id, employee_id, gross_paisa, deductions_paisa, net_paisa, output_hash)
       VALUES ($1,$2,$3,2000000,0,2000000,'h')`,
      [tenant, run, other],
    );

    const res = await call('/v1/bank-files', {
      method: 'POST',
      tenantId: tenant,
      userId: user,
      roles: ['payroll.bank'],
      body: { runId: run, format: 'CSV' },
    });
    expect(res.status, res.text).toBe(400);
    expect(String(res.json?.message ?? '')).toContain('not a branch');
    // No batch was written.
    const batches = (
      await owner.query(`SELECT count(*)::int AS c FROM disbursement_batches WHERE tenant_id=$1 AND run_id=$2`, [tenant, run])
    ).rows[0].c;
    expect(batches).toBe(0);
  });
});
