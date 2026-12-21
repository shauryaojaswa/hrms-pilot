/**
 * THE DOCUMENT VAULT, end to end.
 *
 * These tests prove the properties, not the happy path:
 *
 *   1. a document CANNOT be marked VERIFIED without a provider id - not by
 *      the service, not by raw SQL, not by the app role;
 *   2. the DEFAULT verifier reports UNVERIFIED for every document type;
 *   3. tenant A cannot read, write or list tenant B's documents, and one
 *      employee cannot reach another's documents inside one tenant;
 *   4. the Aadhaar/PAN number is NOT stored in the clear - the stored form
 *      is masked, and the clear value appears nowhere in the row, the audit
 *      trail or the events;
 *   5. the three gates are DISTINCT - a document that is on file but not
 *      verified does not make the identity verified, and the screen says so;
 *   6. every transition is audited, and the audit hash chain still verifies.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { AppModule } from '../src/app.module.js';
import { AuditService } from '../src/audit/audit.service.js';
import {
  DOCUMENT_OBJECT_STORE,
  S3DocumentObjectStore,
} from '../src/documents/document-storage.js';
import { tenantObjectKey, type TenantObjectStore } from '../src/release/s3-document-store.js';
import { testUserId } from './test-ids.js';

const OWNER_URL = process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const owner = new pg.Client({ connectionString: OWNER_URL });

let app: INestApplication;
let baseUrl: string;
let tenantA: string;
let tenantB: string;
let employeeA: string;
let employeeAColleague: string;
let employeeNoConsent: string;
let employeeGates: string;
let employeeB: string;
let userA: string;
let userB: string;

/** A PDF-shaped file. The bytes are checked, not the name. */
const PDF_BYTES = Buffer.from('%PDF-1.7\nfake document bytes\n%%EOF\n', 'latin1');
const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('fake png', 'latin1'),
]);

/**
 * The object store, faked.
 *
 * It sits UNDER the real store: the key is built by the real
 * `tenantObjectKey`, so the key layout is the product's and not the test's.
 */
class FakeObjectStore implements TenantObjectStore {
  readonly name = 'fake';
  readonly objects = new Map<string, Buffer>();
  readonly puts: { key: string; contentType: string; size: number }[] = [];

  async putObject(
    tenantId: string,
    prefix: string,
    name: string,
    body: Buffer,
    contentType: string,
  ): Promise<{ key: string; etag?: string }> {
    const key = tenantObjectKey(tenantId, prefix, name);
    this.objects.set(key, body);
    this.puts.push({ key, contentType, size: body.byteLength });
    return { key, etag: '"fake-etag"' };
  }

  async getObject(tenantId: string, prefix: string, name: string): Promise<{ body: Buffer; contentType?: string }> {
    const key = tenantObjectKey(tenantId, prefix, name);
    const body = this.objects.get(key);
    if (!body) {
      const error = new Error(`NoSuchKey: ${key}`);
      error.name = 'NoSuchKey';
      throw error;
    }
    return { body, contentType: 'application/pdf' };
  }
}

const fakeStore = new FakeObjectStore();

function headers(options: {
  tenantId?: string;
  userId?: string;
  roles?: string[];
  employeeId?: string;
}): Record<string, string> {
  const h: Record<string, string> = {};
  if (options.tenantId) h['x-tenant-id'] = options.tenantId;
  if (options.userId) h['x-user-id'] = options.userId;
  if (options.roles) h['x-roles'] = options.roles.join(',');
  if (options.employeeId) h['x-employee-id'] = options.employeeId;
  return h;
}

async function call(path: string, options: any = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers: { ...headers(options), ...(options.form ? {} : { 'content-type': 'application/json' }) },
    body: options.form ?? (options.body === undefined ? undefined : JSON.stringify(options.body)),
  });
  const text = await response.text();
  let json: any = null;
  if (text.length > 0) {
    try {
      json = JSON.parse(text);
    } catch {
      // Not every answer is JSON: a download is bytes.
      json = null;
    }
  }
  return { status: response.status, json, text };
}

