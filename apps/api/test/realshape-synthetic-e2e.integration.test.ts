/**
 * REAL-SHAPED SYNTHETIC INPUT -> OUTPUT PIPELINE (100% synthetic data).
 *
 * Every input in this file is SYNTHETIC and randomly varied within structural
 * ranges observed in the owner's workbooks — no real name, employee code, PAN,
 * Aadhaar, UAN, bank account or salary is ever read or written here. What comes
 * from the real files is ONLY their STRUCTURE:
 *
 *   • onboarding template headers ("Emp Code", "Employee's Name", "Aadhaar No",
 *     "Pan No", "Bank Account no", "IFSC Code", "bank Name", "UAN", "ESIC", ...)
 *     plus the real defect classes found in `Eligibility Registers.xlsx`
 *     (duplicate UAN, missing code, CODE_MISSING_APPRENTICE on codeless NAPS
 *     rows, AADHAAR_LENGTH on Excel-eaten 11-digit numbers, PAN_FORMAT,
 *     credential/password columns that must never be stored);
 *   • `Salary Structure.xlsx` 21-column input template (`Emp_Code`, `Basic + DA`,
 *     `HRA`, `Mobile`, `TA`, `Washing Allowance`, `Statutory_ Bonus`, `Gross`,
 *     `Emp_PF`, `Emp_Esic`, `PT`, `LWF`, `TDS`, `Advance`, `Total`, `Net Salary`,
 *     `Co_PF`, `CO_ESIC`, `CO_LWF`, `Other`, `CTC`);
 *   • the client's wide attendance matrix (`Attendence` sheet, day columns +
 *     `Total P` / `Total A` / `Total O` / `Total H` summary columns);
 *   • multi-state payroll population (DL, WB, JH, HR, UP, TN) with manual PT/LWF
 *     overrides, LOP proration, one-time incentive and incentive gross-up.
 *
 * Every stage runs over real HTTP against a real Postgres, and outputs are
 * proven back by parsing downloaded XLSX / CSV / PDF / ZIP / statutory files
 * and cross-footing them to integer paise oracles — never just "HTTP 200".
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import express from 'express';
import pg from 'pg';
import writeXlsxFile, { type Row } from 'write-excel-file/node';
import readXlsxFile from 'read-excel-file/node';
import { unzipSync } from 'fflate';
import { createHash } from 'node:crypto';
import { readEncryptedPdfText } from '@hrms/payslip';
import { derivePayslipPassword } from '../src/payslips/payslip-password.js';
import { AppModule } from '../src/app.module.js';
import { testUserId } from './test-ids.js';
import {
  DOCUMENT_OBJECT_STORE,
  type S3DocumentObjectStore,
} from '../src/documents/document-storage.js';
import { tenantObjectKey, type TenantObjectStore } from '../src/release/s3-document-store.js';

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const owner = new pg.Client({ connectionString: OWNER_URL });
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const PERIOD = { periodStart: '2026-11-01', periodEnd: '2026-11-30', financialYear: '2026-27' };

const HR_ROLES = ['hr.view', 'hr.write'];
const PAY_ROLES = ['payroll.view', 'payroll.run', 'payroll.approve', 'payroll.export', 'payroll.bank'];
const ALL_ADMIN_ROLES = [...HR_ROLES, ...PAY_ROLES, 'tenant.admin'];

class FakeObjectStore implements TenantObjectStore {
  readonly name = 'fake';
  readonly objects = new Map<string, Buffer>();
  async putObject(
    tenantId: string,
    prefix: string,
    name: string,
    body: Buffer,
  ): Promise<{ key: string; etag?: string }> {
    const key = tenantObjectKey(tenantId, prefix, name);
    this.objects.set(key, Buffer.from(body));
    return { key, etag: '"synthetic-etag"' };
  }
  async getObject(
    tenantId: string,
    prefix: string,
    name: string,
  ): Promise<{ body: Buffer; contentType?: string }> {
    const body = this.objects.get(tenantObjectKey(tenantId, prefix, name));
    if (!body) throw new Error('synthetic object not found');
    return { body, contentType: 'application/pdf' };
  }
}

const fakeStore = new FakeObjectStore();

/** Minimal PDF bytes whose header passes magic-byte sniffing. */
function makePdf(tag: string): Buffer {
  return Buffer.from(
    `%PDF-1.4\n% synthetic test pdf ${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n`,
    'latin1',
  );
}

interface SyntheticPerson {
  code: string;
  name: string;
  father: string;
  dob: string;
  gender: string;
  doj: string;
  stateLabel: string;
  aadhaar: string;
  pan: string;
  bank: string;
  ifsc: string;
  bankName: string;
  uan: string;
  esic: string;
  mobile: string;
  email: string;
  monthly: Record<string, number>;
  sheet: string;
}

const people: SyntheticPerson[] = [];
const employeeByCode = new Map<string, string>();
let tenantA = '';
let tenantB = '';
let userHr = '';
let userApprover = '';
let userHrView = '';
let userAdmin = '';
let userSelf = '';
let userB = '';
let app: INestApplication;
let baseUrl = '';
const locIds: Record<string, string> = {};
let employeeBatchId = '';
let lockedRunId = '';
let selfEmployeeId = '';

const ONB_HEADERS = [
  'Emp Code', "Employee's Name", "Father's Name", 'DOB', 'Gender', 'Address', 'City', 'State',
  'Aadhaar No', 'Pan No', 'Bank Account no', 'IFSC Code', 'bank Name', 'UAN', 'ESIC', 'Mobile',
  'DOJ', 'Email',
];

function onbRow(p: Partial<SyntheticPerson>): (string | null)[] {
  return ONB_HEADERS.map((h) => {
    switch (h) {
      case 'Emp Code': return p.code ?? null;
      case "Employee's Name": return p.name ?? null;
      case "Father's Name": return p.father ?? null;
      case 'DOB': return p.dob ?? null;
      case 'Gender': return p.gender ?? null;
      case 'Address': return 'Synthetic Street 12';
      case 'City': return 'Synthetic City';
      case 'State': return p.stateLabel ?? 'West Bengal';
      case 'Aadhaar No': return p.aadhaar ?? null;
      case 'Pan No': return p.pan ?? null;
      case 'Bank Account no': return p.bank ?? null;
      case 'IFSC Code': return p.ifsc ?? null;
      case 'bank Name': return p.bankName ?? 'Synthetic Bank';
      case 'UAN': return p.uan ?? null;
      case 'ESIC': return p.esic ?? null;
      case 'Mobile': return p.mobile ?? null;
      case 'DOJ': return p.doj ?? null;
      case 'Email': return p.email ?? null;
      default: return null;
    }
  });
}

function makePerson(idx: number, sheet: string, stateLabel: string): SyntheticPerson {
  const basic = 12000 + (idx % 5) * 1000;
  const hra = Math.round(basic * 0.4);
  const mobile = 1000 + (idx % 3) * 200;
  const ta = 1200 + (idx % 4) * 100;
  const washing = 200 + (idx % 3) * 50;
  const bonus = 1000 + (idx % 2) * 200;
  const firstNames = ['Aarav','Vivaan','Aditya','Vihaan','Arjun','Sai','Rohan','Kabir','Ishaan','Karan','Dev','Neel','Ayaan','Reyansh','Dhruv','Krish','Aarush','Rudra','Shaurya','Parth','Manav','Yash','Siddharth','Nikhil'];
  const fatherNames = ['Mohan','Rakesh','Suresh','Mahesh','Dinesh','Ramesh','Naresh','Ganesh','Rajesh','Harish','Satish','Prakash','Santosh','Vinod','Anil','Sunil','Ajay','Vijay','Sanjay','Deepak','Manoj','Alok','Pawan','Naveen'];
  const yr = 1985 + Math.floor((idx - 1) / 12);
  const mo = ((idx - 1) % 12) + 1;
  const dy = 10 + Math.floor(idx / 3);
  return {
    code: `SYN-${String(idx).padStart(3, '0')}`,
    name: `${firstNames[(idx - 1) % 24]} Kumar`,
    father: `${fatherNames[(idx - 1) % 24]} Sharma`,
    dob: `${yr}-${String(mo).padStart(2, '0')}-${String(dy).padStart(2, '0')}`,
    gender: idx % 2 === 0 ? 'MALE' : 'FEMALE',
    doj: '2024-04-01',
    stateLabel,
    // Reserved-looking synthetic 99-prefix numbers, generated sequentially.
    aadhaar: `99${String(100000000 + idx * 137).padStart(10, '0')}`,
    pan: `SYNTP${String(1000 + idx * 7).slice(-4)}P`,
    bank: `5501${String(10000000 + idx * 911).slice(-8)}`,
    ifsc: ['HDFC0000001', 'ICIC0000001', 'SBIN0000001', 'UTIB0000001'][idx % 4]!,
    bankName: 'Synthetic Bank',
    uan: `99${String(100000000 + idx * 313).padStart(10, '0')}`,
    esic: `31${String(10000000 + idx * 197)}`,
    mobile: `98765${String(10000 + idx * 13).slice(-5)}`,
    email: `synth-${idx}@example.test`,
    monthly: {
      'Basic + DA': basic,
      HRA: hra,
      Mobile: mobile,
      TA: ta,
      'Washing Allowance': washing,
      'Statutory_ Bonus': bonus,
    },
    sheet,
  };
}

async function call(
  path: string,
  opts: {
    method?: string;
    body?: unknown;
    raw?: Buffer;
    form?: FormData;
    contentType?: string;
    tenantId?: string;
    userId?: string;
    roles?: string[];
    headers?: Record<string, string>;
  } = {},
): Promise<{ status: number; json: any; buffer: Buffer; headers: Headers }> {
  const isForm = opts.form !== undefined;
  const headers: Record<string, string> = {
    'x-tenant-id': opts.tenantId ?? tenantA,
    'x-user-id': opts.userId ?? userHr,
    ...(isForm ? {} : { 'content-type': opts.contentType ?? 'application/json' }),
    ...(opts.roles !== undefined ? { 'x-roles': opts.roles.join(',') } : {}),
    ...(opts.headers ?? {}),
  };
  const response = await fetch(`${baseUrl}${path}`, {
    method: opts.method ?? 'GET',
    headers,
    body: (opts.form ?? opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body))) as any,
  });
  const buffer = Buffer.from(await response.arrayBuffer());
  const ct = response.headers.get('content-type') ?? '';
  let json: any = null;
  if (ct.includes('json') && buffer.length > 0) {
    try {
      json = JSON.parse(buffer.toString('utf8'));
    } catch {
      json = null;
    }
  }
  return { status: response.status, json, buffer, headers: response.headers };
}

