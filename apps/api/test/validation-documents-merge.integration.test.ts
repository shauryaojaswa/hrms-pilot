/**
 * THE DOCUMENTS GATE IN THE STORED PRE-FLIGHT REPORT.
 *
 * The pre-flight report answers "what is wrong with the data before the month
 * is run". The onboarding module owns the DOCUMENTS gate - it computes the
 * requirements, the documents on file and any audited override with the ONE
 * gate function the checklist uses - and the report used to know nothing
 * about it: an employee with no Aadhaar on file was reported READY.
 *
 * Proved over HTTP against a real database:
 *
 *   1. an employee who is otherwise clean but is missing a required document
 *      is a DOCUMENTS_INCOMPLETE BLOCKER in the report, not ready, and the
 *      finding is in the STORED report (the history, not just the answer);
 *   2. an audited override does NOT resolve the finding: it becomes a WARNING
 *      that carries the override id, names the grantor and says the identity
 *      is not verified, and the employee becomes ready to pay;
 *   3. the override takes two people (maker-checker) - the grantor named is
 *      the checker who approved it.
 *
 * Requires: docker compose -f db/docker-compose.yml up -d
 *           npm run db:migrate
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
let tenantId: string;
let USER_MAKER: string;
let USER_CHECKER: string;
let employeeId: string;

const COMPONENTS_OK = {
  components: [
    { code: 'BASIC', name: 'Basic', kind: 'EARNING', source: 'FIXED', rounding: 'PAISE_HALF_UP', prorate: true, balancing: false, character: 'BASIC', exemptUnder: 'NONE' },
    { code: 'SPECIAL_ALLOWANCE', name: 'Special Allowance', kind: 'EARNING', source: 'FIXED', rounding: 'PAISE_HALF_UP', prorate: true, balancing: false, character: 'SPECIAL_ALLOWANCE', exemptUnder: 'NONE' },
  ],
  monthly: { BASIC: '1500000', SPECIAL_ALLOWANCE: '900000' },
};

async function call(
  path: string,
  opts: { method?: string; userId?: string; roles?: string[]; body?: unknown } = {},
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  headers['x-tenant-id'] = tenantId;
  headers['x-user-id'] = opts.userId ?? USER_MAKER;
  headers['x-roles'] = (opts.roles ?? ['payroll.view']).join(',');
  const response = await fetch(`${baseUrl}${path}`, {
    method: opts.method ?? 'GET',
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) : null };
}

beforeAll(async () => {
  await owner.connect();
  tenantId = (await owner.query(`SELECT provision_tenant('it_vr_docs') AS id`)).rows[0].id;
  USER_MAKER = testUserId(tenantId, 1);
  USER_CHECKER = testUserId(tenantId, 2);

  await owner.query(
    `INSERT INTO users (tenant_id, id, full_name, email, status) VALUES ($1,$2,'Meera Maker','maker@test.com','ACTIVE')`,
    [tenantId, USER_MAKER],
  );
  await owner.query(
    `INSERT INTO memberships (tenant_id, user_id, roles) VALUES ($1,$2,$3)`,
    [tenantId, USER_MAKER, ['hr.view', 'hr.write', 'payroll.run', 'payroll.view']],
  );
  await owner.query(
    `INSERT INTO users (tenant_id, id, full_name, email, status) VALUES ($1,$2,'Chetan Checker','checker@test.com','ACTIVE')`,
    [tenantId, USER_CHECKER],
  );
  await owner.query(
    `INSERT INTO memberships (tenant_id, user_id, roles) VALUES ($1,$2,$3)`,
    [tenantId, USER_CHECKER, ['hr.view', 'hr.write', 'payroll.run']],
  );

  // An employee whose data is otherwise clean for 2026-11: salary, a full
  // attendance sheet, a primary bank account and a TDS declaration. The ONLY
  // thing missing will be the required document.
  const entity = (
    await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'Docs Ltd') RETURNING id`, [tenantId])
  ).rows[0].id;
  const location = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'Pune','MH') RETURNING id`,
      [tenantId, entity],
    )
  ).rows[0].id;
  employeeId = (
    await owner.query(
      `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, status, statutory_flags)
       VALUES ($1,'CLEANDOC','Clean Doc','1990-01-01','FEMALE','2020-01-01',$2,'ACTIVE','{"pf":true}'::jsonb) RETURNING id`,
      [tenantId, location],
    )
  ).rows[0].id;
  const structure = (
    await owner.query(`INSERT INTO salary_structures (tenant_id, name, status) VALUES ($1,'STRUCT','PUBLISHED') RETURNING id`, [tenantId])
  ).rows[0].id;
  await owner.query(
    `INSERT INTO employee_salary_versions (tenant_id, employee_id, structure_id, ctc_paisa, components, valid_from)
     VALUES ($1,$2,$3,2400000,$4::jsonb,'2026-01-01')`,
    [tenantId, employeeId, structure, JSON.stringify(COMPONENTS_OK)],
  );
  for (let day = 1; day <= 30; day++) {
    const date = `2026-11-${String(day).padStart(2, '0')}`;
    const status = day <= 22 ? 'PRESENT' : 'WEEKLY_OFF';
    await owner.query(
      `INSERT INTO attendance_days (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version)
       VALUES ($1,$2,$3,$4,$5,0,'test')`,
      [tenantId, employeeId, date, status, status === 'PRESENT' ? 480 : 0],
    );
  }
  await owner.query(
    `INSERT INTO employee_bank_accounts (tenant_id, employee_id, account_number, ifsc, account_holder, is_primary, status, valid_from)
     VALUES ($1,$2,'1234567890','HDFC0001234','Clean Doc',true,'ACTIVE','2026-01-01')`,
    [tenantId, employeeId],
  );
  await owner.query(
    `INSERT INTO tds_declarations (tenant_id, employee_id, regime, valid_from, financial_year, children_count, annual_claims, deductions, previous_employer_income_paisa, previous_employer_tds_paisa, annual_employer_nps_paisa)
     VALUES ($1,$2,'NEW','2026-04-01','2026-27',0,'{}'::jsonb,'{}'::jsonb,0,0,0)`,
    [tenantId, employeeId],
  );

  // One required document, none on file.
  await owner.query(
    `INSERT INTO document_requirements (tenant_id, document_type, label, required, applies_to, active)
     VALUES ($1,'AADHAAR','Aadhaar',true,'{}'::jsonb,true)`,
    [tenantId],
  );

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 120_000);

afterAll(async () => {
  await app?.close();
  await owner.query('SELECT purge_tenant($1)', [tenantId]).catch(() => undefined);
  await owner.end();
}, 60_000);

describe('the documents gate in the stored pre-flight report', () => {
  it('is a BLOCKER for a clean employee with a required document missing, and the report is stored with it', async () => {
    const r = await call('/v1/validation/report?period=2026-11');
    expect(r.status).toBe(200);

    const docs = r.json.findings.filter((f: any) => f.code === 'DOCUMENTS_INCOMPLETE');
    expect(docs).toHaveLength(1);
    expect(docs[0].employeeId).toBe(employeeId);
    expect(docs[0].employeeCode).toBe('CLEANDOC');
    expect(docs[0].severity).toBe('BLOCKER');
    expect(docs[0].message).toContain('AADHAAR');
    expect(docs[0].missing).toEqual(['AADHAAR']);
    expect(docs[0].overrideId).toBeUndefined();

    // The employee is NOT ready - the documents gate is a real gate.
    expect(r.json.summary.byFinding.DOCUMENTS_INCOMPLETE).toBe(1);
    expect(r.json.summary.notReadyCount).toBe(1);
    expect(r.json.summary.readyCount).toBe(0);

    // Stored, not just returned: the history keeps the same finding.
    const hist = await call('/v1/validation/reports');
    expect(hist.status).toBe(200);
    const stored = hist.json.find((x: any) => x.id === r.json.reportId);
    expect(stored).toBeTruthy();
    const storedDocs = stored.findings.filter((f: any) => f.code === 'DOCUMENTS_INCOMPLETE');
    expect(storedDocs).toHaveLength(1);
    expect(storedDocs[0].severity).toBe('BLOCKER');
    expect(stored.findings.filter((f: any) => f.severity === 'BLOCKER')).toHaveLength(1);
  });

  it('an audited override turns it into a WARNING with the override id - never a resolved finding', async () => {
    // Two people: the maker asks, the checker approves.
    const asked = await call(`/v1/employees/${employeeId}/onboarding/overrides`, {
      method: 'POST',
      userId: USER_MAKER,
      roles: ['hr.write', 'payroll.run'],
      body: { reason: 'Aadhaar scan is with the notary, payroll must not wait for it' },
    });
    expect(asked.status).toBe(201);
    expect(asked.json.status).toBe('PENDING');

    const approved = await call(`/v1/employees/${employeeId}/onboarding/overrides/${asked.json.id}/approve`, {
      method: 'POST',
      userId: USER_CHECKER,
      roles: ['hr.write', 'payroll.run'],
      body: {},
    });
    expect(approved.status).toBe(201);
    const overrideId = approved.json.id;
    expect(overrideId).toBeTruthy();

    const r = await call('/v1/validation/report?period=2026-11');
    expect(r.status).toBe(200);

    const docs = r.json.findings.filter((f: any) => f.code === 'DOCUMENTS_INCOMPLETE');
    expect(docs).toHaveLength(1);
    expect(docs[0].severity).toBe('WARNING');
    expect(docs[0].overrideId).toBe(overrideId);
    expect(docs[0].message).toContain(overrideId);
    expect(docs[0].message).toContain('Chetan Checker');
    expect(docs[0].message).not.toContain(USER_CHECKER);
    expect(docs[0].message).toContain('NOT verified');
    expect(docs[0].missing).toEqual(['AADHAAR']);

    // Allowed to proceed: the warning does not block, the finding is still there.
    expect(r.json.summary.byFinding.DOCUMENTS_INCOMPLETE).toBe(1);
    expect(r.json.summary.notReadyCount).toBe(0);
    expect(r.json.summary.readyCount).toBe(1);
    expect(r.json.findings.filter((f: any) => f.severity === 'BLOCKER')).toHaveLength(0);

    // And the stored copy carries the override id too.
    const hist = await call('/v1/validation/reports');
    const stored = hist.json.find((x: any) => x.id === r.json.reportId);
    const storedDocs = stored.findings.filter((f: any) => f.code === 'DOCUMENTS_INCOMPLETE');
    expect(storedDocs).toHaveLength(1);
    expect(storedDocs[0].severity).toBe('WARNING');
    expect(storedDocs[0].overrideId).toBe(overrideId);
  });

  it('the earlier stored report is not rewritten by the later one', async () => {
    const hist = await call('/v1/validation/reports');
    const reports = hist.json.filter((x: any) => x.period === '2026-11');
    expect(reports.length).toBeGreaterThanOrEqual(2);
    const older = reports.filter((x: any) => x.id !== reports[0].id);
    const olderDoc = older[0].findings.find((f: any) => f.code === 'DOCUMENTS_INCOMPLETE');
    expect(olderDoc.severity).toBe('BLOCKER');
    expect(olderDoc.overrideId).toBeUndefined();
  });
});
