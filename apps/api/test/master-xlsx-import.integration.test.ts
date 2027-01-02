/**
 * Employee Master .xlsx direct import + page required selection.
 *
 * Runs against real Postgres (RLS + FKs + encryption) with the full Nest app.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import express from 'express';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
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

// ---------------------------------------------------------------------------
// Auto-layout engine: real 16-column onboarding layout, relax/defaultDoj,
// messy 23-column rearranged sheet, and specific 0-row error messages.
// ---------------------------------------------------------------------------

const RAW16_HEADERS = [
  'Emp Code', "Employee's Name", "Father's Name", 'DOB', 'Gender', 'Address', 'City', 'State',
  'Aadhaar No', 'Pan No', 'Bank Account no', 'IFSC Code', 'bank Name', 'UAN', 'ESIC', 'Mobile',
];

function raw16DataRow(
  n: number,
  code: string,
  cfg: { aadhaarBase: number; panPrefix: string; bankPrefix: string; uanBase: number; mobileBase: number; esicBase?: number },
  overrides: { state?: string; city?: string; gender?: string } = {},
): Array<string | number | null> {
  const gender = overrides.gender ?? (n % 2 === 0 ? 'F' : 'M');
  const mobileDigits = `97${String(cfg.mobileBase + n).padStart(8, '0')}`;
  return [
    code,
    `Synthetic Raw Person ${n}`,
    `Synthetic Father ${n}`,
    `1990-01-${String((n % 27) + 1).padStart(2, '0')}`,
    gender,
    `Flat ${n}, MG Road`,
    overrides.city ?? 'Bengaluru',
    overrides.state ?? 'Karnataka',
    String(cfg.aadhaarBase + n * 101),
    `${cfg.panPrefix}${2000 + n}F`.toUpperCase(),
    n % 2 === 0 ? Number(`${cfg.bankPrefix}${10000000 + n}`) : `${cfg.bankPrefix}${10000000 + n}`,
    'HDFC0001234',
    'HDFC Bank',
    `${cfg.uanBase}${String(n).padStart(2, '0')}`,
    n % 3 === 0 ? 'No ESIC' : String(5400000000 + cfg.aadhaarBase % 1000000 + n),
    n % 2 === 0 ? Number(mobileDigits) : `+91 ${mobileDigits}`,
  ];
}

async function raw16Workbook(options: { withInstructions: boolean; rows: Array<Array<string | number | null>> }): Promise<Buffer> {
  const data: Array<Array<string | number | null>> = [[...RAW16_HEADERS]];
  if (options.withInstructions) {
    data.push(['Auto/Manual', ...Array(4).fill(null), 'Permanent/present', ...Array(10).fill(null)]);
    data.push([...Array(5).fill(null), 'Tick if both are same', ...Array(10).fill(null)]);
  }
  data.push(...options.rows);
  return (await writeXlsxFile(data, { sheet: 'Sheet1' }).toBuffer()) as Buffer;
}

const MESSY_HEADER_BY_KEY: Record<string, string> = {
  project: 'Project', employeeCode: 'Emp Code', fullName: 'Emp Name', fatherName: 'Father name',
  dateOfBirth: 'DOB', dateOfJoining: 'DOJ', dateOfExit: 'DOL', gender: 'Gender',
  presentAddress: 'Present Address', city: 'City', state: 'State', permanentAddress: 'Permanent Address',
  permanentCity: 'City ', permanentState: 'State', mobile: 'Mobile No', email: 'Email',
  aadhaar: 'Aadhar Card No', pan: 'Pan No', bankAccountNumber: 'Bank No', ifsc: 'IFSC Code',
  uan: 'UAN No', pfAccountNumber: 'PF Account No', esicNumber: 'ESIC N0',
};

// Present City/State before the permanent pair so positional first/second still applies.
const MESSY_COLUMN_ORDER = [
  'fatherName', 'employeeCode', 'email', 'dateOfBirth', 'project', '__DEPT',
  'permanentAddress', 'city', 'mobile', 'state', 'aadhaar', 'pan', 'fullName',
  'dateOfJoining', 'gender', 'bankAccountNumber', '__BANK_NAME', 'ifsc',
  'dateOfExit', 'permanentCity', 'permanentState', 'uan', 'pfAccountNumber', 'esicNumber',
  'presentAddress', '__REMARKS',
];
const MESSY_HEADERS = MESSY_COLUMN_ORDER.map((k) => {
  if (k === '__DEPT') return 'Department';
  if (k === '__BANK_NAME') return 'Bank Name';
  if (k === '__REMARKS') return 'Remarks';
  return MESSY_HEADER_BY_KEY[k]!;
});

const PRESENT_CITIES = ['Bengaluru', 'Pune'];
const PERMANENT_CITIES = ['Mysuru', 'Kolhapur'];
const MESSY_EXPECTED: Array<{ code: string; dob: string; doj: string; presentCity: string; permanentCity: string }> = [];

function messyDateTriple(i: number): { dob: string; doj: string } {
  const dobYear = 1986;
  const dobMonth = 8;
  const dobDay = 5 + (i - 1);
  const dojYear = 2023;
  const dojMonth = 8;
  const dojDay = 4 + (i - 1);
  const dobIso = `${dobYear}-${String(dobMonth).padStart(2, '0')}-${String(dobDay).padStart(2, '0')}`;
  const dojIso = `${dojYear}-${String(dojMonth).padStart(2, '0')}-${String(dojDay).padStart(2, '0')}`;
  return { dob: dobIso, doj: dojIso };
}

function messyRow(i: number): Array<string | number | null> {
  const code = `MSG${String(i).padStart(4, '0')}`;
  const { dob, doj } = messyDateTriple(i);
  const presentCity = PRESENT_CITIES[(i - 1) % PRESENT_CITIES.length]!;
  const permanentCity = PERMANENT_CITIES[(i - 1) % PERMANENT_CITIES.length]!;
  MESSY_EXPECTED.push({ code, dob, doj, presentCity, permanentCity });
  // Serialize dates in mixed formats the parser accepts (DAY_FIRST).
  const [dy, dm, dd] = dob.split('-');
  const [jy, jm, jd] = doj.split('-');
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']!;
  const dobCell = i % 3 === 0 ? `${dd}/${dm}/${dy}` : i % 3 === 1 ? `${dd}-${MONTHS[Number(dm) - 1]}-${dy}` : dob;
  const dojCell = i % 4 === 0 ? `${jd}/${jm}/${jy}` : i % 4 === 1 ? `${jd}-${MONTHS[Number(jm) - 1]}-${jy}` : doj;
  const byKey: Record<string, string | number | null> = {
    project: 'Bengaluru Plant',
    employeeCode: code,
    fullName: `Messy Person ${i}`,
    fatherName: `Messy Father ${i}`,
    dateOfBirth: dobCell,
    dateOfJoining: dojCell,
    dateOfExit: null,
    gender: i % 2 === 0 ? 'FEMALE' : 'MALE',
    presentAddress: `Flat ${20 + i}, Present Residency Road`,
    city: presentCity,
    state: 'Karnataka',
    permanentAddress: `House ${40 + i}, Permanent Nagar`,
    permanentCity,
    permanentState: 'Karnataka',
    mobile: `98${String(30000000 + i)}`,
    email: `${code.toLowerCase()}@example.com`,
    aadhaar: String(330000000000 + i * 101),
    pan: `QZKMZ${2000 + i}F`.toUpperCase(),
    bankAccountNumber: `6703${String(10000000 + i)}`,
    ifsc: 'ICIC0000001',
    uan: `99530000${String(i).padStart(4, '0')}`,
    pfAccountNumber: `PFMSG${1000 + i}`,
    esicNumber: i % 4 === 0 ? 'No ESIC' : `55${String(10100000 + i)}`,
    __DEPT: 'Production',
    __BANK_NAME: 'ICICI Bank',
    __REMARKS: 'Synthetic demo row',
  };
  return MESSY_COLUMN_ORDER.map((k) => byKey[k] ?? null);
}

async function messyWorkbook(): Promise<Buffer> {
  MESSY_EXPECTED.length = 0;
  const colCount = MESSY_HEADERS.length;
  const blank = () => Array<string | number | null>(colCount).fill(null);
  const data: Array<Array<string | number | null>> = [];
  data.push(['Acme Synthetic Industries Pvt Ltd', ...Array(colCount - 1).fill(null)]);           // row 1
  data.push(['Employee Master Data Upload — December 2026', ...Array(colCount - 1).fill(null)]); // row 2
  data.push(blank());                                                                            // row 3
  data.push(['Fill all mandatory columns before uploading', ...Array(colCount - 1).fill(null)]);  // row 4
  data.push([...MESSY_HEADERS]);                                                                 // row 5 header
  for (let i = 1; i <= 12; i++) data.push(messyRow(i));                                          // rows 6-17
  data.push([...MESSY_HEADERS]);                                                                 // row 18 repeated header
  data.push(blank());                                                                            // row 19 blank
  const total = blank();
  total[MESSY_COLUMN_ORDER.indexOf('employeeCode')] = 'Total';
  total[MESSY_COLUMN_ORDER.indexOf('fullName')] = 'Total';
  total[MESSY_COLUMN_ORDER.indexOf('__REMARKS')] = 12;
  data.push(total);                                                                              // row 20 Total
  return (await writeXlsxFile(data, { sheet: 'Staff Data' }).toBuffer()) as Buffer;
}

describe('Master .xlsx auto-layout: real 16-column onboarding format', () => {
  it('imports 5 rows from the exact 16 headers with instruction rows skipped, relax + defaultDoj applied (HTTP query params)', async () => {
    const cfg = { aadhaarBase: 310000000000, panPrefix: 'QZKRW', bankPrefix: '6701', uanBase: 5100000000, mobileBase: 11000000 };
    const codes = ['RWA0001', 'RWA0002', 'RWA0003', 'RWA0004', 'RWA0005'];
    const rows = codes.map((code, idx) => raw16DataRow(idx + 1, code, cfg, { state: idx % 2 === 0 ? 'Karnataka' : 'Maharashtra' }));
    const buf = await raw16Workbook({ withInstructions: true, rows });

    const r = await postXlsx('/v1/employee-imports/master-xlsx?relaxMissingColumns=1&defaultDoj=2026-04-15', buf);
    expect(r.status).toBe(201);
    expect(r.json.imported).toEqual({ employees: 5, bankAccounts: 5, active: 5, draft: 0 });
    expect(r.json.skipped).toBe(0);
    expect(r.json.skippedExisting).toBe(0);
    expect(r.json.errors).toEqual([]);
    expect(r.json.results).toHaveLength(5);
    for (const res of r.json.results) {
      expect(res).toMatchObject({ sheetName: 'Sheet1', outcome: 'CREATED', employeeStatus: 'ACTIVE' });
      expect(res.employeeId).toMatch(/^[0-9a-f-]{36}$/i);
    }
    expect(r.json.results.map((x: { row: number }) => x.row)).toEqual([4, 5, 6, 7, 8]);

    // Layout report contract
    expect(r.json.layout).toEqual({
      sheetsUsed: ['Sheet1'],
      skippedSheets: [],
      headerRows: [{ sheet: 'Sheet1', rowNumber: 1 }],
      matchedColumnsCount: 15,
      unmappedColumns: ['bank Name'],
      skippedInstructionOrBlankRows: 2,
      skippedFooterRows: 0,
      relaxMissingColumns: true,
      autoRelaxedColumns: ['DOJ', 'Email'],
      defaultDojApplied: 5,
    });
    expect(r.json.unmappedColumns).toEqual(['bank Name']);
    expect(r.json.skippedSheets).toEqual([]);

    // fieldSummary reflects EFFECTIVE required + autoRelaxed flags
    const byKey: Record<string, any> = Object.fromEntries(r.json.fieldSummary.map((f: any) => [f.key, f]));
    expect(byKey.dateOfJoining).toMatchObject({ required: false, autoRelaxed: true, inFile: false, provided: 0 });
    expect(byKey.email).toMatchObject({ required: false, autoRelaxed: true, inFile: false, provided: 0 });
    expect(byKey.employeeCode).toMatchObject({ required: true, autoRelaxed: false, inFile: true });
    expect(byKey.fullName).toMatchObject({ required: true, autoRelaxed: false, inFile: true });
    expect(byKey.pan).toMatchObject({ required: false, autoRelaxed: false, inFile: true });

    // Two concise, PII-safe relaxation warnings (one per relaxed label)
    const warnText = r.json.warnings.join('\n');
    expect(r.json.warnings).toHaveLength(2);
    expect(warnText).toContain('Column "DOJ"');
    expect(warnText).toContain('Column "Email"');
    expect(warnText).toContain('auto-relaxed');

    // DB: exactly 5 employees, none "Auto/Manual", all ACTIVE with default DOJ, 5 bank accounts
    const emps = await owner.query(
      `SELECT employee_code, full_name, status, to_char(date_of_joining, 'YYYY-MM-DD') AS doj, email, address
         FROM employees WHERE tenant_id = $1 AND employee_code = ANY($2::text[]) ORDER BY employee_code`,
      [tenantA, codes],
    );
    expect(emps.rows).toHaveLength(5);
    const autoManual = await owner.query(`SELECT count(*)::int AS c FROM employees WHERE tenant_id = $1 AND employee_code = 'Auto/Manual'`, [tenantA]);
    expect(autoManual.rows[0].c).toBe(0);
    for (const row of emps.rows) {
      expect(row.status).toBe('ACTIVE');
      expect(row.doj).toBe('2026-04-15');
      expect(row.email).toBeNull();
      expect(row.full_name).toMatch(/^Synthetic Raw Person/);
    }
    const banks = await owner.query(
      `SELECT count(*)::int AS c FROM employee_bank_accounts ba
         JOIN employees e ON e.id = ba.employee_id
        WHERE e.tenant_id = $1 AND e.employee_code = ANY($2::text[])`,
      [tenantA, codes],
    );
    expect(banks.rows[0].c).toBe(5);

    // Readback via EmployeesService HTTP: default DOJ applied, PAN decrypted, address saved
    const createdId = r.json.results[0].employeeId as string;
    const read = await getEmployee(createdId);
    expect(read.status).toBe(200);
    expect(read.json.status).toBe('ACTIVE');
    expect(read.json.email).toBeUndefined();
    expect(read.json.address?.present?.city).toBe('Bengaluru');
    expect(read.json.address?.present?.state).toBe('Karnataka');
    expect(read.json.pan).toBe(`${cfg.panPrefix}2001F`.toUpperCase());
    expect(read.json.bankAccounts).toHaveLength(1);
  }, 120_000);

  it('strict default (relaxMissingColumns=0) still rejects rows missing required DOJ/Email', async () => {
    const cfg = { aadhaarBase: 320000000000, panPrefix: 'QZKST', bankPrefix: '6702', uanBase: 5200000000, mobileBase: 12000000 };
    const codes = ['STR0001', 'STR0002', 'STR0003'];
    const rows = codes.map((code, idx) => raw16DataRow(idx + 1, code, cfg));
    const buf = await raw16Workbook({ withInstructions: false, rows });

    const r = await postXlsx('/v1/employee-imports/master-xlsx?relaxMissingColumns=0', buf);
    expect(r.status).toBe(201);
    expect(r.json.imported.employees).toBe(0);
    expect(r.json.errors).toHaveLength(3);
    for (const err of r.json.errors) expect(err.message).toMatch(/missing required: DOJ, Email/);
    expect(r.json.layout.relaxMissingColumns).toBe(false);
    expect(r.json.layout.autoRelaxedColumns).toEqual([]);
    expect(r.json.layout.defaultDojApplied).toBe(0);
    const byKey: Record<string, any> = Object.fromEntries(r.json.fieldSummary.map((f: any) => [f.key, f]));
    expect(byKey.dateOfJoining).toMatchObject({ required: true, autoRelaxed: false, inFile: false });
    expect(byKey.email).toMatchObject({ required: true, autoRelaxed: false, inFile: false });
    expect(r.json.warnings).toEqual([]);
    const none = await owner.query(`SELECT count(*)::int AS c FROM employees WHERE tenant_id = $1 AND employee_code = ANY($2::text[])`, [tenantA, codes]);
    expect(none.rows[0].c).toBe(0);

    // Omitted relaxMissingColumns also defaults to strict (false).
    const rStrictDefault = await postXlsx('/v1/employee-imports/master-xlsx', buf);
    expect(rStrictDefault.status).toBe(201);
    expect(rStrictDefault.json.imported.employees).toBe(0);
    expect(rStrictDefault.json.layout.relaxMissingColumns).toBe(false);
    expect(rStrictDefault.json.errors).toHaveLength(3);

    // Invalid defaultDoj is refused with a clear 400.
    const badDefault = await postXlsx('/v1/employee-imports/master-xlsx?defaultDoj=not-a-date', buf);
    expect(badDefault.status).toBe(400);
    expect(badDefault.json.message).toBe('defaultDoj must be a valid YYYY-MM-DD date');
  }, 120_000);

  it('returns a specific 400 for the exact 0-data-row real layout (headers + 2 instruction rows only)', async () => {
    const buf = await raw16Workbook({ withInstructions: true, rows: [] });
    const r = await postXlsx('/v1/employee-imports/master-xlsx', buf);
    expect(r.status).toBe(400);
    const message = String(r.json.message);
    expect(message).toBe(
      'Found 15 matching employee columns on sheet "Sheet1" at header row 1, but no employee data rows were filled in (skipped 2 instruction rows). Please fill employee details below the header row and upload again — you can upload this format directly once rows are added.',
    );
    expect(message).toContain('Sheet1');
    expect(message).toContain('header row 1');
    expect(message).toContain('no employee data rows were filled in');
    expect(message).toContain('skipped 2 instruction rows');
    expect(message).not.toContain('Make sure the file has the Employee Master headers');

    // Relax mode over the same 0-row file gives the same specific message.
    const r2 = await postXlsx('/v1/employee-imports/master-xlsx?relaxMissingColumns=1&defaultDoj=2026-04-15', buf);
    expect(r2.status).toBe(400);
    expect(String(r2.json.message)).toBe(message);

    // Missing headers: helpful message, and cell contents are never echoed back.
    const junk = (await writeXlsxFile([['SecretValueOne', 'SecretValueTwo', 'SecretValueThree']], { sheet: 'Random Data' }).toBuffer()) as Buffer;
    const r3 = await postXlsx('/v1/employee-imports/master-xlsx', junk);
    expect(r3.status).toBe(400);
    const missingMsg = String(r3.json.message);
    expect(missingMsg).toContain('Could not find Employee Code and Employee Name header columns in any sheet (sheets found: Random Data)');
    expect(missingMsg).toContain('Supported labels include "Emp Code"');
    for (const secret of ['SecretValueOne', 'SecretValueTwo', 'SecretValueThree']) expect(missingMsg).not.toContain(secret);
  }, 120_000);

  it('detects row 5 of a rearranged messy 23-column sheet, imports 12 rows, skips repeated header/blank/Total and never swaps fields', async () => {
    const buf = await messyWorkbook();
    const expected = [...MESSY_EXPECTED];
    const r = await postXlsx('/v1/employee-imports/master-xlsx', buf);
    expect(r.status).toBe(201);
    expect(r.json.imported.employees).toBe(12);
    expect(r.json.imported.bankAccounts).toBe(12);
    expect(r.json.imported.active).toBe(12);
    expect(r.json.errors).toEqual([]);
    expect(r.json.skipped).toBe(0);
    expect(r.json.results).toHaveLength(12);
    expect(r.json.results.map((x: { row: number }) => x.row)).toEqual([6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17]);
    expect(r.json.layout).toEqual({
      sheetsUsed: ['Staff Data'],
      skippedSheets: [],
      headerRows: [{ sheet: 'Staff Data', rowNumber: 5 }],
      matchedColumnsCount: 23,
      unmappedColumns: ['Department', 'Bank Name', 'Remarks'],
      skippedInstructionOrBlankRows: 0,
      skippedFooterRows: 1,
      relaxMissingColumns: false,
      autoRelaxedColumns: [],
      defaultDojApplied: 0,
    });
    expect(r.json.unmappedColumns).toEqual(['Department', 'Bank Name', 'Remarks']);
    const byKey: Record<string, any> = Object.fromEntries(r.json.fieldSummary.map((f: any) => [f.key, f]));
    expect(byKey.dateOfJoining).toMatchObject({ required: true, autoRelaxed: false, inFile: true, provided: 12 });
    expect(byKey.email).toMatchObject({ required: true, autoRelaxed: false, inFile: true, provided: 12 });

    // Exactly 12 created, nothing from the repeated header row or the Total footer.
    const db = await owner.query(
      `SELECT employee_code, status, full_name FROM employees WHERE tenant_id = $1 AND employee_code LIKE 'MSG%' ORDER BY employee_code`,
      [tenantA],
    );
    expect(db.rows).toHaveLength(12);
    expect(db.rows.map((x: { employee_code: string }) => x.employee_code)).toEqual(expected.map((e) => e.code));
    for (const row of db.rows) expect(row.status).toBe('ACTIVE');

    // Spot-check specific employees via GET /v1/employees/:id: dates not swapped, email exact, address pair not swapped.
    for (const idx of [0, 1, 5, 11]) {
      const res = r.json.results[idx];
      const exp = expected[idx]!;
      const read = await getEmployee(res.employeeId);
      expect(read.status, `GET ${exp.code}`).toBe(200);
      expect(read.json.employeeCode).toBe(exp.code);
      expect(read.json.dateOfBirth).toBe(exp.dob);
      expect(read.json.dateOfJoining).toBe(exp.doj);
      expect(read.json.dateOfExit).toBeUndefined();
      expect(read.json.email).toBe(`${exp.code.toLowerCase()}@example.com`);
      expect(read.json.status).toBe('ACTIVE');
      expect(read.json.address?.present?.city).toBe(exp.presentCity);
      expect(read.json.address?.permanent?.city).toBe(exp.permanentCity);
      expect(read.json.address?.present?.line1).toContain('Present Residency');
      expect(read.json.address?.permanent?.line1).toContain('Permanent Nagar');
      expect(read.json.bankAccounts).toHaveLength(1);
      expect(read.json.bankAccounts[0].ifsc).toBe('ICIC0000001');
      expect(read.json.uan).toMatch(/^\d{12}$/);
      expect(read.json.pan).toBe(`QZKMZ${2000 + idx + 1}F`.toUpperCase());
    }
    // The very first row explicitly: DOB 1986-08-05, DOJ 2023-08-04 (not swapped).
    const first = await getEmployee(r.json.results[0].employeeId);
    expect(first.json.dateOfBirth).toBe('1986-08-05');
    expect(first.json.dateOfJoining).toBe('2023-08-04');
  }, 120_000);
});


// ---------------------------------------------------------------------------
// Rigorous OSS-matrix regression cases (OSS only, self-contained workbooks).
// ---------------------------------------------------------------------------

async function multiSheetXlsx(
  sheets: Array<{ sheet: string; rows: Array<Array<unknown>> }>,
  states: Record<string, 'hidden' | 'veryHidden'> = {},
): Promise<Buffer> {
  const buf = Buffer.from(
    (await writeXlsxFile(sheets.map((s) => ({ sheet: s.sheet, data: s.rows as never }))).toBuffer()) as Buffer,
  );
  if (Object.keys(states).length === 0) return buf;
  const entries = unzipSync(new Uint8Array(buf));
  let xml = strFromU8(entries['xl/workbook.xml']!);
  for (const [name, state] of Object.entries(states)) {
    const escaped = name.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    xml = xml.replace(new RegExp(`<sheet\\b[^>]*name="${escaped}"[^>]*>`), (m) =>
      m.endsWith('/>') ? `${m.slice(0, -2)} state="${state}"/>` : m.replace('>', ` state="${state}">`),
    );
  }
  entries['xl/workbook.xml'] = strToU8(xml);
  return Buffer.from(zipSync(entries));
}

describe('Employee Master .xlsx import: rigorous OSS-matrix regressions', () => {
  const fullRowCells = (code: string, email: string | null, extra: Record<string, string | null> = {}) =>
    MASTER_TEMPLATE_COLUMNS.map((c) => {
      const base: Record<string, string | null> = {
        employeeCode: code,
        fullName: `Rigorous Person ${code}`,
        dateOfBirth: '1990-05-15',
        dateOfJoining: '2024-02-01',
        gender: 'FEMALE',
        mobile: '9876543210',
        email,
        ...extra,
      };
      return base[c.key] ?? null;
    });

  it('never imports hidden/veryHidden tabs or Instructions/Sample help tabs, listing them in skippedSheets', async () => {
    const masterHeader = MASTER_TEMPLATE_COLUMNS.map((c) => c.header);
    const buf = await multiSheetXlsx(
      [
        { sheet: 'Instructions', rows: [['How to use'], masterHeader, ['Fill every column', ...Array(22).fill(null)]] },
        { sheet: 'Sample', rows: [masterHeader, fullRowCells('SAMP9001', 'samp9001@example.com')] },
        { sheet: 'Old Staff', rows: [masterHeader, fullRowCells('OLDH001', 'oldh001@example.com')] },
        { sheet: 'Staging', rows: [masterHeader, fullRowCells('STGV001', 'stgv001@example.com')] },
        { sheet: 'Staff', rows: [masterHeader, fullRowCells('REALH001', 'realh001@example.com'), fullRowCells('REALH002', 'realh002@example.com')] },
      ],
      { 'Old Staff': 'hidden', Staging: 'veryHidden' },
    );
    const r = await postXlsx('/v1/employee-imports/master-xlsx', buf);
    expect(r.status).toBe(201);
    expect(r.json.imported.employees).toBe(2);
    expect(r.json.errors).toEqual([]);
    expect(r.json.layout.sheetsUsed).toEqual(['Staff']);
    expect(r.json.skippedSheets).toHaveLength(4);
    for (const name of ['Old Staff', 'Staging', 'Instructions', 'Sample']) expect(r.json.skippedSheets).toContain(name);
    expect(r.json.layout.skippedSheets).toEqual(r.json.skippedSheets);
    const rows = await owner.query(
      `SELECT employee_code FROM employees WHERE tenant_id=$1 AND employee_code IN ('SAMP9001','OLDH001','STGV001','REALH001','REALH002') ORDER BY employee_code`,
      [tenantA],
    );
    expect(rows.rows.map((x: { employee_code: string }) => x.employee_code)).toEqual(['REALH001', 'REALH002']);
  }, 120_000);

  it('auto-relaxes missing columns PER SHEET: Email required on sheets that have it, relaxed on 16-col branch sheet', async () => {
    const cfg = { aadhaarBase: 330000000000, panPrefix: 'QZKPS', bankPrefix: '6709', uanBase: 5300000000, mobileBase: 19000000 };
    const raw16 = [RAW16_HEADERS, raw16DataRow(1, 'PSA001', cfg), raw16DataRow(2, 'PSA002', cfg)];
    const fullHeader = MASTER_TEMPLATE_COLUMNS.map((c) => c.header);
    const buf = await multiSheetXlsx([
      { sheet: 'Branch 16', rows: raw16 },
      {
        sheet: 'Branch 23',
        rows: [
          fullHeader,
          fullRowCells('PSB001', 'psb001@example.com'),
          fullRowCells('PSB002', null),
        ],
      },
    ]);
    const r = await postXlsx('/v1/employee-imports/master-xlsx?relaxMissingColumns=1&defaultDoj=2026-04-15', buf);
    expect(r.status).toBe(201);
    expect(r.json.imported.employees).toBe(3);
    expect(r.json.errors).toHaveLength(1);
    expect(r.json.errors[0].message).toMatch(/Branch 23 row 3: missing required: Email/);
    expect(r.json.skipped).toBe(1);
    expect(r.json.layout.sheetsUsed).toEqual(['Branch 16', 'Branch 23']);
    expect(r.json.layout.autoRelaxedColumns).toEqual(['DOJ', 'Email']);
    const emailField = r.json.fieldSummary.find((f: { key: string }) => f.key === 'email');
    expect(emailField).toMatchObject({ required: true, autoRelaxed: true, inFile: true });
    expect(r.json.warnings.join('\n')).toContain('Branch 16');
    expect(r.json.warnings.join('\n')).toContain('Branch 23');

    const dojRows = await owner.query(
      `SELECT employee_code, to_char(date_of_joining, 'YYYY-MM-DD') AS doj, email FROM employees
        WHERE tenant_id=$1 AND employee_code IN ('PSA001','PSA002','PSB001') ORDER BY employee_code`,
      [tenantA],
    );
    expect(dojRows.rows).toHaveLength(3);
    for (const dr of dojRows.rows) {
      if (dr.employee_code.startsWith('PSA')) {
        expect(dr.doj).toBe('2026-04-15');
        expect(dr.email).toBeNull();
      } else {
        expect(dr.doj).toBe('2024-02-01');
      }
    }
  }, 120_000);

  it('refuses malformed requiredFields and non-.xlsx bodies with 400 and friendly, single-wrapped, PII-safe messages', async () => {
    const valid = await xlsxBody([row('BADREQ1', null, null, 'Bad Required')]);
    const badReq = await postXlsx(`/v1/employee-imports/master-xlsx?requiredFields=${encodeURIComponent('not-json')}`, valid);
    expect(badReq.status).toBe(400);
    const badText = String(badReq.json.message ?? badReq.json.error ?? '');
    expect(badText).toContain('requiredFields');
    const zeroCreated = await owner.query(`SELECT count(*)::int AS c FROM employees WHERE tenant_id=$1 AND employee_code='BADREQ1'`, [tenantA]);
    expect(zeroCreated.rows[0].c).toBe(0);

    const odsZip = Buffer.from(zipSync({ mimetype: strToU8('application/vnd.oasis.opendocument.spreadsheet') }));
    const notZip = Buffer.from('Emp Code,Email\nLEAKCODE1,leak@private.example', 'utf8');
    const ole = Buffer.concat([Buffer.from('D0CF11E0A1B11AE1', 'hex'), Buffer.alloc(512)]);
    const cases: Array<[Buffer, RegExp]> = [
      [odsZip, /OpenDocument spreadsheet/],
      [notZip, /not an Excel \.xlsx workbook/],
      [ole, /legacy \.xls/],
    ];
    for (const [bytes, pattern] of cases) {
      const r = await postXlsx('/v1/employee-imports/master-xlsx', bytes);
      expect(r.status).toBe(400);
      const msg = String(r.json.message ?? r.json.error ?? '');
      expect(msg).toMatch(pattern);
      expect(msg).not.toMatch(/could not be read:\s*the workbook could not be read/i);
      expect(msg).not.toMatch(/xl\/_rels|workbook\.xml\.rels/);
      expect(msg).not.toContain('LEAKCODE1');
      expect(msg).not.toContain('leak@private.example');
    }
  }, 120_000);

  it('reports DOL-before-DOJ cleanly on import and on manual employee create and PATCH', async () => {
    const code = 'DOLBAD01';
    const buf = await xlsxBody([
      { ...row(code, null, null, 'Exit Before Join'), dateOfJoining: '2024-06-01', dateOfExit: '2023-01-01' },
    ]);
    const r = await postXlsx('/v1/employee-imports/master-xlsx?requiredFields=' + encodeURIComponent(JSON.stringify(['employeeCode', 'fullName'])), buf);
    expect(r.status).toBe(201);
    expect(r.json.imported.employees).toBe(0);
    expect(r.json.errors).toHaveLength(1);
    expect(r.json.errors[0].message).toMatch(/DOL \(date of leaving\) must be on or after DOJ/);
    expect(r.json.errors[0].message).not.toMatch(/constraint|2023-01-01/);

    const loc = (await owner.query(`SELECT id FROM work_locations WHERE tenant_id=$1 ORDER BY created_at LIMIT 1`, [tenantA])).rows[0].id;
    const headers = { 'content-type': 'application/json', 'x-tenant-id': tenantA, 'x-user-id': userA, 'x-roles': 'hr.write' };
    const createRes = await fetch(`${baseUrl}/v1/employees`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ employeeCode: 'MANUALDOL1', fullName: 'Manual Exit Bad', status: 'ACTIVE', locationId: loc, dateOfJoining: '2024-06-01', dateOfExit: '2023-01-01' }),
    });
    expect(createRes.status).toBe(400);
    expect(JSON.stringify(await createRes.json())).toContain('dateOfExit');

    const goodRes = await fetch(`${baseUrl}/v1/employees`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ employeeCode: 'MANUALDOL2', fullName: 'Manual Patch Bad', status: 'ACTIVE', locationId: loc, dateOfJoining: '2024-06-01' }),
    });
    expect(goodRes.status).toBe(201);
    const good = (await goodRes.json()) as { id: string };
    const patchRes = await fetch(`${baseUrl}/v1/employees/${good.id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ dateOfExit: '2023-01-01' }),
    });
    expect(patchRes.status).toBe(400);
    const patchText = JSON.stringify(await patchRes.json());
    expect(patchText).toContain('dateOfExit');
    expect(patchText).not.toContain('constraint');
  }, 120_000);
});
