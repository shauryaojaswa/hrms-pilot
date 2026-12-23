/**
 * THE SALARY REGISTER IMPORT, PREVIEWED AND THEN COMMITTED (O5).
 *
 * Proves, over HTTP and against a real Postgres:
 *
 *   1. a preview without `validFrom` is refused and writes nothing - an
 *      effective date is never invented;
 *   2. the preview writes NO salary version, and converts the sheet's rupees
 *      to paise exactly (`15000` -> `1500000`, `15,000.50` -> `1500050`, with
 *      no float error);
 *   3. the commit creates exactly ONE effective-dated salary version per
 *      eligible employee, and every component in the version has a monthly
 *      amount;
 *   4. a second commit answers `alreadyCommitted` and writes nothing;
 *   5. a fresh preview of the SAME file after the commit is UNCHANGED for
 *      every committed row, and committing it adds ZERO versions - the
 *      brief's acceptance criterion, asserted on the version count;
 *   6. an unknown employee code is REJECT and is never written;
 *   7. the batch is the tenant's own (another tenant gets a 404), and this
 *      lane cannot read an onboarding-workbook batch;
 *   8. roles are enforced: hr.view may read, not preview or commit;
 *   9. the preview and the commit are audited.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import express from 'express';
import pg from 'pg';
import writeXlsxFile from 'write-excel-file/node';
import type { Row } from 'write-excel-file/node';
import { AppModule } from '../src/app.module.js';
import { testUserId } from './test-ids.js';

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const owner = new pg.Client({ connectionString: OWNER_URL });

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

let app: INestApplication;
let baseUrl: string;
let tenantA: string;
let tenantB: string;
let userA: string;
let userB: string;
let employee1: string;
let employee2: string;
let importId: string;
let secondImportId: string;

const HEADERS: Row = ['Emp Code', 'Basic + DA', 'HRA', 'Mobile'];

async function salaryWorkbook(rows: Row[]): Promise<Buffer> {
  return writeXlsxFile([HEADERS, ...rows], { sheet: 'Salary Register' }).toBuffer();
}

/** The register the tests import: one of every outcome. */
function registerRows(): Row[] {
  return [
    // CREATE: a number and two text amounts ("5,000.00" is 500000 paise).
    ['SAL-1', 15000, '5,000.00', 1000],
    // UPDATE: a text amount with paise ("15,000.50" is 1500050, not 1500051).
    ['SAL-2', '15,000.50', null, null],
    // REJECT: not an amount at all.
    ['SAL-3', 'abc', null, null],
    // REJECT: a code but no amount.
    ['SAL-4', null, null, null],
    // REJECT: nobody here has that code - it is never created.
    ['UNKNOWN-9', 1000, null, null],
    // REJECT: amounts but no code.
    [null, 1000, null, null],
    // A blank row is skipped, not reported.
    [null, null, null, null],
  ];
}

async function call(
  path: string,
  opts: {
    method?: string;
    body?: unknown;
    raw?: Buffer;
    contentType?: string;
    tenantId?: string;
    userId?: string;
    roles?: string[];
    headers?: Record<string, string>;
  } = {},
): Promise<{ status: number; json: any }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method: opts.method ?? 'GET',
    headers: {
      'content-type': opts.contentType ?? 'application/json',
      'x-tenant-id': opts.tenantId ?? tenantA,
      'x-user-id': opts.userId ?? userA,
      'x-roles': (opts.roles ?? ['hr.view', 'hr.write']).join(','),
      ...(opts.headers ?? {}),
    },
    body: opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body)),
  });
  const text = await response.text();
  let json: any = null;
  if (text.length > 0) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { status: response.status, json };
}

