/**
 * THE DECLARATION WINDOW, THE SELF DECLARATION AND THE TAX CERTIFICATE.
 *
 * Three things the product promises, proved over HTTP against a real
 * database:
 *
 *   1. the declaration write is SELF-ONLY and IDEMPOTENT - a body that names
 *      another employee changes nothing, and the same key with the same body
 *      replays the original answer instead of filing twice;
 *   2. the WINDOW REFUSES after it closes - a declaration for a financial year
 *      whose window is closed is refused, and the refusal names the day it
 *      closed;
 *   3. the FORM GENERATION reads the ledger and is labelled UNVERIFIED - the
 *      certificate's figures are the ledger's, and the file says in words
 *      that it has never been validated against the portal.
 *
 * Requires: docker compose -f db/docker-compose.yml up -d
 *           npm run db:migrate
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { pdfText } from '@hrms/payslip';
import { AppModule } from '../src/app.module.js';
import { encryptIdentifier } from '../src/common/crypto.js';
import { testUserId } from './test-ids.js';

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';

const owner = new pg.Client({ connectionString: OWNER_URL });

let app: INestApplication;
let baseUrl: string;
let tenantId: string;
let USER_SELF: string;
let USER_OTHER: string;
let USER_ADMIN: string;
let employeeA: string;
let employeeB: string;
let periodId: string;
let runId: string;
let entityId: string;

async function call(
  path: string,
  opts: {
    method?: string;
    userId?: string;
    roles?: string[];
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
): Promise<{ status: number; json: any; text: string; bytes: Buffer; headers: Headers }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (tenantId) headers['x-tenant-id'] = tenantId;
  if (opts.userId) headers['x-user-id'] = opts.userId;
  headers['x-roles'] = (opts.roles ?? []).join(',');
  for (const [key, value] of Object.entries(opts.headers ?? {})) headers[key] = value;

  const response = await fetch(`${baseUrl}${path}`, {
    method: opts.method ?? 'GET',
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  // Read the bytes once: a PDF cannot be round-tripped through a UTF-8 string.
  const bytes = Buffer.from(await response.arrayBuffer());
  const text = bytes.toString('utf8');
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // A file (the certificate) is not JSON; the body is in `text` / `bytes`.
    json = null;
  }
  return { status: response.status, json, text, bytes, headers: response.headers };
}

beforeAll(async () => {
  await owner.connect();
  tenantId = (await owner.query(`SELECT provision_tenant('it_tds_window') AS id`)).rows[0].id;
  USER_SELF = testUserId(tenantId, 1);
  USER_OTHER = testUserId(tenantId, 2);
  USER_ADMIN = testUserId(tenantId, 3);

  const entity = (
    await owner.query(`INSERT INTO legal_entities (tenant_id, name, pan, address) VALUES ($1,'Window Ltd','AAAAA1111A','{"lines":["1 Market Road","Pune 411001"]}'::jsonb) RETURNING id`, [
      tenantId,
    ])
  ).rows[0].id;
  entityId = entity;
  const location = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'Pune','MH') RETURNING id`,
      [tenantId, entity],
    )
  ).rows[0].id;

  employeeA = (
    await owner.query(
      `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags, pan, address)
       VALUES ($1,'WA-1','Anita Desai','1990-01-01','FEMALE','2024-04-01',$2,'{}'::jsonb,$3,
               '{"present":{"line1":"12 MG Road","line2":"Flat 4","city":"Pune","state":"Maharashtra","pincode":"411001"}}'::jsonb) RETURNING id`,
      [tenantId, location, encryptIdentifier('CCCCC3333C')],
    )
  ).rows[0].id;
  employeeB = (
    await owner.query(
      `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags)
       VALUES ($1,'WA-2','Bhola Nair','1992-02-02','MALE','2025-04-01',$2,'{}'::jsonb) RETURNING id`,
      [tenantId, location],
    )
  ).rows[0].id;

  await owner.query(`INSERT INTO users (tenant_id, id, full_name, email) VALUES ($1,$2,'Anita Desai','anita@test.com')`, [
    tenantId,
    USER_SELF,
  ]);
  await owner.query(`INSERT INTO memberships (tenant_id, user_id, employee_id, roles) VALUES ($1,$2,$3,$4)`, [
    tenantId,
    USER_SELF,
    employeeA,
    [],
  ]);
  await owner.query(`INSERT INTO users (tenant_id, id, full_name, email) VALUES ($1,$2,'Bhola Nair','bhola@test.com')`, [
    tenantId,
    USER_OTHER,
  ]);
  await owner.query(`INSERT INTO memberships (tenant_id, user_id, employee_id, roles) VALUES ($1,$2,$3,$4)`, [
    tenantId,
    USER_OTHER,
    employeeB,
    [],
  ]);
  await owner.query(`INSERT INTO users (tenant_id, id, full_name, email) VALUES ($1,$2,'Payroll Officer','officer@test.com')`, [
    tenantId,
    USER_ADMIN,
  ]);
  await owner.query(`INSERT INTO memberships (tenant_id, user_id, roles) VALUES ($1,$2,$3)`, [
    tenantId,
    USER_ADMIN,
    ['hr.view', 'hr.write', 'payroll.view'],
  ]);

  // A payroll month inside FY 2026-27, with the TDS the run deducted, and the
  // TDS ledger entry for it.
  periodId = (
    await owner.query(
      `INSERT INTO payroll_periods (tenant_id, year, month, start_date, end_date)
       VALUES ($1,2026,4,'2026-04-01','2026-04-30') RETURNING id`,
      [tenantId],
    )
  ).rows[0].id;
  runId = (
    await owner.query(
      `INSERT INTO payroll_runs (tenant_id, period_id, entity_id, status, engine_version)
       VALUES ($1,$2,$3,'COMPUTED','test') RETURNING id`,
      [tenantId, periodId, entity],
    )
  ).rows[0].id;
  await owner.query(
    `INSERT INTO payroll_statements (tenant_id, run_id, employee_id, gross_paisa, deductions_paisa, net_paisa, output_hash)
     VALUES ($1,$2,$3,5000000,25000,4975000,'h')`,
    [tenantId, runId, employeeA],
  );
  await owner.query(
    `INSERT INTO payroll_lines (tenant_id, run_id, employee_id, seq, component_code, kind, amount_paisa, trace)
     VALUES ($1,$2,$3,1,'TDS','DEDUCTION',25000,$4::jsonb)`,
    [
      tenantId,
      runId,
      employeeA,
      JSON.stringify({ rule: 'TDS_ON_SALARY', inputs: { taxableIncomePaise: '4000000' } }),
    ],
  );
  await owner.query(
    `INSERT INTO tds_ledger (tenant_id, employee_id, fy, period_id, run_id, regime, taxable_paisa, tax_paisa, ytd_tax_paisa)
     VALUES ($1,$2,'2026-27',$3,$4,'NEW',4000000,25000,25000)`,
    [tenantId, employeeA, periodId, runId],
  );

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 60_000);

afterAll(async () => {
  await app?.close();
  await owner.query('SELECT purge_tenant($1)', [tenantId]).catch(() => undefined);
  await owner.end();
}, 60_000);

describe('the employee declares their own figures', () => {
  it('files the declaration on the caller, not on the employee it names', async () => {
    const res = await call('/v1/self/tds-declarations', {
      method: 'POST',
      userId: USER_SELF,
      body: {
        regime: 'NEW',
        financialYear: '2026-27',
        // A body that NAMES somebody else must change nothing.
        employeeId: employeeB,
        hraMonthlyRentPaise: '2500000',
        hraCity: 'Pune',
        childrenCount: 2,
        section80CPaise: '15000000',
      },
    });
    expect(res.status).toBe(201);
    expect(res.json.employeeId).toBe(employeeA);
    expect(res.json.hraMonthlyRentPaise).toBe('2500000');
    expect(res.json.section80CPaise).toBe('15000000');

    // The other employee has nothing on file: the named id was ignored.
    const other = await owner.query(
      `SELECT count(*)::int AS c FROM tds_declarations WHERE tenant_id = $1 AND employee_id = $2`,
      [tenantId, employeeB],
    );
    expect(other.rows[0].c).toBe(0);
  });

  it('replays the same key with the same body instead of filing twice', async () => {
    const key = 'it_tds_window_idem_1';
    const body = { regime: 'OLD', financialYear: '2026-27', section80CPaise: '5000000' };

    const first = await call('/v1/self/tds-declarations', {
      method: 'POST',
      userId: USER_SELF,
      body,
      headers: { 'idempotency-key': key },
    });
    expect(first.status).toBe(201);

    const second = await call('/v1/self/tds-declarations', {
      method: 'POST',
      userId: USER_SELF,
      body,
      headers: { 'idempotency-key': key },
    });
    expect(second.status).toBe(201);
    expect(second.json.id).toBe(first.json.id);

    const rows = await owner.query(
      `SELECT count(*)::int AS c FROM tds_declarations
        WHERE tenant_id = $1 AND employee_id = $2 AND financial_year = '2026-27' AND regime = 'OLD'`,
      [tenantId, employeeA],
    );
    expect(rows.rows[0].c).toBe(1);
  });

  it('refuses the same key with a DIFFERENT body', async () => {
    const key = 'it_tds_window_idem_2';
    const body = { regime: 'NEW', financialYear: '2026-27', section80CPaise: '1000000' };
    await call('/v1/self/tds-declarations', {
      method: 'POST',
      userId: USER_SELF,
      body,
      headers: { 'idempotency-key': key },
    });
    const clash = await call('/v1/self/tds-declarations', {
      method: 'POST',
      userId: USER_SELF,
      body: { regime: 'NEW', financialYear: '2026-27', section80CPaise: '2000000' },
      headers: { 'idempotency-key': key },
    });
    expect(clash.status).toBe(409);
  });

  it('keeps the FACT of the declaration in the audit trail, not the rupee amounts', async () => {
    const rows = await owner.query(
      `SELECT after FROM audit_log
        WHERE tenant_id = $1 AND action = 'tds.declaration.self_declared'
        ORDER BY id DESC LIMIT 1`,
      [tenantId],
    );
    expect(rows.rows.length).toBe(1);
    const after = rows.rows[0].after;
    expect(after.financialYear).toBe('2026-27');
    expect(after.actorKind).toBe('EMPLOYEE_SELF');
    expect(JSON.stringify(after)).not.toContain('5000000');
  });
});

describe('the declaration window', () => {
  it('opens, and refuses a declaration once it is closed', async () => {
    const open = await call('/v1/tds/declaration-window/open', {
      method: 'POST',
      userId: USER_ADMIN,
      roles: ['hr.write'],
      body: { financialYear: '2026-27', note: 'collection for the year' },
    });
    expect(open.status).toBe(201);
    expect(open.json.status).toBe('OPEN');
    expect(open.json.openedByName).toBe('Payroll Officer');

    // While it is open, a declaration is accepted.
    const during = await call('/v1/self/tds-declarations', {
      method: 'POST',
      userId: USER_SELF,
      body: { regime: 'NEW', financialYear: '2026-27', section80CCDPaise: '0' },
    });
    expect(during.status).toBe(201);

    const close = await call('/v1/tds/declaration-window/close', {
      method: 'POST',
      userId: USER_ADMIN,
      roles: ['hr.write'],
      body: { financialYear: '2026-27' },
    });
    expect(close.status).toBe(201);
    expect(close.json.status).toBe('CLOSED');

    const after = await call('/v1/self/tds-declarations', {
      method: 'POST',
      userId: USER_SELF,
      body: { regime: 'OLD', financialYear: '2026-27', section80CPaise: '9000000' },
    });
    expect(after.status).toBe(409);
    expect(String(after.json.message ?? after.json.error)).toContain('closed on');
  });

  it('names the employees whose declaration is still pending', async () => {
    const pending = await call('/v1/tds/declaration-window/pending?financialYear=2026-27', {
      userId: USER_ADMIN,
      roles: ['hr.view'],
    });
    expect(pending.status).toBe(200);
    const codes = pending.json.items.map((row: any) => row.employeeCode);
    expect(codes).toContain('WA-2');
    const notDeclared = pending.json.items.find((row: any) => row.employeeCode === 'WA-2');
    expect(notDeclared.state).toBe('NOT_DECLARED');
    expect(notDeclared.employeeName).toBe('Bhola Nair');
  });

  it('approves a declaration with a remark, and refuses a rejection without one', async () => {
    const declaration = await call('/v1/self/tds-declarations', {
      method: 'POST',
      userId: USER_OTHER,
      body: { regime: 'NEW', financialYear: '2025-26', section80CPaise: '3000000' },
    });
    expect(declaration.status).toBe(201);

    const withoutReason = await call(`/v1/tds/declarations/${declaration.json.id}/review`, {
      method: 'POST',
      userId: USER_ADMIN,
      roles: ['hr.write'],
      body: { decision: 'REJECTED' },
    });
    expect(withoutReason.status).toBe(400);

    const approved = await call(`/v1/tds/declarations/${declaration.json.id}/review`, {
      method: 'POST',
      userId: USER_ADMIN,
      roles: ['hr.write'],
      body: { decision: 'APPROVED', remarks: 'Rent receipt seen.' },
    });
    expect(approved.status).toBe(201);
    expect(approved.json.decision).toBe('APPROVED');
    expect(approved.json.decidedByName).toBe('Payroll Officer');
  });
});

describe('the tax certificate', () => {
  it('reads the TDS ledger and is labelled UNVERIFIED', async () => {
    const res = await call('/v1/self/tds-form16?financialYear=2026-27', {
      userId: USER_SELF,
    });
    expect(res.status).toBe(200);
    // Form 130 is the Income-tax Act 2025 certificate, from FY 2026-27.
    expect(res.json.formLabel).toBe('Form 130');
    expect(res.json.section).toBe('392(1)');
    expect(res.json.statute).toBe('Income-tax Act 2025');
    expect(res.json.verification.status).toBe('UNVERIFIED');

    // The figures are the ledger's.
    expect(res.json.ledger.source).toBe('TDS_LEDGER');
    expect(res.json.ledger.periods).toBe(1);
    expect(res.json.totals.tdsPaise).toBe('25000');
    expect(res.json.totals.salaryPaise).toBe('5000000');
    expect(res.json.quarters[0].label).toBe('Q1 (Apr - Jun)');
    expect(res.json.quarters[0].tdsPaise).toBe('25000');

    // The address is the employee's own column, printed as lines.
    expect(res.json.employee.addressLines).toEqual([
      '12 MG Road',
      'Flat 4',
      'Pune',
      'Maharashtra',
      '411001',
    ]);

    // The signature is a placeholder, and it says so.
    expect(res.json.signature.status).toBe('NOT_SIGNED');
    expect(res.json.signature.providerId).toBe('none');
    expect(res.json.signature.label).toContain('not a digital signature');
  });

  it('says UNVERIFIED and shows the signature placeholder in the file itself', async () => {
    const res = await call('/v1/self/tds-form16/download?financialYear=2026-27', {
      userId: USER_SELF,
    });
    expect(res.status).toBe(200);
    expect(res.text).toContain('UNVERIFIED');
    expect(res.text).toContain('Form 130');
    expect(res.text).toContain('Part A - Employee');
    expect(res.text).toContain('Part B - Employer');
    expect(res.text).toContain('signature placeholder');
    expect(res.text).toContain('NOT a digital signature');
    // The ledger's figures are in the file, to the paisa.
    expect(res.text).toContain('₹50,000.00');
    expect(res.text).toContain('₹250.00');
  });

  it('records the signer when the employer issues it, and the file names them', async () => {
    const issued = await call(`/v1/employees/${employeeA}/tds-form16?financialYear=2026-27`, {
      method: 'POST',
      userId: USER_ADMIN,
      roles: ['hr.write', 'payroll.view'],
    });
    expect(issued.status).toBe(201);
    expect(issued.json.signature.signerName).toBe('Payroll Officer');
    expect(issued.json.signature.digest).toBeTruthy();

    const file = await call(`/v1/employees/${employeeA}/tds-form16/download?financialYear=2026-27`, {
      userId: USER_ADMIN,
      roles: ['hr.view'],
    });
    expect(file.status).toBe(200);
    expect(file.text).toContain('Payroll Officer');
    expect(file.text).toContain('signature placeholder');
  });

  it('prints the employer TAN once it is recorded, and a dash until then', async () => {
    const before = await call('/v1/self/tds-form16/download?financialYear=2026-27', {
      userId: USER_SELF,
    });
    expect(before.status).toBe(200);
    expect(before.text).toContain('<dt>TAN</dt><dd>-</dd>');

    const patched = await call(`/v1/legal-entities/${entityId}`, {
      method: 'PATCH',
      userId: USER_ADMIN,
      roles: ['hr.write'],
      body: { tan: 'pnea12345c' },
    });
    expect(patched.status).toBe(200);
    expect(patched.json.tan).toBe('PNEA12345C');

    const after = await call('/v1/self/tds-form16/download?financialYear=2026-27', {
      userId: USER_SELF,
    });
    expect(after.status).toBe(200);
    expect(after.text).toContain('<dt>TAN</dt><dd>PNEA12345C</dd>');
    expect(after.text).not.toContain('<dt>TAN</dt><dd>-</dd>');
  });

  it('downloads the certificate as a deterministic PDF, labelled UNVERIFIED', async () => {
    const first = await call('/v1/self/tds-form16/download?financialYear=2026-27&format=pdf', {
      userId: USER_SELF,
    });
    expect(first.status).toBe(200);
    expect(first.headers.get('content-type')).toContain('application/pdf');
    expect(first.headers.get('content-disposition')).toContain('form-130_2026-27_WA-1.pdf');
    expect(first.headers.get('x-hrms-verification')).toBe('UNVERIFIED');
    expect(first.headers.get('x-hrms-signature')).toBe(
      'signature placeholder - not a digital signature',
    );
    expect(first.headers.get('cache-control')).toBe('no-store');
    expect(first.bytes.subarray(0, 5).toString('latin1')).toBe('%PDF-');

    const text = pdfText(first.bytes);
    expect(text).toContain('UNVERIFIED');
    expect(text).toContain('Form 130');
    expect(text).toContain("PART A - EMPLOYEE'S DECLARATION");
    expect(text).toContain("PART B - EMPLOYER'S CERTIFICATE");
    expect(text).toContain('signature placeholder');
    expect(text).toContain('NOT a digital signature');
    expect(text).toContain('Anita Desai');
    expect(text).toContain('CCCCC3333C');
    expect(text).toContain('Payroll Officer');
    expect(text).toContain('PNEA12345C');
    // The ledger's figures are in the PDF, to the paisa.
    expect(text).toContain('₹50,000.00');
    expect(text).toContain('₹250.00');

    const second = await call('/v1/self/tds-form16/download?financialYear=2026-27&format=pdf', {
      userId: USER_SELF,
    });
    expect(second.status).toBe(200);
    expect(second.bytes.equals(first.bytes)).toBe(true);
  });

  it('serves the PDF to the employer side too, and refuses an unknown format', async () => {
    const pdf = await call(
      `/v1/employees/${employeeA}/tds-form16/download?financialYear=2026-27&format=pdf`,
      { userId: USER_ADMIN, roles: ['hr.view'] },
    );
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get('content-type')).toContain('application/pdf');
    expect(pdf.headers.get('content-disposition')).toContain('form-130_2026-27_WA-1.pdf');
    expect(pdf.headers.get('x-hrms-verification')).toBe('UNVERIFIED');
    expect(pdf.bytes.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    const text = pdfText(pdf.bytes);
    expect(text).toContain('Payroll Officer');
    expect(text).toContain('₹50,000.00');
    expect(text).toContain('₹250.00');

    const badSelf = await call('/v1/self/tds-form16/download?financialYear=2026-27&format=docx', {
      userId: USER_SELF,
    });
    expect(badSelf.status).toBe(400);
    const badAdmin = await call(
      `/v1/employees/${employeeA}/tds-form16/download?financialYear=2026-27&format=xml`,
      { userId: USER_ADMIN, roles: ['hr.view'] },
    );
    expect(badAdmin.status).toBe(400);
  });

  it('refuses a certificate for a year the certificate rule does not know', async () => {
    const res = await call('/v1/self/tds-form16?financialYear=nonsense', { userId: USER_SELF });
    expect(res.status).toBe(400);
  });
});