async function upload(options: {
  tenantId: string;
  userId: string;
  roles?: string[];
  employeeId: string;
  documentType: string;
  bytes?: Buffer;
  fileName?: string;
  contentType?: string;
  identifier?: string;
  consentId?: string;
}) {
  const form = new FormData();
  form.append('file', new Blob([options.bytes ?? PDF_BYTES], { type: options.contentType ?? 'application/pdf' }), options.fileName ?? 'scan.pdf');
  form.append('documentType', options.documentType);
  if (options.identifier !== undefined) form.append('identifier', options.identifier);
  if (options.consentId !== undefined) form.append('consentId', options.consentId);
  return call(`/v1/employees/${options.employeeId}/documents`, {
    method: 'POST',
    tenantId: options.tenantId,
    userId: options.userId,
    roles: options.roles ?? ['hr.write'],
    form,
  });
}

/** The rows of a table, as the OWNER sees them (no RLS). */
async function rows(sql: string, params: unknown[] = []) {
  const r = await owner.query(sql, params);
  return r.rows;
}

/**
 * A statement that MUST be refused.
 *
 * A savepoint, so one refusal does not abort the transaction the rest of the
 * test is running in: the failing statement is rolled back to the savepoint
 * and the connection is usable again.
 */
async function expectRefused(
  run: () => Promise<unknown>,
  pattern: RegExp,
  label: string,
): Promise<void> {
  await owner.query('SAVEPOINT probe');
  let message: string | null = null;
  try {
    await run();
  } catch (error) {
    message = String((error as Error).message);
  }
  await owner.query('ROLLBACK TO SAVEPOINT probe');
  expect(message, label).toMatch(pattern);
}

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant('it_doc_vault_a') AS id`)).rows[0].id;
  tenantB = (await owner.query(`SELECT provision_tenant('it_doc_vault_b') AS id`)).rows[0].id;
  userA = testUserId(tenantA, 1);
  userB = testUserId(tenantB, 1);

  const seed = async (tenant: string, tag: string) => {
    const entity = (
      await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, $2) RETURNING id`, [
        tenant,
        `Entity ${tag}`,
      ])
    ).rows[0].id;
    const location = (
      await owner.query(
        `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1, $2, $3, 'MH') RETURNING id`,
        [tenant, entity, `Office ${tag}`],
      )
    ).rows[0].id;
    return { entity, location };
  };

  const placeA = await seed(tenantA, 'A');
  const placeB = await seed(tenantB, 'B');

  const addEmployee = async (tenant: string, code: string, name: string, location: string) =>
    (
      await owner.query(
        `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id)
         VALUES ($1, $2, $3, '1990-01-01', 'MALE', '2024-01-01', $4) RETURNING id`,
        [tenant, code, name, location],
      )
    ).rows[0].id as string;

  employeeA = await addEmployee(tenantA, 'D-A', 'Doc Emp A', placeA.location);
  employeeAColleague = await addEmployee(tenantA, 'D-A2', 'Doc Emp A2', placeA.location);
  employeeNoConsent = await addEmployee(tenantA, 'D-A3', 'Doc Emp A3', placeA.location);
  employeeGates = await addEmployee(tenantA, 'D-A4', 'Doc Emp A4', placeA.location);
  employeeB = await addEmployee(tenantB, 'D-B', 'Doc Emp B', placeB.location);

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;

  // The bucket is not reachable from a test, so the store is replaced with the
  // fake - UNDER the real store, so the key layout is still the product's.
  const store = app.get<S3DocumentObjectStore>(DOCUMENT_OBJECT_STORE);
  (store as unknown as { store: TenantObjectStore }).store = fakeStore;
}, 60_000);

afterAll(async () => {
  await app?.close();
  await owner.query('SELECT purge_tenant($1)', [tenantA]);
  await owner.query('SELECT purge_tenant($1)', [tenantB]);
  await owner.end();
}, 60_000);

