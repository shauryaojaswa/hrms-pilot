/**
 * SAVED HEADER MAPPINGS FOR THE ONBOARDING WORKBOOK.
 *
 * Proves, over HTTP and against a real Postgres:
 *
 *   1. a column mapping is saved ONCE against the sheet's header
 *      fingerprint (custom headers the parser does not know included);
 *   2. the NEXT workbook with the same headers gets it applied without the
 *      operator re-selecting columns or re-typing the work location - the
 *      staged rows carry the values from the mapped columns, and the
 *      location from the saved default;
 *   3. the commit writes the employee with those values;
 *   4. an explicit location in the request beats the saved default, while
 *      the saved column mapping still applies;
 *   5. another tenant neither lists nor uses the mapping (RLS), and saving
 *      the same layout in another tenant does not touch the first one's row;
 *   6. an unknown canonical field is a 400, and a work location of another
 *      tenant is refused.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import express from 'express';
import pg from 'pg';
import writeXlsxFile from 'write-excel-file/node';
import { headerFingerprint } from '@hrms/importers';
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
let locationA: string;
let locationA2: string;
let locationB: string;
let mappingId: string;
let importId: string;

const SHEET = 'Employee Master';
const LABEL = 'Custom register layout';

/**
 * The layout: four columns the parser has never seen (code, name, mobile,
 * the two dates) next to three it knows. Three known headers is what makes a
 * row a sheet at all; the four custom ones are what the saved mapping has to
 * genuinely remap.
 */
const HEADERS = [
  'Staff Key',
  'Worker Full Name',
  'Mobile Custom',
  'DOB Custom',
  'Join Custom',
  'Gender',
  'Email',
  'PAN',
];

/** The same mark the parser makes of the header row. */
const FINGERPRINT = headerFingerprint(HEADERS);

/** One data row, in the order of HEADERS. */
function row(values: {
  code?: string;
  name?: string;
  mobile?: string;
  dob?: string;
  doj?: string;
  gender?: string;
  email?: string;
  pan?: string;
}): string[] {
  return [
    values.code ?? '',
    values.name ?? '',
    values.mobile ?? '',
    values.dob ?? '',
    values.doj ?? '',
    values.gender ?? '',
    values.email ?? '',
    values.pan ?? '',
  ];
}