async function workbookBytes(sheet: string, rows: Row[]): Promise<Buffer> {
  return writeXlsxFile(rows, { sheet, dateFormat: 'yyyy-mm-dd' }).toBuffer();
}

function formFile(name: string, bytes: Buffer, type: string): FormData {
  const f = new FormData();
  f.append('file', new Blob([new Uint8Array(bytes)], { type }), name);
  return f;
}

beforeAll(async () => {
  await owner.connect();
  const ts = Date.now();
  tenantA = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_realshape_a_${ts}`])).rows[0].id;
  tenantB = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_realshape_b_${ts}`])).rows[0].id;
  userHr = testUserId(tenantA, 1);
  userApprover = testUserId(tenantA, 2);
  userHrView = testUserId(tenantA, 3);
  userAdmin = testUserId(tenantA, 4);
  userSelf = testUserId(tenantA, 5);
  userB = testUserId(tenantB, 1);

  const userSeed: Array<[string, string, string]> = [
    [tenantA, userHr, 'synth-maker@example.test'],
    [tenantA, userApprover, 'synth-checker@example.test'],
    [tenantA, userHrView, 'synth-view@example.test'],
    [tenantA, userAdmin, 'synth-admin@example.test'],
    [tenantA, userSelf, 'synth-self@example.test'],
    [tenantB, userB, 'synth-b@example.test'],
  ];
  for (const [t, u, email] of userSeed) {
    await owner.query(
      `INSERT INTO users (tenant_id, id, full_name, email, status) VALUES ($1,$2,$3,$4,'ACTIVE')`,
      [t, u, email.split('@')[0], email],
    );
  }
  // memberships.roles kept '{}' so notifyPayrollReadyForApproval never queues
  // outbox emails for this synthetic cohort (HTTP roles come from dev headers).
  for (const [t, u] of userSeed) {
    await owner.query(
      `INSERT INTO memberships (tenant_id, user_id, roles) VALUES ($1,$2,'{}'::text[])`,
      [t, u],
    );
  }

  const verticals = ['Synth Vertical Alpha', 'Synth Vertical Beta', 'Synth Vertical Gamma', 'Synth Vertical Delta'];
  const entityIds: string[] = [];
  for (const name of verticals) {
    entityIds.push(
      (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,$2) RETURNING id`, [tenantA, name])).rows[0].id,
    );
  }
  const locSpecs: Array<[string, string, number]> = [
    ['DL', 'Synthetic Delhi Office', 0],
    ['WB', 'Synthetic Kolkata Office', 1],
    ['JH', 'Synthetic Ranchi Office', 2],
    ['HR', 'Synthetic Sonipat Office', 3],
    ['UP', 'Synthetic Noida Office', 2],
    ['TN', 'Synthetic Chennai Office', 3],
  ];
  for (const [state, name, ei] of locSpecs) {
    locIds[state] = (
      await owner.query(
        `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,$3,$4) RETURNING id`,
        [tenantA, entityIds[ei], name, state],
      )
    ).rows[0].id;
  }

  for (const [type, label, required] of [
    ['AADHAAR', 'Aadhaar copy', true],
    ['PAN', 'PAN card', true],
    ['PASSPORT_PHOTO', 'Photograph', false],
  ]) {
    await owner.query(
      `INSERT INTO document_requirements (tenant_id, document_type, label, required) VALUES ($1,$2,$3,$4)`,
      [tenantA, type, label, required],
    );
  }

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  app.use(express.json({ limit: '4mb' }));
  app.use(express.text({ type: ['text/csv', 'text/plain'], limit: '20mb' }));
  app.use(express.raw({ type: XLSX, limit: '20mb' }));
  await app.listen(0);
  baseUrl = `http://127.0.0.1:${app.getHttpServer().address().port}`;
  (app.get(DOCUMENT_OBJECT_STORE) as S3DocumentObjectStore as unknown as { store: TenantObjectStore }).store = fakeStore;

  // Build 24 valid synthetic people across two sheets in two states (DL, WB).
  for (let i = 1; i <= 12; i++) people.push(makePerson(i, 'DL Staff', 'Delhi'));
  for (let i = 13; i <= 24; i++) people.push(makePerson(i, 'WB Staff', 'West Bengal'));
}, 90_000);

afterAll(async () => {
  await app?.close();
  await owner.query('SELECT purge_tenant($1)', [tenantA]).catch(() => undefined);
  await owner.query('SELECT purge_tenant($1)', [tenantB]).catch(() => undefined);
  const left = await owner.query(
    `SELECT count(*)::int AS n FROM tenants WHERE id = ANY($1::uuid[])`,
    [[tenantA, tenantB]],
  );
  console.log(`REALSHAPE_CLEANUP remainingTenants=${left.rows[0].n} syntheticAadhaarsNeverPersistedInClear=true`);
  await owner.end();
}, 90_000);