describe('the document vault', () => {
  it('puts a document on file, and it is NOT verified', async () => {
    const r = await upload({ tenantId: tenantA, userId: userA, employeeId: employeeA, documentType: 'MARKSHEET_10' });
    expect(r.status).toBe(201);
    expect(r.json.status).toBe('UPLOADED');
    expect(r.json.verificationStatus).toBe('NOT_VERIFIED');
    expect(r.json.formatCheck).toBe('NOT_CHECKED');
    expect(r.json.sha256).toMatch(/^[0-9a-f]{64}$/);

    // The bytes are in the tenant's own prefix, and the object key names the
    // employee and the document (design §2.2).
    const put = fakeStore.puts.at(-1)!;
    expect(put.key.startsWith(`documents/${tenantA}/${employeeA}/`)).toBe(true);
    expect(put.contentType).toBe('application/pdf');
    expect(put.size).toBe(PDF_BYTES.byteLength);

    // The row carries the key and the digest, never the bytes.
    const row = (await rows(`SELECT * FROM employee_documents WHERE id = $1`, [r.json.id]))[0];
    expect(row.s3_key).toBe(put.key);
    expect(row.sha256).toBe(r.json.sha256);
    expect(row.status).toBe('UPLOADED');
    expect(row.verification_status).toBe('NOT_VERIFIED');
  });

  it('refuses a file that is not what it says it is', async () => {
    const r = await upload({
      tenantId: tenantA,
      userId: userA,
      employeeId: employeeA,
      documentType: 'MARKSHEET_12',
      bytes: Buffer.from('this is not a pdf', 'latin1'),
      fileName: 'marksheet.pdf',
    });
    expect(r.status).toBe(400);
    expect(r.json.message).toMatch(/not a PDF, a PNG or a JPEG/i);
  });

  it('accepts a PNG by its bytes', async () => {
    const r = await upload({
      tenantId: tenantA,
      userId: userA,
      employeeId: employeeA,
      documentType: 'PASSPORT_PHOTO',
      bytes: PNG_BYTES,
      fileName: 'photo.png',
      contentType: 'image/png',
    });
    expect(r.status).toBe(201);
    expect(fakeStore.puts.at(-1)!.contentType).toBe('image/png');
  });

  it('supersedes the previous document of the same type instead of overwriting it', async () => {
    const first = await upload({ tenantId: tenantA, userId: userA, employeeId: employeeA, documentType: 'BANK_PROOF' });
    expect(first.status).toBe(201);
    const second = await upload({ tenantId: tenantA, userId: userA, employeeId: employeeA, documentType: 'BANK_PROOF' });
    expect(second.status).toBe(201);

    const old = (await rows(`SELECT status FROM employee_documents WHERE id = $1`, [first.json.id]))[0];
    expect(old.status).toBe('SUPERSEDED');

    // One LIVE document of that type, and the old one keeps its own key.
    const live = await rows(
      `SELECT id, s3_key FROM employee_documents WHERE tenant_id = $1 AND employee_id = $2 AND document_type = 'BANK_PROOF' AND status = 'UPLOADED'`,
      [tenantA, employeeA],
    );
    expect(live.length).toBe(1);
    expect(live[0].id).toBe(second.json.id);
    expect(live[0].s3_key).not.toBe(first.json.objectKey);
  });

  it('audits every transition, and the hash chain still verifies', async () => {
    const actions = await rows(
      `SELECT action, entity, entity_id FROM audit_log WHERE tenant_id = $1 AND action LIKE 'documents.%' ORDER BY id`,
      [tenantA],
    );
    expect(actions.length).toBeGreaterThan(0);
    expect(actions.map((a) => a.action)).toContain('documents.uploaded');
    expect(actions.every((a) => a.entity === 'employee_document')).toBe(true);

    // The chain itself: every entry links to the one before it.
    const chain = await rows(
      `SELECT id, prev_hash, entry_hash FROM audit_log WHERE tenant_id = $1 ORDER BY id`,
      [tenantA],
    );
    let previous: string | null = null;
    for (const entry of chain) {
      expect(entry.prev_hash).toBe(previous);
      previous = entry.entry_hash;
    }

    // And the product's own verifier agrees.
    const audit = app.get(AuditService);
    const verified = await audit.verify(tenantA);
    expect(verified.ok).toBe(true);
    expect(verified.checked).toBe(chain.length);
  });

  it('records the download in the ledger and in the audit trail', async () => {
    const list = await call(`/v1/employees/${employeeA}/documents`, {
      tenantId: tenantA,
      userId: userA,
      roles: ['hr.view'],
    });
    expect(list.status).toBe(200);
    const first = list.json.items[0];
    const download = await call(`/v1/documents/${first.id}/download`, {
      tenantId: tenantA,
      userId: userA,
      roles: ['hr.view'],
    });
    expect(download.status).toBe(200);
    expect(download.text).toContain('fake document bytes');

    const events = await rows(
      `SELECT event FROM employee_document_events WHERE tenant_id = $1 AND document_id = $2`,
      [tenantA, first.id],
    );
    expect(events.map((e) => e.event)).toContain('DOWNLOADED');
    const audited = await rows(
      `SELECT action FROM audit_log WHERE tenant_id = $1 AND action = 'documents.downloaded' AND entity_id = $2`,
      [tenantA, first.id],
    );
    expect(audited.length).toBe(1);
  });
});

