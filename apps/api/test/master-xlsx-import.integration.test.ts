/**
 * Employee Master .xlsx direct import + page required selection + batch undo.
 *
 * Runs against real Postgres (RLS + FKs + encryption) with the full Nest app.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import express from 'express';
import pg from 'pg';
import writeXlsxFile from 'write-excel-file/node';
import { AppModule } from '../src/app.module.js';
import { MASTER_TEMPLATE_COLUMNS } from '../src/employee-imports/master-template-import.js';
import { testUserId } from './test-ids.js';

const OWNER_URL = process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const XLSX_CT = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const PAN_A = ['QZK', 'DA', '5101', 'R'].join('');
const PAN_B = ['QZK', 'DB', '5102', 'R'].join('');
const UAN_A = ['99', '3000000001'].join('');
const UAN_B = ['99', '3000000002'].join('');

const owner = new pg.Client({ connectionString: OWNER_URL });
let app: INestApplication;
let baseUrl: string;
let tenantA: string;
let tenantB: string;
let userA: string;

function xlsxBody(rows: Array<Record<string, string | null>>): Promise<Buffer> {
  const header = MASTER_TEMPLATE_COLUMNS.map((c) => c.header);
  const body = rows.map((r) => MASTER_TEMPLATE_COLUMNS.map((c) => r[c.key] ?? null));
  return writeXlsxFile([header, ...body], { sheet: 'Employee Master' }).toBuffer() as Promise<Buffer>;
}

function row(code: string, pan: string | null, uan: string | null, name: string) {
  return {
    employeeCode: code,
    fullName: name,
    fatherName: 'Father Sample',
    dateOfBirth: '1992-04-11',
    dateOfJoining: '2024-02-01',
    gender: 'MALE',
    presentAddress: '12 Peenya Road',
    city: 'Bengaluru',
    state: 'KA',
    mobile: '9822000011',
    pan,
    bankAccountNumber: '66010000077',
    ifsc: 'HDFC0001234',
    uan,
    pfAccountNumber: `PF8${code.replace(/\D/g, '') || '1'}`,
    esicNumber: null,
  };
}

async function postXlsx(path: string, buf: Buffer, roles = ['hr.write'], tid = tenantA): Promise<{ status: number; json: any }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: {
      'content-type': XLSX_CT,
      'x-tenant-id': tid,
      'x-user-id': userA,
      'x-roles': roles.join(','),
    },
    body: new Uint8Array(buf),
  });
  const json: any = await res.json().catch(() => null);
  return { status: res.status, json };
}

async function postJson(path: string, body: unknown, roles = ['hr.write'], tid = tenantA): Promise<{ status: number; json: any }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-tenant-id': tid,
      'x-user-id': userA,
      'x-roles': roles.join(','),
    },
    body: JSON.stringify(body),
  });
  const json: any = await res.json().catch(() => null);
  return { status: res.status, json };
}

beforeAll(async () => {
  await owner.connect();
  const suffix = Date.now();
  tenantA = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_mas_a_${suffix}`])).rows[0].id;
  tenantB = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_mas_b_${suffix}`])).rows[0].id;
  userA = testUserId(tenantA, 1);
  await owner.query(
    `INSERT INTO users (id, tenant_id, email, full_name, status) VALUES ($1, $2, 'hr@test.local', 'HR Test', 'ACTIVE') ON CONFLICT (id) DO NOTHING`,
    [userA, tenantA],
  );
  const entityA = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'Master Co A') RETURNING id`, [tenantA])).rows[0].id;
  await owner.query(
    `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'Bengaluru','KA')`,
    [tenantA, entityA],
  );
  const entityB = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'Master Co B') RETURNING id`, [tenantB])).rows[0].id;
  await owner.query(
    `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'Bengaluru','KA')`,
    [tenantB, entityB],
  );

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  app.use(express.json({ limit: '2mb' }));
  app.use(express.raw({ type: XLSX_CT, limit: '20mb' }));
  await app.listen(0);
  baseUrl = `http://127.0.0.1:${app.getHttpServer().address().port}`;
}, 90_000);

afterAll(async () => {
  await app?.close();
  await owner.query('SELECT purge_tenant($1)', [tenantA]).catch(() => undefined);
  await owner.query('SELECT purge_tenant($1)', [tenantB]).catch(() => undefined);
  await owner.end();
}, 90_000);

describe('Employee Master .xlsx import, field summary and batch undo', () => {
  it('enforces selected requiredFields, encrypts identifiers, and returns per-field and per-row verification', async () => {
    // Template download works
    const t = await fetch(`${baseUrl}/v1/employee-imports/master-template?requiredFields=${encodeURIComponent(JSON.stringify(['employeeCode', 'fullName', 'pan']))}`, {
      headers: { 'x-tenant-id': tenantA, 'x-user-id': userA, 'x-roles': 'hr.view' },
    });
    expect(t.status).toBe(200);
    const tb = Buffer.from(await t.arrayBuffer());
    expect(tb.subarray(0, 2).toString('latin1')).toBe('PK');

    // Pan No required -> 2 of 3 rows import, 1 rejected with Pan No reason
    const buf = await xlsxBody([
      row('MST001', PAN_A, UAN_A, 'First Person'),
      row('MST002', PAN_B, UAN_B, 'Second Person'),
      row('MST003', null, null, 'Third Person'),
    ]);
    const r1 = await postXlsx(`/v1/employee-imports/master-xlsx?requiredFields=${encodeURIComponent(JSON.stringify(['employeeCode', 'fullName', 'dateOfJoining', 'pan']))}`, buf);
    expect(r1.status).toBe(201);
    expect(r1.json.imported.employees).toBe(2);
    expect(r1.json.errors).toHaveLength(1);
    expect(r1.json.importId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(r1.json.results).toHaveLength(3);
    const createdIds = r1.json.results.filter((x: { outcome: string }) => x.outcome === 'CREATED').map((x: { employeeId: string }) => x.employeeId);
    expect(createdIds).toHaveLength(2);
    const panField = r1.json.fieldSummary.find((f: { key: string }) => f.key === 'pan');
    expect(panField.required).toBe(true);
    expect(panField.missing).toBe(1);
    const uanField = r1.json.fieldSummary.find((f: { key: string }) => f.key === 'uan');
    expect(uanField.required).toBe(false);

    // Encrypted at rest — DB pan/uan are ciphertext, not plaintext
    const dbEmp = await owner.query(`SELECT pan, uan FROM employees WHERE tenant_id = $1 AND employee_code = 'MST001'`, [tenantA]);
    expect(dbEmp.rows[0].pan).toBeTruthy();
    expect(dbEmp.rows[0].pan).not.toContain(PAN_A);
    expect(dbEmp.rows[0].uan).not.toContain(UAN_A);

    // Re-import same file is idempotent (skips existing codes)
    const r2 = await postXlsx(`/v1/employee-imports/master-xlsx?requiredFields=${encodeURIComponent(JSON.stringify(['employeeCode', 'fullName', 'pan']))}`, buf);
    expect(r2.json.imported.employees).toBe(0);
    expect(r2.json.skippedExisting).toBe(2);

    // Now switch Pan No to optional -> the previously rejected 3rd row imports
    const r3 = await postXlsx(`/v1/employee-imports/master-xlsx?requiredFields=${encodeURIComponent(JSON.stringify(['employeeCode', 'fullName']))}`, buf);
    expect(r3.json.imported.employees).toBe(1);
    expect(r3.json.errors).toHaveLength(0);
    const thirdId = r3.json.results.find((x: { outcome: string }) => x.outcome === 'CREATED').employeeId as string;

    // Undo (delete) ALL 3 employees created above — none are in payroll -> all permanently DELETED
    const allIds = [...createdIds, thirdId];
    const u = await postJson('/v1/employee-imports/master-xlsx/undo', { employeeIds: allIds, batchImportId: r1.json.importId });
    expect(u.status).toBe(201);
    expect(u.json.deleted).toBe(3);
    expect(u.json.markedExited).toBe(0);
    const stillThere = await owner.query(`SELECT count(*)::int AS n FROM employees WHERE tenant_id = $1 AND id = ANY($2::uuid[])`, [tenantA, allIds]);
    expect(stillThere.rows[0].n).toBe(0);
    const baLeft = await owner.query(`SELECT count(*)::int AS n FROM employee_bank_accounts WHERE tenant_id = $1 AND employee_id = ANY($2::uuid[])`, [tenantA, allIds]);
    expect(baLeft.rows[0].n).toBe(0);
  }, 120_000);

  it('protects employees with payroll statements from deletion (marks EXITED) and enforces RBAC & tenant isolation on undo', async () => {
    const buf = await xlsxBody([row('PROT001', PAN_A, null, 'Protected Person')]);
    const r = await postXlsx('/v1/employee-imports/master-xlsx?requiredFields=' + encodeURIComponent('["employeeCode","fullName"]'), buf);
    expect(r.status).toBe(201);
    const empId = r.json.results[0].employeeId as string;

    // Link a payroll_statement to this employee
    const periodId = (await owner.query(`INSERT INTO payroll_periods (tenant_id, year, month, start_date, end_date) VALUES ($1,2027,1,'2027-01-01','2027-01-31') RETURNING id`, [tenantA])).rows[0].id;
    const entityId = (await owner.query(`SELECT id FROM legal_entities WHERE tenant_id=$1 LIMIT 1`, [tenantA])).rows[0].id;
    const runId = (await owner.query(`INSERT INTO payroll_runs (tenant_id, period_id, entity_id, status, engine_version) VALUES ($1,$2,$3,'COMPUTED','test') RETURNING id`, [tenantA, periodId, entityId])).rows[0].id;
    await owner.query(
      `INSERT INTO payroll_statements (tenant_id, run_id, employee_id, gross_paisa, deductions_paisa, net_paisa, output_hash, result) VALUES ($1,$2,$3,100000,0,100000,'h',$4)`,
      [tenantA, runId, empId, JSON.stringify({ employeeCode: 'PROT001' })],
    );

    // HR view-only role cannot import or undo (403)
    const forbidden = await postJson('/v1/employee-imports/master-xlsx/undo', { employeeIds: [empId] }, ['hr.view']);
    expect(forbidden.status).toBe(403);

    // Another tenant (tenantB) calling undo on tenantA's employeeId cannot touch it (RLS scopes to tenantB)
    const cross = await postJson('/v1/employee-imports/master-xlsx/undo', { employeeIds: [empId] }, ['hr.write'], tenantB);
    expect(cross.status).toBe(201);
    expect(cross.json.deleted).toBe(0);

    // Owner tenant undo: protected by payroll -> EXITED instead of deleted
    const u = await postJson('/v1/employee-imports/master-xlsx/undo', { employeeIds: [empId] });
    expect(u.status).toBe(201);
    expect(u.json.deleted).toBe(0);
    expect(u.json.markedExited).toBe(1);
    const dbEmp = await owner.query(`SELECT status, date_of_exit FROM employees WHERE tenant_id = $1 AND id = $2`, [tenantA, empId]);
    expect(dbEmp.rows[0].status).toBe('EXITED');
    expect(dbEmp.rows[0].date_of_exit).not.toBeNull();
  }, 120_000);

  it('clears the current employee list with confirmText=DELETE, RBAC and tenant isolation, marking protected rows EXITED', async () => {
    // Fresh tenantA so exact counts are deterministic (purge_tenant is the sanctioned test cleaner).
    await owner.query(`SELECT purge_tenant($1)`, [tenantA]);
    tenantA = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_mas_clr_${Date.now()}`])).rows[0].id;
    await owner.query(
      `INSERT INTO users (id, tenant_id, email, full_name, status) VALUES ($1, $2, 'hr-clr@test.local', 'HR Clear Test', 'ACTIVE') ON CONFLICT (id) DO NOTHING`,
      [testUserId(tenantA, 1), tenantA],
    );
    const entityClr = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'Master Co CLR') RETURNING id`, [tenantA])).rows[0].id;
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'Bengaluru','KA')`,
      [tenantA, entityClr],
    );
    userA = testUserId(tenantA, 1);

    const required = encodeURIComponent(JSON.stringify(['employeeCode', 'fullName', 'dateOfJoining']));
    const bufA = await xlsxBody([
      row('CLR001', null, null, 'Clear One'),
      row('CLR002', null, null, 'Clear Two'),
      row('CLR003', null, null, 'Clear Three'),
      row('CLR004', null, null, 'Clear Four'),
    ]);
    const impA = await postXlsx(`/v1/employee-imports/master-xlsx?requiredFields=${required}`, bufA);
    expect(impA.status).toBe(201);
    expect(impA.json.imported.employees).toBe(4);

    // Wrong confirmText -> 400 and all 4 still present
    const badConfirm = await postJson('/v1/employee-imports/master-xlsx/clear-list', { confirmText: 'wrong' });
    expect(badConfirm.status).toBe(400);
    const afterBad = await owner.query(`SELECT count(*)::int AS n FROM employees WHERE tenant_id = $1 AND employee_code LIKE 'CLR00%'`, [tenantA]);
    expect(afterBad.rows[0].n).toBe(4);

    // hr.view role cannot clear -> 403 and all 4 still present
    const forbidden = await postJson('/v1/employee-imports/master-xlsx/clear-list', { confirmText: 'DELETE' }, ['hr.view']);
    expect(forbidden.status).toBe(403);
    const afterForbidden = await owner.query(`SELECT count(*)::int AS n FROM employees WHERE tenant_id = $1 AND employee_code LIKE 'CLR00%'`, [tenantA]);
    expect(afterForbidden.rows[0].n).toBe(4);

    // tenantB-scoped session clears tenantB's employees only, leaves tenantA's 4 untouched
    const bufB = await xlsxBody([
      row('CLRB01', null, null, 'Other Co One'),
      row('CLRB02', null, null, 'Other Co Two'),
    ]);
    const impB = await postXlsx(`/v1/employee-imports/master-xlsx?requiredFields=${required}`, bufB, ['hr.write'], tenantB);
    expect(impB.status).toBe(201);
    expect(impB.json.imported.employees).toBe(2);

    const clearB = await postJson('/v1/employee-imports/master-xlsx/clear-list', { confirmText: 'DELETE' }, ['hr.write'], tenantB);
    expect(clearB.status).toBe(201);
    expect(clearB.json.deleted).toBe(2);
    expect(clearB.json.remainingNonExited).toBe(0);
    const bLeft = await owner.query(`SELECT count(*)::int AS n FROM employees WHERE tenant_id = $1`, [tenantB]);
    expect(bLeft.rows[0].n).toBe(0);
    const aStillThere = await owner.query(`SELECT count(*)::int AS n FROM employees WHERE tenant_id = $1 AND employee_code IN ('CLR001','CLR002','CLR003','CLR004')`, [tenantA]);
    expect(aStillThere.rows[0].n).toBe(4);

    // Link CLR004 to payroll_statements -> protected from hard delete
    const clr004 = await owner.query(`SELECT id FROM employees WHERE tenant_id = $1 AND employee_code = 'CLR004'`, [tenantA]);
    const empId4 = clr004.rows[0].id as string;
    const periodId = (await owner.query(`INSERT INTO payroll_periods (tenant_id, year, month, start_date, end_date) VALUES ($1,2028,3,'2028-03-01','2028-03-31') RETURNING id`, [tenantA])).rows[0].id;
    const entityId = (await owner.query(`SELECT id FROM legal_entities WHERE tenant_id=$1 LIMIT 1`, [tenantA])).rows[0].id;
    const runId = (await owner.query(`INSERT INTO payroll_runs (tenant_id, period_id, entity_id, status, engine_version) VALUES ($1,$2,$3,'COMPUTED','test') RETURNING id`, [tenantA, periodId, entityId])).rows[0].id;
    await owner.query(
      `INSERT INTO payroll_statements (tenant_id, run_id, employee_id, gross_paisa, deductions_paisa, net_paisa, output_hash, result) VALUES ($1,$2,$3,100000,0,100000,'h',$4)`,
      [tenantA, runId, empId4, JSON.stringify({ employeeCode: 'CLR004' })],
    );

    // Clear tenantA list with confirmText=DELETE -> 3 deleted, 1 EXITED, 0 remaining non-exited
    const clearA = await postJson('/v1/employee-imports/master-xlsx/clear-list', { confirmText: 'DELETE' });
    expect(clearA.status).toBe(201);
    expect(clearA.json.requested).toBe(4);
    expect(clearA.json.deleted).toBe(3);
    expect(clearA.json.markedExited).toBe(1);
    expect(clearA.json.remainingNonExited).toBe(0);

    const dbCheck = await owner.query(`SELECT employee_code, status FROM employees WHERE tenant_id = $1 ORDER BY employee_code`, [tenantA]);
    expect(dbCheck.rows).toEqual([{ employee_code: 'CLR004', status: 'EXITED' }]);

    const listRes = await fetch(`${baseUrl}/v1/employees?pageSize=200`, {
      headers: { 'x-tenant-id': tenantA, 'x-user-id': userA, 'x-roles': 'hr.view' },
    });
    expect(listRes.status).toBe(200);
    const listJson: any = await listRes.json();
    const nonExited = (listJson.items || []).filter((e: { status: string }) => e.status !== 'EXITED');
    expect(nonExited).toHaveLength(0);

    // New correct list can be imported immediately with the same employee codes after hard delete
    const bufNew = await xlsxBody([row('CLR001', null, null, 'Reimported Right One')]);
    const reimp = await postXlsx(`/v1/employee-imports/master-xlsx?requiredFields=${required}`, bufNew);
    expect(reimp.status).toBe(201);
    expect(reimp.json.imported.employees).toBe(1);
  }, 120_000);
});
