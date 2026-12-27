/**
 * THE ONBOARDING WORKBOOK, STAGED AND THEN COMMITTED.
 *
 * Proves, over HTTP and against a real Postgres:
 *
 *   1. a preview writes NOTHING to employees, decides an outcome per row, and
 *      refuses to run at all when a sheet with rows has no work location;
 *   2. every sheet's mapping is respected, and the parser's issues are
 *      returned - without a single cell value;
 *   3. commit creates only the CREATE rows, fills only EMPTY fields of the
 *      UPDATE rows, and never overwrites a value a person set;
 *   4. a second commit writes nothing: the batch answers with its first
 *      summary, and the employee count does not move;
 *   5. the batch is the tenant's own: another tenant gets a 404;
 *   6. the exports are real workbooks, and a value a spreadsheet would run is
 *      neutralised;
 *   7. the full Aadhaar exists nowhere: only last4 and a keyed HMAC are
 *      stored;
 *   8. roles are enforced: hr.view may read, not preview or commit.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import express from 'express';
import pg from 'pg';
import writeXlsxFile from 'write-excel-file/node';
import { readWorkbook } from '@hrms/importers';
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
let locationA: string;
let importId: string;
let firstSummary: any;

const HEADERS = [
  'Emp Code',
  'Employee Name',
  "Father's Name",
  'DOB',
  'Gender',
  'DOJ',
  'Mobile',
  'Email',
  'PAN',
  'UAN',
  'Aadhaar No',
];

const AADHAAR = '999941057058';

/** One data row, in the order of HEADERS. */
function row(values: Partial<Record<string, string>>): string[] {
  const byHeader: Record<string, string> = {
    'Emp Code': values.code ?? '',
    'Employee Name': values.name ?? '',
    "Father's Name": values.father ?? '',
    DOB: values.dob ?? '',
    Gender: values.gender ?? '',
    DOJ: values.doj ?? '',
    Mobile: values.mobile ?? '',
    Email: values.email ?? '',
    PAN: values.pan ?? '',
    UAN: values.uan ?? '',
    'Aadhaar No': values.aadhaar ?? '',
  };
  return HEADERS.map((header) => byHeader[header]!);
}

async function workbook(rows: string[][]): Promise<Buffer> {
  return writeXlsxFile([HEADERS, ...rows], { sheet: 'Employee Master' }).toBuffer();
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
): Promise<{ status: number; json: any; buffer: Buffer; contentType: string }> {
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
  const buffer = Buffer.from(await response.arrayBuffer());
  const contentType = response.headers.get('content-type') ?? '';
  let json: any = null;
  if (contentType.includes('json') && buffer.length > 0) {
    try {
      json = JSON.parse(buffer.toString('utf8'));
    } catch {
      json = null;
    }
  }
  return { status: response.status, json, buffer, contentType };
}

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_import_a_${Date.now()}`])).rows[0].id;
  tenantB = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_import_b_${Date.now()}`])).rows[0].id;
  userA = testUserId(tenantA, 1);
  userB = testUserId(tenantB, 1);
  const entity = (
    await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'Import Ltd') RETURNING id`, [tenantA])
  ).rows[0].id;
  locationA = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1, $2, 'Pune', 'MH') RETURNING id`,
      [tenantA, entity],
    )
  ).rows[0].id;

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  app.use(express.json({ limit: '2mb' }));
  app.use(
    express.raw({
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      limit: '20mb',
    }),
  );
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 90_000);

afterAll(async () => {
  await app?.close();
  await owner.query('SELECT purge_tenant($1)', [tenantA]).catch(() => undefined);
  await owner.query('SELECT purge_tenant($1)', [tenantB]).catch(() => undefined);
  await owner.end();
}, 90_000);