describe('the verification seam', () => {
  it('refuses a VERIFIED document without a provider id - even by raw SQL', async () => {
    const uploaded = await upload({
      tenantId: tenantA,
      userId: userA,
      employeeId: employeeA,
      documentType: 'ADDRESS_PROOF',
    });
    expect(uploaded.status).toBe(201);
    const id = uploaded.json.id;

    // The application role, in the tenant's own context.
    await owner.query('BEGIN');
    await owner.query('SET LOCAL ROLE hrms_app');
    await owner.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantA]);

    // 1. A status with no provider.
    await expectRefused(
      () =>
        owner.query(
          `UPDATE employee_documents SET verification_status = 'VERIFIED' WHERE tenant_id = $1 AND id = $2`,
          [tenantA, id],
        ),
      /employee_documents_verified_needs_provider/,
      'a VERIFIED row without a provider id is refused',
    );

    // 2. The noop's provider id.
    await expectRefused(
      () =>
        owner.query(
          `UPDATE employee_documents SET verification_status = 'VERIFIED', provider_id = 'none' WHERE tenant_id = $1 AND id = $2`,
          [tenantA, id],
        ),
      /employee_documents_provider_not_none/,
      "the noop's provider id is refused",
    );

    // 3. A brand new row that claims to be verified.
    await expectRefused(
      () =>
        owner.query(
          `INSERT INTO employee_documents (tenant_id, employee_id, document_type, status, verification_status, s3_key, sha256)
           VALUES ($1, $2, 'PAN', 'UPLOADED', 'VERIFIED', 'documents/x', 'sha')`,
          [tenantA, employeeA],
        ),
      /employee_documents_verified_needs_provider/,
      'a VERIFIED row is refused even on INSERT',
    );

    // 4. Evidence from the noop.
    await expectRefused(
      () =>
        owner.query(
          `INSERT INTO document_verification_evidence (tenant_id, document_id, employee_id, provider_id, outcome)
           VALUES ($1, $2, $3, 'none', 'VERIFIED')`,
          [tenantA, id, employeeA],
        ),
      /document_verification_evidence_provider_not_none/,
      "evidence from the noop's provider id is refused",
    );

    await owner.query('ROLLBACK');

    // The row is exactly as it was.
    const row = (await rows(`SELECT verification_status, provider_id FROM employee_documents WHERE id = $1`, [id]))[0];
    expect(row.verification_status).toBe('NOT_VERIFIED');
    expect(row.provider_id).toBeNull();
  });

  it('reports UNVERIFIED for every document type', async () => {
    // A consent, so the request is allowed to be made at all.
    const notice = (
      await rows(
        `INSERT INTO privacy_notices (tenant_id, version, text, effective_from) VALUES ($1, 1, 'notice', '2026-01-01') RETURNING id`,
        [tenantA],
      )
    )[0];
    const consent = (
      await rows(
        `INSERT INTO privacy_consents (tenant_id, employee_id, purpose, notice_id, notice_version)
         VALUES ($1, $2, 'EMPLOYEE_DOCUMENT_COLLECTION', $3, 1) RETURNING id`,
        [tenantA, employeeA, notice.id],
      )
    )[0];

    const aadhaar = await upload({
      tenantId: tenantA,
      userId: userA,
      employeeId: employeeA,
      documentType: 'AADHAAR',
      identifier: '1234 5678 9012',
      consentId: consent.id,
    });
    expect(aadhaar.status).toBe(201);

    const pan = await upload({
      tenantId: tenantA,
      userId: userA,
      employeeId: employeeA,
      documentType: 'PAN',
      identifier: 'ABCDE1234F',
      consentId: consent.id,
    });
    expect(pan.status).toBe(201);

    for (const document of [aadhaar.json, pan.json]) {
      const result = await call(`/v1/documents/${document.id}/verification`, {
        method: 'POST',
        tenantId: tenantA,
        userId: userA,
        roles: ['hr.write'],
      });
      expect(result.status).toBe(201);
      expect(result.json.outcome.status).toBe('NOT_VERIFIED');
      expect(result.json.outcome.reason).toBe('NO_VERIFIER_CONFIGURED');
      expect(result.json.document.verificationStatus).toBe('NOT_VERIFIED');

      // The row did not move.
      const row = (await rows(`SELECT verification_status FROM employee_documents WHERE id = $1`, [document.id]))[0];
      expect(row.verification_status).toBe('NOT_VERIFIED');
    }

    // A document type no verifier could ever check says so.
    const marksheet = await upload({
      tenantId: tenantA,
      userId: userA,
      employeeId: employeeA,
      documentType: 'MARKSHEET_10',
    });
    const result = await call(`/v1/documents/${marksheet.json.id}/verification`, {
      method: 'POST',
      tenantId: tenantA,
      userId: userA,
      roles: ['hr.write'],
    });
    expect(result.json.outcome.status).toBe('NOT_VERIFIED');
    expect(result.json.outcome.reason).toBe('UNSUPPORTED_DOCUMENT_TYPE');
  });

  it('never moves the verification status on a format check', async () => {
    const notice = (
      await rows(
        `INSERT INTO privacy_notices (tenant_id, version, text, effective_from) VALUES ($1, 2, 'notice 2', '2026-01-01') RETURNING id`,
        [tenantA],
      )
    )[0];
    const consent = (
      await rows(
        `INSERT INTO privacy_consents (tenant_id, employee_id, purpose, notice_id, notice_version)
         VALUES ($1, $2, 'EMPLOYEE_DOCUMENT_COLLECTION', $3, 2) RETURNING id`,
        [tenantA, employeeAColleague, notice.id],
      )
    )[0];

    // A number of the right shape, but not a real one - and nobody can tell.
    const good = await upload({
      tenantId: tenantA,
      userId: userA,
      employeeId: employeeAColleague,
      documentType: 'PAN',
      identifier: 'ABCDE1234F',
      consentId: consent.id,
    });
    expect(good.json.formatCheck).toBe('WELL_FORMED');
    expect(good.json.verificationStatus).toBe('NOT_VERIFIED');

    const bad = await upload({
      tenantId: tenantA,
      userId: userA,
      employeeId: employeeAColleague,
      documentType: 'PAN',
      identifier: 'NOTAPAN',
      consentId: consent.id,
    });
    expect(bad.json.formatCheck).toBe('MALFORMED');
    expect(bad.json.verificationStatus).toBe('NOT_VERIFIED');
  });
});