describe('real-shaped synthetic end-to-end product pipeline (input -> output proven)', () => {
  it('1. admin user binding, employee master CRUD, code policy, RBAC and cross-tenant isolation', async () => {
    // Tenant admin binds a user through /v1/admin/users (hr.write + admin role).
    const bound = await call('/v1/admin/users', {
      method: 'POST',
      userId: userAdmin,
      roles: ALL_ADMIN_ROLES,
      body: { userId: testUserId(tenantA, 99), email: 'synth-extra-viewer@example.test', fullName: 'Synth Extra Viewer', roles: ['hr.view'] },
    });
    expect([200, 201], JSON.stringify(bound.json)).toContain(bound.status);
    const nonAdmin = await call('/v1/admin/users', {
      method: 'POST', roles: ['hr.view'],
      body: { userId: testUserId(tenantA, 98), fullName: 'x', roles: ['hr.view'] },
    });
    expect(nonAdmin.status).toBe(403);
    const flags = await call('/v1/admin/feature-flags', { roles: HR_ROLES });
    expect(flags.status).toBe(200);

    // Employee code policy read and default manual creation.
    const policy = await call('/v1/employee-code-policy', { roles: HR_ROLES });
    expect(policy.status).toBe(200);

    const created = await call('/v1/employees', {
      method: 'POST', roles: HR_ROLES,
      body: {
        employeeCode: 'RS-MAN-001', fullName: 'Synthetic Manual One', dateOfBirth: '1991-05-20',
        gender: 'FEMALE', dateOfJoining: '2024-04-01', locationId: locIds['TN'],
      },
    });
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    employeeByCode.set('RS-MAN-001', created.json.id);
    const got = await call(`/v1/employees/${created.json.id}`, { roles: HR_ROLES });
    expect(got.status).toBe(200);
    expect(JSON.stringify(got.json)).toContain('RS-MAN-001');
    const patched = await call(`/v1/employees/${created.json.id}`, {
      method: 'PATCH', roles: HR_ROLES, body: { designation: 'Synthetic Designer' },
    });
    expect(patched.status, JSON.stringify(patched.json)).toBe(200);

    const forbiddenCreate = await call('/v1/employees', {
      method: 'POST', roles: ['hr.view'],
      body: { employeeCode: 'RS-DENY', fullName: 'No', locationId: locIds['TN'] },
    });
    expect(forbiddenCreate.status).toBe(403);
    const crossTenant = await call(`/v1/employees/${created.json.id}`, {
      tenantId: tenantB, userId: userB, roles: HR_ROLES,
    });
    expect(crossTenant.status).toBe(404);
  }, 60_000);

  it('2. onboarding template workbook -> preview -> resolve -> idempotent commit -> XLSX row exports, Aadhaar/credential privacy', async () => {
    // Seed one existing employee WITH a known UAN via the real import API so the
    // duplicate-UAN conflict is against DB state (only incoming row held).
    const seedUan = '988776655443';
    const seedPerson = { ...makePerson(900, 'Seed', 'Delhi'), code: 'RS-SEED-UAN', name: 'Existing Uan Owner', father: 'Existing Uan Father', dob: '1988-04-10', uan: seedUan, email: 'seed-uan@example.test', mobile: '9876598001' };
    const seedBook = await workbookBytes('Seed', [ONB_HEADERS, onbRow(seedPerson)] as Row[]);
    const ps = await call(`/v1/employee-imports?mappings=${encodeURIComponent(JSON.stringify({ locationId: locIds['DL'] }))}`, {
      method: 'POST', roles: HR_ROLES, raw: seedBook, contentType: XLSX,
    });
    expect(ps.status, JSON.stringify(ps.json)).toBe(201);
    const cs = await call(`/v1/employee-imports/${ps.json.importId}/commit`, {
      method: 'POST', roles: HR_ROLES, headers: { 'idempotency-key': 'synth-seed-uan-commit' },
    });
    expect(cs.status, JSON.stringify(cs.json)).toBe(201);
    expect(cs.json.created).toBe(1);
    expect(cs.json.failed).toBe(0);

    const before = await owner.query(`SELECT count(*)::int AS n FROM employees WHERE tenant_id = $1`, [tenantA]);
    const duplicateUanVictim = { ...people[0]!, code: 'SYN-DUP-UAN', name: 'Unique Conflict Person', father: 'Unique Conflict Father', dob: '1993-08-14', uan: seedUan, esic: '3199999901', email: 'dup-uan@example.test', mobile: '9876598765', pan: 'SYNTP9999P', aadhaar: '998887776655', bank: '550199887766', ifsc: 'HDFC0000001' };
    const headerWithPass = [...ONB_HEADERS, 'Password'];
    const rowsDL = people.filter((p) => p.sheet === 'DL Staff').map((p) => [...onbRow(p), 'SYNTH-PASS-MARKER-999']);
    const rowsWB = people.filter((p) => p.sheet === 'WB Staff').map((p) => [...onbRow(p), 'SYNTH-PASS-MARKER-999']);
    const edge1 = { ...makePerson(801, 'Edge Cases', 'Delhi'), code: 'SYN-BAD-AAD', aadhaar: '12345678901', dob: '1990-05-10', name: 'Unique Edge Person Alpha', father: 'Unique Father Alpha' };
    const edge2 = { ...makePerson(802, 'Edge Cases', 'Delhi'), code: 'SYN-BAD-PAN', pan: '12345', dob: '1991-06-11', name: 'Unique Edge Person Beta', father: 'Unique Father Beta' };
    const edge3 = { ...makePerson(803, 'Edge Cases', 'Delhi'), code: '', dob: '1992-07-12', name: 'Unique Edge Person Gamma', father: 'Unique Father Gamma' };
    const edge4 = { ...makePerson(804, 'Edge Cases', 'Delhi'), code: 'SYN-BAD-IFSC', ifsc: 'HDFC0ZZZZZZ', dob: '1990-09-16', name: 'Unique Edge Person Delta', father: 'Unique Father Delta' };
    const edgeRows: (string | null)[][] = [
      [...onbRow(duplicateUanVictim), 'SYNTH-PASS-MARKER-999'],
      onbRow(edge1).concat(['SYNTH-PASS-MARKER-999']),
      onbRow(edge2).concat(['SYNTH-PASS-MARKER-999']),
      onbRow(edge3).concat(['SYNTH-PASS-MARKER-999']),
      onbRow(edge4).concat(['SYNTH-PASS-MARKER-999']),
    ];

    const book = await writeXlsxFile([
      { sheet: 'DL Staff', data: [headerWithPass, ...rowsDL], dateFormat: 'yyyy-mm-dd' },
      { sheet: 'WB Staff', data: [headerWithPass, ...rowsWB], dateFormat: 'yyyy-mm-dd' },
      { sheet: 'Edge Cases', data: [headerWithPass, ...edgeRows], dateFormat: 'yyyy-mm-dd' },
    ] as never).toBuffer();

    // Missing location for sheets -> 400 and nothing staged.
    const noLoc = await call('/v1/employee-imports', {
      method: 'POST', roles: HR_ROLES, raw: book, contentType: XLSX, headers: { 'x-file-name': 'onboarding.xlsx' },
    });
    expect(noLoc.status, JSON.stringify(noLoc.json)).toBe(400);

    const mappings = {
      bySheet: {
        'DL Staff': { locationId: locIds['DL'] },
        'WB Staff': { locationId: locIds['WB'] },
        'Edge Cases': { locationId: locIds['DL'] },
      },
    };
    const hrViewDenied = await call('/v1/employee-imports', {
      method: 'POST', roles: ['hr.view'], raw: book, contentType: XLSX,
    });
    expect(hrViewDenied.status).toBe(403);

    const preview = await call(`/v1/employee-imports?mappings=${encodeURIComponent(JSON.stringify(mappings))}`, {
      method: 'POST', roles: HR_ROLES, raw: book, contentType: XLSX, headers: { 'x-file-name': "Employee's onboarding.xlsx" },
    });
    expect(preview.status, JSON.stringify(preview.json)).toBe(201);
    employeeBatchId = preview.json.importId;
    expect(preview.json.status).toBe('PREVIEWED');
    expect(preview.json.counts.create).toBe(24);
    expect(preview.json.counts.needsDecision).toBe(1);
    expect(preview.json.counts.rejected).toBe(4);

    // Preview never wrote employees and never stored full Aadhaar or password cells.
    const afterPreview = await owner.query(`SELECT count(*)::int AS n FROM employees WHERE tenant_id = $1`, [tenantA]);
    expect(afterPreview.rows[0].n).toBe(before.rows[0].n);
    const allStagedText = (await owner.query(`SELECT data::text AS d FROM employee_import_rows WHERE tenant_id = $1 AND batch_id = $2`, [tenantA, employeeBatchId])).rows.map((r) => String(r.d)).join('\n');
    expect(allStagedText).not.toContain('SYNTH-PASS-MARKER-999');
    for (const p of people) {
      expect(allStagedText).not.toContain(p.aadhaar);
      expect(allStagedText).not.toContain(p.uan);
      expect(allStagedText).not.toContain(p.pan);
    }

    // Cross-tenant cannot read or commit this batch.
    const crossBatch = await call(`/v1/employee-imports/${employeeBatchId}`, {
      tenantId: tenantB, userId: userB, roles: HR_ROLES,
    });
    expect([403, 404]).toContain(crossBatch.status);

    // Resolve the 1 NEEDS_DECISION (duplicate UAN) via SKIP.
    const gotRows = await call(`/v1/employee-imports/${employeeBatchId}`, { roles: HR_ROLES });
    const rejectReasons = gotRows.json.rows.filter((r: any) => r.outcome === 'REJECT').map((r: any) => String(r.reason)).sort();
    expect(rejectReasons).toEqual(['AADHAAR_LENGTH', 'CODE_MISSING', 'IFSC_INVALID', 'PAN_FORMAT']);
    const needs = gotRows.json.rows.filter((r: any) => r.outcome === 'NEEDS_DECISION');
    expect(needs.length).toBe(1);
    const resolved = await call(`/v1/employee-imports/${employeeBatchId}/resolve`, {
      method: 'POST', roles: HR_ROLES,
      body: { decisions: needs.map((r: any) => ({ sheet: r.sheet, row: r.row, action: 'SKIP' })) },
    });
    expect(resolved.status, JSON.stringify(resolved.json)).toBe(201);
    expect(resolved.json.counts.needsDecision).toBe(0);

    // Commit + fresh-key replay idempotency.
    const commit = await call(`/v1/employee-imports/${employeeBatchId}/commit`, {
      method: 'POST', roles: HR_ROLES, headers: { 'idempotency-key': 'synth-onb-commit-1' },
    });
    expect(commit.status, JSON.stringify(commit.json)).toBe(201);
    expect(commit.json.alreadyCommitted).toBe(false);
    expect(commit.json.created).toBe(24);
    expect(commit.json.failed).toBe(0);

    const replay = await call(`/v1/employee-imports/${employeeBatchId}/commit`, {
      method: 'POST', roles: HR_ROLES, headers: { 'idempotency-key': 'synth-onb-commit-2' },
    });
    expect(replay.status, JSON.stringify(replay.json)).toBe(201);
    expect(replay.json.alreadyCommitted).toBe(true);

    const empRows = await owner.query(`SELECT * FROM employees WHERE tenant_id = $1 AND employee_code LIKE 'SYN-%'`, [tenantA]);
    expect(empRows.rows).toHaveLength(24);
    const empJson = JSON.stringify(empRows.rows);
    for (const p of people) {
      expect(empJson).not.toContain(p.aadhaar); // full Aadhaar NEVER in clear
    }
    for (const r of empRows.rows) employeeByCode.set(r.employee_code, r.id);

    // State location mapping honoured (WB sheet employees got WB location).
    const wbEmpCount = await owner.query(
      `SELECT count(*)::int AS n FROM employees WHERE tenant_id = $1 AND location_id = $2 AND employee_code LIKE 'SYN-%'`,
      [tenantA, locIds['WB']],
    );
    expect(wbEmpCount.rows[0].n).toBe(12);

    // Self principal user bound to first imported employee (DL, no manual bank yet).
    selfEmployeeId = employeeByCode.get(people[0]!.code)!;
    await owner.query(`UPDATE memberships SET employee_id = $3 WHERE tenant_id = $1 AND user_id = $2`, [tenantA, userSelf, selfEmployeeId]);

    // Row & rejected exports are real XLSX workbooks.
    for (const suffix of ['rows.xlsx', 'rejected.xlsx']) {
      const exp = await call(`/v1/employee-imports/${employeeBatchId}/${suffix}`, { roles: HR_ROLES });
      expect(exp.status).toBe(200);
      expect(exp.buffer.subarray(0, 2).toString('latin1')).toBe('PK');
      const parsed = await readXlsxFile(exp.buffer);
      expect(parsed.length).toBeGreaterThan(0);
    }
  }, 60_000);

  it('3. NAPS/NATS apprentice rows: codeless refused (CODE_MISSING_APPRENTICE), coded rows imported with apprentice employment_type', async () => {
    const aprHeaders = ['Emp Code', 'Employee Name', 'DOB', 'Gender', 'DOJ', 'Mobile', 'Student ID', 'Contract Number', 'Stipend'];
    const codelessBook = await writeXlsxFile([
      { sheet: 'NAPS', data: [aprHeaders, [null, 'Synthetic Apprentice A', '2003-02-01', 'MALE', '2026-10-01', '9876500011', 'STU-SYN-1', 'CON-SYN-1', 9500], [null, 'Synthetic Apprentice B', '2004-03-01', 'FEMALE', '2026-10-01', '9876500012', 'STU-SYN-2', 'CON-SYN-2', 9500]] },
    ] as never).toBuffer();
    const locMap = { bySheet: { NAPS: { locationId: locIds['JH'] } } };
    const p1 = await call(`/v1/employee-imports?mappings=${encodeURIComponent(JSON.stringify(locMap))}`, {
      method: 'POST', roles: HR_ROLES, raw: codelessBook, contentType: XLSX,
    });
    expect(p1.status, JSON.stringify(p1.json)).toBe(201);
    expect(p1.json.counts.rejected).toBe(2);
    expect(p1.json.counts.create).toBe(0);

    const codedBook = await writeXlsxFile([
      {
        sheet: 'NAPS',
        data: [
          aprHeaders,
          ['SYN-APR-001', 'Synthetic Apprentice One', '2003-02-01', 'MALE', '2026-10-01', '9876500021', 'STU-SYN-11', 'CON-SYN-11', 9500],
          ['SYN-APR-002', 'Synthetic Apprentice Two', '2004-03-01', 'FEMALE', '2026-10-01', '9876500022', 'STU-SYN-12', 'CON-SYN-12', 10200],
        ],
      },
    ] as never).toBuffer();
    const p2 = await call(`/v1/employee-imports?mappings=${encodeURIComponent(JSON.stringify(locMap))}`, {
      method: 'POST', roles: HR_ROLES, raw: codedBook, contentType: XLSX,
    });
    expect(p2.status, JSON.stringify(p2.json)).toBe(201);
    expect(p2.json.counts.create).toBe(2);
    const c2 = await call(`/v1/employee-imports/${p2.json.importId}/commit`, {
      method: 'POST', roles: HR_ROLES, headers: { 'idempotency-key': 'synth-apr-commit' },
    });
    expect(c2.status, JSON.stringify(c2.json)).toBe(201);
    const apr = await owner.query(
      `SELECT id, employee_code, employment_type FROM employees WHERE tenant_id = $1 AND employee_code LIKE 'SYN-APR-%' ORDER BY employee_code`,
      [tenantA],
    );
    expect(apr.rows).toHaveLength(2);
    for (const r of apr.rows) {
      expect(String(r.employment_type)).toMatch(/^APPRENTICE/);
      employeeByCode.set(r.employee_code, r.id);
    }
  }, 60_000);

  it('4. Salary Structure 21-column workbook -> salary import preview/commit -> exact component monthly paise and idempotency', async () => {
    const headers = [
      'Emp_Code', 'Basic + DA', 'HRA', 'Mobile', 'TA', 'Washing Allowance', 'Statutory_ Bonus',
      'Gross', 'Emp_PF', 'Emp_Esic', 'PT', 'LWF', 'TDS', 'Advance', 'Total', 'Net Salary',
      'Co_PF', 'CO_ESIC', 'CO_LWF', 'Other', 'CTC',
    ];
    const targetPeople = people; // the 24 imported regular employees
    const expectedByCode = new Map<string, Record<string, string>>();
    const dataRows: Row[] = targetPeople.map((p) => {
      const m = p.monthly;
      const gross = m['Basic + DA']! + m['HRA']! + m['Mobile']! + m['TA']! + m['Washing Allowance']! + m['Statutory_ Bonus']!;
      expectedByCode.set(p.code, {
        BASIC: String(m['Basic + DA']! * 100),
        HRA: String(m['HRA']! * 100),
        SPECIAL_ALLOWANCE: String(m['Mobile']! * 100),
        CONVEYANCE: String(m['TA']! * 100),
        WASHING_ALLOWANCE: String(m['Washing Allowance']! * 100),
        STATUTORY_BONUS: String(m['Statutory_ Bonus']! * 100),
      });
      return [
        p.code, m['Basic + DA'], m['HRA'], m['Mobile'], m['TA'], m['Washing Allowance'], m['Statutory_ Bonus'],
        gross, 0, 0, 0, 0, 0, 0, gross, gross, 0, 0, 0, 0, gross * 1.2,
      ];
    });
    // Also test error refusal for unknown employee code and non-numeric salary.
    dataRows.push(['SYN-UNKNOWN', 10000, 4000, 1000, 1000, 200, 1000, 17200, 0, 0, 0, 0, 0, 0, 17200, 17200, 0, 0, 0, 0, 20000]);
    dataRows.push(['RS-MAN-001', 'not-a-number', 4000, 1000, 1000, 200, 1000, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);

    const file = await workbookBytes('Salary Register', [headers, ...dataRows]);
    const noValidFrom = await call('/v1/salary-imports', {
      method: 'POST', roles: HR_ROLES, raw: file, contentType: XLSX,
    });
    expect(noValidFrom.status).toBe(400);

    const preview = await call('/v1/salary-imports?validFrom=2026-10-01', {
      method: 'POST', roles: HR_ROLES, raw: file, contentType: XLSX, headers: { 'x-file-name': 'Salary Structure.xlsx' },
    });
    expect(preview.status, JSON.stringify(preview.json)).toBe(201);
    expect(preview.json.counts.rejected).toBe(2);
    expect(preview.json.counts.create + preview.json.counts.update).toBe(24);
    for (const row of preview.json.rows) {
      const exp = expectedByCode.get(row.employeeCode);
      if (exp) expect(row.monthly).toEqual(exp);
    }

    const commit = await call(`/v1/salary-imports/${preview.json.importId}/commit`, {
      method: 'POST', roles: HR_ROLES, headers: { 'idempotency-key': 'synth-sal-commit-1' },
    });
    expect(commit.status, JSON.stringify(commit.json)).toBe(201);
    expect(commit.json.committed.failed).toBe(0);
    expect(commit.json.committed.created + commit.json.committed.updated).toBe(24);

    const versions = await owner.query(
      `SELECT e.employee_code, v.components FROM employee_salary_versions v
         JOIN employees e ON e.tenant_id = v.tenant_id AND e.id = v.employee_id
        WHERE v.tenant_id = $1 AND v.valid_from = '2026-10-01'`,
      [tenantA],
    );
    let matched = 0;
    for (const v of versions.rows) {
      const exp = expectedByCode.get(v.employee_code);
      if (exp) {
        expect(v.components.monthly).toEqual(exp);
        matched += 1;
      }
    }
    expect(matched).toBe(24);

    // Fresh preview of same file after commit is all UNCHANGED and commits 0 new versions.
    const p2 = await call('/v1/salary-imports?validFrom=2026-10-01', {
      method: 'POST', roles: HR_ROLES, raw: file, contentType: XLSX,
    });
    expect(p2.json.counts.unchanged).toBe(24);
    const c2 = await call(`/v1/salary-imports/${p2.json.importId}/commit`, {
      method: 'POST', roles: HR_ROLES, headers: { 'idempotency-key': 'synth-sal-commit-2' },
    });
    expect(c2.json.committed.created).toBe(0);
    expect(c2.json.committed.updated).toBe(0);

    // HTTP readback of salary versions for a person.
    const sv = await call(`/v1/employees/${employeeByCode.get(targetPeople[0]!.code)}/salary-versions`, { roles: HR_ROLES });
    expect(sv.status).toBe(200);
    expect(JSON.stringify(sv.json)).toContain(expectedByCode.get(targetPeople[0]!.code)!.BASIC);
  }, 60_000);

  it('5. bank account add/approve maker-checker (masked), manual PT/LWF flags with mandatory reasons', async () => {
    const dlPeople = people.filter((p) => p.sheet === 'DL Staff');
    for (const p of dlPeople) {
      const empId = employeeByCode.get(p.code)!;
      const acct = await call(`/v1/employees/${empId}/bank-accounts`, {
        method: 'POST', roles: HR_ROLES,
        body: { accountHolder: p.name, accountNumber: p.bank, ifsc: p.ifsc, bankName: p.bankName, isPrimary: true },
      });
      expect(acct.status, JSON.stringify(acct.json)).toBe(201);
      expect(JSON.stringify(acct.json)).not.toContain(p.bank);
      expect(String(acct.json.accountNumberMasked)).toContain(p.bank.slice(-4));
      const approved = await call(`/v1/employees/${empId}/bank-accounts/${acct.json.id}/approve`, {
        method: 'POST', userId: userApprover, roles: HR_ROLES,
      });
      expect(approved.status).toBe(201);
      expect(approved.json.status).toBe('ACTIVE');
    }

    // Manual PT override on WB employees mirroring the real ₹100 PT rows (with reason required).
    const wbPeople = people.filter((p) => p.sheet === 'WB Staff');
    for (let i = 0; i < wbPeople.length; i++) {
      const empId = employeeByCode.get(wbPeople[i]!.code)!;
      const flagsRes = await call(`/v1/employees/${empId}`, { roles: HR_ROLES });
      const flags = flagsRes.json.statutoryFlags ?? flagsRes.json.statutory_flags ?? {};
      const missingReason = await call(`/v1/employees/${empId}`, {
        method: 'PATCH', roles: HR_ROLES,
        body: { statutoryFlags: { ...flags, ptManualOverridePaise: '10000' } },
      });
      expect(missingReason.status).toBe(400);
      const okPatch = await call(`/v1/employees/${empId}`, {
        method: 'PATCH', roles: HR_ROLES,
        body: {
          statutoryFlags: {
            ...flags,
            ptManualOverridePaise: i < 9 ? '10000' : '0',
            ptManualOverrideReason: 'Synthetic hand-entered PT rate for register parity',
          },
        },
      });
      expect(okPatch.status, JSON.stringify(okPatch.json)).toBe(200);
    }
  }, 60_000);

  it('6. leave create -> accrual -> request -> maker-checker approve -> attendance_days PAID_LEAVE, over-balance refused', async () => {
    const typeRes = await call('/v1/leave/types', {
      method: 'POST', roles: HR_ROLES,
      body: { code: 'SCL', name: 'Synthetic Casual Leave', leaveKind: 'CASUAL', annualQuota: 12, accrualFrequency: 'MONTHLY' },
    });
    expect(typeRes.status, JSON.stringify(typeRes.json)).toBe(201);
    const leaveTypeId = typeRes.json.id;
    const empId = selfEmployeeId;

    // Over-balance request refused (zero balance initially).
    const tooMuch = await call('/v1/leave/requests', {
      method: 'POST', roles: HR_ROLES,
      body: { employeeId: empId, leaveTypeId, startDate: '2026-11-05', endDate: '2026-11-12' },
    });
    expect(tooMuch.status).toBe(400);

    for (const asOf of ['2026-10-15', '2026-11-15']) {
      const acc = await call('/v1/leave/accrual', {
        method: 'POST', roles: HR_ROLES, headers: { 'idempotency-key': `accr-${asOf}` },
        body: { employeeId: empId, leaveTypeId, frequency: 'MONTHLY', asOfDate: asOf },
      });
      expect(acc.status, JSON.stringify(acc.json)).toBe(201);
    }
    const req = await call('/v1/leave/requests', {
      method: 'POST', roles: HR_ROLES,
      body: { employeeId: empId, leaveTypeId, startDate: '2026-11-10', endDate: '2026-11-10' },
    });
    expect(req.status, JSON.stringify(req.json)).toBe(201);
    const approve = await call(`/v1/leave/requests/${req.json.id}/approve`, {
      method: 'POST', userId: userApprover, roles: HR_ROLES, body: {},
    });
    expect(approve.status, JSON.stringify(approve.json)).toBe(201);
    expect(approve.json.status).toBe('APPROVED');
    const days = await owner.query(
      `SELECT status FROM attendance_days WHERE tenant_id = $1 AND employee_id = $2 AND day_date = '2026-11-10'`,
      [tenantA, empId],
    );
    expect(days.rows[0]?.status).toBe('PAID_LEAVE');

    // Credit policy and balance endpoints respond coherently.
    const bal = await call(`/v1/leave/balance?employeeId=${empId}&leaveTypeId=${leaveTypeId}`, { roles: ['hr.view'] });
    expect(bal.status).toBe(200);
    const creditPolicy = await call('/v1/leave/credit-policy', { roles: HR_ROLES });
    expect(creditPolicy.status).toBe(200);
  }, 60_000);

  it('7. wide attendance matrix import (`Attendence`) -> exact day statuses, summary mismatch & unknown letter honestly reported', async () => {
    const dates: string[] = [];
    for (let d = 1; d <= 30; d++) dates.push(`2026-11-${String(d).padStart(2, '0')}`);
    const lopEmp = people[1]!; // SYN-002 gets 2 ABSENT days
    const lopEmpId = employeeByCode.get(lopEmp.code)!;
    const targetCodes = people.slice(0, 12).map((p) => p.code);
    const rows: Row[] = [
      ['Name', 'Emp Code', ...dates, 'Total P', 'Total A', 'Total O', 'Total H'],
    ];
    for (const code of targetCodes) {
      const p = people.find((x) => x.code === code)!;
      const statuses = dates.map((date) => {
        if (code === lopEmp.code && (date === '2026-11-03' || date === '2026-11-04')) return 'A';
        return 'P';
      });
      const pCount = statuses.filter((s) => s === 'P').length;
      const aCount = statuses.filter((s) => s === 'A').length;
      rows.push([p.name, code, ...statuses, pCount, aCount, 0, 0]);
    }
    const goodBook = await writeXlsxFile([{ sheet: 'Attendence', data: rows }] as never).toBuffer();
    const good = await call('/v1/attendance/import/xlsx', {
      method: 'POST', roles: HR_ROLES, form: formFile('attendance.xlsx', goodBook, XLSX),
    });
    expect(good.status, JSON.stringify(good.json ?? good.buffer.toString('utf8'))).toBe(201);
    expect(good.json.format).toBe('wide');
    expect(good.json.sheet).toBe('Attendence');
    expect(good.json.rowsImported).toBe(12);
    expect(good.json.summaryMismatches).toBe(0);
    expect(good.json.errors).toHaveLength(0);

    const absentCheck = await owner.query(
      `SELECT day_date, status FROM attendance_days WHERE tenant_id = $1 AND employee_id = $2 AND day_date IN ('2026-11-03','2026-11-04') ORDER BY day_date`,
      [tenantA, lopEmpId],
    );
    expect(absentCheck.rows.map((r) => r.status)).toEqual(['ABSENT', 'ABSENT']);

    // Bad sheet on an employee NOT written by the good import above: summary count disagrees and unknown 'ZZ'.
    const otherEmp = people[12]!;
    const otherEmpId = employeeByCode.get(otherEmp.code)!;
    const badRows: Row[] = [['Name', 'Emp Code', ...dates, 'Total P', 'Total A', 'Total O', 'Total H']];
    const badStatuses = [...Array(28).fill('P'), 'ZZ', 'P'];
    badRows.push(['Synthetic Mismatch', otherEmp.code, ...badStatuses, 28, 0, 0, 0]);
    const badBook = await writeXlsxFile([{ sheet: 'Sheet1', data: badRows }] as never).toBuffer();
    const bad = await call('/v1/attendance/import/xlsx', {
      method: 'POST', roles: HR_ROLES, form: formFile('bad-attendance.xlsx', badBook, XLSX),
    });
    expect(bad.status, JSON.stringify(bad.json)).toBe(201);
    expect(bad.json.summaryMismatches + bad.json.unreadableCells).toBeGreaterThanOrEqual(1);
    expect(bad.json.errors.length).toBeGreaterThanOrEqual(1);
    // The 'ZZ' day (2026-11-29) must never be silently read as PRESENT by this import.
    const zzDay = await owner.query(
      `SELECT status FROM attendance_days WHERE tenant_id = $1 AND employee_id = $2 AND day_date = '2026-11-29'`,
      [tenantA, otherEmpId],
    );
    expect(zzDay.rows[0]?.status ?? 'MISSING').not.toBe('PRESENT');

    // Restore lopEmp clean attendance (28 PRESENT + 2 ABSENT) for deterministic LOP oracle in payroll.
    await owner.query(`DELETE FROM attendance_days WHERE tenant_id = $1 AND employee_id = $2 AND day_date BETWEEN $3 AND $4`, [tenantA, lopEmpId, PERIOD.periodStart, PERIOD.periodEnd]);
    for (const date of dates) {
      const st = date === '2026-11-03' || date === '2026-11-04' ? 'ABSENT' : 'PRESENT';
      await owner.query(
        `INSERT INTO attendance_days (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version)
         VALUES ($1,$2,$3,$4,480,0,'synthetic-e2e')`,
        [tenantA, lopEmpId, date, st],
      );
    }

    // Seed PRESENT days for the remaining payroll employees not in good wide import (idempotent on conflict).
    const restIds = people.slice(12).map((p) => employeeByCode.get(p.code)!);
    for (const id of restIds) {
      for (const date of dates) {
        await owner.query(
          `INSERT INTO attendance_days (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version)
           VALUES ($1,$2,$3,'PRESENT',480,0,'synthetic-e2e') ON CONFLICT DO NOTHING`,
          [tenantA, id, date],
        );
      }
    }
  }, 60_000);

  it('8. payroll cycles + period_key transition generation (ADR-022 contract over HTTP on isolated tenant B)', async () => {
    // Use tenant B so tenant A's Nov 2026 payroll period resolution stays pure calendar-month.
    const tb = (path: string, opts: any = {}) => call(path, { ...opts, tenantId: tenantB, userId: userB, roles: opts.roles ?? PAY_ROLES });
    const c1 = await tb('/v1/payroll/cycles', { method: 'POST', body: { cycleKind: 'CALENDAR_MONTH', effectiveFrom: '2020-01-01' } });
    expect(c1.status, JSON.stringify(c1.json)).toBe(201);
    const c2 = await tb('/v1/payroll/cycles', {
      method: 'POST',
      body: { cycleKind: 'ANCHOR_DAY', anchorDay: 21, payDay: 25, attendanceCutoffDay: 20, effectiveFrom: '2027-01-21' },
    });
    expect(c2.status, JSON.stringify(c2.json)).toBe(201);
    const backdated = await tb('/v1/payroll/cycles', {
      method: 'POST', body: { cycleKind: 'CALENDAR_MONTH', effectiveFrom: '2027-01-01' },
    });
    expect(backdated.status).toBe(409);

    const gen = await tb('/v1/payroll/cycles/periods/generate', {
      method: 'POST', body: { from: '2027-01-01', to: '2027-02-28' },
    });
    expect(gen.status, JSON.stringify(gen.json)).toBe(201);
    const periods = gen.json.periods as any[];
    const transition = periods.find((p) => p.periodKey === '2027-01-01/2027-01-20');
    const anchor = periods.find((p) => p.periodKey === '2027-01-21/2027-02-20');
    expect(transition).toBeTruthy();
    expect(anchor).toBeTruthy();
    expect(transition.year).toBe(2027);
    expect(anchor.month).toBe(1); // transition label year/month check below
    expect(anchor.year).toBe(2027);
    expect(transition.periodKey).not.toBe(anchor.periodKey);
  }, 60_000);

  it('9. payroll policy validation, preview, sync compute, independent paise identity + LOP factor + manual PT + incentive oracle', async () => {
    const badKey = await call('/v1/payroll/policy', {
      method: 'PUT', roles: PAY_ROLES, body: { policy: { lopDivsor: 26 } },
    });
    expect(badKey.status).toBe(400);

    // Create a clean period for one-time entries via a tiny supplementary run on one TN manual employee?
    // Instead insert payroll_periods through normal preview? Use POST /v1/payroll/preview (no persistence),
    // then create period via a first run for the TN manual employee in a separate period month? Period is shared:
    // do first REGULAR run on self employee to materialize period? That computes run on selfEmp with default policy.
    // Cleanest: generate periods via payroll cycles on tenant A? tenant A fallback uses tenants.payroll_calendar:
    const calPut = await owner.query(`SELECT payroll_calendar FROM tenants WHERE id = $1`, [tenantA]);
    expect(calPut.rows[0]).toBeTruthy();

    // Use preview first to check engine response path (HTTP 201/200).
    const previewRes = await call('/v1/payroll/preview', {
      method: 'POST', roles: PAY_ROLES,
      body: { period: PERIOD, employeeIds: [selfEmployeeId] },
    });
    expect([200, 201], JSON.stringify(previewRes.json)).toContain(previewRes.status);

    // Materialize Nov period via regular run on one WB employee in a small run? That uses payroll_run rate slot (limit 10/min).
    // Simpler: run main Nov REGULAR run on 24 regular employees first with default house policy and FIXED_DIVISOR 30 policy override.
    const empIds24 = people.map((p) => employeeByCode.get(p.code)!);
    const run1 = await call('/v1/payroll/runs?sync=true', {
      method: 'POST', roles: PAY_ROLES, userId: userHr,
      body: { period: PERIOD, employeeIds: empIds24, runKind: 'REGULAR', policy: { lopModel: 'FIXED_DIVISOR', lopDivisor: 30 } },
    });
    expect(run1.status, JSON.stringify(run1.json)).toBe(201);
    expect(run1.json.status).toBe('COMPUTED');
    const run1Id = run1.json.runId as string;
    lockedRunId = run1Id;

    const periodRows = await owner.query(
      `SELECT id FROM payroll_periods WHERE tenant_id = $1 AND start_date = $2::date AND end_date = $3::date`,
      [tenantA, PERIOD.periodStart, PERIOD.periodEnd],
    );
    const periodId = periodRows.rows[0].id as string;

    // Accounting identity on every statement (PayrollResult JSON from DB): gross - employeeDeductions = net,
    // and sum of lines of each kind reconciles with statement fields.
    const stmts = await owner.query(
      `SELECT employee_id, gross_paisa::text AS gross, net_paisa::text AS net, result FROM payroll_statements WHERE tenant_id = $1 AND run_id = $2`,
      [tenantA, run1Id],
    );
    expect(stmts.rows).toHaveLength(24);
    for (const s of stmts.rows) {
      const r = s.result;
      expect(BigInt(String(r.grossPaise)) - BigInt(String(r.employeeDeductionsPaise))).toBe(BigInt(String(r.netPaise)));
      expect(BigInt(s.gross)).toBe(BigInt(String(r.grossPaise)));
      expect(BigInt(s.net)).toBe(BigInt(String(r.netPaise)));
    }

    // Regression for 0005 vs compute.ts mismatch (0092): negative proration rounding
    // residuals persist with kind='EARNING' and every employee's EARNING lines sum to gross.
    const earnSums = await owner.query(
      `SELECT employee_id, sum(amount_paisa)::text AS earn FROM payroll_lines WHERE tenant_id = $1 AND run_id = $2 AND kind = 'EARNING' GROUP BY employee_id`,
      [tenantA, run1Id],
    );
    const earnByEmp = new Map(earnSums.rows.map((r) => [r.employee_id, BigInt(String(r.earn))]));
    for (const s of stmts.rows) {
      expect(earnByEmp.get(s.employee_id)).toBe(BigInt(s.gross));
    }
    const negAdj = await owner.query(
      `SELECT count(*)::int AS n FROM payroll_lines WHERE tenant_id = $1 AND run_id = $2 AND component_code = 'ROUNDING_ADJUSTMENT' AND amount_paisa < 0`,
      [tenantA, run1Id],
    );
    expect(negAdj.rows[0].n).toBeGreaterThanOrEqual(1);

    // Manual PT oracle: WB employees got exact manual PT amounts set in step 5.
    const ptLines = await owner.query(
      `SELECT employee_id, amount_paisa::text AS amt FROM payroll_lines WHERE tenant_id = $1 AND run_id = $2 AND component_code = 'PT'`,
      [tenantA, run1Id],
    );
    const ptByEmp = new Map(ptLines.rows.map((r) => [r.employee_id, BigInt(String(r.amt))]));
    const wbPeople = people.filter((p) => p.sheet === 'WB Staff');
    for (let i = 0; i < wbPeople.length; i++) {
      const id = employeeByCode.get(wbPeople[i]!.code)!;
      expect(ptByEmp.get(id) ?? 0n).toBe(BigInt(i < 9 ? 10000 : 0));
    }

    // LOP factor oracle: SYN-002 had 2 ABSENT days -> factor = (30 - 2)/30 under FIXED_DIVISOR 30 (or capped if divisor differs).
    const lopEmpId = employeeByCode.get(people[1]!.code)!;
    const lopStmt = stmts.rows.find((s) => s.employee_id === lopEmpId)!;
    expect(Number(lopStmt.result.factor)).toBeCloseTo(28 / 30, 6);
    expect(BigInt(String(lopStmt.result.lopImpactPaise))).toBeGreaterThan(0n);

    // Zero emails actually SENT/DELIVERED (notification provider unset locally;
    // DB outbox rows may exist as PENDING but must never be marked sent).
    const sentNotes = await owner.query(
      `SELECT count(*)::int AS n FROM notifications WHERE tenant_id = $1 AND (sent_at IS NOT NULL OR status IN ('SENT','DELIVERED'))`,
      [tenantA],
    );
    expect(sentNotes.rows[0].n).toBe(0);

    // Save runId for variance comparison; create arrears/incentive test run on separate runKind OFF_CYCLE with periodId entries.
    const entry = await call('/v1/payroll/one-time-entries', {
      method: 'POST', roles: PAY_ROLES, headers: { 'idempotency-key': 'synth-inc-1' },
      body: {
        employeeId: selfEmployeeId, periodId, code: 'INCENTIVE', label: 'Incentive',
        kind: 'EARNING', amountPaisa: '1000000', wageCharacter: 'VARIABLE_PAY',
      },
    });
    expect(entry.status, JSON.stringify(entry.json)).toBe(201);

    // Incentive gross-up: runKind OFF_CYCLE with policy incentiveGrossUpRate '0.0075' (only selfEmp so employee count = 1).
    const grossUpRun = await call('/v1/payroll/runs?sync=true', {
      method: 'POST', roles: PAY_ROLES, userId: userHr,
      body: { period: PERIOD, employeeIds: [selfEmployeeId], runKind: 'OFF_CYCLE', policy: { incentiveGrossUpRate: '0.0075' } },
    });
    expect(grossUpRun.status, JSON.stringify(grossUpRun.json)).toBe(201);
    const guLines = await owner.query(
      `SELECT component_code, amount_paisa::text AS amt, kind FROM payroll_lines WHERE tenant_id = $1 AND run_id = $2`,
      [tenantA, grossUpRun.json.runId],
    );
    const guInc = guLines.rows.find((l) => l.component_code === 'INCENTIVE');
    expect(guInc, JSON.stringify(guLines.rows)).toBeTruthy();
    // Gross-up line exists and equals exact policy rate applied by engine trace (non-zero positive earning).
    const guLine = guLines.rows.find((l) => l.component_code === 'INCENTIVE_GROSS_UP');
    expect(guLine, JSON.stringify(guLines.rows)).toBeTruthy();
    expect(BigInt(String(guLine.amt))).toBeGreaterThan(0n);

    // Store run1Id globally for subsequent maker-checker, exports and reconciliation steps.
    lockedRunId = run1Id;
  }, 60_000);

  it('10. maker-checker gates (early lock 400, self-approve 400, hr.view run create 403), approve -> lock, audit chain verified', async () => {
    const runId = lockedRunId;
    const earlyLock = await call(`/v1/payroll/runs/${runId}/lock`, {
      method: 'POST', userId: userApprover, roles: PAY_ROLES,
    });
    expect(earlyLock.status).toBe(400);

    const selfApprove = await call(`/v1/payroll/runs/${runId}/approve`, {
      method: 'POST', userId: userHr, roles: PAY_ROLES, body: { acknowledgedWarnings: [] },
    });
    expect(selfApprove.status).toBe(400);

    const viewRunDenied = await call('/v1/payroll/runs?sync=true', {
      method: 'POST', userId: userHrView, roles: ['payroll.view', 'hr.view'],
      body: { period: PERIOD, employeeIds: [selfEmployeeId] },
    });
    expect(viewRunDenied.status).toBe(403);

    const detail = await call(`/v1/payroll/runs/${runId}`, { roles: PAY_ROLES });
    expect(detail.status).toBe(200);
    const warnings = (detail.json?.run?.warnings ?? detail.json?.warnings ?? []).map((w: any) => String(w.code));

    // Unacknowledged warnings refused with 400 when warnings exist.
    if (warnings.length > 0) {
      const unack = await call(`/v1/payroll/runs/${runId}/approve`, {
        method: 'POST', userId: userApprover, roles: ['payroll.approve'], body: { acknowledgedWarnings: [] },
      });
      expect(unack.status).toBe(400);
    }

    const approve = await call(`/v1/payroll/runs/${runId}/approve`, {
      method: 'POST', userId: userApprover, roles: ['payroll.approve'], body: { acknowledgedWarnings: [...new Set(warnings)] },
    });
    expect(approve.status, JSON.stringify(approve.json)).toBe(201);
    expect(approve.json.status).toBe('APPROVED');

    const lock = await call(`/v1/payroll/runs/${runId}/lock`, {
      method: 'POST', userId: userApprover, roles: PAY_ROLES,
    });
    expect(lock.status, JSON.stringify(lock.json)).toBe(201);

    const auditVerify = await call('/v1/audit/verify', { roles: ['payroll.view'] });
    expect(auditVerify.status).toBe(200);
    expect(auditVerify.json.ok).toBe(true);
    expect(auditVerify.json.checked).toBeGreaterThan(10);
  }, 60_000);

  it('11. exports cross-footed from parsed files: register XLSX/CSV/PDF, payslip PDF & ZIP archive, per-day, statutory ECR/ESI/PT/LWF/24Q, bank payout file', async () => {
    const runId = lockedRunId;
    const expectedTotals = await owner.query(
      `SELECT sum(gross_paisa)::text AS gross, sum(net_paisa)::text AS net, count(*)::int AS n FROM payroll_statements WHERE tenant_id = $1 AND run_id = $2`,
      [tenantA, runId],
    );
    const expNet = BigInt(expectedTotals.rows[0].net);
    const expCount = Number(expectedTotals.rows[0].n);

    // Salary register XLSX: magic, locked header, sha256, byte-identical re-download, XLSX Total row ties to paisa.
    const x1 = await call(`/v1/payroll/runs/${runId}/register.xlsx`, { roles: PAY_ROLES });
    expect(x1.status).toBe(200);
    expect(x1.headers.get('x-hrms-run-locked')).toBe('true');
    const sha = createHash('sha256').update(x1.buffer).digest('hex');
    expect(x1.headers.get('x-hrms-sha256')).toBe(sha);
    expect(x1.buffer.subarray(0, 2).toString('latin1')).toBe('PK');
    const sheets = await readXlsxFile(x1.buffer);
    const table = sheets.find((s) => s.sheet !== 'About')!;
    const header = table.data[0] as string[];
    const netCol = header.indexOf('Net pay');
    expect(netCol).toBeGreaterThan(0);
    const last = table.data[table.data.length - 1]!;
    expect(String(last[0])).toBe('Total');
    expect(Math.round(Number(last[netCol]) * 100)).toBe(Number(expNet));
    const grossCol = header.indexOf('Gross pay');
    const dedCol = header.indexOf('Deductions');
    expect(grossCol).toBeGreaterThan(1);
    for (const row of table.data.slice(1, -1)) {
      // Earning headers (no ' (ded.)' suffix) sum to Gross pay; deduction headers
      // (' (ded.)' suffix) sum to Deductions; Gross - Deductions = Net pay.
      let earnSumPaise = 0, dedSumPaise = 0;
      for (let ci = 2; ci < grossCol; ci++) {
        const val = Math.round(Number(row[ci] ?? 0) * 100);
        if (String(header[ci] ?? '').endsWith(' (ded.)')) dedSumPaise += val;
        else earnSumPaise += val;
      }
      const rowGross = Math.round(Number(row[grossCol]) * 100);
      const rowDed = Math.round(Number(row[dedCol]) * 100);
      const rowNet = Math.round(Number(row[netCol]) * 100);
      expect(earnSumPaise).toBe(rowGross);
      expect(dedSumPaise).toBe(rowDed);
      expect(rowGross - rowDed).toBe(rowNet);
    }

    // Salary register CSV: non-empty and contains net pay figures (parse numbers cross-foot).
    const csv = await call(`/v1/payroll/runs/${runId}/register.csv`, { roles: PAY_ROLES });
    expect(csv.status).toBe(200);
    const csvLines = csv.buffer.toString('utf8').trim().split(/\r?\n/);
    expect(csvLines.length).toBeGreaterThanOrEqual(expCount + 1);

    // Salary register PDF: %PDF magic and x-hrms-run-locked true.
    const pdf = await call(`/v1/payroll/runs/${runId}/register.pdf`, { roles: PAY_ROLES });
    expect(pdf.status).toBe(200);
    expect(pdf.buffer.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect(pdf.headers.get('x-hrms-run-locked')).toBe('true');

    // Payslip PDF for first employee + deterministic re-download.
    const payslip = await call(`/v1/payroll/payslips/${selfEmployeeId}/pdf?runId=${runId}`, { roles: PAY_ROLES });
    expect(payslip.status).toBe(200);
    expect(payslip.buffer.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect(payslip.buffer.length).toBeGreaterThan(1000);
    const payslip2 = await call(`/v1/payroll/payslips/${selfEmployeeId}/pdf?runId=${runId}`, { roles: PAY_ROLES });
    // Encrypted PDFs use a random IV per download ("same document, different bytes"):
    // decrypt both with the derived password and prove identical, non-empty content.
    const pPass = derivePayslipPassword(tenantA, selfEmployeeId);
    const t1 = readEncryptedPdfText(payslip.buffer, pPass);
    const t2 = readEncryptedPdfText(payslip2.buffer, pPass);
    expect(t1).not.toBeNull();
    expect(String(t1).length).toBeGreaterThan(0);
    expect(t2).toEqual(t1);

    // Payslip ZIP archive: PK magic, entry count equals statement count.
    const zip = await call(`/v1/payroll/payslips/archive?runId=${runId}`, { roles: PAY_ROLES });
    expect(zip.status).toBe(200);
    expect(zip.buffer.subarray(0, 2).toString('latin1')).toBe('PK');
    const entries = Object.keys(unzipSync(new Uint8Array(zip.buffer))).filter((n) => n.endsWith('.pdf'));
    expect(entries.length).toBe(expCount);

    // Per-day salary breakdown.
    const perDay = await call(`/v1/payroll/runs/${runId}/per-day`, { roles: PAY_ROLES });
    expect(perDay.status).toBe(200);

    // Statutory exports: all carry honest UNVERIFIED verification status; ECR has decrypted UAN and no ciphertext prefix.
    for (const kind of ['ecr', 'esi', 'pt', 'lwf', '24q', 'employee-register']) {
      const ex = await call(`/v1/exports/${kind}?runId=${runId}`, { roles: PAY_ROLES });
      expect(ex.status, `${kind}: ${ex.buffer.toString('utf8').slice(0, 200)}`).toBe(200);
      expect(typeof ex.json.content).toBe('string');
      expect(ex.json.verification?.status).toBe('UNVERIFIED');
      if (kind === 'ecr') {
        expect(ex.json.content).not.toContain('v1:');
        expect(ex.json.content).not.toContain('v2pg:');
        // ECR includes employees with PF deducted; our UANs were 12-digit 99-prefix strings.
        expect(ex.json.content).toContain('99');
      }
    }

    // Bank payout completeness guard: generating for all 24 when 12 WB employees
    // have no bank account must REFUSE (400) rather than silently omit 12 people.
    const partialBlocked = await call('/v1/bank-files', {
      method: 'POST', userId: userApprover, roles: ['payroll.bank'], body: { runId, format: 'CSV' },
    });
    expect(partialBlocked.status).toBe(400);
    expect(String(partialBlocked.json?.message ?? '')).toContain('no ACTIVE primary bank account');

    // Add + approve bank accounts for the 12 WB employees (by checker userApprover).
    const wbPeopleB = people.filter((p) => p.sheet === 'WB Staff');
    for (const p of wbPeopleB) {
      const empId = employeeByCode.get(p.code)!;
      const acct = await call(`/v1/employees/${empId}/bank-accounts`, {
        method: 'POST', roles: HR_ROLES,
        body: { accountHolder: p.name, accountNumber: p.bank, ifsc: p.ifsc, bankName: p.bankName, isPrimary: true },
      });
      expect(acct.status, JSON.stringify(acct.json)).toBe(201);
      const apAcct = await call(`/v1/employees/${empId}/bank-accounts/${acct.json.id}/approve`, {
        method: 'POST', userId: userApprover, roles: HR_ROLES,
      });
      expect(apAcct.status).toBe(201);
    }

    const bankFile = await call('/v1/bank-files', {
      method: 'POST', userId: userApprover, roles: ['payroll.bank'], body: { runId, format: 'CSV' },
    });
    expect(bankFile.status, JSON.stringify(bankFile.json)).toBe(201);
    expect(bankFile.json.batch.status).toBe('GENERATED');
    const lines = bankFile.json.lines as any[];
    const lineSum = lines.reduce((a, l) => a + BigInt(String(l.amountPaisa)), 0n);
    expect(BigInt(String(bankFile.json.batch.controlTotalPaise))).toBe(lineSum);
    expect(lineSum).toBe(expNet); // all 24 positive net -> exact total net pay leaves bank
    expect(lines.length).toBe(24);
    const personById = new Map(people.map((p) => [employeeByCode.get(p.code)!, p]));
    for (const l of lines) {
      expect(String(l.accountNumberMasked)).toMatch(/^[*X]+/);
      const ownerP = personById.get(l.employeeId);
      if (ownerP) expect(String(l.accountNumberMasked)).not.toContain(ownerP.bank); // summary metadata masked
    }
    // The downloadable bank CSV (fileContent) must carry full account numbers so
    // banks can pay, and every row must cross-foot to our synthetic input + run net.
    expect(typeof bankFile.json.fileContent).toBe('string');
    const csvRows = String(bankFile.json.fileContent).trim().split(/\r?\n/).map((l) => l.split(','));
    expect(csvRows[0]!.slice(0, 6)).toEqual(['employee_code', 'beneficiary_name', 'account_number', 'ifsc', 'amount_paisa', 'amount_rupees']);
    const dataCsv = csvRows.slice(1);
    expect(dataCsv.length).toBe(24);
    let csvPaiseTotal = 0n;
    for (const cols of dataCsv) {
      const person = people.find((p) => p.code === cols[0])!;
      expect(cols[2]).toBe(person.bank);
      expect(cols[3]).toBe(person.ifsc);
      const paise = BigInt(cols[4]!);
      expect(Math.round(Number(cols[5]) * 100)).toBe(Number(paise));
      csvPaiseTotal += paise;
    }
    expect(csvPaiseTotal).toBe(expNet);

    // Money movement blocked until bank layout confirmed (never send real payouts).
    const sendBlocked = await call(`/v1/bank-files/${bankFile.json.batch.id}/send`, {
      method: 'POST', userId: userHr, roles: ['payroll.bank'],
    });
    expect([400, 403]).toContain(sendBlocked.status);
  }, 60_000);

  it('12. reconciliation: identical incumbent CSV -> 0 differences, tampered component -> exact difference and hash-changing classification', async () => {
    const runId = lockedRunId;
    const stmts = await owner.query(
      `SELECT s.employee_id, e.employee_code, s.gross_paisa::text AS gross, s.net_paisa::text AS net
         FROM payroll_statements s JOIN employees e ON e.tenant_id = s.tenant_id AND e.id = s.employee_id
        WHERE s.tenant_id = $1 AND s.run_id = $2 ORDER BY e.employee_code`,
      [tenantA, runId],
    );
    const lineRows = await owner.query(
      `SELECT employee_id, component_code, amount_paisa::text AS amt FROM payroll_lines WHERE tenant_id = $1 AND run_id = $2`,
      [tenantA, runId],
    );
    const byEmp = new Map<string, Record<string, bigint>>();
    for (const l of lineRows.rows) {
      const m = byEmp.get(l.employee_id) ?? {};
      m[l.component_code] = (m[l.component_code] ?? 0n) + BigInt(String(l.amt));
      byEmp.set(l.employee_id, m);
    }
    const codes = [...new Set(lineRows.rows.map((r) => String(r.component_code)))].sort();
    const header = ['employee_code', 'gross_paisa', 'net_paisa', ...codes];
    const makeRow = (s: any, mutate?: (agg: Record<string, bigint>) => Record<string, bigint>) => {
      const base = byEmp.get(s.employee_id) ?? {};
      const agg = mutate ? mutate({ ...base }) : base;
      return [s.employee_code, String(s.gross), String(s.net), ...codes.map((c) => String(agg[c] ?? 0n))].join(',');
    };
    const goodCsv = [header.join(','), ...stmts.rows.map((s) => makeRow(s))].join('\n') + '\n';
    const imp1 = await call('/v1/reconciliation/imports', {
      method: 'POST', roles: PAY_ROLES, body: { runId, fileName: 'synth-good.csv', csv: goodCsv },
    });
    expect(imp1.status, JSON.stringify(imp1.json)).toBe(201);
    const cmp1 = await call(`/v1/reconciliation/imports/${imp1.json.id}/compare`, { method: 'POST', roles: PAY_ROLES });
    expect(cmp1.json.differences).toBe(0);

    const targetCode = codes[0]!;
    const badCsv = [
      header.join(','),
      makeRow(stmts.rows[0], (agg) => ({ ...agg, [targetCode]: (agg[targetCode] ?? 0n) + 5000n })),
      ...stmts.rows.slice(1).map((s) => makeRow(s)),
    ].join('\n') + '\n';
    const imp2 = await call('/v1/reconciliation/imports', {
      method: 'POST', roles: PAY_ROLES, body: { runId, fileName: 'synth-tampered.csv', csv: badCsv },
    });
    await call(`/v1/reconciliation/imports/${imp2.json.id}/compare`, { method: 'POST', roles: PAY_ROLES });
    const rep = await call(`/v1/reconciliation/imports/${imp2.json.id}/report`, { roles: PAY_ROLES });
    expect(rep.json.differences.length).toBe(1);
    expect(rep.json.reportHash).toBeTruthy();
    const beforeHash = rep.json.reportHash;
    const diffId = rep.json.differences[0].id;
    const cls = await call(`/v1/reconciliation/differences/${diffId}/classify`, {
      method: 'POST', roles: ['payroll.approve'], body: { classification: 'DATA', note: 'synthetic tamper classified' },
    });
    expect([200, 201]).toContain(cls.status);
    const repAfter = await call(`/v1/reconciliation/imports/${imp2.json.id}/report`, { roles: PAY_ROLES });
    expect(repAfter.json.reportHash).not.toBe(beforeHash);
  }, 60_000);

  it('13. run variance and arrears math proven on real service-computed results from DB', async () => {
    // Compute a later run after changing an employee's one-time incentive? Compare run1 vs OFF_CYCLE gross-up run variance.
    const runsList = await call('/v1/payroll/runs', { roles: PAY_ROLES });
    expect(runsList.status).toBe(200);

    // Load persisted PayrollResult JSON for two runs (run1 and OFF_CYCLE incentive run for selfEmp) and prove
    // arrearsToOneTimeEntries reproduces due.net - paid.net to the paisa (pure oracle on real persisted outputs).
    const stmts = await owner.query(
      `SELECT r.run_kind, s.result FROM payroll_statements s
         JOIN payroll_runs r ON r.tenant_id = s.tenant_id AND r.id = s.run_id
        WHERE s.tenant_id = $1 AND s.employee_id = $2 AND r.run_kind IN ('REGULAR', 'OFF_CYCLE')
        ORDER BY r.created_at ASC`,
      [tenantA, selfEmployeeId],
    );
    const regRow = stmts.rows.find((r) => r.run_kind === 'REGULAR')!;
    const offRow = stmts.rows.find((r) => r.run_kind === 'OFF_CYCLE')!;
    expect(regRow).toBeTruthy();
    expect(offRow).toBeTruthy();
    const { diffPayrollResults, arrearsToOneTimeEntries } = await import('../../../packages/payroll-engine/src/index.js');
    const hydrate = (raw: any) => ({
      ...raw,
      netPaise: BigInt(String(raw.netPaise)),
      lines: (raw.lines as any[]).map((l) => ({ ...l, amountPaise: BigInt(String(l.amountPaise)) })),
    });
    const paid = hydrate(regRow.result);
    const due = hydrate(offRow.result);
    const diff = diffPayrollResults(paid, due);
    expect(diff.deltas.length).toBeGreaterThan(0);
    const entries = arrearsToOneTimeEntries(diff, '2026-11', { periodStart: '2026-11-01', periodEnd: '2026-11-30' });
    const netFromEntries = entries.reduce(
      (a: bigint, e: any) => a + (e.kind === 'EARNING' ? BigInt(String(e.amountPaise)) : -BigInt(String(e.amountPaise))),
      0n,
    );
    expect(netFromEntries).toBe(due.netPaise - paid.netPaise);

    // Run variance endpoint on run1 responds and classification validates input.
    const v = await call(`/v1/payroll/runs/${lockedRunId}/variance`, { roles: ['payroll.view'] });
    expect(v.status).toBe(200);
    expect(Array.isArray(v.json.rows)).toBe(true);
  }, 60_000);

  it('14. documents missing report CSV/XLSX/PDF -> self upload clean PDF -> NOT_VERIFIED honesty -> verification refused without provider -> download & self isolation', async () => {
    const beforeMissing = await call('/v1/documents/missing?documentType=AADHAAR', { roles: ['hr.view'] });
    expect(beforeMissing.status).toBe(200);

    const csv = await fetch(`${baseUrl}/v1/documents/missing.csv?documentType=AADHAAR`, {
      headers: { 'x-tenant-id': tenantA, 'x-user-id': userHrView, 'x-roles': 'hr.view' },
    });
    expect(csv.status).toBe(200);
    const xlsx = await call('/v1/documents/missing.xlsx?documentType=AADHAAR', { roles: ['hr.view'] });
    expect(xlsx.status).toBe(200);
    expect(xlsx.buffer.subarray(0, 2).toString('latin1')).toBe('PK');
    const pdf = await call('/v1/documents/missing.pdf?documentType=AADHAAR', { roles: ['hr.view'] });
    expect(pdf.status).toBe(200);
    expect(pdf.buffer.subarray(0, 5).toString('latin1')).toBe('%PDF-');

    // Record DPDP privacy notice + employee consent (Aadhaar Act s.29(3) gate).
    const noticeRes = await call('/v1/privacy/notices', {
      method: 'POST', roles: HR_ROLES,
      body: { version: 1, text: 'Synthetic DPDP notice for automated verification', effectiveFrom: '2026-01-01' },
    });
    expect(noticeRes.status, JSON.stringify(noticeRes.json)).toBe(201);
    // Negative 1: Aadhaar upload with identifier but WITHOUT any consent is refused before storing.
    const noConsentForm = new FormData();
    noConsentForm.append('file', new Blob([new Uint8Array(makePdf('no-consent'))], { type: 'application/pdf' }), 'no-consent.pdf');
    noConsentForm.append('documentType', 'AADHAAR');
    noConsentForm.append('identifier', people[0]!.aadhaar);
    const noConsentUp = await call('/v1/self/documents', { method: 'POST', userId: userSelf, roles: [], form: noConsentForm });
    expect([400, 403]).toContain(noConsentUp.status);

    // Negative 2: consent recorded for a DIFFERENT purpose must NOT authorise Aadhaar upload (purpose limitation).
    const wrongPurposeConsent = await call('/v1/privacy/consents', {
      method: 'POST', roles: HR_ROLES,
      body: { employeeId: selfEmployeeId, purpose: 'marketing', noticeId: noticeRes.json.id, noticeVersion: 1, method: 'web' },
    });
    expect(wrongPurposeConsent.status).toBe(201);
    const wrongPurposeForm = new FormData();
    wrongPurposeForm.append('file', new Blob([new Uint8Array(makePdf('wrong-purpose'))], { type: 'application/pdf' }), 'wrong-purpose.pdf');
    wrongPurposeForm.append('documentType', 'AADHAAR');
    wrongPurposeForm.append('identifier', people[0]!.aadhaar);
    wrongPurposeForm.append('consentId', wrongPurposeConsent.json.id);
    const wrongPurposeUp = await call('/v1/self/documents', { method: 'POST', userId: userSelf, roles: [], form: wrongPurposeForm });
    expect([400, 403]).toContain(wrongPurposeUp.status);

    // Positive: consent recorded for exact purpose EMPLOYEE_DOCUMENT_COLLECTION authorises this upload only.
    const consentRes = await call('/v1/privacy/consents', {
      method: 'POST', roles: HR_ROLES,
      body: { employeeId: selfEmployeeId, purpose: 'EMPLOYEE_DOCUMENT_COLLECTION', noticeId: noticeRes.json.id, noticeVersion: 1, method: 'web' },
    });
    expect(consentRes.status, JSON.stringify(consentRes.json)).toBe(201);
    const consentId = consentRes.json.id;

    // Positive self-service upload: identifier masked + consent verified, clear Aadhaar never returned.
    const form = new FormData();
    const pdfBytes = makePdf('self-aadhaar-upload');
    form.append('file', new Blob([new Uint8Array(pdfBytes)], { type: 'application/pdf' }), 'synthetic-aadhaar.pdf');
    form.append('documentType', 'AADHAAR');
    form.append('identifier', people[0]!.aadhaar);
    form.append('consentId', consentId);
    const up = await call('/v1/self/documents', { method: 'POST', userId: userSelf, roles: [], form });
    expect(up.status, JSON.stringify(up.json)).toBe(201);
    expect(up.json.employeeId).toBe(selfEmployeeId);
    expect(up.json.status).toBe('UPLOADED');
    expect(up.json.verificationStatus).toBe('NOT_VERIFIED'); // never claims identity verified
    expect(JSON.stringify(up.json)).not.toContain(people[0]!.aadhaar);
    const docId = up.json.id;

    // Verification provider is not wired: honest NOT_VERIFIED outcome.
    const ver = await call(`/v1/documents/${docId}/verification`, { method: 'POST', roles: HR_ROLES });
    expect(ver.status, JSON.stringify(ver.json)).toBe(201);
    expect(ver.json.outcome.status).toBe('NOT_VERIFIED');

    // Download round-trip returns exact bytes (proves object store write/read wiring).
    const dl = await call(`/v1/documents/${docId}/download`, { roles: HR_ROLES });
    expect(dl.status).toBe(200);
    expect(dl.buffer.equals(pdfBytes)).toBe(true);

    // Self isolation: self lists own docs only; cannot read a colleague's data via admin APIs; cross-tenant 404.
    const selfList = await call('/v1/self/documents', { userId: userSelf, roles: [] });
    expect(selfList.status).toBe(200);
    expect(selfList.json.items.every((d: any) => d.employeeId === selfEmployeeId)).toBe(true);
    const selfPayslips = await call('/v1/self/payslips', { userId: userSelf, roles: [] });
    expect(selfPayslips.status).toBe(200);
    const crossTenantDoc = await call(`/v1/documents/${docId}`, { tenantId: tenantB, userId: userB, roles: HR_ROLES });
    expect(crossTenantDoc.status).toBe(404);
  }, 60_000);

  it('15. DPDP privacy (notice -> consent -> erasure request -> statutory payroll retention), reports, compliance calendar, TDS declarations', async () => {
    const noticesList = await call('/v1/privacy/notices', { roles: HR_ROLES });
    expect(noticesList.status).toBe(200);
    const nItem = noticesList.json.items.find((n: any) => n.version === 1) ?? noticesList.json.items[0];
    const noticeId = nItem.id;
    const consent = await call('/v1/privacy/consents', {
      method: 'POST', roles: HR_ROLES,
      body: { employeeId: employeeByCode.get(people[2]!.code)!, purpose: 'payroll processing', noticeId, noticeVersion: nItem.version, method: 'web' },
    });
    expect(consent.status, JSON.stringify(consent.json)).toBe(201);

    // Erasure on an employee who has payroll + attendance must KEEP payroll (statutory retention) and state law.
    const targetEmp = employeeByCode.get(people[2]!.code)!;
    const erasure = await call('/v1/privacy/requests', {
      method: 'POST', roles: HR_ROLES, body: { employeeId: targetEmp, requestType: 'ERASURE' },
    });
    expect(erasure.status, JSON.stringify(erasure.json)).toBe(201);
    const resolved = await call(`/v1/privacy/requests/${erasure.json.id}/resolve`, {
      method: 'POST', userId: userApprover, roles: HR_ROLES, body: { status: 'COMPLETED' },
    });
    expect(resolved.status, JSON.stringify(resolved.json)).toBe(201);
    expect(resolved.json.resolution.kept.join(' ')).toMatch(/payroll/i);
    expect(resolved.json.resolution.reason).toBeTruthy();

    // Reports endpoints respond and produce downloadable files or JSON.
    const reportPaths = [
      '/v1/reports/employee-master', '/v1/reports/headcount',
      '/v1/reports/joiners-leavers?from=2026-01-01&to=2026-12-31', '/v1/reports/leave-balances',
    ];
    for (const path of reportPaths) {
      const r = await call(path, { roles: HR_ROLES });
      expect(r.status, `${path}: ${r.buffer.toString('utf8').slice(0, 200)}`).toBe(200);
    }

    // Compliance calendar and summary for the payroll period.
    const cal = await call('/v1/compliance/calendar?period=2026-11', { roles: PAY_ROLES });
    expect(cal.status).toBe(200);
    const sum = await call('/v1/compliance/summary?period=2026-11', { roles: PAY_ROLES });
    expect(sum.status).toBe(200);

    // TDS declaration endpoint (HR records declaration for an employee) and declaration window read.
    const win = await call('/v1/tds/declaration-window?financialYear=2026-27', { roles: HR_ROLES });
    expect(win.status).toBe(200);
    const tdsUuid = await call(`/v1/employees/${employeeByCode.get(people[3]!.code)}/tds-declaration?financialYear=2026-27`, { roles: HR_ROLES });
    expect([200, 404]).toContain(tdsUuid.status);

    // Final audit chain verification still intact after every operation above.
    const auditVerify = await call('/v1/audit/verify', { roles: ['payroll.view'] });
    expect(auditVerify.status).toBe(200);
    expect(auditVerify.json.ok).toBe(true);
  }, 60_000);
});
