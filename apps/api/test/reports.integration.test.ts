/**
 * THE FOUR REPORTS AND THE SAVED VIEWS OVER THEM.
 *
 * Over HTTP and a real Postgres, this proves:
 *   - employee master: the real rows, a masked mobile, the company's ACTIVE
 *     custom fields as columns (a retired one is not a column), and every
 *     filter; a malformed filter is a 400, never a silently ignored one;
 *   - headcount: the counts per status / location / employment type are the
 *     seeded people, EXITED is not headcount, and the total is the people;
 *   - joiners-leavers: the period is required, the rows are the people whose
 *     joining or exit date falls inside it, and the summary counts them;
 *   - leave balances: employees x leave types with a REAL zero for a missing
 *     ledger, the sums are the ledger's, and a location filter narrows both;
 *   - the files: XLSX parses and carries the same values, a formula in a
 *     name written straight to the table is neutralised in CSV and XLSX, a
 *     PDF is a PDF, and every download is audited with its filters, row count
 *     and sha256 - while a JSON call is not audited;
 *   - saved views: create, list, delete, idempotency, the 50-view bound, the
 *     effective-dated setting (one open row, the history kept), and that
 *     another tenant neither sees nor deletes them (404).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import express from 'express';
import pg from 'pg';
import readXlsxFile from 'read-excel-file/node';
import { unzipSync } from 'fflate';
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
let pune: string;
let delhi: string;
let engineering: string;
let casualLeave: string;
let earnedLeave: string;
const employees: Record<string, string> = {};

interface CallOptions {
  method?: string;
  body?: unknown;
  tenantId?: string;
  userId?: string;
  roles?: string[];
  headers?: Record<string, string>;
}

interface CallResult {
  status: number;
  json: any;
  text: string;
  buffer: Buffer;
  contentType: string;
  headers: Headers;
}

async function call(path: string, opts: CallOptions = {}): Promise<CallResult> {
  const response = await fetch(`${baseUrl}${path}`, {
    method: opts.method ?? 'GET',
    headers: {
      'content-type': 'application/json',
      'x-tenant-id': opts.tenantId ?? tenantA,
      'x-user-id': opts.userId ?? userA,
      'x-roles': (opts.roles ?? ['hr.view']).join(','),
      ...(opts.headers ?? {}),
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const buffer = Buffer.from(await response.arrayBuffer());
  const contentType = response.headers.get('content-type') ?? '';
  let json: any = null;
  try {
    json = buffer.length > 0 ? JSON.parse(buffer.toString('utf8')) : null;
  } catch {
    json = null;
  }
  return {
    status: response.status,
    json,
    text: buffer.toString('utf8'),
    buffer,
    contentType,
    headers: response.headers,
  };
}

function sha256(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

async function insertEmployee(
  tenantId: string,
  locationId: string,
  input: {
    code: string;
    name: string;
    status?: string;
    type?: string | null;
    joined?: string;
    exit?: string | null;
    departmentId?: string | null;
    mobile?: string | null;
    custom?: Record<string, unknown>;
  },
): Promise<string> {
  const result = await owner.query(
    `INSERT INTO employees
       (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining,
        date_of_exit, status, location_id, department_id, mobile, employment_type, custom_fields)
     VALUES ($1,$2,$3,'1990-01-01','MALE',$4,$5,$6,$7,$8,$9,$10,$11::jsonb)
     RETURNING id`,
    [
      tenantId,
      input.code,
      input.name,
      input.joined ?? '2026-01-01',
      input.exit ?? null,
      input.status ?? 'ACTIVE',
      locationId,
      input.departmentId ?? null,
      input.mobile ?? null,
      input.type ?? null,
      JSON.stringify(input.custom ?? {}),
    ],
  );
  return result.rows[0].id;
}

/** The data sheet of a rendered XLSX, by its name. */
async function xlsxSheet(buffer: Buffer, sheet: string): Promise<any[][]> {
  const sheets = (await readXlsxFile(buffer)) as unknown as Array<{ sheet: string; data: any[][] }>;
  const found = sheets.find((candidate) => candidate.sheet === sheet);
  expect(found, `sheet ${sheet} in ${sheets.map((s) => s.sheet).join(', ')}`).toBeTruthy();
  return found!.data;
}