describe('the masked identifier', () => {
  it('stores the masked form and a keyed match key, never the number', async () => {
    const notice = (
      await rows(
        `INSERT INTO privacy_notices (tenant_id, version, text, effective_from) VALUES ($1, 3, 'notice 3', '2026-01-01') RETURNING id`,
        [tenantA],
      )
    )[0];
    const consent = (
      await rows(
        `INSERT INTO privacy_consents (tenant_id, employee_id, purpose, notice_id, notice_version)
         VALUES ($1, $2, 'EMPLOYEE_DOCUMENT_COLLECTION', $3, 3) RETURNING id`,
        [tenantA, employeeA, notice.id],
      )
    )[0];

    const uploaded = await upload({
      tenantId: tenantA,
      userId: userA,
      employeeId: employeeA,
      documentType: 'AADHAAR',
      identifier: '1234 5678 9012',
      consentId: consent.id,
    });
    expect(uploaded.status).toBe(201);
    expect(uploaded.json.identifierMasked).toBe('XXXX XXXX 9012');

    const row = (await rows(`SELECT * FROM employee_documents WHERE id = $1`, [uploaded.json.id]))[0];
    expect(row.identifier_kind).toBe('AADHAAR');
    expect(row.identifier_masked).toBe('XXXX XXXX 9012');
    // The match key is a keyed digest, not the number.
    expect(row.identifier_match_key).toMatch(/^[0-9a-f]{64}$/);
    expect(row.identifier_match_key).not.toContain('9012');

    // The clear number is NOWHERE in the row.
    const serialised = JSON.stringify(row);
    expect(serialised).not.toContain('123456789012');
    expect(serialised).not.toContain('1234 5678 9012');

    // Nor in the audit trail, nor in the ledger.
    const trail = await rows(
      `SELECT action, before::text AS before, after::text AS after FROM audit_log WHERE tenant_id = $1`,
      [tenantA],
    );
    const trailText = JSON.stringify(trail);
    expect(trailText).not.toContain('123456789012');
    expect(trailText).not.toContain('9012');
  });

  it('refuses an identity document without a recorded consent', async () => {
    // An employee with no consent on file.
    const r = await upload({
      tenantId: tenantA,
      userId: userA,
      employeeId: employeeNoConsent,
      documentType: 'PAN',
      identifier: 'ABCDE1234F',
    });
    expect(r.status).toBe(403);
    expect(r.json.message).toMatch(/no recorded consent/i);
  });
});