async function workbook(rows: string[][]): Promise<Buffer> {
  return writeXlsxFile([HEADERS, ...rows], { sheet: SHEET }).toBuffer();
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
  tenantA = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_impmap_a_${Date.now()}`])).rows[0].id;
  tenantB = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_impmap_b_${Date.now()}`])).rows[0].id;
  userA = testUserId(tenantA, 1);
  userB = testUserId(tenantB, 1);
  const entityA = (
    await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'Mapping Ltd') RETURNING id`, [tenantA])
  ).rows[0].id;
  locationA = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1, $2, 'Pune', 'MH') RETURNING id`,
      [tenantA, entityA],
    )
  ).rows[0].id;
  locationA2 = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1, $2, 'Chennai', 'TN') RETURNING id`,
      [tenantA, entityA],
    )
  ).rows[0].id;
  const entityB = (
    await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'Mapping Other Ltd') RETURNING id`, [tenantB])
  ).rows[0].id;
  locationB = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1, $2, 'Mumbai', 'MH') RETURNING id`,
      [tenantB, entityB],
    )
  ).rows[0].id;

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  app.use(express.json({ limit: '2mb' }));
  app.use(express.raw({ type: XLSX, limit: '20mb' }));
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

describe('saved header mappings', () => {
  it('saves a mapping for a sheet layout, and lists it', async () => {
    const res = await call('/v1/employee-imports/mappings', {
      method: 'POST',
      body: {
        sheetName: SHEET,
        headerFingerprint: FINGERPRINT,
        label: LABEL,
        columnFields: {
          'Staff Key': 'employeeCode',
          'Worker Full Name': 'fullName',
          'Mobile Custom': 'mobile',
          'DOB Custom': 'dateOfBirth',
          'Join Custom': 'dateOfJoining',
        },
        locationId: locationA,
        employmentType: 'REGULAR',
      },
    });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    mappingId = res.json.id;
    expect(mappingId).toBeTruthy();
    expect(res.json.sheetName).toBe(SHEET);
    expect(res.json.headerFingerprint).toBe(FINGERPRINT);
    expect(res.json.label).toBe(LABEL);
    expect(res.json.locationId).toBe(locationA);
    expect(res.json.columnFields['Staff Key']).toBe('employeeCode');

    const list = await call('/v1/employee-imports/mappings', { roles: ['hr.view'] });
    expect(list.status, JSON.stringify(list.json)).toBe(200);
    expect(list.json.items.map((item: any) => item.id)).toContain(mappingId);

    // The save is audited, and the audit row carries no cell values.
    const audited = await owner.query(
      `SELECT after FROM audit_log WHERE tenant_id = $1 AND action = 'employee_import_mapping.saved'`,
      [tenantA],
    );
    expect(audited.rows).toHaveLength(1);
    expect(audited.rows[0].after.overriddenFields).toBe(5);
    expect(audited.rows[0].after.mappingId).toBe(mappingId);
  });

  it('applies the saved mapping to a new workbook: columns, defaults, staged values', async () => {
    const file = await workbook([
      row({
        code: 'MAP-1',
        name: 'Mapped Person',
        mobile: '7000000011',
        dob: '1990-01-01',
        doj: '2024-04-01',
        gender: 'FEMALE',
      }),
    ]);
    // No mappings in the request at all: the saved layout supplies the
    // columns AND the work location.
    const res = await call('/v1/employee-imports', {
      method: 'POST',
      raw: file,
      contentType: XLSX,
      headers: { 'x-file-name': 'mapped.xlsx' },
    });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    importId = res.json.importId;
    expect(res.json.savedMappingsApplied).toEqual([
      { sheetName: SHEET, mappingId, label: LABEL },
    ]);
    // The fingerprint is the layout's identity, and it is what a mapping is
    // saved against - so the preview tells the operator what it is.
    expect(res.json.sheets[0].headerFingerprint).toBe(FINGERPRINT);
    const stagedRow = res.json.rows.find((entry: any) => entry.employeeCode === 'MAP-1');
    expect(stagedRow, JSON.stringify(res.json.rows)).toBeTruthy();
    expect(stagedRow.fullName).toBe('Mapped Person');
    expect(stagedRow.outcome).toBe('CREATE');

    // The staged payload holds the values read from the CUSTOM columns, and
    // the location the saved mapping defaulted - not the parser's guess (it
    // had none: those columns are unknown to it).
    const staged = await owner.query(
      `SELECT data FROM employee_import_rows
        WHERE tenant_id = $1 AND batch_id = $2 AND employee_code = 'MAP-1'`,
      [tenantA, importId],
    );
    expect(staged.rows).toHaveLength(1);
    expect(staged.rows[0].data.mobile).toBe('7000000011');
    expect(staged.rows[0].data.dateOfBirth).toBe('1990-01-01');
    expect(staged.rows[0].data.dateOfJoining).toBe('2024-04-01');
    expect(staged.rows[0].data.locationId).toBe(locationA);
    expect(staged.rows[0].data.employmentType).toBe('REGULAR');

    // The batch records the effective mappings and names the saved mapping on
    // the sheet - a re-read of the import says what the preview showed.
    const batch = await call(`/v1/employee-imports/${importId}`, { roles: ['hr.view'] });
    expect(batch.status).toBe(200);
    expect(batch.json.sheets[0].savedMappingApplied).toEqual({ mappingId, label: LABEL });
    // All eight columns are mapped now; the parser alone knew three of them.
    expect(batch.json.sheets[0].columns).toBe(HEADERS.length);
    expect(batch.json.mappings.bySheet[SHEET].locationId).toBe(locationA);
    expect(batch.json.mappings.bySheet[SHEET].columnFields['Mobile Custom']).toBe('mobile');
  });

  it('commits the remapped rows into employees', async () => {
    const res = await call(`/v1/employee-imports/${importId}/commit`, { method: 'POST' });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    expect(res.json.created).toBe(1);

    const employee = await owner.query(
      `SELECT employee_code, full_name, mobile, location_id
         FROM employees WHERE tenant_id = $1 AND employee_code = 'MAP-1'`,
      [tenantA],
    );
    expect(employee.rows).toHaveLength(1);
    expect(employee.rows[0].full_name).toBe('Mapped Person');
    expect(employee.rows[0].mobile).toBe('7000000011');
    expect(employee.rows[0].location_id).toBe(locationA);
  });

  it('lets an explicit location in the request beat the saved default', async () => {
    const file = await workbook([
      row({
        code: 'MAP-2',
        name: 'Second Person',
        mobile: '7000000012',
        dob: '1991-02-02',
        doj: '2024-05-01',
        gender: 'MALE',
      }),
    ]);
    const res = await call(
      `/v1/employee-imports?mappings=${encodeURIComponent(JSON.stringify({ locationId: locationA2 }))}`,
      { method: 'POST', raw: file, contentType: XLSX },
    );
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    const staged = await owner.query(
      `SELECT data FROM employee_import_rows
        WHERE tenant_id = $1 AND batch_id = $2 AND employee_code = 'MAP-2'`,
      [tenantA, res.json.importId],
    );
    // The request's location wins...
    expect(staged.rows[0].data.locationId).toBe(locationA2);
    // ...while the saved COLUMN mapping still applies (no column selection
    // was sent, and the mobile came from the custom header).
    expect(staged.rows[0].data.mobile).toBe('7000000012');
  });

  it('an override wins over the parser’s own guess for the same field', async () => {
    // This layout is readable WITHOUT a mapping (Emp Code / Employee Name /
    // Mobile / DOJ are headers the parser knows), so the only way the mobile
    // changes is that the override genuinely displaces the parser's column.
    const conflictHeaders = ['Emp Code', 'Employee Name', 'Mobile', 'Mobile Custom', 'DOJ'];
    const fingerprint = headerFingerprint(conflictHeaders);
    const saved = await call('/v1/employee-imports/mappings', {
      method: 'POST',
      body: {
        sheetName: SHEET,
        headerFingerprint: fingerprint,
        label: 'Conflict layout',
        columnFields: { 'Mobile Custom': 'mobile' },
        locationId: locationA,
      },
    });
    expect(saved.status, JSON.stringify(saved.json)).toBe(201);

    const file = await writeXlsxFile(
      [
        conflictHeaders,
        ['MAP-3', 'Third Person', '7000000099', '7000000021', '2024-06-01'],
      ],
      { sheet: SHEET },
    ).toBuffer();
    const res = await call('/v1/employee-imports', {
      method: 'POST',
      raw: file,
      contentType: XLSX,
    });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    const staged = await owner.query(
      `SELECT data FROM employee_import_rows
        WHERE tenant_id = $1 AND batch_id = $2 AND employee_code = 'MAP-3'`,
      [tenantA, res.json.importId],
    );
    expect(staged.rows).toHaveLength(1);
    // The saved mapping's column, not the parser's 'Mobile' column.
    expect(staged.rows[0].data.mobile).toBe('7000000021');
  });

  it("keeps one tenant's mapping out of another tenant", async () => {
    // Tenant B lists nothing: the saved row is tenant A's.
    const list = await call('/v1/employee-imports/mappings', {
      tenantId: tenantB,
      userId: userB,
      roles: ['hr.view'],
    });
    expect(list.status, JSON.stringify(list.json)).toBe(200);
    expect(list.json.items).toEqual([]);

    // And B does not get it applied: with the custom headers and no saved
    // mapping of its own, the parser reads no employee row at all.
    const file = await workbook([
      row({
        code: 'MAP-1',
        name: 'Mapped Person',
        mobile: '7000000011',
        dob: '1990-01-01',
        doj: '2024-04-01',
        gender: 'FEMALE',
      }),
    ]);
    const res = await call(
      `/v1/employee-imports?mappings=${encodeURIComponent(JSON.stringify({ locationId: locationB }))}`,
      { method: 'POST', raw: file, contentType: XLSX, tenantId: tenantB, userId: userB },
    );
    expect(res.status).toBe(400);
    expect(String(res.json?.message ?? '')).toMatch(/no employee rows/);

    // B saving the SAME layout makes B's own row - A's is untouched.
    const saved = await call('/v1/employee-imports/mappings', {
      method: 'POST',
      tenantId: tenantB,
      userId: userB,
      body: {
        sheetName: SHEET,
        headerFingerprint: FINGERPRINT,
        label: 'B layout',
        locationId: locationB,
      },
    });
    expect(saved.status, JSON.stringify(saved.json)).toBe(201);
    expect(saved.json.id).not.toBe(mappingId);
    const stillA = await owner.query(
      `SELECT label FROM employee_import_mappings WHERE tenant_id = $1 AND id = $2`,
      [tenantA, mappingId],
    );
    expect(stillA.rows[0].label).toBe(LABEL);

    // Reading mappings needs hr.view: hr.write alone is not enough.
    const forbidden = await call('/v1/employee-imports/mappings', { roles: ['hr.write'] });
    expect(forbidden.status).toBe(403);
  });

  it('refuses an unknown field and another tenant’s work location', async () => {
    const badField = await call('/v1/employee-imports/mappings', {
      method: 'POST',
      body: {
        sheetName: SHEET,
        headerFingerprint: FINGERPRINT,
        label: 'Typo layout',
        columnFields: { 'Staff Key': 'salary' },
      },
    });
    expect(badField.status, JSON.stringify(badField.json)).toBe(400);

    const secretColumn = await call('/v1/employee-imports/mappings', {
      method: 'POST',
      body: {
        sheetName: SHEET,
        headerFingerprint: FINGERPRINT,
        label: 'Secret layout',
        columnFields: { Password: 'employeeCode' },
      },
    });
    expect(secretColumn.status, JSON.stringify(secretColumn.json)).toBe(400);

    const foreignLocation = await call('/v1/employee-imports/mappings', {
      method: 'POST',
      body: {
        sheetName: SHEET,
        headerFingerprint: FINGERPRINT,
        label: 'Foreign location',
        locationId: locationB,
      },
    });
    expect([400, 404]).toContain(foreignLocation.status);
  });
});
