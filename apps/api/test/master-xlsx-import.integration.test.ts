/**
 * Employee Master .xlsx direct import + page required selection.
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

function legacyXlsxBody(rows: Array<Record<string, string | null>>): Promise<Buffer> {
  const columns = MASTER_TEMPLATE_COLUMNS.filter((c) => c.key !== 'email');
  const header = columns.map((c) => c.header);
  const body = rows.map((r) => columns.map((c) => r[c.key] ?? null));
  return writeXlsxFile([header, ...body], { sheet: 'Employee Master' }).toBuffer() as Promise<Buffer>;
}

async function getEmployee(id: string): Promise<{ status: number; json: any }> {
  const res = await fetch(`${baseUrl}/v1/employees/${id}`, {
    headers: { 'x-tenant-id': tenantA, 'x-user-id': userA, 'x-roles': 'hr.view' },
  });
  return { status: res.status, json: await res.json().catch(() => null) };
}

function row(code: string, pan: string | null, uan: string | null, name: string, email: string | null = `${code.toLowerCase()}@example.com`) {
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
    email,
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

describe('Employee Master .xlsx import and field summary', () => {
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
  }, 120_000);

  it('requires Email by default on the full template (including legacy rows missing Email), rejects invalid formats PII-safely, and persists normalized email', async () => {
    // No requiredFields parameter -> defaults include Email.
    const buf = await xlsxBody([
      row('EML001', PAN_A, UAN_A, 'Missing Email Person', null),
      row('EML002', PAN_B, UAN_B, 'Valid Email Person', '  Riya.Sharma@Example.COM  '),
      row('EML003', null, null, 'Invalid Email Person', 'private.leak@invalid'),
      row('EML004', null, null, 'Secret Invalid Person', 'LEAKME-not-an-email'),
    ]);
    const r = await postXlsx('/v1/employee-imports/master-xlsx', buf);
    expect(r.status).toBe(201);
    expect(r.json.imported.employees).toBe(1);
    expect(r.json.errors).toHaveLength(3);

    const missingErr = r.json.errors.find((e: { row: number }) => e.row === 2);
    expect(missingErr.message).toMatch(/missing required:.*Email/);
    const invalidErr1 = r.json.errors.find((e: { row: number }) => e.row === 4);
    const invalidErr2 = r.json.errors.find((e: { row: number }) => e.row === 5);
    expect(invalidErr1.message).toMatch(/Email/);
    expect(invalidErr2.message).toMatch(/Email/);

    // PII rule: error messages name the field label, never the cell value.
    const allErrorText = r.json.errors.map((e: { message: string }) => e.message).join('\n');
    for (const leaked of ['private.leak@invalid', 'leak@invalid', 'LEAKME-not-an-email', 'Riya.Sharma@Example.COM']) {
      expect(allErrorText).not.toContain(leaked);
    }

    const emailField = r.json.fieldSummary.find((f: { key: string }) => f.key === 'email');
    expect(emailField).toMatchObject({ key: 'email', header: 'Email', colLetter: 'P', required: true, inFile: true, invalid: 2 });
    expect(r.json.results.filter((x: { outcome: string }) => x.outcome === 'CREATED')).toHaveLength(1);

    // Persisted normalized email in DB and returned on employee readback.
    const dbEmp = await owner.query(`SELECT id, email FROM employees WHERE tenant_id = $1 AND employee_code = 'EML002'`, [tenantA]);
    expect(dbEmp.rows).toHaveLength(1);
    expect(dbEmp.rows[0].email).toBe('riya.sharma@example.com');
    const read = await getEmployee(dbEmp.rows[0].id);
    expect(read.status).toBe(200);
    expect(read.json.email).toBe('riya.sharma@example.com');

    // Blank email rows were never created.
    const blocked = await owner.query(`SELECT employee_code FROM employees WHERE tenant_id = $1 AND employee_code IN ('EML001','EML003','EML004')`, [tenantA]);
    expect(blocked.rows).toHaveLength(0);
  }, 120_000);

  it('accepts blank Email when optional, and parses legacy 22-header workbooks only when Email is optional', async () => {
    // 23-column workbook, Email marked optional -> blank email allowed and saved as null.
    const blankEmailBuf = await xlsxBody([row('OPT001', null, null, 'Optional Blank Email', null)]);
    const optional = await postXlsx(
      `/v1/employee-imports/master-xlsx?requiredFields=${encodeURIComponent(JSON.stringify(['employeeCode', 'fullName', 'dateOfJoining']))}`,
      blankEmailBuf,
    );
    expect(optional.status).toBe(201);
    expect(optional.json.imported.employees).toBe(1);
    expect(optional.json.errors).toHaveLength(0);
    const optionalEmp = await owner.query(`SELECT id, email FROM employees WHERE tenant_id = $1 AND employee_code = 'OPT001'`, [tenantA]);
    expect(optionalEmp.rows[0].email).toBeNull();

    // Legacy 22-column workbook without an Email column: rejected when Email required...
    const legacyBuf = await legacyXlsxBody([
      row('LEG001', null, null, 'Legacy Required Person'),
      row('LEG002', null, null, 'Legacy Optional Person'),
    ]);
    const legacyRequired = await postXlsx('/v1/employee-imports/master-xlsx', legacyBuf);
    expect(legacyRequired.status).toBe(201);
    expect(legacyRequired.json.imported.employees).toBe(0);
    expect(legacyRequired.json.errors).toHaveLength(2);
    expect(legacyRequired.json.errors[0].message).toMatch(/missing required:.*Email/);
    const legEmailField = legacyRequired.json.fieldSummary.find((f: { key: string }) => f.key === 'email');
    expect(legEmailField).toMatchObject({ key: 'email', required: true, inFile: false });

    // ...and parses every other column when Email is optional.
    const legacyOptional = await postXlsx(
      `/v1/employee-imports/master-xlsx?requiredFields=${encodeURIComponent(JSON.stringify(['employeeCode', 'fullName', 'dateOfJoining']))}`,
      legacyBuf,
    );
    expect(legacyOptional.status).toBe(201);
    expect(legacyOptional.json.imported.employees).toBe(2);
    expect(legacyOptional.json.errors).toHaveLength(0);
    const legDb = await owner.query(`SELECT employee_code, full_name, email, address FROM employees WHERE tenant_id = $1 AND employee_code IN ('LEG001','LEG002') ORDER BY employee_code`, [tenantA]);
    expect(legDb.rows).toHaveLength(2);
    for (const r of legDb.rows) expect(r.email).toBeNull();
    expect(legDb.rows[0].full_name).toBe('Legacy Required Person');
    expect(legDb.rows[0].address?.present?.city).toBe('Bengaluru');
    expect(legDb.rows[1].address?.present?.state).toBe('KA');
  }, 120_000);
});

