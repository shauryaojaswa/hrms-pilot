/**
 * Permanent synthetic regression tests for onboarding go-live polish:
 *  - POST /v1/employees/bulk-status (DRAFT -> ACTIVE with eligibility + tenant/role guards)
 *  - panMissing statutory flag reachability + boolean validation through API
 *  - BANK_ACCOUNT_IFSC_SWAPPED explicit parser reason without quoting values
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
import { filterStatutoryFlags } from '../src/employees/employees.validation.js';

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const OWNER_URL = process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const owner = new pg.Client({ connectionString: OWNER_URL });

let app: INestApplication;
let baseUrl = '';
let tA = '';
let tB = '';
let userA = '';
let locA = '';
const tenants: string[] = [];

async function call(path: string, opts: { method?: string; body?: unknown; raw?: Buffer; roles?: string[]; tenantId?: string } = {}) {
  const res = await fetch(baseUrl + path, {
    method: opts.method ?? 'GET',
    headers: {
      'content-type': opts.raw ? XLSX : 'application/json',
      'x-tenant-id': opts.tenantId ?? tA,
      'x-user-id': userA,
      'x-roles': (opts.roles ?? ['hr.view', 'hr.write']).join(','),
    },
    body: opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body)),
  });
  const json: any = await res.json().catch(() => null);
  return { status: res.status, json };
}

beforeAll(async () => {
  await owner.connect();
  tA = (await owner.query('SELECT provision_tenant($1) AS id', ['it_golive_a_' + Date.now()])).rows[0].id;
  tB = (await owner.query('SELECT provision_tenant($1) AS id', ['it_golive_b_' + Date.now()])).rows[0].id;
  tenants.push(tA, tB);
  userA = testUserId(tA, 1);
  app = await NestFactory.create(AppModule, { logger: ['error'] });
  app.use(express.json({ limit: '5mb' }));
  app.use(express.raw({ type: XLSX, limit: '20mb' }));
  await app.listen(0);
  baseUrl = 'http://127.0.0.1:' + app.getHttpServer().address().port;

  const le = await call('/v1/legal-entities', { method: 'POST', body: { name: 'Go-live Polish Entity' } });
  expect(le.status).toBe(201);
  const loc = await call('/v1/work-locations', { method: 'POST', body: { entityId: le.json.id, name: 'MH Office', stateCode: 'MH' } });
  expect(loc.status).toBe(201);
  locA = loc.json.id;
}, 90_000);

afterAll(async () => {
  await app?.close();
  for (const id of tenants) await owner.query('SELECT purge_tenant($1)', [id]).catch(() => undefined);
  await owner.end();
}, 60_000);

describe('bulk DRAFT activation (POST /v1/employees/bulk-status)', () => {
  it('activates only eligible tenant DRAFT rows, skips incomplete with reasons, enforces roles/tenant/atomicity', async () => {
    const ins = async (code: string, status: string, doj: string | null, loc: string | null, tenant: string) =>
      (await owner.query(
        'INSERT INTO employees (tenant_id, employee_code, full_name, status, date_of_joining, location_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
        [tenant, code, 'Synthetic ' + code, status, doj, loc],
      )).rows[0].id as string;

    const e1 = await ins('BULK-E1', 'DRAFT', '2026-01-01', locA, tA);
    const e2 = await ins('BULK-E2', 'DRAFT', null, locA, tA);
    const e3 = await ins('BULK-E3', 'DRAFT', '2026-01-01', null, tA);
    const ex = await ins('BULK-EX', 'EXITED', '2020-01-01', locA, tA);
    const eb = await ins('BULK-B1', 'DRAFT', '2026-01-01', null, tB);

    // Role gate: hr.view cannot bulk-activate
    expect((await call('/v1/employees/bulk-status', { method: 'POST', body: { allDraft: true }, roles: ['hr.view'] })).status).toBe(403);
    // Both allDraft and employeeIds given -> 400
    expect((await call('/v1/employees/bulk-status', { method: 'POST', body: { allDraft: true, employeeIds: [e1] } })).status).toBe(400);
    // Neither given -> 400
    expect((await call('/v1/employees/bulk-status', { method: 'POST', body: {} })).status).toBe(400);
    // Cross-tenant id -> 400 and tenant B untouched
    const cross = await call('/v1/employees/bulk-status', { method: 'POST', body: { employeeIds: [eb] } });
    expect(cross.status).toBe(400);
    expect((await owner.query('SELECT status FROM employees WHERE id=$1', [eb])).rows[0].status).toBe('DRAFT');

    // allDraft on tenant A -> activates ONLY e1; skips e2 (no DOJ) and e3 (no location)
    const r1 = await call('/v1/employees/bulk-status', { method: 'POST', body: { allDraft: true } });
    expect(r1.status, JSON.stringify(r1.json)).toBe(201);
    expect(r1.json.activated).toBe(1);
    expect(r1.json.skippedCount).toBe(2);
    expect(r1.json.activatedIds).toEqual([e1]);
    const reasons = r1.json.skipped.map((s: any) => s.reason).sort();
    expect(reasons).toEqual(['JOINING_DATE_MISSING', 'WORK_LOCATION_MISSING']);
    const codesInSkip = r1.json.skipped.map((s: any) => s.employeeCode).sort();
    expect(codesInSkip).toEqual(['BULK-E2', 'BULK-E3']);

    const st = async (id: string) => (await owner.query('SELECT status FROM employees WHERE id=$1', [id])).rows[0].status;
    expect(await st(e1)).toBe('ACTIVE');
    expect(await st(e2)).toBe('DRAFT');
    expect(await st(e3)).toBe('DRAFT');
    expect(await st(ex)).toBe('EXITED');
    expect(await st(eb)).toBe('DRAFT');

    // Audit entry written
    const audit = await owner.query("SELECT count(*)::int AS c FROM audit_log WHERE tenant_id=$1 AND action='employees.bulk_activate_drafts'", [tA]);
    expect(audit.rows[0].c).toBeGreaterThanOrEqual(1);

    // Fix e2's DOJ via normal PATCH, then explicit employeeIds activates e2; repeat is a no-op
    const patchDoj = await call('/v1/employees/' + e2, { method: 'PATCH', body: { dateOfJoining: '2026-02-01' } });
    expect(patchDoj.status).toBe(200);
    const r2 = await call('/v1/employees/bulk-status', { method: 'POST', body: { employeeIds: [e2] } });
    expect(r2.status).toBe(201);
    expect(r2.json.activated).toBe(1);
    expect(await st(e2)).toBe('ACTIVE');
    const r3 = await call('/v1/employees/bulk-status', { method: 'POST', body: { allDraft: true } });
    expect(r3.json.activated).toBe(0); // only e3 left (still missing location) and it is skipped
    expect(r3.json.skippedCount).toBe(1);
  });
});

describe('panMissing statutory flag reachability and validation', () => {
  it('filterStatutoryFlags keeps boolean panMissing and rejects non-boolean', () => {
    expect(filterStatutoryFlags({ panMissing: true, pf: true, unknownX: 1 })).toEqual({ panMissing: true, pf: true });
    expect(() => filterStatutoryFlags({ panMissing: 'yes' })).toThrow(/panMissing/);
  });

  it('persists panMissing through employee PATCH (no longer silently dropped by API)', async () => {
    const emp = (await owner.query("INSERT INTO employees (tenant_id, employee_code, full_name, status, date_of_joining, location_id) VALUES ($1,'PAN-FLAG-1','Synthetic Flag Person','DRAFT','2026-01-01',$2) RETURNING id", [tA, locA])).rows[0].id;
    const r = await call('/v1/employees/' + emp, { method: 'PATCH', body: { statutoryFlags: { pf: true, panMissing: true } } });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const row = await owner.query("SELECT statutory_flags->>'panMissing' AS pm FROM employees WHERE tenant_id=$1 AND id=$2", [tA, emp]);
    expect(row.rows[0].pm).toBe('true');
    const bad = await call('/v1/employees/' + emp, { method: 'PATCH', body: { statutoryFlags: { panMissing: 1 } } });
    expect(bad.status).toBe(400);
  });
});

describe('bank account / IFSC swap explicit reason', () => {
  it('rejects swapped columns with BANK_ACCOUNT_IFSC_SWAPPED, never quotes digits, keeps plain bad bank as BANK_ACCOUNT_FORMAT', async () => {
    const wb = await writeXlsxFile([
      ['Emp Code', 'Employee Name', 'Bank Account no', 'IFSC Code'],
      ['SWAP-1', 'Swapped Test Person', 'HDFC0001234', '50100123456789'],
      ['BAD-1', 'Bad Bank Person', 'NOTABANK', 'HDFC0001234'],
    ], { sheet: 'Employee Master' }).toBuffer();
    const prev = await call(`/v1/employee-imports?locationId=${locA}`, { method: 'POST', raw: wb });
    expect(prev.status, JSON.stringify(prev.json)).toBe(201);
    const byCode = new Map<string, any>((prev.json.rows || []).map((r: any) => [r.employeeCode, r]));
    expect(byCode.get('SWAP-1')?.outcome).toBe('REJECT');
    expect(byCode.get('SWAP-1')?.reason).toBe('BANK_ACCOUNT_IFSC_SWAPPED');
    expect(byCode.get('BAD-1')?.reason).toBe('BANK_ACCOUNT_FORMAT');
    const serialized = JSON.stringify(prev.json.rows);
    expect(serialized).not.toContain('50100123456789');
  });
});