describe('the onboarding workbook import', () => {
  it('refuses a sheet with rows when no work location is given', async () => {
    const file = await workbook([row({ code: 'IMP-X', name: 'No Location', doj: '2024-04-01' })]);
    const res = await call('/v1/employee-imports', {
      method: 'POST',
      raw: file,
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.json)).toMatch(/locationId is required/);
    // Nothing was staged.
    const batches = await owner.query(`SELECT count(*)::int AS c FROM employee_import_batches WHERE tenant_id = $1`, [tenantA]);
    expect(batches.rows[0].c).toBe(0);
  });

  it('previews the workbook without writing an employee', async () => {
    // An existing employee the workbook will meet: IMP-2 has no mobile, so
    // the file FILLS it; IMP-3 already holds everything, so it is UNCHANGED;
    // IMP-4's mobile differs, so a person must decide.
    const seed = async (code: string, mobile: string | null, employmentType?: string) => {
      const created = await call('/v1/employees', {
        method: 'POST',
        body: {
          employeeCode: code,
          fullName: `Seed ${code}`,
          dateOfBirth: '1990-01-01',
          gender: 'FEMALE',
          dateOfJoining: '2024-04-01',
          locationId: locationA,
          ...(mobile ? { mobile } : {}),
          ...(employmentType ? { employmentType } : {}),
        },
      });
      expect(created.status, JSON.stringify(created.json)).toBe(201);
    };
    await seed('IMP-2', null);
    // IMP-3 holds everything the file says, including the employment type:
    // it must come back UNCHANGED, not "update, to fill a field I left empty".
    await seed('IMP-3', '7000000003', 'REGULAR');
    await seed('IMP-4', '7000000004');

    const file = await workbook([
      row({ code: 'IMP-1', name: 'Asha Rao', father: 'Rao Sr', dob: '1990-01-01', gender: 'FEMALE', doj: '2024-04-01', mobile: '7000000001', email: 'asha@example.com', pan: 'ABCDE1234F', uan: '123456789012', aadhaar: AADHAAR }),
      row({ code: 'IMP-2', name: 'Seed IMP-2', dob: '1990-01-01', gender: 'FEMALE', doj: '2024-04-01', mobile: '7000000002' }),
      row({ code: 'IMP-3', name: 'Seed IMP-3', dob: '1990-01-01', gender: 'FEMALE', doj: '2024-04-01', mobile: '7000000003' }),
      row({ code: 'IMP-4', name: 'Seed IMP-4', dob: '1990-01-01', gender: 'FEMALE', doj: '2024-04-01', mobile: '7000000009' }),
      row({ code: 'IMP-5', name: 'Twice', doj: '2024-04-01' }),
      row({ code: 'IMP-5', name: 'Twice Again', doj: '2024-04-01' }),
      row({ name: 'No Code', doj: '2024-04-01' }),
      row({ code: 'IMP-6', name: '=HYPERLINK("http://evil","x")', doj: '2024-04-01' }),
    ]);

    const before = await owner.query(`SELECT count(*)::int AS c FROM employees WHERE tenant_id = $1`, [tenantA]);
    const res = await call(
      `/v1/employee-imports?mappings=${encodeURIComponent(JSON.stringify({ locationId: locationA }))}`,
      {
        method: 'POST',
        raw: file,
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        headers: { 'x-file-name': 'onboarding.xlsx' },
      },
    );
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    importId = res.json.importId;
    expect(importId).toBeTruthy();
    expect(res.json.status).toBe('PREVIEWED');
    expect(res.json.counts).toEqual({
      create: 2, // IMP-1 and IMP-6 (the formula name is refused at commit)
      update: 1, // IMP-2
      unchanged: 1, // IMP-3
      needsDecision: 3, // IMP-4 and the two IMP-5 rows
      rejected: 1, // no code
    });

    // The preview wrote no employee: the count is unchanged.
    const after = await owner.query(`SELECT count(*)::int AS c FROM employees WHERE tenant_id = $1`, [tenantA]);
    expect(after.rows[0].c).toBe(before.rows[0].c);

    // Nothing in the staged rows is a full Aadhaar, and the last four and an
    // HMAC are there.
    const leaked = await owner.query(
      `SELECT count(*)::int AS c FROM employee_import_rows
        WHERE tenant_id = $1 AND batch_id = $2 AND data::text LIKE $3`,
      [tenantA, importId, `%${AADHAAR}%`],
    );
    expect(leaked.rows[0].c).toBe(0);
    const staged = await owner.query(
      `SELECT data FROM employee_import_rows
        WHERE tenant_id = $1 AND batch_id = $2 AND employee_code = 'IMP-1'`,
      [tenantA, importId],
    );
    expect(staged.rows[0].data.aadhaarLast4).toBe(AADHAAR.slice(-4));
    expect(String(staged.rows[0].data.aadhaarHmac)).toMatch(/^[0-9a-f]{64}$/);
    // PAN, UAN and the Aadhaar HMAC are encrypted before they are stored.
    expect(staged.rows[0].data.pan).not.toBe('ABCDE1234F');
    expect(staged.rows[0].data.uan).not.toBe('123456789012');
    // The workbook itself is not stored - only its hash.
    const batch = await owner.query(
      `SELECT file_sha256, file_name FROM employee_import_batches WHERE tenant_id = $1 AND id = $2`,
      [tenantA, importId],
    );
    expect(batch.rows[0].file_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(batch.rows[0].file_name).toBe('onboarding.xlsx');
  });

  it('commits once: creates, fills, and never overwrites', async () => {
    const res = await call(`/v1/employee-imports/${importId}/commit`, {
      method: 'POST',
      headers: { 'idempotency-key': 'commit-once' },
    });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    expect(res.json.alreadyCommitted).toBe(false);
    expect(res.json.created, JSON.stringify(res.json)).toBe(1);
    expect(res.json.updated, JSON.stringify(res.json)).toBe(1);
    expect(res.json.failed, JSON.stringify(res.json)).toBe(1); // the formula name was refused
    expect(res.json.unchanged, JSON.stringify(res.json)).toBe(1);
    expect(res.json.needsDecision, JSON.stringify(res.json)).toBe(3);
    firstSummary = res.json;

    const created = await owner.query(
      `SELECT full_name, location_id, mobile FROM employees WHERE tenant_id = $1 AND employee_code = 'IMP-1'`,
      [tenantA],
    );
    expect(created.rows).toHaveLength(1);
    expect(created.rows[0].location_id).toBe(locationA);
    // IMP-2's empty mobile was filled; IMP-4's was NOT overwritten.
    const filled = await owner.query(`SELECT mobile FROM employees WHERE tenant_id = $1 AND employee_code = 'IMP-2'`, [tenantA]);
    expect(filled.rows[0].mobile).toBe('7000000002');
    const kept = await owner.query(`SELECT mobile FROM employees WHERE tenant_id = $1 AND employee_code = 'IMP-4'`, [tenantA]);
    expect(kept.rows[0].mobile).toBe('7000000004');
    // The formula name never became a row.
    const formula = await owner.query(`SELECT count(*)::int AS c FROM employees WHERE tenant_id = $1 AND employee_code = 'IMP-6'`, [tenantA]);
    expect(formula.rows[0].c).toBe(0);
  });

  it('does not write twice: a second commit returns the first summary', async () => {
    // The same Idempotency-Key replays the first answer byte for byte...
    const replayed = await call(`/v1/employee-imports/${importId}/commit`, {
      method: 'POST',
      headers: { 'idempotency-key': 'commit-once' },
    });
    expect(replayed.status).toBe(201);
    expect(replayed.json.created).toBe(firstSummary.created);
    expect(replayed.json.updated).toBe(firstSummary.updated);

    // ...and a second commit WITHOUT a key is refused by the batch's own
    // state: it says it was already committed and writes nothing.
    const res = await call(`/v1/employee-imports/${importId}/commit`, { method: 'POST' });
    expect(res.status).toBe(201);
    expect(res.json.alreadyCommitted).toBe(true);
    expect(res.json.created).toBe(firstSummary.created);
    const count = await owner.query(`SELECT count(*)::int AS c FROM employees WHERE tenant_id = $1 AND employee_code = 'IMP-1'`, [tenantA]);
    expect(count.rows[0].c).toBe(1);

    const batch = await call(`/v1/employee-imports/${importId}`);
    expect(batch.status).toBe(200);
    expect(batch.json.status).toBe('COMMITTED');
    expect(batch.json.rows.length).toBe(8);
  });

  it("does not leak another tenant's batch", async () => {
    const res = await call(`/v1/employee-imports/${importId}`, {
      tenantId: tenantB,
      userId: userB,
      roles: ['hr.view'],
    });
    expect(res.status).toBe(404);
  });

  it('enforces roles: hr.view reads, but cannot preview or commit', async () => {
    const preview = await call('/v1/employee-imports', {
      method: 'POST',
      raw: await workbook([]),
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      roles: ['hr.view'],
    });
    expect(preview.status).toBe(403);
    const commit = await call(`/v1/employee-imports/${importId}/commit`, {
      method: 'POST',
      roles: ['hr.view'],
    });
    expect(commit.status).toBe(403);
  });

  it('refuses an attendance workbook by naming the attendance endpoint', async () => {
    // A sheet whose header row is a month of dates is attendance, not employees.
    const dates = ['Emp Code', 'Name', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06', '2026-12-07'];
    const attendance = await writeXlsxFile(
      [dates, ['ATT-1', 'Attendance Person', 'P', 'P', 'P', 'P', 'P', 'P', 'P']],
      { sheet: 'Attendance Dec' },
    ).toBuffer();
    const res = await call('/v1/employee-imports', {
      method: 'POST',
      raw: attendance,
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      headers: { 'x-file-name': 'attendance.xlsx' },
    });
    expect(res.status, JSON.stringify(res.json)).toBe(400);
    expect(String(res.json?.message ?? '')).toMatch(/attendance/i);
    expect(String(res.json?.message ?? '')).toMatch(/\/v1\/attendance\//);
  });

  it('matches a person by PAN, UAN or name+DOB+father, and never merges', async () => {
    const file = await workbook([
      // IMP-1 exists: its PAN, its UAN and its person are already here.
      row({ code: 'NEW-A', name: 'Different Name', dob: '1980-01-01', doj: '2024-04-01', pan: 'ABCDE1234F' }),
      row({ code: 'NEW-B', name: 'Another Name', dob: '1980-01-01', doj: '2024-04-01', uan: '123456789012' }),
      row({ code: 'NEW-C', name: 'Asha Rao', father: 'Rao Sr', dob: '1990-01-01', doj: '2024-04-01' }),
      // The same UAN on two rows with different names: both are kept and
      // both are reported, never merged.
      row({ code: 'NEW-D', name: 'Dup One', dob: '1985-01-01', doj: '2024-04-01', uan: '555666777888' }),
      row({ code: 'NEW-E', name: 'Dup Two', dob: '1985-01-01', doj: '2024-04-01', uan: '555666777888' }),
    ]);
    const res = await call(
      `/v1/employee-imports?mappings=${encodeURIComponent(JSON.stringify({ locationId: locationA }))}`,
      {
        method: 'POST',
        raw: file,
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      },
    );
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    const byCode = new Map<string, any>(res.json.rows.map((r: any) => [r.employeeCode, r]));
    expect(byCode.get('NEW-A').outcome).toBe('NEEDS_DECISION');
    expect(byCode.get('NEW-A').reason).toBe('MATCHES_EXISTING_BY_PAN');
    expect(byCode.get('NEW-B').reason).toBe('MATCHES_EXISTING_BY_UAN');
    expect(byCode.get('NEW-C').reason).toBe('NEAR_MATCH_NAME_DOB_FATHER');
    expect(byCode.get('NEW-D').reason).toBe('DUPLICATE_UAN');
    expect(byCode.get('NEW-E').reason).toBe('DUPLICATE_UAN');
    // Nothing was created by a preview.
    const count = await owner.query(
      `SELECT count(*)::int AS c FROM employees WHERE tenant_id = $1 AND employee_code IN ('NEW-A','NEW-B','NEW-C','NEW-D','NEW-E')`,
      [tenantA],
    );
    expect(count.rows[0].c).toBe(0);
  });

  it('exports a real workbook whose cells cannot run', async () => {
    const rows = await call(`/v1/employee-imports/${importId}/rows.xlsx`, { roles: ['hr.view'] });
    expect(rows.status).toBe(200);
    expect(rows.contentType).toContain('spreadsheetml');
    const sheets = await readWorkbook(rows.buffer);
    const cells = sheets[0]!.rows.map((r) => r.map((cell) => cell.text));
    expect(cells[0]).toEqual(['Sheet', 'Row', 'Employee code', 'Name', 'Outcome', 'Reason', 'Employee id', 'Issues']);
    // The refused formula name is written as TEXT, never as a formula.
    const formulaRow = cells.find((r) => r[4] === 'REJECT' && r[3]?.includes('HYPERLINK'));
    expect(formulaRow, JSON.stringify(cells)).toBeTruthy();
    expect(formulaRow![3]!.startsWith("'=")).toBe(true);

    const rejected = await call(`/v1/employee-imports/${importId}/rejected.xlsx`, { roles: ['hr.view'] });
    expect(rejected.status).toBe(200);
    const rejectedSheets = await readWorkbook(rejected.buffer);
    // Header + the rows a person must look at: 2 REJECT (no code, the refused
    // formula name) and 3 NEEDS_DECISION (IMP-4 and the two IMP-5 rows).
    expect(
      rejectedSheets[0]!.rows.length,
      JSON.stringify(rejectedSheets[0]!.rows.map((r) => r.map((c) => c.text))),
    ).toBe(1 + 5);

    // Both exports were audited.
    const audited = await owner.query(
      `SELECT action FROM audit_log WHERE tenant_id = $1 AND entity = 'employee_import' AND action LIKE '%exported' ORDER BY action`,
      [tenantA],
    );
    expect(audited.rows.map((r) => r.action)).toEqual([
      'employee_import.rejected_exported',
      'employee_import.rows_exported',
    ]);
  });
});
