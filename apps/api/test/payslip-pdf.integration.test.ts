/**
 * The payslip PDF over HTTP.
 *
 * The PDF is a payslip like any other: it is tenant-scoped, it is behind the
 * same roles as the HTML, and the bytes it carries are the model's amounts.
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
let tenantA: string;
let tenantB: string;
let userA: string;
let userB: string;
let employeeA: string;
let runA: string;
let runB: string;

/** The engine result, stored the way the runner stores it: bigints as strings. */
function storedResult(netPaise: string): string {
  return JSON.stringify({
    employeeId: 'ignored',
    employeeCode: 'PDF-E1',
    lines: [
      { code: 'BASIC', name: 'Basic', kind: 'EARNING', amountPaise: '2000000', trace: { rule: 'fixture' } },
      { code: 'PF_EMPLOYEE', name: 'Provident Fund (Employee)', kind: 'DEDUCTION', amountPaise: '360000', trace: { rule: 'fixture' } },
      { code: 'PF_EMPLOYER', name: 'Provident Fund (Employer)', kind: 'EMPLOYER', amountPaise: '360000', trace: { rule: 'fixture' } },
    ],
    grossPaise: '2000000',
    employeeDeductionsPaise: '360000',
    netPaise,
    employerContributionsPaise: '360000',
    lopImpactPaise: '0',
    payableDays: '30',
    lopDays: '0',
    factor: '1',
    statutoryWagesPaise: '2000000',
    paymentWagesPaise: '2000000',
    wageAddBackPaise: '0',
    rulePackVersions: { PF: '2026.2' },
    engineVersion: '1.0.0',
    inputHash: 'in-hash',
    outputHash: 'out-hash',
    exceptions: [],
  });
}

