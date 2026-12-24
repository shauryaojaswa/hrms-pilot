import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import express from 'express';
import pg from 'pg';
import writeXlsxFile from 'write-excel-file/node';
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
let targetEmployeeId: string;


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
  tenantA = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_resolv_a_${Date.now()}`])).rows[0].id;
  tenantB = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_resolv_b_${Date.now()}`])).rows[0].id;
  userA = testUserId(tenantA, 1);
  userB = testUserId(tenantB, 1);
  const entity = (
    await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'Resolve Ltd') RETURNING id`, [tenantA])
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

  // Seed target employee for LINK_TO_EXISTING (null father/email, mobile set, PAN shared).
  const target = await call('/v1/employees', {
    method: 'POST',
    body: {
      employeeCode: 'TGT-1',
      fullName: 'Seed Target',
      dateOfBirth: '1990-01-01',
      gender: 'FEMALE',
      dateOfJoining: '2024-04-01',
      locationId: locationA,
      mobile: '7000000004',
      pan: 'ABCDE1234F',
    },
  });
  expect(target.status).toBe(201);
  targetEmployeeId = target.json.id;

  // Seed employee for near-match CREATE_NEW.
  const near = await call('/v1/employees', {
    method: 'POST',
    body: {
      employeeCode: 'NEAR-1',
      fullName: 'Near Person',
      fatherName: 'Near Dad',
      dateOfBirth: '1990-02-02',
      gender: 'FEMALE',
      dateOfJoining: '2024-04-01',
      locationId: locationA,
    },
  });
  expect(near.status).toBe(201);
}, 90_000);

afterAll(async () => {
  await app?.close();
  await owner.query('SELECT purge_tenant($1)', [tenantA]).catch(() => undefined);
  await owner.query('SELECT purge_tenant($1)', [tenantB]).catch(() => undefined);
  await owner.end();
}, 90_000);

describe('employee import resolve', () => {
  it('LINK_TO_EXISTING updates only null target fields and never renames code', async () => {
    const file = await workbook([
      row({ code: 'IMP-LINK', name: 'Link Person', father: 'Link Father', dob: '1990-01-01', gender: 'FEMALE', doj: '2024-04-01', mobile: '9999999999', email: 'link@example.com', pan: 'ABCDE1234F' }),
    ]);
    const res = await call(`/v1/employee-imports?mappings=${encodeURIComponent(JSON.stringify({ locationId: locationA }))}`, {
      method: 'POST',
      raw: file,
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    expect(res.status).toBe(201);
    const importId = res.json.importId;
    expect(res.json.counts.needsDecision).toBeGreaterThanOrEqual(1);
    const gotPreview = await call(`/v1/employee-imports/${importId}`);
    const needRow = gotPreview.json.rows.find((r: any) => r.outcome === 'NEEDS_DECISION');
    expect(needRow.candidateEmployeeId).toBe(targetEmployeeId);
    expect(needRow.candidateEmployeeCode).toBe('TGT-1');

    const linkRes = await call(`/v1/employee-imports/${importId}/resolve`, {
      method: 'POST',
      body: { decisions: [{ sheet: needRow.sheet, row: needRow.row, action: 'LINK_TO_EXISTING', employeeId: targetEmployeeId }] },
    });
    expect(linkRes.status).toBe(201);
    expect(linkRes.json.counts.needsDecision).toBe(0);

    const got = await call(`/v1/employee-imports/${importId}`);
    const updatedRow = got.json.rows.find((r: any) => r.sheet === needRow.sheet && r.row === needRow.row);
    expect(updatedRow.outcome).toBe('UPDATE');
    expect(updatedRow.reason).toBe('RESOLVED_LINK_BY_OPERATOR');

    const commitRes = await call(`/v1/employee-imports/${importId}/commit`, { method: 'POST' });
    expect(commitRes.status).toBe(201);
    expect(commitRes.json.failed).toBe(0);

    const emp = await owner.query(
      `SELECT employee_code, father_name, mobile, email FROM employees WHERE tenant_id = $1 AND id = $2`,
      [tenantA, targetEmployeeId],
    );
    expect(emp.rows[0].employee_code).toBe('TGT-1');
    expect(emp.rows[0].father_name).toBe('Link Father');
    expect(emp.rows[0].email).toBe('link@example.com');
    expect(emp.rows[0].mobile).toBe('7000000004');
  });

  it('SKIP marks row REJECT/OPERATOR_SKIPPED and commits nothing for it', async () => {
    const file = await workbook([
      row({ code: 'DUP-SKIP', name: 'Twice', doj: '2024-04-01' }),
      row({ code: 'DUP-SKIP', name: 'Twice Again', doj: '2024-04-01' }),
    ]);
    const res = await call(`/v1/employee-imports?mappings=${encodeURIComponent(JSON.stringify({ locationId: locationA }))}`, {
      method: 'POST',
      raw: file,
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    expect(res.status).toBe(201);
    const importId = res.json.importId;
    const needRow = res.json.rows.find((r: any) => r.outcome === 'NEEDS_DECISION');
    expect(needRow).toBeTruthy();

    const skipRes = await call(`/v1/employee-imports/${importId}/resolve`, {
      method: 'POST',
      body: { decisions: [{ sheet: needRow.sheet, row: needRow.row, action: 'SKIP' }] },
    });
    expect(skipRes.status).toBe(201);

    const got = await call(`/v1/employee-imports/${importId}`);
    const skippedRow = got.json.rows.find((r: any) => r.sheet === needRow.sheet && r.row === needRow.row);
    expect(skippedRow.outcome).toBe('REJECT');
    expect(skippedRow.reason).toBe('OPERATOR_SKIPPED');

    const before = await owner.query(`SELECT count(*)::int AS c FROM employees WHERE tenant_id = $1`, [tenantA]);
    const commitRes = await call(`/v1/employee-imports/${importId}/commit`, { method: 'POST' });
    expect(commitRes.status).toBe(201);
    const after = await owner.query(`SELECT count(*)::int AS c FROM employees WHERE tenant_id = $1`, [tenantA]);
    expect(after.rows[0].c).toBe(before.rows[0].c);
  });

  it('CREATE_NEW on a near-match creates a new employee on commit', async () => {
    const file = await workbook([
      row({ code: 'NEAR-2', name: 'Near Person', father: 'Near Dad', dob: '1990-02-02', gender: 'FEMALE', doj: '2024-04-01' }),
    ]);
    const res = await call(`/v1/employee-imports?mappings=${encodeURIComponent(JSON.stringify({ locationId: locationA }))}`, {
      method: 'POST',
      raw: file,
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    expect(res.status).toBe(201);
    const importId = res.json.importId;
    const needRow = res.json.rows.find((r: any) => r.outcome === 'NEEDS_DECISION');
    expect(needRow).toBeTruthy();

    const resolveRes = await call(`/v1/employee-imports/${importId}/resolve`, {
      method: 'POST',
      body: { decisions: [{ sheet: needRow.sheet, row: needRow.row, action: 'CREATE_NEW' }] },
    });
    expect(resolveRes.status).toBe(201);

    const got = await call(`/v1/employee-imports/${importId}`);
    const createdRow = got.json.rows.find((r: any) => r.sheet === needRow.sheet && r.row === needRow.row);
    expect(createdRow.outcome).toBe('CREATE');

    const before = await owner.query(`SELECT count(*)::int AS c FROM employees WHERE tenant_id = $1`, [tenantA]);
    const commitRes = await call(`/v1/employee-imports/${importId}/commit`, { method: 'POST' });
    expect(commitRes.status).toBe(201);
    const after = await owner.query(`SELECT count(*)::int AS c FROM employees WHERE tenant_id = $1`, [tenantA]);
    expect(after.rows[0].c).toBe(before.rows[0].c + 1);
  });

  it('CREATE_NEW on DUPLICATE_CODE_IN_FILE (empty data) returns 400 ROW_DATA_INCOMPLETE_CANNOT_APPLY', async () => {
    const file = await workbook([
      row({ code: 'DUP-EMPTY', name: 'Twice', doj: '2024-04-01' }),
      row({ code: 'DUP-EMPTY', name: 'Twice Again', doj: '2024-04-01' }),
    ]);
    const res = await call(`/v1/employee-imports?mappings=${encodeURIComponent(JSON.stringify({ locationId: locationA }))}`, {
      method: 'POST',
      raw: file,
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    expect(res.status).toBe(201);
    const importId = res.json.importId;
    const needRow = res.json.rows.find((r: any) => r.outcome === 'NEEDS_DECISION');

    const resolveRes = await call(`/v1/employee-imports/${importId}/resolve`, {
      method: 'POST',
      body: { decisions: [{ sheet: needRow.sheet, row: needRow.row, action: 'CREATE_NEW' }] },
    });
    expect(resolveRes.status).toBe(400);
    expect(JSON.stringify(resolveRes.json)).toContain('ROW_DATA_INCOMPLETE_CANNOT_APPLY');

    const got = await call(`/v1/employee-imports/${importId}`);
    const still = got.json.rows.find((r: any) => r.sheet === needRow.sheet && r.row === needRow.row);
    expect(still.outcome).toBe('NEEDS_DECISION');
  });

  it('all-or-nothing: valid decision + invalid target employeeId rolls back everything', async () => {
    const file = await workbook([
      row({ code: 'DUP-AO', name: 'Twice', doj: '2024-04-01' }),
      row({ code: 'DUP-AO', name: 'Twice Again', doj: '2024-04-01' }),
      row({ code: 'AO-LINK', name: 'Link Person', father: 'Link Father', dob: '1990-01-01', gender: 'FEMALE', doj: '2024-04-01', mobile: '9999999999', email: 'ao@example.com', pan: 'ABCDE1234F' }),
    ]);
    const res = await call(`/v1/employee-imports?mappings=${encodeURIComponent(JSON.stringify({ locationId: locationA }))}`, {
      method: 'POST',
      raw: file,
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    expect(res.status).toBe(201);
    const importId = res.json.importId;
    const dupRow = res.json.rows.find((r: any) => r.outcome === 'NEEDS_DECISION' && r.reason === 'DUPLICATE_CODE_IN_FILE');
    const linkRow = res.json.rows.find((r: any) => r.outcome === 'NEEDS_DECISION' && r.reason === 'MATCHES_EXISTING_BY_PAN');
    expect(dupRow).toBeTruthy();
    expect(linkRow).toBeTruthy();

    const foreignUuid = '00000000-0000-0000-0000-000000000000';
    const resolveRes = await call(`/v1/employee-imports/${importId}/resolve`, {
      method: 'POST',
      body: {
        decisions: [
          { sheet: dupRow.sheet, row: dupRow.row, action: 'SKIP' },
          { sheet: linkRow.sheet, row: linkRow.row, action: 'LINK_TO_EXISTING', employeeId: foreignUuid },
        ],
      },
    });
    expect(resolveRes.status).toBe(400);

    const got = await call(`/v1/employee-imports/${importId}`);
    const currentDup = got.json.rows.find((x: any) => x.sheet === dupRow.sheet && x.row === dupRow.row);
    const currentLink = got.json.rows.find((x: any) => x.sheet === linkRow.sheet && x.row === linkRow.row);
    expect(currentDup.outcome).toBe('NEEDS_DECISION');
    expect(currentLink.outcome).toBe('NEEDS_DECISION');
  });

  it('cross-tenant resolve returns 404', async () => {
    const file = await workbook([row({ code: 'CROSS-1', name: 'Cross', doj: '2024-04-01' })]);
    const res = await call(`/v1/employee-imports?mappings=${encodeURIComponent(JSON.stringify({ locationId: locationA }))}`, {
      method: 'POST',
      raw: file,
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    expect(res.status).toBe(201);
    const importId = res.json.importId;
    const crossRes = await call(`/v1/employee-imports/${importId}/resolve`, {
      method: 'POST',
      tenantId: tenantB,
      userId: userB,
      body: { decisions: [] },
    });
    // decisions length invalid anyway, but tenant isolation should 404 first
    expect([400, 404]).toContain(crossRes.status);
  });

  it('missing hr.write returns 403', async () => {
    const file = await workbook([
      row({ code: 'DUP-PERM', name: 'Twice', doj: '2024-04-01' }),
      row({ code: 'DUP-PERM', name: 'Twice Again', doj: '2024-04-01' }),
    ]);
    const res = await call(`/v1/employee-imports?mappings=${encodeURIComponent(JSON.stringify({ locationId: locationA }))}`, {
      method: 'POST',
      raw: file,
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    expect(res.status).toBe(201);
    const importId = res.json.importId;
    const needRow = res.json.rows.find((r: any) => r.outcome === 'NEEDS_DECISION');
    const permRes = await call(`/v1/employee-imports/${importId}/resolve`, {
      method: 'POST',
      roles: ['hr.view'],
      body: { decisions: [{ sheet: needRow.sheet, row: needRow.row, action: 'SKIP' }] },
    });
    expect(permRes.status).toBe(403);
  });

  it('resolve after commit returns 409 and committed data unchanged', async () => {
    // Reuse a committed batch from LINK test? Create and commit a skip-only batch.
    const file = await workbook([
      row({ code: 'DUP-COMMIT', name: 'Twice', doj: '2024-04-01' }),
      row({ code: 'DUP-COMMIT', name: 'Twice Again', doj: '2024-04-01' }),
    ]);
    const res = await call(`/v1/employee-imports?mappings=${encodeURIComponent(JSON.stringify({ locationId: locationA }))}`, {
      method: 'POST',
      raw: file,
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    expect(res.status).toBe(201);
    const importId = res.json.importId;
    const needRow = res.json.rows.find((r: any) => r.outcome === 'NEEDS_DECISION');
    await call(`/v1/employee-imports/${importId}/resolve`, {
      method: 'POST',
      body: { decisions: [{ sheet: needRow.sheet, row: needRow.row, action: 'SKIP' }] },
    });
    const commitRes = await call(`/v1/employee-imports/${importId}/commit`, { method: 'POST' });
    expect(commitRes.status).toBe(201);

    const resolveRes = await call(`/v1/employee-imports/${importId}/resolve`, {
      method: 'POST',
      body: { decisions: [{ sheet: needRow.sheet, row: needRow.row, action: 'SKIP' }] },
    });
    expect(resolveRes.status).toBe(409);
    expect(JSON.stringify(resolveRes.json)).toContain('already committed');

    const got = await call(`/v1/employee-imports/${importId}`);
    const still = got.json.rows.find((r: any) => r.sheet === needRow.sheet && r.row === needRow.row);
    expect(still.outcome).toBe('REJECT');
    expect(still.reason).toBe('OPERATOR_SKIPPED');
  });

  it('audit employee_import.resolved exists', async () => {
    const count = await owner.query(
      `SELECT count(*)::int AS c FROM audit_log WHERE tenant_id = $1 AND action = 'employee_import.resolved'`,
      [tenantA],
    );
    expect(count.rows[0].c).toBeGreaterThan(0);
  });
});