async function salaryVersionCount(): Promise<number> {
  const result = await owner.query(
    `SELECT count(*)::int AS c FROM employee_salary_versions WHERE tenant_id = $1`,
    [tenantA],
  );
  return result.rows[0].c;
}

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_salimp_a_${Date.now()}`])).rows[0].id;
  tenantB = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_salimp_b_${Date.now()}`])).rows[0].id;
  userA = testUserId(tenantA, 1);
  userB = testUserId(tenantB, 1);

  const employees = await owner.query(
    `INSERT INTO employees (tenant_id, employee_code, full_name)
     VALUES ($1, 'SAL-1', 'Salary One'), ($1, 'SAL-2', 'Salary Two'),
            ($1, 'SAL-3', 'Salary Three'), ($1, 'SAL-4', 'Salary Four')
     RETURNING id, employee_code`,
    [tenantA],
  );
  const byCode = new Map<string, string>(employees.rows.map((row: any) => [row.employee_code, row.id]));
  employee1 = byCode.get('SAL-1')!;
  employee2 = byCode.get('SAL-2')!;

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  app.use(express.json({ limit: '2mb' }));
  app.use(express.raw({ type: XLSX, limit: '20mb' }));
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;

  // SAL-2 already draws a salary: the import must REPLACE it with a new
  // version (closing this one), never overwrite it.
  const seeded = await call(`/v1/employees/${employee2}/salary-versions`, {
    method: 'POST',
    body: {
      ctcPaise: '14400000',
      validFrom: '2026-01-01',
      components: {
        components: [
          { code: 'BASIC', name: 'Basic', kind: 'EARNING', source: 'FIXED', rounding: 'PAISE_HALF_UP', prorate: true, balancing: false, character: 'BASIC', exemptUnder: 'NONE' },
          { code: 'HRA', name: 'HRA', kind: 'EARNING', source: 'FIXED', rounding: 'PAISE_HALF_UP', prorate: true, balancing: false, character: 'HOUSE_ACCOMMODATION', exemptUnder: 'HRA' },
        ],
        monthly: { BASIC: '1000000', HRA: '200000' },
      },
    },
  });
  expect(seeded.status, JSON.stringify(seeded.json)).toBe(201);
}, 120_000);

afterAll(async () => {
  await app?.close();
  await owner.query('SELECT purge_tenant($1)', [tenantA]).catch(() => undefined);
  await owner.query('SELECT purge_tenant($1)', [tenantB]).catch(() => undefined);
  await owner.end();
}, 120_000);

