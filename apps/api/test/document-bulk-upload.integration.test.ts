/**
 * BULK DOCUMENT UPLOAD (O6), end to end over HTTP against a real Postgres.
 *
 * Proves:
 *
 *   1. a zip of `<employee_code>__<document_type>.<ext>` entries uploads the
 *      one good file and rejects the others with EXACT reasons
 *      (EMPLOYEE_NOT_FOUND, FILENAME_FORMAT_INVALID,
 *      DOCUMENT_TYPE_NOT_ACTIVE), writing one `employee_documents` row; zip
 *      noise (directories, `__MACOSX/`, dotfiles) is skipped;
 *   2. the vault's magic-byte check still runs: a text file named `.pdf` is
 *      refused by `DocumentsService.upload`, not accepted by the batch;
 *   3. many files in one multipart request (`files` repeated) work too;
 *   4. an `Idempotency-Key` replays the identical response and writes no
 *      second document;
 *   5. an employee code of another tenant is EMPLOYEE_NOT_FOUND - the batch
 *      never crosses a tenant boundary;
 *   6. `hr.view` without `hr.write` is 403, and a successful batch writes ONE
 *      summary audit row carrying counts only, no PII.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import express from 'express';
import pg from 'pg';
import { zipSync } from 'fflate';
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

/** The bucket, faked UNDER the real store, so the key layout stays the product's. */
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

/** A PDF-shaped file: the vault checks the bytes, not the name. */
const PDF_BYTES = Buffer.from('%PDF-1.4\n%bulk upload pdf\n%%EOF\n', 'latin1');
const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('fake png', 'latin1'),
]);

let app: INestApplication;
let baseUrl: string;
let tenantA: string;
let tenantB: string;
let userA: string;
let userB: string;
let employeeA: string;
let employeeB: string;

async function call(
  path: string,
  opts: {
    method?: string;
    form?: FormData;
    tenantId?: string;
    userId?: string;
    roles?: string[];
    headers?: Record<string, string>;
  } = {},
): Promise<{ status: number; json: any; text: string }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method: opts.method ?? 'GET',
    headers: {
      'x-tenant-id': opts.tenantId ?? tenantA,
      'x-user-id': opts.userId ?? userA,
      'x-roles': (opts.roles ?? ['hr.view', 'hr.write']).join(','),
      ...(opts.headers ?? {}),
    },
    body: opts.form,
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

/** A zip of entries, built in memory. */
function zipOf(files: Record<string, Buffer | string>): Buffer {
  const input: Record<string, Uint8Array> = {};
  for (const [name, data] of Object.entries(files)) {
    input[name] = typeof data === 'string' ? Buffer.from(data, 'latin1') : data;
  }
  return Buffer.from(zipSync(input));
}

/** Upload one zip in the multipart `file` field. */
function bulkZip(bytes: Buffer, opts: Parameters<typeof call>[1] = {}) {
  const form = new FormData();
  form.append('file', new Blob([bytes], { type: 'application/zip' }), 'batch.zip');
  return call('/v1/documents/bulk-upload', { method: 'POST', form, ...opts });
}

/** Upload many files under repeated `files` parts. */
function bulkFiles(
  files: Array<{ name: string; bytes: Buffer; type?: string }>,
  opts: Parameters<typeof call>[1] = {},
) {
  const form = new FormData();
  for (const file of files) {
    form.append('files', new Blob([file.bytes], { type: file.type ?? 'application/pdf' }), file.name);
  }
  return call('/v1/documents/bulk-upload', { method: 'POST', form, ...opts });
}

/** Owner-role reads: the test sees the rows regardless of RLS. */
async function rows(sql: string, params: unknown[] = []): Promise<any[]> {
  return (await owner.query(sql, params)).rows;
}

async function documentCount(tenantId: string, employeeId?: string): Promise<number> {
  const r = employeeId
    ? await rows(
        `SELECT count(*)::int AS n FROM employee_documents WHERE tenant_id = $1 AND employee_id = $2`,
        [tenantId, employeeId],
      )
    : await rows(`SELECT count(*)::int AS n FROM employee_documents WHERE tenant_id = $1`, [tenantId]);
  return r[0].n as number;
}

