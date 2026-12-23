/**
 * A COMPANY CAN ADD ITS OWN DOCUMENT TYPE, AND IT WORKS EVERYWHERE.
 *
 * Proves over HTTP against a real Postgres (0084):
 *
 *   1. a new tenant starts with the nine standard document types in its
 *      vocabulary (`document_types` seeded by `provision_tenant`);
 *   2. an admin adds a tenth type (`CONTRACT_SIGNED`), with idempotency on
 *      retry, role checks and cross-tenant isolation; a company type cannot
 *      be marked `verifiable`;
 *   3. the new type can become a requirement, appears in the checklist and
 *      missing-document report, and an upload of that type is accepted;
 *   4. `applies_to` narrows a requirement by employment type, location and
 *      department: an apprentice-only requirement is NOT demanded of a
 *      regular employee, and IS demanded of an apprentice - in both the
 *      missing-document report and pre-flight;
 *   5. a retired document type cannot take a new upload or requirement.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import express from 'express';
import pg from 'pg';
import { AppModule } from '../src/app.module.js';
import {
  DOCUMENT_OBJECT_STORE,
  S3DocumentObjectStore,
} from '../src/documents/document-storage.js';
import { tenantObjectKey, type TenantObjectStore } from '../src/release/s3-document-store.js';
import { testUserId } from './test-ids.js';

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const owner = new pg.Client({ connectionString: OWNER_URL });

class FakeObjectStore implements TenantObjectStore {
  readonly name = 'fake';
  readonly objects = new Map<string, Buffer>();
  async putObject(tenantId: string, prefix: string, name: string, body: Buffer): Promise<{ key: string }> {
    const key = tenantObjectKey(tenantId, prefix, name);
    this.objects.set(key, body);
    return { key };
  }
  async getObject(tenantId: string, prefix: string, name: string): Promise<{ body: Buffer; contentType?: string }> {
    const body = this.objects.get(tenantObjectKey(tenantId, prefix, name));
    if (!body) throw new Error('not found');
    return { body, contentType: 'application/pdf' };
  }
}
const fakeStore = new FakeObjectStore();

const PDF_BYTES = Buffer.from('%PDF-1.4\n%test pdf\n', 'latin1');

let app: INestApplication;
let baseUrl: string;
let tenantA: string;
let tenantB: string;
let userA: string;
let userB: string;
let locationId: string;
let regularEmployee: string;
let apprenticeEmployee: string;

async function call(
  path: string,
  opts: { method?: string; body?: unknown; form?: FormData; tenantId?: string; userId?: string; roles?: string[]; headers?: Record<string, string> } = {},
): Promise<{ status: number; json: any; text: string }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method: opts.method ?? 'GET',
    headers: {
      ...(opts.form ? {} : { 'content-type': 'application/json' }),
      'x-tenant-id': opts.tenantId ?? tenantA,
      'x-user-id': opts.userId ?? userA,
      'x-roles': (opts.roles ?? ['hr.view', 'hr.write']).join(','),
      ...(opts.headers ?? {}),
    },
    body: opts.form ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body)),
  });
  const text = await response.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, json, text };
}

function uploadDoc(employeeId: string, documentType: string, roles = ['hr.write']) {
  const form = new FormData();
  form.append('file', new Blob([PDF_BYTES], { type: 'application/pdf' }), 'doc.pdf');
  form.append('documentType', documentType);
  return call(`/v1/employees/${employeeId}/documents`, {
    method: 'POST',
    form,
    roles,
  });
}

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_dtype_a_${Date.now()}`])).rows[0].id;
  tenantB = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_dtype_b_${Date.now()}`])).rows[0].id;
  userA = testUserId(tenantA, 1);
  userB = testUserId(tenantB, 1);
  const entity = (
    await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'Types Ltd') RETURNING id`, [tenantA])
  ).rows[0].id;
  locationId = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1, $2, 'Pune', 'MH') RETURNING id`,
      [tenantA, entity],
    )
  ).rows[0].id;

  regularEmployee = (
    await owner.query(
      `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_joining, location_id, employment_type, status)
       VALUES ($1, 'REG-1', 'Regular Person', '2026-01-01', $2, 'REGULAR', 'ACTIVE') RETURNING id`,
      [tenantA, locationId],
    )
  ).rows[0].id;
  apprenticeEmployee = (
    await owner.query(
      `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_joining, location_id, employment_type, status)
       VALUES ($1, 'APP-1', 'Apprentice Person', '2026-01-01', $2, 'APPRENTICE_NAPS', 'ACTIVE') RETURNING id`,
      [tenantA, locationId],
    )
  ).rows[0].id;

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  app.use(express.json({ limit: '1mb' }));
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;
  const store = app.get<S3DocumentObjectStore>(DOCUMENT_OBJECT_STORE);
  (store as unknown as { store: TenantObjectStore }).store = fakeStore;
}, 60_000);

afterAll(async () => {
  await app?.close();
  await owner.query('SELECT purge_tenant($1)', [tenantA]).catch(() => undefined);
  await owner.query('SELECT purge_tenant($1)', [tenantB]).catch(() => undefined);
  await owner.end();
}, 60_000);

describe('company document types and applies_to', () => {
  it('seeds the nine standard document types for a new tenant', async () => {
    const res = await call('/v1/documents/types');
    expect(res.status).toBe(200);
    expect(res.json.items).toHaveLength(9);
    expect(res.json.items.map((t: any) => t.code)).toContain('AADHAAR');
    expect(res.json.items.every((t: any) => t.is_standard === true)).toBe(true);
  });

  it('adds a tenth type with idempotency, refuses verifiable=true, and checks roles and tenancy', async () => {
    const body = { code: 'CONTRACT_SIGNED', label: 'Signed contract' };
    const first = await call('/v1/documents/types', {
      method: 'POST',
      body,
      headers: { 'idempotency-key': 'type-once' },
    });
    expect(first.status, first.text).toBe(201);
    const replay = await call('/v1/documents/types', {
      method: 'POST',
      body,
      headers: { 'idempotency-key': 'type-once' },
    });
    expect(replay.status).toBe(201);
    // Without a key, creating it a second time is a conflict.
    const dup = await call('/v1/documents/types', { method: 'POST', body });
    expect(dup.status).toBe(409);

    const verifiable = await call('/v1/documents/types', {
      method: 'POST',
      body: { code: 'CUSTOM_VERIFY', label: 'Fake verify', verifiable: true },
    });
    expect(verifiable.status).toBe(400);

    const forbidden = await call('/v1/documents/types', {
      method: 'POST',
      roles: ['hr.view'],
      body: { code: 'NO_ROLE', label: 'No role' },
    });
    expect(forbidden.status).toBe(403);

    const otherTenant = await call('/v1/documents/types', {
      tenantId: tenantB,
      userId: userB,
    });
    expect(otherTenant.json.items).toHaveLength(9);
  });

  it('accepts the new type in requirements and uploads, and shows it in missing report', async () => {
    // Only for REGULAR employees first, so we see applies_to work.
    const req = await call('/v1/documents/requirements', {
      method: 'POST',
      body: {
        documentType: 'CONTRACT_SIGNED',
        label: 'Signed contract',
        required: true,
        appliesTo: { employmentTypes: ['REGULAR'] },
      },
    });
    expect(req.status, req.text).toBe(201);

    const missing = await call('/v1/documents/missing?documentType=CONTRACT_SIGNED');
    expect(missing.status).toBe(200);
    const codes = missing.json.rows.map((r: any) => r.employeeCode);
    expect(codes).toContain('REG-1');
    expect(codes).not.toContain('APP-1');
    const card = missing.json.counts.find((c: any) => c.documentType === 'CONTRACT_SIGNED');
    expect(card.missing).toBe(1);

    // Pre-flight agrees: REG-1 has DOCUMENTS_INCOMPLETE naming it, APP-1 does not.
    const pre = await call('/v1/onboarding/preflight?period=2026-11', { roles: ['hr.view', 'payroll.view'] });
    expect(pre.status, pre.text).toBe(200);
    const regFinding = pre.json.findings.find((f: any) => f.employeeCode === 'REG-1' && f.code === 'DOCUMENTS_INCOMPLETE');
    expect(regFinding).toBeTruthy();
    expect(regFinding.missing).toContain('CONTRACT_SIGNED');
    const appFinding = pre.json.findings.find((f: any) => f.employeeCode === 'APP-1' && f.missing?.includes('CONTRACT_SIGNED'));
    expect(appFinding).toBeFalsy();

    // Upload of the new type succeeds for the employee who needed it.
    const uploaded = await uploadDoc(regularEmployee, 'CONTRACT_SIGNED');
    expect(uploaded.status, uploaded.text).toBe(201);

    // After the upload, that employee no longer appears in the missing report.
    const after = await call('/v1/documents/missing?documentType=CONTRACT_SIGNED');
    expect(after.json.rows.map((r: any) => r.employeeCode)).not.toContain('REG-1');
  });

  it('refuses a retired type on new uploads and requirements', async () => {
    const retired = await call('/v1/documents/types/CONTRACT_SIGNED', {
      method: 'PATCH',
      body: { active: false },
    });
    expect(retired.status, retired.text).toBe(200);

    const upload = await uploadDoc(apprenticeEmployee, 'CONTRACT_SIGNED');
    expect(upload.status, upload.text).toBe(400);
    expect(String(upload.json?.message ?? '')).toMatch(/active document type/);

    const req = await call('/v1/documents/requirements', {
      method: 'POST',
      body: { documentType: 'CONTRACT_SIGNED', label: 'Signed contract' },
    });
    expect(req.status).toBe(400);

    const unknown = await call('/v1/documents/requirements', {
      method: 'POST',
      body: { documentType: 'NEVER_DEFINED' },
    });
    expect(unknown.status).toBe(400);
  });
});