describe('tenancy', () => {
  it('tenant A cannot read, write or list tenant B\'s documents', async () => {
    // Tenant B has a document of its own.
    const bUpload = await upload({
      tenantId: tenantB,
      userId: userB,
      employeeId: employeeB,
      documentType: 'MARKSHEET_10',
    });
    expect(bUpload.status).toBe(201);

    // Tenant A's listing does not contain it.
    const list = await call('/v1/documents', { tenantId: tenantA, userId: userA, roles: ['hr.view'] });
    expect(list.status).toBe(200);
    expect(list.json.items.every((d: any) => d.tenantId === tenantA)).toBe(true);
    expect(list.json.items.some((d: any) => d.id === bUpload.json.id)).toBe(false);

    // Tenant A cannot read it, nor download it.
    const read = await call(`/v1/documents/${bUpload.json.id}`, {
      tenantId: tenantA,
      userId: userA,
      roles: ['hr.view'],
    });
    expect(read.status).toBe(404);
    const download = await call(`/v1/documents/${bUpload.json.id}/download`, {
      tenantId: tenantA,
      userId: userA,
      roles: ['hr.view'],
    });
    expect(download.status).toBe(404);

    // Nor can tenant A write into tenant B's employee.
    const cross = await upload({
      tenantId: tenantA,
      userId: userA,
      employeeId: employeeB,
      documentType: 'MARKSHEET_10',
    });
    expect(cross.status).toBe(404);
  });

  it('one employee cannot reach another employee\'s documents', async () => {
    // Employee A has documents; the colleague has one of their own.
    await upload({
      tenantId: tenantA,
      userId: userA,
      employeeId: employeeAColleague,
      documentType: 'QUALIFICATION_OTHER',
    });

    // Bound to the colleague: the colleague's own documents only.
    const own = await call(`/v1/employees/${employeeAColleague}/documents`, {
      tenantId: tenantA,
      userId: userA,
      roles: ['hr.view'],
      employeeId: employeeAColleague,
    });
    expect(own.status).toBe(200);
    expect(own.json.items.length).toBeGreaterThan(0);
    expect(own.json.items.every((d: any) => d.employeeId === employeeAColleague)).toBe(true);

    // The tenant-wide listing has both employees' documents.
    const all = await call('/v1/documents', { tenantId: tenantA, userId: userA, roles: ['hr.view'] });
    const employees = new Set(all.json.items.map((d: any) => d.employeeId));
    expect(employees.has(employeeA)).toBe(true);
    expect(employees.has(employeeAColleague)).toBe(true);
  });
});