async function countExportAudits(): Promise<number> {
  const result = await owner.query(
    `SELECT count(*)::int AS c FROM audit_log WHERE tenant_id = $1 AND action = 'report.exported'`,
    [tenantA],
  );
  return result.rows[0].c;
}

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_reports_a_${Date.now()}`])).rows[0].id;
  tenantB = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_reports_b_${Date.now()}`])).rows[0].id;
  userA = testUserId(tenantA, 1);
  userB = testUserId(tenantB, 1);

  const entityA = (
    await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'Reports Ltd') RETURNING id`, [tenantA])
  ).rows[0].id;
  pune = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'Pune','MH') RETURNING id`,
      [tenantA, entityA],
    )
  ).rows[0].id;
  delhi = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'Delhi','DL') RETURNING id`,
      [tenantA, entityA],
    )
  ).rows[0].id;
  engineering = (
    await owner.query(`INSERT INTO departments (tenant_id, name) VALUES ($1, 'Engineering') RETURNING id`, [tenantA])
  ).rows[0].id;

  employees['EMP-1'] = await insertEmployee(tenantA, pune, {
    code: 'EMP-1',
    name: 'Asha Rao',
    status: 'ACTIVE',
    type: 'REGULAR',
    joined: '2026-01-10',
    departmentId: engineering,
    mobile: '9876543210',
    custom: { blood_group: 'O+', tags: ['a', 'b'], retired_field: 'kept but hidden' },
  });
  employees['EMP-2'] = await insertEmployee(tenantA, pune, {
    code: 'EMP-2',
    name: 'Bharat Kumar',
    status: 'ACTIVE',
    type: 'CONTRACT',
    joined: '2026-02-15',
    custom: { blood_group: 'A-', tags: { nested: true } },
  });
  employees['EMP-3'] = await insertEmployee(tenantA, delhi, {
    code: 'EMP-3',
    name: 'Chitra Nair',
    status: 'NOTICE',
    type: 'REGULAR',
    joined: '2025-06-01',
    exit: '2026-03-05',
  });
  employees['EMP-4'] = await insertEmployee(tenantA, delhi, {
    code: 'EMP-4',
    name: 'Dev Patel',
    status: 'EXITED',
    type: 'INTERN',
    joined: '2025-01-01',
    exit: '2026-01-20',
  });
  // A name no API would accept, written straight to the table: the export
  // must still never let a spreadsheet run it.
  employees['EMP-F'] = await insertEmployee(tenantA, pune, {
    code: 'EMP-F',
    name: '=HYPERLINK("http://evil","x")',
    status: 'ACTIVE',
    type: 'REGULAR',
    joined: '2026-01-01',
  });

  const entityB = (
    await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'Other Ltd') RETURNING id`, [tenantB])
  ).rows[0].id;
  const locationB = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'Chennai','TN') RETURNING id`,
      [tenantB, entityB],
    )
  ).rows[0].id;
  await insertEmployee(tenantB, locationB, { code: 'B-1', name: 'B Tenant Person', type: 'REGULAR' });

  // The company's own fields: two active, one retired.
  await owner.query(
    `INSERT INTO employee_field_definitions
       (tenant_id, field_key, label, section, data_type, active, show_in_export, sort_order)
     VALUES ($1,'blood_group','Blood group','CUSTOM','TEXT',true,true,10),
            ($1,'tags','Tags','CUSTOM','MULTISELECT',true,true,20),
            ($1,'retired_field','Retired field','CUSTOM','TEXT',false,true,30)`,
    [tenantA],
  );

  casualLeave = (
    await owner.query(`INSERT INTO leave_types (tenant_id, code, name) VALUES ($1,'CL','Casual leave') RETURNING id`, [
      tenantA,
    ])
  ).rows[0].id;
  earnedLeave = (
    await owner.query(`INSERT INTO leave_types (tenant_id, code, name) VALUES ($1,'EL','Earned leave') RETURNING id`, [
      tenantA,
    ])
  ).rows[0].id;
  await owner.query(
    `INSERT INTO leave_ledger (tenant_id, employee_id, leave_type_id, day_date, qty, reference_type) VALUES
       ($1,$2,$4,'2026-01-01',5,'ACCRUAL'),
       ($1,$2,$4,'2026-02-01',-2,'USAGE'),
       ($1,$2,$5,'2026-01-01',3,'ACCRUAL'),
       ($1,$3,$4,'2026-01-01',1.5,'ACCRUAL')`,
    [tenantA, employees['EMP-1'], employees['EMP-2'], casualLeave, earnedLeave],
  );

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  app.use(express.json({ limit: '1mb' }));
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 60_000);

afterAll(async () => {
  await app?.close();
  await owner.query('SELECT purge_tenant($1)', [tenantA]).catch(() => undefined);
  await owner.query('SELECT purge_tenant($1)', [tenantB]).catch(() => undefined);
  await owner.end();
}, 60_000);

describe('employee master', () => {
  it('lists the real people, masks the mobile and carries only the active custom fields', async () => {
    const res = await call('/v1/reports/employee-master');
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.report).toBe('employee-master');
    expect(res.json.rowCount).toBe(5);
    expect(res.json.limit).toBe(2000);

    const asha = res.json.rows.find((row: any) => row.employeeCode === 'EMP-1');
    expect(asha.fullName).toBe('Asha Rao');
    expect(asha.status).toBe('ACTIVE');
    expect(asha.employmentType).toBe('REGULAR');
    expect(asha.dateOfJoining).toBe('2026-01-10');
    expect(asha.locationName).toBe('Pune');
    expect(asha.departmentName).toBe('Engineering');
    // The mobile is never returned in full.
    expect(asha.mobileMasked).toBe('****3210');
    expect(JSON.stringify(res.json)).not.toContain('9876543210');

    // Custom fields: the active ones are columns, the retired one is not.
    expect(asha.cf_blood_group).toBe('O+');
    expect(asha.cf_tags).toBe('a, b');
    expect(asha.cf_retired_field).toBeUndefined();
    expect(res.json.columns.map((column: any) => column.header)).toContain('Blood group');
    expect(res.json.columns.map((column: any) => column.header)).not.toContain('Retired field');

    // An object value is rendered compactly, never a crash and never "[object Object]".
    const bharat = res.json.rows.find((row: any) => row.employeeCode === 'EMP-2');
    expect(bharat.cf_tags).toBe('{"nested":true}');
    expect(bharat.mobileMasked).toBeNull();
  });

  it('applies every filter and refuses a malformed one with a 400', async () => {
    const active = await call('/v1/reports/employee-master?status=ACTIVE');
    expect(active.status).toBe(200);
    expect(active.json.rowCount).toBe(3);
    expect(active.json.rows.every((row: any) => row.status === 'ACTIVE')).toBe(true);

    const atPune = await call(`/v1/reports/employee-master?locationId=${pune}`);
    expect(atPune.json.rowCount).toBe(3);

    const inEngineering = await call(`/v1/reports/employee-master?departmentId=${engineering}`);
    expect(inEngineering.json.rowCount).toBe(1);
    expect(inEngineering.json.rows[0].employeeCode).toBe('EMP-1');

    const regular = await call('/v1/reports/employee-master?employmentType=REGULAR');
    expect(regular.json.rowCount).toBe(3);

    const joined = await call('/v1/reports/employee-master?joinedFrom=2026-01-01&joinedTo=2026-02-28');
    expect(joined.json.rowCount).toBe(3);

    for (const path of [
      '/v1/reports/employee-master?locationId=not-a-uuid',
      '/v1/reports/employee-master?joinedFrom=2026-02-31',
      '/v1/reports/employee-master?status=GONE',
      '/v1/reports/employee-master?employmentType=CHEF',
      '/v1/reports/employee-master?unknown=1',
      '/v1/reports/employee-master?format=docx',
      '/v1/reports/headcount?locationId=nope',
      '/v1/reports/leave-balances?locationId=nope',
      '/v1/reports/joiners-leavers',
      '/v1/reports/joiners-leavers?from=2026-01-01',
      '/v1/reports/joiners-leavers?from=2026-03-01&to=2026-01-01',
      '/v1/reports/saved-views?report=not-a-report',
    ]) {
      const res = await call(path);
      expect(res.status, path).toBe(400);
    }
  });
});

describe('headcount', () => {
  it('counts the non-exited people by status, location and employment type', async () => {
    const res = await call('/v1/reports/headcount');
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.basis).toBe('NON_EXITED');
    // EMP-4 is EXITED: not headcount.
    expect(res.json.total).toBe(4);

    const status = Object.fromEntries(res.json.byStatus.map((row: any) => [row.status, row.count]));
    expect(status).toEqual({ ACTIVE: 3, NOTICE: 1 });

    const location = Object.fromEntries(res.json.byLocation.map((row: any) => [row.locationName, row.count]));
    expect(location).toEqual({ Pune: 3, Delhi: 1 });

    const type = Object.fromEntries(res.json.byEmploymentType.map((row: any) => [row.employmentType, row.count]));
    expect(type).toEqual({ REGULAR: 3, CONTRACT: 1 });

    const atDelhi = await call(`/v1/reports/headcount?locationId=${delhi}`);
    expect(atDelhi.json.total).toBe(1);
    expect(atDelhi.json.byStatus).toEqual([{ status: 'NOTICE', count: 1 }]);
  });
});

describe('joiners and leavers', () => {
  it('requires the period and lists the people whose dates fall inside it', async () => {
    const first = await call('/v1/reports/joiners-leavers?from=2026-01-01&to=2026-02-28');
    expect(first.status, JSON.stringify(first.json)).toBe(200);
    expect(first.json.joiners).toBe(3);
    expect(first.json.leavers).toBe(1);
    expect(first.json.rows).toHaveLength(4);
    expect(first.json.rows.filter((row: any) => row.event === 'LEAVER').map((row: any) => row.employeeCode)).toEqual([
      'EMP-4',
    ]);

    const wider = await call('/v1/reports/joiners-leavers?from=2026-01-01&to=2026-03-31');
    expect(wider.json.joiners).toBe(3);
    expect(wider.json.leavers).toBe(2);
    expect(wider.json.rowCount).toBe(5);

    const leaversOnly = await call('/v1/reports/joiners-leavers?from=2026-01-01&to=2026-03-31&kind=leavers');
    expect(leaversOnly.json.rows.every((row: any) => row.event === 'LEAVER')).toBe(true);
    expect(leaversOnly.json.rows.map((row: any) => row.employeeCode).sort()).toEqual(['EMP-3', 'EMP-4']);
    // The summary still describes the whole period.
    expect(leaversOnly.json.joiners).toBe(3);
  });
});

describe('leave balances', () => {
  it('sums the ledger per employee and leave type, with a real zero for a missing one', async () => {
    const res = await call('/v1/reports/leave-balances');
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.basis).toBe('ALL_EMPLOYEES');
    // 5 employees x 2 leave types.
    expect(res.json.rowCount).toBe(10);

    const balance = (code: string, leaveType: string): string =>
      res.json.rows.find((row: any) => row.employeeCode === code && row.leaveTypeCode === leaveType).balance;
    expect(balance('EMP-1', 'CL')).toBe('3.00');
    expect(balance('EMP-1', 'EL')).toBe('3.00');
    expect(balance('EMP-2', 'CL')).toBe('1.50');
    // No ledger row is a real zero, not a missing row.
    expect(balance('EMP-2', 'EL')).toBe('0.00');
    expect(balance('EMP-3', 'CL')).toBe('0.00');

    const atPune = await call(`/v1/reports/leave-balances?locationId=${pune}`);
    expect(atPune.json.rowCount).toBe(6);
    expect(atPune.json.rows.some((row: any) => row.employeeCode === 'EMP-3')).toBe(false);
  });
});

describe('the files', () => {
  it('renders XLSX that parses back to the report values', async () => {
    const master = await call('/v1/reports/employee-master?format=xlsx');
    expect(master.status).toBe(200);
    expect(master.contentType).toContain('spreadsheetml.sheet');
    expect(master.headers.get('x-hrms-sha256')).toBe(sha256(master.buffer));
    expect(master.headers.get('content-disposition')).toContain('employee-master.xlsx');

    const masterTable = await xlsxSheet(master.buffer, 'Employee master');
    const header = masterTable[0] as string[];
    expect(header).toContain('Employee code');
    expect(header).toContain('Mobile (masked)');
    expect(header).toContain('Blood group');
    expect(header).not.toContain('Retired field');
    const codeColumn = header.indexOf('Employee code');
    const mobileColumn = header.indexOf('Mobile (masked)');
    expect(masterTable.slice(1).filter((row) => row[codeColumn] !== null)).toHaveLength(5);
    const asha = masterTable.slice(1).find((row) => row[codeColumn] === 'EMP-1');
    expect(asha![mobileColumn]).toBe('****3210');

    const balances = await call('/v1/reports/leave-balances?format=xlsx');
    const balanceTable = await xlsxSheet(balances.buffer, 'Leave balances');
    const balanceHeader = balanceTable[0] as string[];
    const balanceCode = balanceHeader.indexOf('Employee code');
    const typeCode = balanceHeader.indexOf('Leave type code');
    const balanceColumn = balanceHeader.indexOf('Balance (days)');
    const clOfEmp1 = balanceTable
      .slice(1)
      .find((row) => row[balanceCode] === 'EMP-1' && row[typeCode] === 'CL');
    expect(clOfEmp1![balanceColumn]).toBe('3.00');
  });

  it('neutralises a formula in a name in CSV and XLSX, and renders a real PDF', async () => {
    const csv = await call('/v1/reports/employee-master?format=csv');
    expect(csv.status).toBe(200);
    expect(csv.contentType).toContain('text/csv');
    expect(csv.text).toContain('# Employee master');
    expect(csv.text).toContain(`'=HYPERLINK`);
    for (const line of csv.text.split(/\r?\n/)) {
      expect(line.trimStart().startsWith('=')).toBe(false);
    }

    const xlsx = await call('/v1/reports/employee-master?format=xlsx');
    const table = await xlsxSheet(xlsx.buffer, 'Employee master');
    const header = table[0] as string[];
    const nameColumn = header.indexOf('Employee name');
    const formulaRow = table.slice(1).find((row) => String(row[nameColumn] ?? '').includes('HYPERLINK'));
    expect(formulaRow).toBeTruthy();
    // The cell is TEXT and the export guard prefixes an apostrophe - a
    // spreadsheet shows the formula as a string, never runs it.
    expect(formulaRow![nameColumn]).toBe(`'=HYPERLINK("http://evil","x")`);
    // And the workbook holds no formula element at all.
    const entries = unzipSync(new Uint8Array(xlsx.buffer));
    const sheetXml = Object.entries(entries)
      .filter(([name]) => /^xl\/worksheets\/sheet\d+\.xml$/.test(name))
      .map(([, data]) => Buffer.from(data).toString('utf8'))
      .join('\n');
    expect(sheetXml).not.toContain('<f>');

    const pdf = await call('/v1/reports/headcount?format=pdf');
    expect(pdf.status).toBe(200);
    expect(pdf.contentType).toContain('application/pdf');
    expect(pdf.buffer.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdf.headers.get('x-hrms-sha256')).toBe(sha256(pdf.buffer));
  });

  it('audits every download with its filters, rows and hash - and not a JSON call', async () => {
    const before = await countExportAudits();
    const res = await call(`/v1/reports/employee-master?format=csv&status=ACTIVE&locationId=${pune}`);
    expect(res.status).toBe(200);
    const hash = sha256(res.buffer);
    expect(res.headers.get('x-hrms-sha256')).toBe(hash);

    const audited = await owner.query(
      `SELECT after FROM audit_log
        WHERE tenant_id = $1 AND action = 'report.exported' AND after->>'format' = 'csv'
          AND after->>'report' = 'employee-master'
        ORDER BY id DESC LIMIT 1`,
      [tenantA],
    );
    expect(audited.rows).toHaveLength(1);
    const after = audited.rows[0].after;
    expect(after.filters.status).toBe('ACTIVE');
    expect(after.filters.locationId).toBe(pune);
    expect(after.rows).toBe(3);
    expect(after.sha256).toBe(hash);
    expect(await countExportAudits()).toBe(before + 1);

    // A JSON list call writes no export audit row.
    const json = await call('/v1/reports/headcount');
    expect(json.status).toBe(200);
    expect(await countExportAudits()).toBe(before + 1);
  });
});

