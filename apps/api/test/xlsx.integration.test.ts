/**
 * Workbooks over HTTP: a real `.xlsx` in, a real `.xlsx` out.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import express from 'express';
import pg from 'pg';
import writeXlsxFile from 'write-excel-file/node';
import { readSheet } from 'read-excel-file/node';
import { AppModule } from '../src/app.module.js';
import { encryptIdentifier } from '../src/common/crypto.js';
import { testUserId } from './test-ids.js';

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';

const owner = new pg.Client({ connectionString: OWNER_URL });

const XLSX_CONTENT_TYPE =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

let app: INestApplication;
let baseUrl: string;
let tenant: string;
let user: string;
let runId: string;

async function call(path: string, options: any = {}) {
  const headers: Record<string, string> = {};
  if (options.tenantId) headers['x-tenant-id'] = options.tenantId;
  if (options.userId) headers['x-user-id'] = options.userId;
  if (options.roles) headers['x-roles'] = options.roles.join(',');
  if (options.contentType) headers['content-type'] = options.contentType;
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body === undefined ? undefined : options.body,
  });
  const buffer = Buffer.from(await response.arrayBuffer());
  return {
    status: response.status,
    headers: response.headers,
    body: buffer,
    text: buffer.toString('utf8'),
  };
}

beforeAll(async () => {
  await owner.connect();
  tenant = (await owner.query(`SELECT provision_tenant('it_xlsx') AS id`)).rows[0].id;
  user = testUserId(tenant, 1);

  const entity = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'Xlsx Ltd') RETURNING id`, [tenant])).rows[0].id;
  const location = (await owner.query(`INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'Pune','MH') RETURNING id`, [tenant, entity])).rows[0].id;
  const employee = (await owner.query(`INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags, esic_ip_number) VALUES ($1,'XL-API-1','Workbook Employee','1990-01-01','FEMALE','2020-01-01',$2,'{}'::jsonb,$3) RETURNING id`, [tenant, location, encryptIdentifier('3100000999')])).rows[0].id;

  const period = (await owner.query(`INSERT INTO payroll_periods (tenant_id, year, month, start_date, end_date) VALUES ($1,2026,6,'2026-06-01','2026-06-30') RETURNING id`, [tenant])).rows[0].id;
  runId = (await owner.query(`INSERT INTO payroll_runs (tenant_id, period_id, entity_id, status, engine_version) VALUES ($1,$2,$3,'COMPUTED','test') RETURNING id`, [tenant, period, entity])).rows[0].id;
  await owner.query(
    `INSERT INTO payroll_statements (tenant_id, run_id, employee_id, gross_paisa, deductions_paisa, net_paisa, output_hash)
     VALUES ($1,$2,$3,3000000,37500,2962500,'h')`,
    [tenant, runId, employee],
  );
  await owner.query(
    `INSERT INTO payroll_lines (tenant_id, run_id, employee_id, seq, component_code, kind, amount_paisa, trace)
     VALUES ($1,$2,$3,1,'ESI_EMPLOYEE','DEDUCTION',22500,'{}'::jsonb),
            ($1,$2,$3,2,'ESI_EMPLOYER','EMPLOYER',97500,'{}'::jsonb)`,
    [tenant, runId, employee],
  );
  await owner.query(
    `INSERT INTO payroll_inputs_snapshot (tenant_id, run_id, employee_id, input_rev, payload, hash)
     VALUES ($1,$2,$3,1,$4::jsonb,'h')`,
    [
      tenant,
      runId,
      employee,
      JSON.stringify({ attendance: { presentDays: 30, weeklyOffDays: 0, holidayDays: 0, paidLeaveDays: 0, absentDays: 0, halfDays: 0, onDutyDays: 0, lopLeaveDays: 0 } }),
    ],
  );

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  app.use(express.text({ type: ['text/csv', 'text/plain'], limit: '20mb' }));
  app.use(express.raw({ type: XLSX_CONTENT_TYPE, limit: '20mb' }));
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 60_000);

afterAll(async () => {
  await app?.close();
  await owner.query('SELECT purge_tenant($1)', [tenant]);
  await owner.end();
}, 60_000);

describe('importing a real workbook', () => {
  it('imports the employees of a workbook sent as bytes', async () => {
    const file = await writeXlsxFile(
      [
        ['employee_code', 'name', 'date_of_joining', 'ctc'],
        ['XL-API-2', 'Second Employee', '2026-05-01', 180000],
      ],
      { sheet: 'Employees' },
    ).toBuffer();

    const res = await call('/v1/importers/xlsx', {
      method: 'POST',
      tenantId: tenant,
      userId: user,
      roles: ['hr.write'],
      contentType: XLSX_CONTENT_TYPE,
      body: file,
    });

    expect(res.status, res.text).toBe(201);
    const json = JSON.parse(res.text);
    expect(json.imported.employees).toBe(1);
    expect(json.imported.salaryVersions).toBe(1);

    const row = await owner.query(
      `SELECT employee_code, full_name FROM employees WHERE tenant_id=$1 AND employee_code='XL-API-2'`,
      [tenant],
    );
    expect(row.rows).toHaveLength(1);
    expect(row.rows[0].full_name).toBe('Second Employee');
  });

  it('refuses a body that is not a workbook', async () => {
    const res = await call('/v1/importers/xlsx', {
      method: 'POST',
      tenantId: tenant,
      userId: user,
      roles: ['hr.write'],
      contentType: XLSX_CONTENT_TYPE,
      body: Buffer.from('this is not a workbook'),
    });
    expect(res.status, res.text).toBe(400);
    expect(String(JSON.parse(res.text).message ?? '')).toContain('could not be read');
  });

  it('refuses an unknown importer', async () => {
    const res = await call('/v1/importers/nonsense', {
      method: 'POST',
      tenantId: tenant,
      userId: user,
      roles: ['hr.write'],
      contentType: 'text/csv',
      body: 'employee_code\nX',
    });
    expect(res.status, res.text).toBe(400);
  });
});

describe('the ESI workbook', () => {
  it('is returned as a file with the six columns and the money of the run', async () => {
    const res = await call(`/v1/exports/esi.xlsx?runId=${runId}`, {
      tenantId: tenant,
      userId: user,
      roles: ['payroll.export'],
    });

    expect(res.status, res.text).toBe(200);
    expect(res.headers.get('content-type')).toContain('spreadsheetml.sheet');
    expect(res.headers.get('content-disposition')).toContain('esi_2026-06.xlsx');
    // The truth about the layout travels with the file.
    expect(res.headers.get('x-hrms-verification')).toBe('UNVERIFIED');
    // A workbook is a ZIP archive.
    expect(res.body.subarray(0, 2).toString('latin1')).toBe('PK');

    const rows = await readSheet(res.body);
    expect(rows[0]).toEqual([
      'IP Number',
      'IP Name',
      'No of Days',
      'Monthly Wages',
      'ESI Employee Contribution',
      'ESI Employer Contribution',
    ]);
    expect(String(rows[1]![0])).toBe('3100000999');
    expect(rows[1]!.slice(1)).toEqual(['Workbook Employee', 30, 30000, 225, 975]);
  });

  it('needs the payroll.export role', async () => {
    const res = await call(`/v1/exports/esi.xlsx?runId=${runId}`, {
      tenantId: tenant,
      userId: user,
      roles: ['payroll.view'],
    });
    expect(res.status, res.text).toBe(403);
  });

  it('needs a run', async () => {
    const res = await call('/v1/exports/esi.xlsx', {
      tenantId: tenant,
      userId: user,
      roles: ['payroll.export'],
    });
    expect(res.status, res.text).toBe(400);
  });
});