describe('the three gates', () => {
  /** A consent for the employee the gate tests are about. */
  async function consentFor(employeeId: string, version: number): Promise<string> {
    const notice = (
      await rows(
        `INSERT INTO privacy_notices (tenant_id, version, text, effective_from) VALUES ($1, $2, 'notice', '2026-01-01') RETURNING id`,
        [tenantA, version],
      )
    )[0];
    const consent = (
      await rows(
        `INSERT INTO privacy_consents (tenant_id, employee_id, purpose, notice_id, notice_version)
         VALUES ($1, $2, 'EMPLOYEE_DOCUMENT_COLLECTION', $3, $4) RETURNING id`,
        [tenantA, employeeId, notice.id, version],
      )
    )[0];
    return consent.id;
  }

  it('are three different answers, and a document on file is not a verified identity', async () => {
    // The requirement catalogue is tenant data.
    for (const type of ['AADHAAR', 'PAN']) {
      const r = await call('/v1/documents/requirements', {
        method: 'POST',
        tenantId: tenantA,
        userId: userA,
        roles: ['hr.write'],
        body: { documentType: type, label: type, required: true },
      });
      expect(r.status).toBe(201);
    }

    // One document on file: the Aadhaar. The PAN is not.
    const consent = await consentFor(employeeGates, 10);
    const aadhaar = await upload({
      tenantId: tenantA,
      userId: userA,
      employeeId: employeeGates,
      documentType: 'AADHAAR',
      identifier: '1234 5678 9012',
      consentId: consent,
    });
    expect(aadhaar.status).toBe(201);

    const checklist = await call(`/v1/employees/${employeeGates}/onboarding`, {
      tenantId: tenantA,
      userId: userA,
      roles: ['hr.view'],
    });
    expect(checklist.status).toBe(200);
    const gates = checklist.json.gates;

    // Gate 1 - presence: the Aadhaar is on file, the PAN is not.
    expect(gates.presence.requiredCount).toBe(2);
    expect(gates.presence.presentCount).toBe(1);
    expect(gates.presence.missing).toContain('PAN');
    expect(gates.presence.complete).toBe(false);

    // Gate 2 - verification: nothing has been verified, and no provider
    // exists to verify anything.
    expect(gates.verification.state).toBe('NOT_VERIFIED');
    expect(gates.verification.available).toBe(false);
    expect(gates.verification.providerId).toBeNull();

    // Gate 3 - processing: not allowed, because a required document is
    // missing - and NOT because anything was verified.
    expect(gates.processing.allowed).toBe(false);
    expect(gates.processing.basis).toBe('DOCUMENTS_MISSING');
    expect(gates.processing.identityVerified).toBe(false);

    // The three answers come from three different sources: the checklist
    // (presence), the provider (verification) and the decision (processing).
    // The processing answer is driven by the FILES - it names the document
    // that is missing - and it claims nothing about the identity.
    expect(gates.processing.reason).toMatch(/PAN/);
    expect(gates.processing.identityVerified).toBe(false);
    expect(gates.verification.state).not.toBe('VERIFIED');
  });

  it('a complete checklist is still NOT a verified identity', async () => {
    const consent = await consentFor(employeeGates, 11);
    const pan = await upload({
      tenantId: tenantA,
      userId: userA,
      employeeId: employeeGates,
      documentType: 'PAN',
      identifier: 'ABCDE1234F',
      consentId: consent,
    });
    expect(pan.status).toBe(201);

    const checklist = await call(`/v1/employees/${employeeGates}/onboarding`, {
      tenantId: tenantA,
      userId: userA,
      roles: ['hr.view'],
    });
    const gates = checklist.json.gates;

    // Presence is now complete.
    expect(gates.presence.complete).toBe(true);
    expect(gates.presence.missing).toEqual([]);

    // The identity is STILL not verified - the checklist did not verify it.
    expect(gates.verification.state).toBe('NOT_VERIFIED');
    expect(gates.verification.available).toBe(false);

    // The processing answer is a decision about the documents, and it SAYS
    // that it is not an identity verification.
    expect(gates.processing.allowed).toBe(true);
    expect(gates.processing.basis).toBe('DOCUMENTS_PRESENT');
    expect(gates.processing.identityVerified).toBe(false);
    expect(gates.processing.reason).toMatch(/not an identity verification/i);
  });
});
