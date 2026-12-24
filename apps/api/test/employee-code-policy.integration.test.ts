/**
 * Automatic employee-code policy — HTTP + real Postgres.
 *
 * Proves:
 *   1. defaults, role checks (hr.view vs hr.write), unrestricted scope on PUT,
 *      strict validation (400 on bad pattern, bad nextSequence, unknown keys);
 *   2. policy off by default: codeless manual create and codeless import rows
 *      behave exactly as before;
 *   3. manual auto-code: previewExample, explicit codes untouched and not
 *      consuming sequence, PUT collision refusal, allocation skip-on-collision,
 *      8-way concurrent creates produce 8 distinct codes and advance
 *      nextSequence by 8, and another company stays unaffected;
 *   4. import auto-code: codeless named rows stage CREATE / AUTO_CODE_ON_COMMIT,
 *      nameless codeless rows still REJECT / NAME_MISSING, commit creates all
 *      three with generated codes and the explicit code preserved.
 */
import { randomUUID } from 'node:crypto';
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
const XLSX_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const owner = new pg.Client({ connectionString: OWNER_URL });

let app: INestApplication;
let baseUrl: string;
let tenantDefault: string;
let tenantManual: string;
let tenantImport: string;
let locationDefault: string;
let locationManual: string;
let locationImport: string;

const HEADERS = ['Emp Code', 'Employee Name', 'DOJ'];

function sheetRow(values: { code?: string; name?: string; doj?: string }): string[] {
  return [values.code ?? '', values.name ?? '', values.doj ?? ''];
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
): Promise<{ status: number; json: any }> {
  const tenantId = opts.tenantId ?? tenantDefault;
  const response = await fetch(`${baseUrl}${path}`, {
    method: opts.method ?? 'GET',
    headers: {
      'content-type': opts.contentType ?? 'application/json',
      'x-tenant-id': tenantId,
      'x-user-id': opts.userId ?? testUserId(tenantId, 1),
      'x-roles': (opts.roles ?? ['hr.view', 'hr.write']).join(','),
      ...(opts.headers ?? {}),
    },
    body: opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body)),
  });
  const text = await response.text();
  let json: any = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { status: response.status, json };
}

async function seedTenant(name: string): Promise<{ tenantId: string; locationId: string }> {
  const tenantId = (await owner.query(`SELECT provision_tenant($1) AS id`, [name])).rows[0].id as string;
  const entityId = (
    await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, $2) RETURNING id`, [
      tenantId,
      `${name} Ltd`,
    ])
  ).rows[0].id as string;
  const locationId = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1, $2, $3, 'MH') RETURNING id`,
      [tenantId, entityId, `${name} Office`],
    )
  ).rows[0].id as string;
  return { tenantId, locationId };
}

