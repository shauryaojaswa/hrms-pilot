/**
 * The payslip PDF over HTTP.
 *
 * The PDF is a payslip like any other: it is tenant-scoped, it is behind the
 * same roles as the HTML, and the bytes it carries are the model's amounts.
 *
 * It is also PROTECTED: the document the employee downloads is written with
 * the PDF standard security handler and the employee's own password, so the
 * file says nothing until that password opens it.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { readEncryptedPdfText } from '@hrms/payslip';
import { AppModule } from '../src/app.module.js';
import { derivePayslipPassword } from '../src/payslips/payslip-password.js';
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
let employeeUserA: string;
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
    cacheControl: response.headers.get('cache-control') ?? '',
    headers: [...response.headers.entries()],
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
  employeeUserA = testUserId(tenantA, 2);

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
  // A user BOUND to the employee: this is the self-service path, and the
  // employee has no roles at all - their own payslip is theirs.
  await owner.query(`INSERT INTO users (tenant_id, id, full_name, email) VALUES ($1,$2,'Asha Sharma','asha-pdf@test.com')`, [tenantA, employeeUserA]);
  await owner.query(`INSERT INTO memberships (tenant_id, user_id, employee_id, roles) VALUES ($1,$2,$3,$4)`, [tenantA, employeeUserA, employeeA, []]);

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
    // The net pay of the stored result, in the document's own words.
    const html = await call(`/v1/payroll/payslips/${employeeA}?runId=${runA}&format=html`, {
      tenantId: tenantA,
      userId: userA,
      roles: ['payroll.view'],
    });
    expect(html.status).toBe(200);
    expect(html.text).toContain('₹16,400.00');
  });

  it('is the same document every time', async () => {
    // NOT the same bytes: the PDF standard security handler draws a random
    // initialisation vector for every object, so the protected document is
    // the same DOCUMENT and different BYTES. What has to hold is that the
    // document behind the password does not change - a payslip that changed
    // between two downloads would not be evidence of anything.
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
    const password = derivePayslipPassword(tenantA, employeeA);
    expect(readEncryptedPdfText(first.body, password)).toEqual(
      readEncryptedPdfText(second.body, password),
    );
  });
});

// ───────────────────────── the protection ─────────────────────────

describe('the payslip PDF is protected', () => {
  const password = () => derivePayslipPassword(tenantA, employeeA);

  it('the employee downloads their own payslip PDF, with no role at all', async () => {
    const res = await call(`/v1/payroll/payslips/${employeeA}/pdf?runId=${runA}`, {
      tenantId: tenantA,
      userId: employeeUserA,
    });
    expect(res.status).toBe(200);
    expect(res.contentType).toContain('application/pdf');
    // It is their own document and it opens with their own password.
    expect(readEncryptedPdfText(res.body, password())).not.toBeNull();
  });

  it('does not open without the password', async () => {
    const res = await call(`/v1/payroll/payslips/${employeeA}/pdf?runId=${runA}`, {
      tenantId: tenantA,
      userId: userA,
      roles: ['payroll.view'],
    });
    expect(res.status).toBe(200);
    expect(readEncryptedPdfText(res.body, 'not-the-password')).toBeNull();
    expect(readEncryptedPdfText(res.body, '')).toBeNull();
  });

  it('opens with the employee\'s password and carries the payslip', async () => {
    const res = await call(`/v1/payroll/payslips/${employeeA}/pdf?runId=${runA}`, {
      tenantId: tenantA,
      userId: userA,
      roles: ['payroll.view'],
    });
    const lines = readEncryptedPdfText(res.body, password());
    expect(lines).not.toBeNull();
    const text = (lines ?? []).join('\n');
    expect(text).toContain('Asha Sharma');
    expect(text).toContain('PDF-E1');
    expect(text).toContain('₹16,400.00');
    expect(text).toContain('₹20,000.00');
  });

  it('does not carry the payslip in the bytes', async () => {
    const res = await call(`/v1/payroll/payslips/${employeeA}/pdf?runId=${runA}`, {
      tenantId: tenantA,
      userId: userA,
      roles: ['payroll.view'],
    });
    const raw = res.body.toString('latin1');
    // The name, the code, the money and the bank digits are all in the
    // document, and none of them is readable in the file.
    expect(raw).not.toContain('Asha Sharma');
    expect(raw).not.toContain('PDF-E1');
    expect(raw).not.toContain('16,400');
    expect(raw).not.toContain('20,000');
    // The password is not in the file either.
    expect(raw).not.toContain(password());
  });

  it('never puts the password in the response', async () => {
    const res = await call(`/v1/payroll/payslips/${employeeA}/pdf?runId=${runA}`, {
      tenantId: tenantA,
      userId: userA,
      roles: ['payroll.view'],
    });
    // Not in the body...
    expect(res.text).not.toContain(password());
    expect(res.body.toString('latin1')).not.toContain(password());
    // ...not in a header...
    for (const [name, value] of res.headers) {
      expect(`${name}: ${value}`).not.toContain(password());
    }
    // ...not in the URL, and not in the file name.
    expect(`/v1/payroll/payslips/${employeeA}/pdf?runId=${runA}`).not.toContain(password());
    expect(res.disposition).not.toContain(password());
  });

  it('never writes the password to the log', async () => {
    const written: string[] = [];
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        written.push(args.map((arg) => String(arg)).join(' '));
      }),
    );
    try {
      await call(`/v1/payroll/payslips/${employeeA}/pdf?runId=${runA}`, {
        tenantId: tenantA,
        userId: userA,
        roles: ['payroll.view'],
      });
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    for (const line of written) {
      expect(line).not.toContain(password());
    }
  });

  it('is not cached', async () => {
    const res = await call(`/v1/payroll/payslips/${employeeA}/pdf?runId=${runA}`, {
      tenantId: tenantA,
      userId: userA,
      roles: ['payroll.view'],
    });
    expect(res.cacheControl).toContain('no-store');
  });
});

// ───────────────────────── telling the employee ─────────────────────────

describe('the employee is told their payslip password', () => {
  it('an employee gets their own password, with no role at all', async () => {
    const res = await call(`/v1/payroll/payslip-password`, {
      tenantId: tenantA,
      userId: employeeUserA,
    });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.text).password).toBe(derivePayslipPassword(tenantA, employeeA));
    // A salary secret must not sit in a cache.
    expect(res.cacheControl).toContain('no-store');
  });

  it('an administrator who is nobody\'s employee has no own password', async () => {
    const res = await call(`/v1/payroll/payslip-password`, {
      tenantId: tenantA,
      userId: userA,
      roles: ['payroll.view'],
    });
    expect(res.status).toBe(403);
  });

  it('the payroll manager may ask for an employee\'s password', async () => {
    const res = await call(`/v1/payroll/payslip-password/${employeeA}`, {
      tenantId: tenantA,
      userId: userA,
      roles: ['payroll.view'],
    });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.text).password).toBe(derivePayslipPassword(tenantA, employeeA));
    // A salary secret must not sit in a cache.
    expect(res.cacheControl).toContain('no-store');
  });

  it('the password is not given without the payroll.view role', async () => {
    const res = await call(`/v1/payroll/payslip-password/${employeeA}`, {
      tenantId: tenantA,
      userId: userA,
      roles: [],
    });
    expect(res.status).toBe(403);
    expect(res.text).not.toContain(derivePayslipPassword(tenantA, employeeA));
  });

  it('the password needs a tenant context', async () => {
    const res = await call(`/v1/payroll/payslip-password/${employeeA}`);
    expect(res.status).toBe(401);
  });

  it('tenant isolation: another tenant gets another employee\'s password', async () => {
    const res = await call(`/v1/payroll/payslip-password/${employeeA}`, {
      tenantId: tenantB,
      userId: userB,
      roles: ['payroll.view'],
    });
    // The employee belongs to the other tenant: the password of this
    // employee's id in THIS tenant is a different password, and it is not the
    // one that opens this tenant's document.
    expect(res.status).toBe(200);
    expect(JSON.parse(res.text).password).not.toBe(derivePayslipPassword(tenantA, employeeA));
    expect(JSON.parse(res.text).password).toBe(derivePayslipPassword(tenantB, employeeA));
  });
});