describe('the salary register import', () => {
  it('refuses a preview without validFrom, and writes nothing', async () => {
    const file = await salaryWorkbook([['SAL-1', 15000, 5000, 1000]]);
    const before = await salaryVersionCount();
    const res = await call('/v1/salary-imports', {
      method: 'POST',
      raw: file,
      contentType: XLSX,
    });
    expect(res.status).toBe(400);
    expect(String(res.json?.message ?? '')).toMatch(/validFrom/);
    expect(await salaryVersionCount()).toBe(before);
    const batches = await owner.query(
      `SELECT count(*)::int AS c FROM employee_import_batches WHERE tenant_id = $1`,
      [tenantA],
    );
    expect(batches.rows[0].c).toBe(0);
  });

  it('previews with exact paise and writes no salary version', async () => {
    const before = await salaryVersionCount();
    const file = await salaryWorkbook(registerRows());
    const res = await call('/v1/salary-imports?validFrom=2026-12-01', {
      method: 'POST',
      raw: file,
      contentType: XLSX,
      headers: { 'x-file-name': 'salary-register.xlsx' },
    });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    importId = res.json.importId;
    expect(importId).toBeTruthy();
    expect(res.json.status).toBe('PREVIEWED');
    expect(res.json.counts).toEqual({
      create: 1, // SAL-1
      update: 1, // SAL-2 (different amounts from the seeded version)
      unchanged: 0,
      needsDecision: 0,
      rejected: 4, // SAL-3, SAL-4, UNKNOWN-9, no code
    });

    // The preview wrote NO salary version.
    expect(await salaryVersionCount()).toBe(before);

    const byCode = new Map<string, any>(res.json.rows.map((row: any) => [row.employeeCode, row]));
    expect(byCode.get('SAL-1').outcome).toBe('CREATE');
    expect(byCode.get('SAL-1').monthly).toEqual({
      BASIC: '1500000',
      HRA: '500000',
      SPECIAL_ALLOWANCE: '100000',
    });
    // (1500000 + 500000 + 100000) x 12, as an integer.
    expect(byCode.get('SAL-1').ctcPaise).toBe('25200000');
    expect(byCode.get('SAL-2').outcome).toBe('UPDATE');
    expect(byCode.get('SAL-2').monthly).toEqual({ BASIC: '1500050' });
    expect(byCode.get('SAL-3').reason).toBe('SALARY_AMOUNT_INVALID');
    expect(byCode.get('SAL-4').reason).toBe('NO_SALARY_AMOUNTS');
    expect(byCode.get('UNKNOWN-9').reason).toBe('EMPLOYEE_NOT_FOUND');
    expect(res.json.rows.find((row: any) => row.employeeCode === null).reason).toBe('CODE_MISSING');

    // The workbook itself is not stored - only its hash - and the batch is
    // this lane's own source.
    const batch = await owner.query(
      `SELECT source, file_sha256, file_name, mappings FROM employee_import_batches WHERE tenant_id = $1 AND id = $2`,
      [tenantA, importId],
    );
    expect(batch.rows[0].source).toBe('SALARY_REGISTER');
    expect(batch.rows[0].file_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(batch.rows[0].file_name).toBe('salary-register.xlsx');
    expect(batch.rows[0].mappings.validFrom).toBe('2026-12-01');

    // Nothing was written for the unknown code.
    const unknown = await owner.query(
      `SELECT count(*)::int AS c FROM employee_salary_versions v
         JOIN employees e ON e.tenant_id = v.tenant_id AND e.id = v.employee_id
        WHERE v.tenant_id = $1 AND e.employee_code = 'UNKNOWN-9'`,
      [tenantA],
    );
    expect(unknown.rows[0].c).toBe(0);
  });

  it('commits exactly one salary version per eligible employee', async () => {
    const res = await call(`/v1/salary-imports/${importId}/commit`, {
      method: 'POST',
      headers: { 'idempotency-key': 'salary-commit-once' },
    });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    expect(res.json.alreadyCommitted).toBe(false);
    expect(res.json.committed.created).toBe(1);
    expect(res.json.committed.updated).toBe(1);
    expect(res.json.committed.failed).toBe(0);
    expect(res.json.versions).toHaveLength(2);

    // The seeded version, SAL-2's new one, and SAL-1's only one.
    const versions = await owner.query(
      `SELECT employee_id, ctc_paisa::text AS ctc, components,
              valid_from::text AS valid_from, valid_to::text AS valid_to
         FROM employee_salary_versions
        WHERE tenant_id = $1
        ORDER BY employee_id, valid_from`,
      [tenantA],
    );
    expect(versions.rows).toHaveLength(3);

    const forEmployee1 = versions.rows.filter((row: any) => row.employee_id === employee1);
    expect(forEmployee1).toHaveLength(1);
    expect(forEmployee1[0].components.monthly).toEqual({
      BASIC: '1500000',
      HRA: '500000',
      SPECIAL_ALLOWANCE: '100000',
    });
    expect(forEmployee1[0].ctc).toBe('25200000');
    expect(forEmployee1[0].valid_from).toBe('2026-12-01');
    // Every FIXED component of the version has a monthly amount: the salary
    // version validator refuses anything else.
    for (const component of forEmployee1[0].components.components) {
      expect(forEmployee1[0].components.monthly[component.code]).toBeDefined();
    }

    // SAL-2 got a SECOND version; the old one is closed the day before it.
    const forEmployee2 = versions.rows.filter((row: any) => row.employee_id === employee2);
    expect(forEmployee2).toHaveLength(2);
    expect(forEmployee2[0].valid_from).toBe('2026-01-01');
    expect(forEmployee2[0].valid_to).toBe('2026-11-30');
    expect(forEmployee2[1].valid_from).toBe('2026-12-01');
    expect(forEmployee2[1].valid_to).toBeNull();
    expect(forEmployee2[1].components.monthly).toEqual({ BASIC: '1500050' });
  });

  it('does not write again: a second commit answers alreadyCommitted', async () => {
    const before = await salaryVersionCount();
    const res = await call(`/v1/salary-imports/${importId}/commit`, { method: 'POST' });
    expect(res.status).toBe(201);
    expect(res.json.alreadyCommitted).toBe(true);
    expect(await salaryVersionCount()).toBe(before);
  });

  it('re-imports the same file as UNCHANGED and creates no second version', async () => {
    const file = await salaryWorkbook(registerRows());
    const preview = await call('/v1/salary-imports?validFrom=2026-12-01', {
      method: 'POST',
      raw: file,
      contentType: XLSX,
    });
    expect(preview.status, JSON.stringify(preview.json)).toBe(201);
    secondImportId = preview.json.importId;
    // The two committed rows are now UNCHANGED; the rejects stay rejects.
    expect(preview.json.counts.create).toBe(0);
    expect(preview.json.counts.update).toBe(0);
    expect(preview.json.counts.unchanged).toBe(2);

    const before = await salaryVersionCount();
    const commit = await call(`/v1/salary-imports/${secondImportId}/commit`, { method: 'POST' });
    expect(commit.status, JSON.stringify(commit.json)).toBe(201);
    expect(commit.json.committed.created).toBe(0);
    expect(commit.json.committed.updated).toBe(0);
    expect(await salaryVersionCount()).toBe(before);
  });

  it('accepts the workbook as base64 JSON with validFrom in the body', async () => {
    const file = await salaryWorkbook([['SAL-1', 15000, '5,000.00', 1000]]);
    const res = await call('/v1/salary-imports', {
      method: 'POST',
      body: { workbook: file.toString('base64'), validFrom: '2026-12-01' },
    });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    // SAL-1's committed salary is exactly this: nothing to change.
    expect(res.json.counts.unchanged).toBe(1);
  });

  it("does not leak another tenant's batch", async () => {
    const res = await call(`/v1/salary-imports/${importId}`, {
      tenantId: tenantB,
      userId: userB,
      roles: ['hr.view'],
    });
    expect(res.status).toBe(404);
  });

  it('cannot read an onboarding-workbook batch', async () => {
    const other = await owner.query(
      `INSERT INTO employee_import_batches (tenant_id, source, file_sha256, created_by)
       VALUES ($1, 'ONBOARDING_WORKBOOK', 'deadbeef', $2) RETURNING id`,
      [tenantA, userA],
    );
    const res = await call(`/v1/salary-imports/${other.rows[0].id}`, { roles: ['hr.view'] });
    expect(res.status).toBe(404);
  });

  it('enforces roles: hr.view reads, but cannot preview or commit', async () => {
    const preview = await call('/v1/salary-imports?validFrom=2026-12-01', {
      method: 'POST',
      raw: await salaryWorkbook([['SAL-1', 15000, 5000, 1000]]),
      contentType: XLSX,
      roles: ['hr.view'],
    });
    expect(preview.status).toBe(403);
    const commit = await call(`/v1/salary-imports/${importId}/commit`, {
      method: 'POST',
      roles: ['hr.view'],
    });
    expect(commit.status).toBe(403);
  });

  it('audits the preview and the commit', async () => {
    const audit = await owner.query(
      `SELECT DISTINCT action FROM audit_log
        WHERE tenant_id = $1 AND action LIKE 'salary_import.%'
        ORDER BY action`,
      [tenantA],
    );
    expect(audit.rows.map((row: any) => row.action)).toEqual([
      'salary_import.committed',
      'salary_import.previewed',
    ]);
  });
});