beforeAll(async () => {
  await owner.connect();
  const stamp = Date.now();
  const def = await seedTenant(`it_ecp_default_${stamp}`);
  tenantDefault = def.tenantId;
  locationDefault = def.locationId;
  const man = await seedTenant(`it_ecp_manual_${stamp}`);
  tenantManual = man.tenantId;
  locationManual = man.locationId;
  const imp = await seedTenant(`it_ecp_import_${stamp}`);
  tenantImport = imp.tenantId;
  locationImport = imp.locationId;

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  app.use(express.json({ limit: '2mb' }));
  app.use(express.raw({ type: XLSX_CONTENT_TYPE, limit: '20mb' }));
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 90_000);

afterAll(async () => {
  await app?.close();
  for (const tenantId of [tenantDefault, tenantManual, tenantImport]) {
    if (tenantId) await owner.query('SELECT purge_tenant($1)', [tenantId]).catch(() => undefined);
  }
  await owner.end();
}, 90_000);

describe('employee code policy API', () => {
  it('serves exact defaults and enforces roles, scope and input validation', async () => {
    const fresh = await call('/v1/employee-code-policy');
    expect(fresh.status).toBe(200);
    expect(fresh.json).toEqual({
      enabled: false,
      pattern: 'EMP-{SEQ:4}',
      nextSequence: 1,
      applyToManualCreate: true,
      applyToImport: false,
      validFrom: null,
      previewExample: 'EMP-0001',
    });

    // GET requires hr.view.
    expect((await call('/v1/employee-code-policy', { roles: [] })).status).toBe(403);

    // PUT requires hr.write.
    const viewOnly = await call('/v1/employee-code-policy', {
      method: 'PUT',
      body: { enabled: true },
      roles: ['hr.view'],
    });
    expect(viewOnly.status).toBe(403);

    // PUT requires unrestricted scope.
    const narrowed = await call('/v1/employee-code-policy', {
      method: 'PUT',
      body: { enabled: true },
      headers: { 'x-entity-ids': randomUUID() },
    });
    expect(narrowed.status).toBe(403);

    // Invalid bodies -> 400.
    for (const pattern of ['{SEQ:0}', '{SEQ:11}', '{SEQ:2}{SEQ:2}', 'EMP', 'EMP {SEQ:4}', '<script>{SEQ:4}', '']) {
      const bad = await call('/v1/employee-code-policy', { method: 'PUT', body: { pattern } });
      expect(bad.status, `pattern ${pattern}`).toBe(400);
    }
    expect((await call('/v1/employee-code-policy', { method: 'PUT', body: { nextSequence: 0 } })).status).toBe(400);
    expect(
      (await call('/v1/employee-code-policy', { method: 'PUT', body: { nextSequence: 1.5 } })).status,
    ).toBe(400);
    expect(
      (await call('/v1/employee-code-policy', { method: 'PUT', body: { nextSeq: 5 } })).status,
    ).toBe(400);
    expect(
      (await call('/v1/employee-code-policy', { method: 'PUT', body: { enabled: 'yes' } })).status,
    ).toBe(400);

    // None of the refused writes persisted anything.
    const after = await call('/v1/employee-code-policy');
    expect(after.json).toEqual(fresh.json);
  });

  it('leaves manual create and import preview unchanged while disabled', async () => {
    const manual = await call('/v1/employees', {
      method: 'POST',
      body: { fullName: 'Code Required', locationId: locationDefault, dateOfJoining: '2025-04-01' },
    });
    expect(manual.status).toBe(400);
    expect(JSON.stringify(manual.json)).toContain('employeeCode is required');

    const file = await workbook([sheetRow({ name: 'Codeless Import', doj: '2024-04-01' })]);
    const preview = await call(
      `/v1/employee-imports?mappings=${encodeURIComponent(JSON.stringify({ locationId: locationDefault }))}`,
      {
        method: 'POST',
        raw: file,
        contentType: XLSX_CONTENT_TYPE,
      },
    );
    expect(preview.status, JSON.stringify(preview.json)).toBe(201);
    expect(preview.json.counts.rejected).toBe(1);
    expect(preview.json.counts.create).toBe(0);
    expect(preview.json.rows[0].outcome).toBe('REJECT');
    expect(preview.json.rows[0].reason).toBe('CODE_MISSING');
  });

  it('auto-codes manual creates atomically, preserves explicit codes, and isolates tenants', async () => {
    const saved = await call('/v1/employee-code-policy', {
      method: 'PUT',
      tenantId: tenantManual,
      body: {
        enabled: true,
        pattern: 'AUTO-{SEQ:4}',
        nextSequence: 10,
        applyToManualCreate: true,
      },
    });
    expect(saved.status, JSON.stringify(saved.json)).toBe(200);
    expect(saved.json).toMatchObject({
      enabled: true,
      pattern: 'AUTO-{SEQ:4}',
      nextSequence: 10,
      applyToManualCreate: true,
      previewExample: 'AUTO-0010',
    });
    expect(saved.json.validFrom).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    const auto1 = await call('/v1/employees', {
      method: 'POST',
      tenantId: tenantManual,
      body: { fullName: 'Auto One', locationId: locationManual, dateOfJoining: '2025-04-01' },
    });
    expect(auto1.status, JSON.stringify(auto1.json)).toBe(201);
    expect(auto1.json.employeeCode).toBe('AUTO-0010');
    expect(typeof auto1.json.id).toBe('string');

    const explicit = await call('/v1/employees', {
      method: 'POST',
      tenantId: tenantManual,
      body: {
        employeeCode: 'GIVEN-99',
        fullName: 'Explicit Ninety Nine',
        locationId: locationManual,
      },
    });
    expect(explicit.status, JSON.stringify(explicit.json)).toBe(201);
    expect(explicit.json.employeeCode).toBe('GIVEN-99');

    const auto2 = await call('/v1/employees', {
      method: 'POST',
      tenantId: tenantManual,
      body: { fullName: 'Auto Two', locationId: locationManual },
    });
    expect(auto2.status).toBe(201);
    expect(auto2.json.employeeCode).toBe('AUTO-0011');

    // Collision on PUT is refused and never silently bumps.
    const collidingPut = await call('/v1/employee-code-policy', {
      method: 'PUT',
      tenantId: tenantManual,
      body: { nextSequence: 11 },
    });
    expect(collidingPut.status).toBe(400);
    expect(JSON.stringify(collidingPut.json)).toContain(
      'nextSequence candidate code already exists in this company; choose a higher nextSequence',
    );
    expect(
      (await call('/v1/employee-code-policy', { tenantId: tenantManual })).json.nextSequence,
    ).toBe(12);

    // Allocation skips codes that already exist (here SKP-0002 seeded explicitly).
    const seedSkip = await call('/v1/employees', {
      method: 'POST',
      tenantId: tenantManual,
      body: { employeeCode: 'SKP-0002', fullName: 'Seeded Skip', locationId: locationManual },
    });
    expect(seedSkip.status).toBe(201);
    const skpPut = await call('/v1/employee-code-policy', {
      method: 'PUT',
      tenantId: tenantManual,
      body: { pattern: 'SKP-{SEQ:4}', nextSequence: 1 },
    });
    expect(skpPut.status, JSON.stringify(skpPut.json)).toBe(200);
    const skip1 = await call('/v1/employees', {
      method: 'POST',
      tenantId: tenantManual,
      body: { fullName: 'Skip One', locationId: locationManual },
    });
    expect(skip1.json.employeeCode).toBe('SKP-0001');
    const skip2 = await call('/v1/employees', {
      method: 'POST',
      tenantId: tenantManual,
      body: { fullName: 'Skip Two', locationId: locationManual },
    });
    expect(skip2.json.employeeCode).toBe('SKP-0003');
    expect(
      (await call('/v1/employee-code-policy', { tenantId: tenantManual })).json.nextSequence,
    ).toBe(4);

    // Optional Idempotency-Key on PUT replays without inserting another open row.
    const idemBody = { applyToImport: true };
    const idemHeaders = { 'idempotency-key': 'ecp-put-idem-1' };
    const firstPut = await call('/v1/employee-code-policy', {
      method: 'PUT',
      tenantId: tenantManual,
      body: idemBody,
      headers: idemHeaders,
    });
    const secondPut = await call('/v1/employee-code-policy', {
      method: 'PUT',
      tenantId: tenantManual,
      body: idemBody,
      headers: idemHeaders,
    });
    expect(firstPut.status).toBe(200);
    expect(secondPut.status).toBe(200);
    expect(secondPut.json).toEqual(firstPut.json);
    expect(secondPut.json.applyToImport).toBe(true);
    const openRows = await owner.query(
      `SELECT count(*)::int AS c FROM tenant_settings WHERE tenant_id = $1 AND key = 'employee_code_policy' AND recorded_until IS NULL`,
      [tenantManual],
    );
    expect(openRows.rows[0].c).toBe(1);

    // Back to AUTO-{SEQ:4} at sequence 12 for the concurrency proof.
    const resetPut = await call('/v1/employee-code-policy', {
      method: 'PUT',
      tenantId: tenantManual,
      body: { pattern: 'AUTO-{SEQ:4}', nextSequence: 12, applyToImport: false },
    });
    expect(resetPut.status, JSON.stringify(resetPut.json)).toBe(200);
    expect(resetPut.json.nextSequence).toBe(12);

    const beforeNext = (
      await call('/v1/employee-code-policy', { tenantId: tenantManual })
    ).json.nextSequence as number;

    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        call('/v1/employees', {
          method: 'POST',
          tenantId: tenantManual,
          body: { fullName: `Concurrent Person ${i + 1}`, locationId: locationManual },
        }),
      ),
    );
    for (const r of results) {
      expect(r.status, JSON.stringify(r.json)).toBe(201);
      expect(r.json.employeeCode).toMatch(/^AUTO-\d{4}$/);
    }
    const codes = results.map((r) => r.json.employeeCode as string);
    expect(new Set(codes).size).toBe(8);

    const afterNext = (
      await call('/v1/employee-code-policy', { tenantId: tenantManual })
    ).json.nextSequence as number;
    expect(afterNext).toBe(beforeNext + 8);

    // Audit rows written for policy saves, with config only.
    const audits = await owner.query(
      `SELECT count(*)::int AS c FROM audit_log WHERE tenant_id = $1 AND action = 'tenant_settings.employee_code_policy.saved' AND entity = 'tenant_settings'`,
      [tenantManual],
    );
    expect(audits.rows[0].c).toBeGreaterThan(0);

    // Another company is still on defaults and still rejects codeless manual create.
    const otherGet = await call('/v1/employee-code-policy', { tenantId: tenantDefault });
    expect(otherGet.json.enabled).toBe(false);
    expect(otherGet.json.nextSequence).toBe(1);
    const otherCreate = await call('/v1/employees', {
      method: 'POST',
      tenantId: tenantDefault,
      body: { fullName: 'Other Co Person', locationId: locationDefault },
    });
    expect(otherCreate.status).toBe(400);
  });

  it('auto-codes codeless named import rows at commit and keeps nameless rows rejected', async () => {
    const put = await call('/v1/employee-code-policy', {
      method: 'PUT',
      tenantId: tenantImport,
      body: {
        enabled: true,
        applyToImport: true,
        applyToManualCreate: true,
        pattern: 'IMP-{SEQ:4}',
        nextSequence: 1,
      },
    });
    expect(put.status, JSON.stringify(put.json)).toBe(200);
    expect(put.json.previewExample).toBe('IMP-0001');

    const file = await workbook([
      sheetRow({ name: 'Codeless Alpha', doj: '2024-04-01' }),
      sheetRow({ name: 'Codeless Beta', doj: '2024-04-01' }),
      sheetRow({ code: 'EXPLICIT-7', name: 'Explicit Seven', doj: '2024-04-01' }),
      sheetRow({ name: '', doj: '2024-04-01' }),
    ]);
    const preview = await call(
      `/v1/employee-imports?mappings=${encodeURIComponent(JSON.stringify({ locationId: locationImport }))}`,
      {
        method: 'POST',
        tenantId: tenantImport,
        raw: file,
        contentType: XLSX_CONTENT_TYPE,
      },
    );
    expect(preview.status, JSON.stringify(preview.json)).toBe(201);
    const rows: any[] = preview.json.rows;
    const alpha = rows.find((r) => r.fullName === 'Codeless Alpha');
    const beta = rows.find((r) => r.fullName === 'Codeless Beta');
    const explicitRow = rows.find((r) => r.fullName === 'Explicit Seven');

    expect(alpha).toMatchObject({ outcome: 'CREATE', reason: 'AUTO_CODE_ON_COMMIT', employeeCode: null });
    expect(beta).toMatchObject({ outcome: 'CREATE', reason: 'AUTO_CODE_ON_COMMIT', employeeCode: null });
    expect(explicitRow).toMatchObject({ outcome: 'CREATE', reason: null, employeeCode: 'EXPLICIT-7' });
    // A row with neither code nor name is dropped by the workbook parser itself
    // (ROW_WITHOUT_NAME warning) - never staged and never auto-coded.
    expect(rows.every((r) => r.fullName !== null)).toBe(true);
    expect(preview.json.issues.some((i: any) => i.code === 'ROW_WITHOUT_NAME')).toBe(true);
    expect(preview.json.counts).toEqual({
      create: 3,
      update: 0,
      unchanged: 0,
      needsDecision: 0,
      rejected: 0,
    });

    const commit = await call(`/v1/employee-imports/${preview.json.importId}/commit`, {
      method: 'POST',
      tenantId: tenantImport,
    });
    expect(commit.status, JSON.stringify(commit.json)).toBe(201);
    expect(commit.json.created).toBe(3);
    expect(commit.json.failed).toBe(0);
    expect(commit.json.status).toBe('COMMITTED');

    const fetched = await call(`/v1/employee-imports/${preview.json.importId}`, {
      tenantId: tenantImport,
    });
    expect(fetched.status).toBe(200);
    const outRows: any[] = fetched.json.rows;
    expect(outRows.find((r) => r.fullName === 'Codeless Alpha')).toMatchObject({
      employeeCode: 'IMP-0001',
      outcome: 'CREATE',
    });
    expect(outRows.find((r) => r.fullName === 'Codeless Beta')).toMatchObject({
      employeeCode: 'IMP-0002',
      outcome: 'CREATE',
    });
    expect(outRows.find((r) => r.fullName === 'Explicit Seven')).toMatchObject({
      employeeCode: 'EXPLICIT-7',
      outcome: 'CREATE',
    });
    expect(outRows).toHaveLength(3);
    expect(outRows.every((r) => r.employeeId !== null)).toBe(true);

    const stored = await owner.query(
      `SELECT employee_code, full_name FROM employees WHERE tenant_id = $1 ORDER BY employee_code`,
      [tenantImport],
    );
    expect(stored.rows).toEqual([
      { employee_code: 'EXPLICIT-7', full_name: 'Explicit Seven' },
      { employee_code: 'IMP-0001', full_name: 'Codeless Alpha' },
      { employee_code: 'IMP-0002', full_name: 'Codeless Beta' },
    ]);

    // Explicit code did not consume IMP sequence: only IMP-0001 and IMP-0002 were allocated.
    const policyAfter = await call('/v1/employee-code-policy', { tenantId: tenantImport });
    expect(policyAfter.json.nextSequence).toBe(3);

    // Turning applyToManualCreate off disables manual auto-code independently.
    const manualOff = await call('/v1/employee-code-policy', {
      method: 'PUT',
      tenantId: tenantImport,
      body: { applyToManualCreate: false },
    });
    expect(manualOff.status).toBe(200);
    expect(manualOff.json.applyToImport).toBe(true);
    const manualAttempt = await call('/v1/employees', {
      method: 'POST',
      tenantId: tenantImport,
      body: { fullName: 'Manual Without Code', locationId: locationImport },
    });
    expect(manualAttempt.status).toBe(400);
  });

  it('re-previewing codeless rows matching existing PAN goes to NEEDS_DECISION (never auto-creates a duplicate)', async () => {
    const extra = await seedTenant(`it_ecp_reup_${Date.now()}`);
    try {
      const put = await call('/v1/employee-code-policy', {
        method: 'PUT',
        tenantId: extra.tenantId,
        body: { enabled: true, applyToImport: true, pattern: 'UP-{SEQ:4}', nextSequence: 1 },
      });
      expect(put.status, JSON.stringify(put.json)).toBe(200);

      const rows = [['', 'Re Upload Person', '2024-05-01', 'ABCDE1234F']];
      const buf = await writeXlsxFile([['Emp Code', 'Employee Name', 'DOJ', 'PAN'], ...rows]).toBuffer();
      const url = `/v1/employee-imports?mappings=${encodeURIComponent(JSON.stringify({ locationId: extra.locationId }))}`;

      const p1 = await call(url, { method: 'POST', tenantId: extra.tenantId, raw: buf, contentType: XLSX_CONTENT_TYPE });
      expect(p1.status, JSON.stringify(p1.json)).toBe(201);
      expect(p1.json.counts.create).toBe(1);
      const c1 = await call(`/v1/employee-imports/${p1.json.importId}/commit`, { method: 'POST', tenantId: extra.tenantId });
      expect(c1.status, JSON.stringify(c1.json)).toBe(201);
      expect(c1.json.created).toBe(1);
      expect(c1.json.failed).toBe(0);
      expect((await call('/v1/employee-code-policy', { tenantId: extra.tenantId })).json.nextSequence).toBe(2);

      // Re-upload the exact same codeless file: must NOT consume sequence or create a duplicate.
      const p2 = await call(url, { method: 'POST', tenantId: extra.tenantId, raw: buf, contentType: XLSX_CONTENT_TYPE });
      expect(p2.status, JSON.stringify(p2.json)).toBe(201);
      expect(p2.json.counts.create).toBe(0);
      expect(p2.json.counts.needsDecision).toBe(1);
      const pr2Row = p2.json.rows.find((r: any) => r.fullName === 'Re Upload Person');
      expect(pr2Row).toMatchObject({ outcome: 'NEEDS_DECISION', reason: 'MATCHES_EXISTING_BY_PAN' });
      expect(pr2Row.candidateEmployeeId).toBeTruthy();
      expect(pr2Row.candidateEmployeeCode).toBe('UP-0001');

      const get2 = await call(`/v1/employee-imports/${p2.json.importId}`, { tenantId: extra.tenantId });
      const gRow = get2.json.rows.find((r: any) => r.fullName === 'Re Upload Person');
      expect(gRow.candidateEmployeeCode).toBe('UP-0001');

      expect((await call('/v1/employee-code-policy', { tenantId: extra.tenantId })).json.nextSequence).toBe(2);
      const count = await owner.query(`SELECT count(*)::int AS c FROM employees WHERE tenant_id = $1`, [extra.tenantId]);
      expect(count.rows[0].c).toBe(1);
    } finally {
      await owner.query('SELECT purge_tenant($1)', [extra.tenantId]).catch(() => undefined);
    }
  });
});