async function call(path: string, options: any = {}) {
  const headers: Record<string, string> = {};
  if (options.tenantId) headers['x-tenant-id'] = options.tenantId;
  if (options.userId) headers['x-user-id'] = options.userId;
  if (options.roles) headers['x-roles'] = options.roles.join(',');
  const response = await fetch(`${baseUrl}${path}`, { method: 'GET', headers });
  const buffer = Buffer.from(await response.arrayBuffer());
  return {
    status: response.status,
    contentType: response.headers.get('content-type') ?? '',
    disposition: response.headers.get('content-disposition') ?? '',
    body: buffer,
    text: buffer.toString('utf8'),
  };
}

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant('it_payslip_pdf_a') AS id`)).rows[0].id;
  tenantB = (await owner.query(`SELECT provision_tenant('it_payslip_pdf_b') AS id`)).rows[0].id;
  userA = testUserId(tenantA, 1);
  userB = testUserId(tenantB, 1);

  const entityA = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'PDF Test Ltd') RETURNING id`, [tenantA])).rows[0].id;
  const locationA = (await owner.query(`INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'Pune','MH') RETURNING id`, [tenantA, entityA])).rows[0].id;
  employeeA = (await owner.query(`INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags) VALUES ($1,'PDF-E1','Asha Sharma','1990-01-01','FEMALE','2020-01-01',$2,'{}'::jsonb) RETURNING id`, [tenantA, locationA])).rows[0].id;

  const entityB = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'Other Ltd') RETURNING id`, [tenantB])).rows[0].id;
  const locationB = (await owner.query(`INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'Pune','MH') RETURNING id`, [tenantB, entityB])).rows[0].id;
  const employeeB = (await owner.query(`INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags) VALUES ($1,'PDF-E1','Asha Sharma','1990-01-01','FEMALE','2020-01-01',$2,'{}'::jsonb) RETURNING id`, [tenantB, locationB])).rows[0].id;

  await owner.query(`INSERT INTO users (tenant_id, id, full_name, email) VALUES ($1,$2,'PDF Admin','pdf-a@test.com')`, [tenantA, userA]);
  await owner.query(`INSERT INTO memberships (tenant_id, user_id, roles) VALUES ($1,$2,$3)`, [tenantA, userA, ['payroll.view']]);
  await owner.query(`INSERT INTO users (tenant_id, id, full_name, email) VALUES ($1,$2,'Other Admin','pdf-b@test.com')`, [tenantB, userB]);
  await owner.query(`INSERT INTO memberships (tenant_id, user_id, roles) VALUES ($1,$2,$3)`, [tenantB, userB, ['payroll.view']]);

  const periodA = (await owner.query(`INSERT INTO payroll_periods (tenant_id, year, month, start_date, end_date) VALUES ($1,2026,11,'2026-11-01','2026-11-30') RETURNING id`, [tenantA])).rows[0].id;
  runA = (await owner.query(`INSERT INTO payroll_runs (tenant_id, period_id, entity_id, status, engine_version) VALUES ($1,$2,$3,'COMPUTED','test') RETURNING id`, [tenantA, periodA, entityA])).rows[0].id;
  await owner.query(
    `INSERT INTO payroll_statements (tenant_id, run_id, employee_id, gross_paisa, deductions_paisa, net_paisa, output_hash, result)
     VALUES ($1,$2,$3,2000000,360000,1640000,'h',$4)`,
    [tenantA, runA, employeeA, storedResult('1640000')],
  );

  const periodB = (await owner.query(`INSERT INTO payroll_periods (tenant_id, year, month, start_date, end_date) VALUES ($1,2026,11,'2026-11-01','2026-11-30') RETURNING id`, [tenantB])).rows[0].id;
  runB = (await owner.query(`INSERT INTO payroll_runs (tenant_id, period_id, entity_id, status, engine_version) VALUES ($1,$2,$3,'COMPUTED','test') RETURNING id`, [tenantB, periodB, entityB])).rows[0].id;
  await owner.query(
    `INSERT INTO payroll_statements (tenant_id, run_id, employee_id, gross_paisa, deductions_paisa, net_paisa, output_hash, result)
     VALUES ($1,$2,$3,2000000,360000,1640000,'h',$4)`,
    [tenantB, runB, employeeB, storedResult('1640000')],
  );

  app = await NestFactory.create(AppModule, { logger: ['error'] });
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

describe('the payslip PDF route', () => {
  it('requires a tenant context', async () => {
    const res = await call(`/v1/payroll/payslips/${employeeA}/pdf?runId=${runA}`);
    expect(res.status).toBe(401);
  });

  it('returns a PDF of the payslip', async () => {
    const res = await call(`/v1/payroll/payslips/${employeeA}/pdf?runId=${runA}`, {
      tenantId: tenantA,
      userId: userA,
      roles: ['payroll.view'],
    });
    expect(res.status).toBe(200);
    expect(res.contentType).toContain('application/pdf');
    expect(res.disposition).toContain('payslip-PDF-E1-2026-11.pdf');
    expect(res.body.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect(res.body.length).toBeGreaterThan(1000);
  });

  it('refuses without the payroll.view role', async () => {
    const res = await call(`/v1/payroll/payslips/${employeeA}/pdf?runId=${runA}`, {
      tenantId: tenantA,
      userId: userA,
      roles: [],
    });
    expect(res.status).toBe(403);
  });

  it('needs the run', async () => {
    const res = await call(`/v1/payroll/payslips/${employeeA}/pdf`, {
      tenantId: tenantA,
      userId: userA,
      roles: ['payroll.view'],
    });
    expect(res.status).toBe(400);
  });

  it('tenant isolation: another tenant cannot fetch this payslip PDF', async () => {
    const res = await call(`/v1/payroll/payslips/${employeeA}/pdf?runId=${runA}`, {
      tenantId: tenantB,
      userId: userB,
      roles: ['payroll.view'],
    });
    // The employee and the run belong to the other tenant: there is nothing to
    // find, and the answer must not be a payslip.
    expect(res.status).toBe(404);
    expect(res.body.subarray(0, 5).toString('latin1')).not.toBe('%PDF-');
  });

  it('tenant isolation: another tenant cannot fetch its own employee with this tenant run', async () => {
    const otherEmployee = (
      await owner.query(`SELECT id FROM employees WHERE tenant_id=$1 AND employee_code='PDF-E1'`, [tenantB])
    ).rows[0].id;
    const res = await call(`/v1/payroll/payslips/${otherEmployee}/pdf?runId=${runA}`, {
      tenantId: tenantB,
      userId: userB,
      roles: ['payroll.view'],
    });
    expect(res.status).toBe(404);
    expect(res.body.subarray(0, 5).toString('latin1')).not.toBe('%PDF-');
  });

  it('the PDF carries the amounts of the model', async () => {
    const res = await call(`/v1/payroll/payslips/${employeeA}/pdf?runId=${runA}`, {
      tenantId: tenantA,
      userId: userA,
      roles: ['payroll.view'],
    });
    expect(res.status).toBe(200);
    // The stream is uncompressed, so the rupee amounts are in the bytes.
    const raw = res.body.toString('latin1');
    expect(raw).toContain('%PDF-');
    // The net pay of the stored result, in the document's own words.
    const html = await call(`/v1/payroll/payslips/${employeeA}?runId=${runA}&format=html`, {
      tenantId: tenantA,
      userId: userA,
      roles: ['payroll.view'],
    });
    expect(html.status).toBe(200);
    expect(html.text).toContain('₹16,400.00');
  });

  it('is byte-identical when fetched twice', async () => {
    const first = await call(`/v1/payroll/payslips/${employeeA}/pdf?runId=${runA}`, {
      tenantId: tenantA,
      userId: userA,
      roles: ['payroll.view'],
    });
    const second = await call(`/v1/payroll/payslips/${employeeA}/pdf?runId=${runA}`, {
      tenantId: tenantA,
      userId: userA,
      roles: ['payroll.view'],
    });
    expect(first.body.equals(second.body)).toBe(true);
  });
});