beforeAll(async () => {
  await owner.connect();
  const stamp = Date.now();
  tenantA = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_bulk_a_${stamp}`])).rows[0].id;
  tenantB = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_bulk_b_${stamp}`])).rows[0].id;
  userA = testUserId(tenantA, 1);
  userB = testUserId(tenantB, 1);

  const seedPlace = async (tenant: string, tag: string) => {
    const entity = (
      await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, $2) RETURNING id`, [
        tenant,
        `Bulk Entity ${tag}`,
      ])
    ).rows[0].id;
    return (
      await owner.query(
        `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1, $2, $3, 'MH') RETURNING id`,
        [tenant, entity, `Bulk Office ${tag}`],
      )
    ).rows[0].id as string;
  };
  const placeA = await seedPlace(tenantA, 'A');
  const placeB = await seedPlace(tenantB, 'B');

  employeeA = (
    await owner.query(
      `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_joining, location_id)
       VALUES ($1, 'EMP-B1', 'Bulk Employee One', '2026-01-01', $2) RETURNING id`,
      [tenantA, placeA],
    )
  ).rows[0].id;
  employeeB = (
    await owner.query(
      `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_joining, location_id)
       VALUES ($1, 'EMP-B2', 'Bulk Employee Two', '2026-01-01', $2) RETURNING id`,
      [tenantB, placeB],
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

describe('bulk document upload', () => {
  it('uploads the one good zip entry and rejects the rest with exact reasons, writing one row', async () => {
    const before = await documentCount(tenantA);
    const res = await bulkZip(
      zipOf({
        'EMP-B1__MARKSHEET_10.pdf': PDF_BYTES,
        'NO_SUCH__PAN.pdf': PDF_BYTES,
        'GARBAGE.pdf': PDF_BYTES,
        'EMP-B1__NOT_A_TYPE.pdf': PDF_BYTES,
        // Noise a zip from a desktop carries: skipped, not reported.
        '__MACOSX/EMP-B1__PAN.pdf': PDF_BYTES,
        '.DS_Store': 'junk',
        'empty-dir/': Buffer.alloc(0),
      }),
    );
    expect(res.status, res.text).toBe(201);
    expect(res.json.summary).toEqual({ total: 4, uploaded: 1, rejected: 3, failed: 0 });

    const byName = new Map<string, any>(res.json.items.map((item: any) => [item.fileName, item]));
    const uploaded = byName.get('EMP-B1__MARKSHEET_10.pdf');
    expect(uploaded.outcome).toBe('UPLOADED');
    expect(uploaded.documentId).toBeTruthy();
    expect(byName.get('NO_SUCH__PAN.pdf')).toMatchObject({
      outcome: 'REJECTED',
      reason: 'EMPLOYEE_NOT_FOUND',
      employeeCode: 'NO_SUCH',
      documentType: 'PAN',
    });
    expect(byName.get('GARBAGE.pdf')).toMatchObject({
      outcome: 'REJECTED',
      reason: 'FILENAME_FORMAT_INVALID',
    });
    expect(byName.get('EMP-B1__NOT_A_TYPE.pdf')).toMatchObject({
      outcome: 'REJECTED',
      reason: 'DOCUMENT_TYPE_NOT_ACTIVE',
      documentType: 'NOT_A_TYPE',
    });

    // Exactly one document row, for the right employee and type.
    expect(await documentCount(tenantA)).toBe(before + 1);
    const row = (
      await rows(`SELECT employee_id, document_type, status FROM employee_documents WHERE id = $1`, [
        uploaded.documentId,
      ])
    )[0];
    expect(row.employee_id).toBe(employeeA);
    expect(row.document_type).toBe('MARKSHEET_10');
    expect(row.status).toBe('UPLOADED');
  });

  it('still refuses a non-PDF named .pdf: the vault magic-byte check is not bypassed', async () => {
    const res = await bulkFiles([
      { name: 'EMP-B1__MARKSHEET_12.pdf', bytes: Buffer.from('not a pdf', 'latin1') },
    ]);
    expect(res.status, res.text).toBe(201);
    expect(res.json.items[0].outcome).toBe('REJECTED');
    expect(res.json.items[0].reason).toMatch(/not a PDF, a PNG or a JPEG/i);

    const r = await rows(
      `SELECT count(*)::int AS n FROM employee_documents
        WHERE tenant_id = $1 AND employee_id = $2 AND document_type = 'MARKSHEET_12'`,
      [tenantA, employeeA],
    );
    expect(r[0].n).toBe(0);
  });

  it('accepts many files in one multipart request under a repeated field name', async () => {
    const res = await bulkFiles([
      { name: 'EMP-B1__BANK_PROOF.pdf', bytes: PDF_BYTES },
      { name: 'EMP-B1__PASSPORT_PHOTO.png', bytes: PNG_BYTES, type: 'image/png' },
    ]);
    expect(res.status, res.text).toBe(201);
    expect(res.json.summary).toEqual({ total: 2, uploaded: 2, rejected: 0, failed: 0 });
    expect(res.json.items.every((item: any) => item.outcome === 'UPLOADED' && item.documentId)).toBe(true);
  });

  it('accepts the same zip as a raw application/zip body', async () => {
    const response = await fetch(`${baseUrl}/v1/documents/bulk-upload`, {
      method: 'POST',
      headers: {
        'content-type': 'application/zip',
        'x-tenant-id': tenantA,
        'x-user-id': userA,
        'x-roles': 'hr.write',
      },
      body: zipOf({ 'EMP-B1__ADDRESS_PROOF.pdf': PDF_BYTES }),
    });
    const text = await response.text();
    expect(response.status, text).toBe(201);
    expect(JSON.parse(text).summary.uploaded).toBe(1);
  });

  it('replays the identical response for the same Idempotency-Key and uploads nothing twice', async () => {
    const headers = { 'idempotency-key': 'bulk-once' };
    const files = [{ name: 'EMP-B1__QUALIFICATION_OTHER.pdf', bytes: PDF_BYTES }];
    const first = await bulkFiles(files, { headers });
    expect(first.status, first.text).toBe(201);
    expect(first.json.summary.uploaded).toBe(1);
    const afterFirst = await documentCount(tenantA);

    const replay = await bulkFiles(files, { headers });
    expect(replay.status).toBe(first.status);
    expect(replay.json).toEqual(first.json);
    expect(await documentCount(tenantA)).toBe(afterFirst);
  });

  it('never matches another tenant\'s employee code', async () => {
    const beforeB = await documentCount(tenantB, employeeB);
    const cross = await bulkFiles([{ name: 'EMP-B2__MARKSHEET_10.pdf', bytes: PDF_BYTES }], {
      tenantId: tenantA,
      userId: userA,
    });
    expect(cross.status, cross.text).toBe(201);
    expect(cross.json.items[0]).toMatchObject({
      outcome: 'REJECTED',
      reason: 'EMPLOYEE_NOT_FOUND',
      employeeCode: 'EMP-B2',
    });
    expect(await documentCount(tenantB, employeeB)).toBe(beforeB);

    // The same name in its OWN tenant works: the refusal was tenancy, not a typo.
    const own = await bulkFiles([{ name: 'EMP-B2__MARKSHEET_10.pdf', bytes: PDF_BYTES }], {
      tenantId: tenantB,
      userId: userB,
    });
    expect(own.status, own.text).toBe(201);
    expect(own.json.summary.uploaded).toBe(1);
    expect(await documentCount(tenantB, employeeB)).toBe(beforeB + 1);
  });

  it('refuses a role without hr.write, and audits one summary row with counts only', async () => {
    const forbidden = await bulkFiles([{ name: 'EMP-B1__MARKSHEET_10.pdf', bytes: PDF_BYTES }], {
      roles: ['hr.view'],
    });
    expect(forbidden.status).toBe(403);

    const auditCount = async () =>
      (
        await rows(
          `SELECT count(*)::int AS n FROM audit_log WHERE tenant_id = $1 AND action = 'documents.bulk_uploaded'`,
          [tenantA],
        )
      )[0].n as number;
    const before = await auditCount();

    const ok = await bulkFiles([{ name: 'EMP-B1__EXPERIENCE_LETTER.pdf', bytes: PDF_BYTES }]);
    expect(ok.status, ok.text).toBe(201);

    const audit = await rows(
      `SELECT entity, after FROM audit_log
        WHERE tenant_id = $1 AND action = 'documents.bulk_uploaded' ORDER BY id`,
      [tenantA],
    );
    expect(audit.length).toBe(before + 1);
    const last = audit[audit.length - 1];
    expect(last.entity).toBe('document_bulk_upload');
    expect(last.after).toMatchObject({
      total: 1,
      uploaded: 1,
      rejected: 0,
      failed: 0,
      filenamesOutcomesCount: 1,
    });
    // No file contents, no employee code, no document type in the audit row.
    const serialized = JSON.stringify(last.after);
    expect(serialized).not.toContain('EMP-B1');
    expect(serialized).not.toContain('EXPERIENCE_LETTER');
  });
});
