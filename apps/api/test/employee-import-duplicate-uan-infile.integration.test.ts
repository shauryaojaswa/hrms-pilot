/**
 * Same-file duplicate UAN/PAN guards + resolving DUPLICATE_* rows via LINK_TO_EXISTING.
 * Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import express from 'express';
import pg from 'pg';
import writeXlsxFile from 'write-excel-file/node';
import { AppModule } from '../src/app.module.js';
import { testUserId } from './test-ids.js';

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const OWNER_URL = process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const owner = new pg.Client({ connectionString: OWNER_URL });

let app: INestApplication;
let baseUrl = '';
let tenantA = '';
let userA = '';
let locationA = '';

const HEADERS = ['Emp Code', 'Employee Name', "Father's Name", 'DOB', 'Gender', 'DOJ', 'Mobile', 'Email', 'PAN', 'UAN', 'Aadhaar No'];

function mkRow(values: Record<string, string>): string[] {
  const by: Record<string, string> = {
    'Emp Code': values.code ?? '',
    'Employee Name': values.name ?? '',
    "Father's Name": values.father ?? 'Test Father',
    DOB: values.dob ?? '1992-03-04',
    Gender: values.gender ?? 'M',
    DOJ: values.doj ?? '2024-04-01',
    Mobile: values.mobile ?? '',
    Email: values.email ?? '',
    PAN: values.pan ?? '',
    UAN: values.uan ?? '',
    'Aadhaar No': values.aadhaar ?? '',
  };
  return HEADERS.map((h) => by[h]!);
}

async function workbook(rows: string[][], sheet = 'Employee Master'): Promise<Buffer> {
  return writeXlsxFile([HEADERS, ...rows], { sheet }).toBuffer();
}

async function call(path: string, opts: { method?: string; raw?: Buffer; body?: unknown } = {}) {
  const res = await fetch(baseUrl + path, {
    method: opts.method ?? 'GET',
    headers: {
      'content-type': opts.raw ? XLSX : 'application/json',
      'x-tenant-id': tenantA,
      'x-user-id': userA,
      'x-roles': 'hr.view,hr.write',
    },
    body: opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body)),
  });
  const json: any = await res.json().catch(() => null);
  return { status: res.status, json };
}

const mappingsQ = () => '?mappings=' + encodeURIComponent(JSON.stringify({ locationId: locationA }));

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query('SELECT provision_tenant($1) AS id', ['it_dupuan_' + Date.now()])).rows[0].id;
  userA = testUserId(tenantA, 1);
  // HTTP entity + location setup after listen (MARKER_HTTP_LOC_SETUP_V4)
  app = await NestFactory.create(AppModule, { logger: ['error'] });
  app.use(express.json({ limit: '5mb' }));
  app.use(express.raw({ type: XLSX, limit: '20mb' }));
  await app.listen(0);
  baseUrl = 'http://127.0.0.1:' + app.getHttpServer().address().port;
  const le = await call('/v1/legal-entities', { method: 'POST', body: { name: 'Dup UAN Entity' } });
  if (le.status !== 201) throw new Error('entity create failed ' + le.status);
  const loc = await call('/v1/work-locations', { method: 'POST', body: { entityId: le.json.id, name: 'Loc', stateCode: 'MH' } });
  if (loc.status !== 201) throw new Error('loc create failed ' + loc.status);
  locationA = loc.json.id;
}, 90_000);

afterAll(async () => {
  await app?.close();
  await owner.query('SELECT purge_tenant($1)', [tenantA]).catch(() => undefined);
  await owner.end();
}, 60_000);

describe('in-file duplicate UAN/PAN and decision resolution', () => {
  it('same name + same UAN on two different codes does not create two employees with one UAN', async () => {
    const uan = '781245369012';
    const wb = await workbook([
      mkRow({ code: 'DU-S1', name: 'Same Person', uan }),
      mkRow({ code: 'DU-S2', name: 'Same Person', uan }),
    ]);
    const prev = await call('/v1/employee-imports' + mappingsQ(), { method: 'POST', raw: wb });
    expect(prev.status, JSON.stringify(prev.json)).toBe(201);
    expect(prev.json.counts.create).toBe(1);
    expect(prev.json.counts.needsDecision).toBe(1);
    const s2 = prev.json.rows.find((r: any) => r.employeeCode === 'DU-S2');
    expect(s2.outcome).toBe('NEEDS_DECISION');
    expect(s2.reason).toBe('DUPLICATE_UAN');

    const com = await call('/v1/employee-imports/' + prev.json.importId + '/commit', { method: 'POST' });
    expect(com.status).toBe(201);
    expect(com.json.created).toBe(1);
    expect(com.json.failed).toBe(0);
    const db = await owner.query('SELECT count(*)::int AS c FROM employees WHERE tenant_id=$1', [tenantA]);
    expect(db.rows[0].c).toBe(1);
  });

  it('DUPLICATE_UAN decision rows carry complete data so LINK_TO_EXISTING works, while CREATE_NEW on both sharing rows is refused', async () => {
    const tgt = await owner.query(
      "INSERT INTO employees (tenant_id, employee_code, full_name, location_id, status) VALUES ($1, 'LINK-TGT-1', 'Existing Target Person', $2, 'ACTIVE') RETURNING id",
      [tenantA, locationA],
    );
    const targetId = tgt.rows[0].id as string;

    const sharedUan = '781245369099';
    const wb = await workbook([
      mkRow({ code: 'DU-P1', name: 'First Different Name', uan: sharedUan }),
      mkRow({ code: 'DU-P2', name: 'Second Different Name', uan: sharedUan }),
    ]);
    const prev = await call('/v1/employee-imports' + mappingsQ(), { method: 'POST', raw: wb });
    expect(prev.status).toBe(201);
    expect(prev.json.counts.needsDecision).toBe(2);

    const r1 = prev.json.rows.find((r: any) => r.employeeCode === 'DU-P1');
    const r2 = prev.json.rows.find((r: any) => r.employeeCode === 'DU-P2');

    // CREATE_NEW on both would create two employees with one UAN — refuse atomically (400, not 500)
    const badRes = await call('/v1/employee-imports/' + prev.json.importId + '/resolve', {
      method: 'POST',
      body: { decisions: [
        { sheet: r1.sheet, row: r1.row, action: 'CREATE_NEW' },
        { sheet: r2.sheet, row: r2.row, action: 'CREATE_NEW' },
      ] },
    });
    expect(badRes.status).toBe(400);
    expect(JSON.stringify(badRes.json)).toContain('DUPLICATE_UAN_CANNOT_CREATE_TWO_MEMBERS');
    expect(JSON.stringify(badRes.json)).not.toContain(sharedUan);

    // LINK_TO_EXISTING on one + SKIP on the other works and commits cleanly
    const goodRes = await call('/v1/employee-imports/' + prev.json.importId + '/resolve', {
      method: 'POST',
      body: { decisions: [
        { sheet: r1.sheet, row: r1.row, action: 'LINK_TO_EXISTING', employeeId: targetId },
        { sheet: r2.sheet, row: r2.row, action: 'SKIP' },
      ] },
    });
    expect(goodRes.status, JSON.stringify(goodRes.json)).toBe(201);
    expect(goodRes.json.counts.needsDecision).toBe(0);

    const com = await call('/v1/employee-imports/' + prev.json.importId + '/commit', { method: 'POST' });
    expect(com.status).toBe(201);
    expect(com.json.created).toBe(0);
    expect(com.json.failed).toBe(0);

    const count = await owner.query('SELECT count(*)::int AS c FROM employees WHERE tenant_id=$1', [tenantA]);
    expect(count.rows[0].c).toBe(2); // DU-S1 from test 1 + LINK-TGT-1 — zero duplicate-UAN rows added
  });
});