describe('the boundary', () => {
  it('is the tenant own: another tenant sees only its people', async () => {
    const res = await call('/v1/reports/employee-master', { tenantId: tenantB, userId: userB });
    expect(res.status).toBe(200);
    expect(res.json.rowCount).toBe(1);
    expect(res.json.rows[0].employeeCode).toBe('B-1');
  });

  it('needs the role, on the JSON and on the file alike', async () => {
    expect((await call('/v1/reports/employee-master', { roles: [] })).status).toBe(403);
    expect((await call('/v1/reports/employee-master?format=csv', { roles: [] })).status).toBe(403);
    expect(
      (
        await call('/v1/reports/saved-views', {
          method: 'POST',
          roles: ['hr.view'],
          body: { report: 'headcount', name: 'no write', filters: {} },
        })
      ).status,
    ).toBe(403);
  });
});

describe('saved views', () => {
  it('creates, lists, replays idempotently and deletes them, as effective-dated settings', async () => {
    const created = await call('/v1/reports/saved-views', {
      method: 'POST',
      roles: ['hr.write'],
      body: { report: 'employee-master', name: 'Active in Pune', filters: { status: 'ACTIVE', locationId: pune } },
    });
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    const viewId = created.json.id as string;
    expect(created.json.report).toBe('employee-master');
    expect(created.json.filters).toEqual({ status: 'ACTIVE', locationId: pune });
    expect(typeof created.json.updatedAt).toBe('string');

    const listed = await call('/v1/reports/saved-views?report=employee-master');
    expect(listed.status).toBe(200);
    expect(listed.json.items.map((view: any) => view.id)).toContain(viewId);
    const otherKind = await call('/v1/reports/saved-views?report=headcount');
    expect(otherKind.json.items.map((view: any) => view.id)).not.toContain(viewId);

    // A second save closes the open setting row and inserts a new one.
    const second = await call('/v1/reports/saved-views', {
      method: 'POST',
      roles: ['hr.write'],
      body: { report: 'headcount', name: 'Pune only', filters: { locationId: pune } },
    });
    expect(second.status).toBe(201);

    // The same key and body is one view, not two.
    const key = `it-saved-${Date.now()}`;
    const body = { report: 'leave-balances', name: 'Pune balances', filters: { locationId: pune } };
    const first = await call('/v1/reports/saved-views', {
      method: 'POST',
      roles: ['hr.write'],
      headers: { 'idempotency-key': key },
      body,
    });
    const replay = await call('/v1/reports/saved-views', {
      method: 'POST',
      roles: ['hr.write'],
      headers: { 'idempotency-key': key },
      body,
    });
    expect(first.status).toBe(201);
    expect(replay.status).toBe(201);
    expect(replay.json.id).toBe(first.json.id);
    const all = await call('/v1/reports/saved-views');
    expect(all.json.items.filter((view: any) => view.name === 'Pune balances')).toHaveLength(1);

    // One OPEN setting row; the closed ones are the history.
    const setting = await owner.query(
      `SELECT count(*) FILTER (WHERE recorded_until IS NULL)::int AS open, count(*)::int AS total
         FROM tenant_settings WHERE tenant_id = $1 AND key = 'report_saved_views'`,
      [tenantA],
    );
    expect(setting.rows[0].open).toBe(1);
    // create, save, create = three rows; the two closed ones are kept.
    expect(setting.rows[0].total).toBe(3);

    // Another tenant neither sees it nor can delete it.
    const crossList = await call('/v1/reports/saved-views', { tenantId: tenantB, userId: userB });
    expect(crossList.json.items).toEqual([]);
    const crossDelete = await call(`/v1/reports/saved-views/${viewId}`, {
      method: 'DELETE',
      tenantId: tenantB,
      userId: userB,
      roles: ['hr.write'],
    });
    expect(crossDelete.status).toBe(404);

    const deleted = await call(`/v1/reports/saved-views/${viewId}`, { method: 'DELETE', roles: ['hr.write'] });
    expect(deleted.status).toBe(200);
    expect(deleted.json).toEqual({ deleted: true, id: viewId });
    const after = await call('/v1/reports/saved-views');
    expect(after.json.items.map((view: any) => view.id)).not.toContain(viewId);

    const audit = await owner.query(
      `SELECT action, count(*)::int AS c FROM audit_log
        WHERE tenant_id = $1 AND action IN ('report.saved_view.created', 'report.saved_view.deleted')
        GROUP BY action`,
      [tenantA],
    );
    const counts = Object.fromEntries(audit.rows.map((row: any) => [row.action, row.c]));
    expect(counts['report.saved_view.created']).toBe(3);
    expect(counts['report.saved_view.deleted']).toBe(1);
  });

  it('refuses anything but a report and its filters, and bounds the list at 50', async () => {
    const post = (body: unknown) =>
      call('/v1/reports/saved-views', { method: 'POST', roles: ['hr.write'], body });
    expect((await post({ report: 'payroll-secrets', name: 'x', filters: {} })).status).toBe(400);
    expect((await post({ report: 'headcount', name: 'x', filters: { sql: 'select 1' } })).status).toBe(400);
    expect((await post({ report: 'headcount', name: 'x', filters: { locationId: 'nope' } })).status).toBe(400);
    expect((await post({ report: 'headcount', name: '   ', filters: {} })).status).toBe(400);

    const views = Array.from({ length: 50 }, (_, index) => ({
      id: randomUUID(),
      report: 'headcount',
      name: `view ${index}`,
      filters: {},
      updatedAt: new Date().toISOString(),
    }));
    await owner.query(
      `INSERT INTO tenant_settings (tenant_id, key, value, valid_from, recorded_at)
       VALUES ($1, 'report_saved_views', $2::jsonb, current_date, clock_timestamp())`,
      [tenantB, JSON.stringify({ views })],
    );
    const over = await call('/v1/reports/saved-views', {
      method: 'POST',
      tenantId: tenantB,
      userId: userB,
      roles: ['hr.write'],
      body: { report: 'headcount', name: 'one too many', filters: {} },
    });
    expect(over.status).toBe(400);
    expect(over.json.message).toContain('50');
  });
});
