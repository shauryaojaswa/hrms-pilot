/**
 * Binary document upload magic-byte enforcement, tested against real public
 * tiny files (github.com/mathiasbynens/small) AND self-contained synthetic bytes.
 *
 * The public corpus is never committed to the repo: it is read only when
 * `PUBLIC_TINY_CORPUS_DIR` points at a local directory of downloaded public
 * tiny files (CI runs the self-contained synthetic suite below).
 *
 * Invariants asserted on every upload:
 *   - sniffContentType(bytes) decides acceptance, never filename or MIME claim;
 *   - a refused upload writes ZERO employee_documents rows and ZERO stored objects;
 *   - an accepted upload writes exactly ONE row and ONE stored object whose bytes
 *     equal the upload byte-for-byte, with honest verification_status='NOT_VERIFIED'
 *     and virus_scan_status never falsely 'CLEAN' when scanner did not scan.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { AppModule } from '../src/app.module.js';
import { DOCUMENT_OBJECT_STORE, type S3DocumentObjectStore } from '../src/documents/document-storage.js';
import { sniffContentType } from '../src/documents/documents.service.js';
import { tenantObjectKey, type TenantObjectStore } from '../src/release/s3-document-store.js';
import { testUserId } from './test-ids.js';

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const PUBLIC_DIR = process.env.PUBLIC_TINY_CORPUS_DIR ?? '';
const DOC_TYPE = 'CORPUSDOC';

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
const ALLOWED = ['application/pdf', 'image/png', 'image/jpeg'];

function expectedHttpStatus(bytes: Buffer, claimedMime: string): number {
  const sniffed = sniffContentType(bytes);
  if (!sniffed) return 400;
  const claimed = claimedMime.split(';')[0]!.trim().toLowerCase();
  if (claimed && !ALLOWED.includes(claimed)) return 400;
  if (claimed && claimed !== sniffed) return 400;
  return 201;
}

let app: INestApplication;
let baseUrl = '';
let owner: pg.Client;
let tenantA = '';
let userA = '';
let employeeA = '';

async function docRowCount(): Promise<number> {
  const r = await owner.query(`SELECT count(*)::int AS n FROM employee_documents WHERE tenant_id = $1`, [tenantA]);
  return Number(r.rows[0].n);
}

async function upload(
  bytes: Buffer,
  fileName: string,
  mime: string,
  documentType = DOC_TYPE,
  roles = ['hr.write'],
): Promise<{ status: number; json: any; text: string }> {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(bytes)], { type: mime }), fileName);
  form.append('documentType', documentType);
  const response = await fetch(`${baseUrl}/v1/employees/${employeeA}/documents`, {
    method: 'POST',
    headers: {
      'x-tenant-id': tenantA,
      'x-user-id': userA,
      'x-roles': roles.join(','),
    },
    body: form,
  });
  const text = await response.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { status: response.status, json, text };
}

async function assertUploadMatchesOracle(
  label: string,
  bytes: Buffer,
  fileName: string,
  mime: string,
): Promise<void> {
  const expected = expectedHttpStatus(bytes, mime);
  const rowsBefore = await docRowCount();
  const storeBefore = fakeStore.objects.size;
  const res = await upload(bytes, fileName, mime);
  const rowsAfter = await docRowCount();
  const storeAfter = fakeStore.objects.size;
  expect(res.status, `${label}: ${res.status} ${res.text.slice(0, 300)}`).toBe(expected);
  if (expected === 201) {
    expect(rowsAfter - rowsBefore, `${label} row delta`).toBe(1);
    expect(storeAfter - storeBefore, `${label} stored object delta`).toBe(1);
    const r = await owner.query(
      `SELECT content_type, verification_status, virus_scan_status FROM employee_documents WHERE tenant_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1`,
      [tenantA],
    );
    expect(r.rows[0].content_type).toBe(sniffContentType(bytes));
    expect(r.rows[0].verification_status).toBe('NOT_VERIFIED');
    expect(r.rows[0].virus_scan_status).not.toBe('CLEAN');
    // Stored object bytes match uploaded bytes exactly (find newest object for this doc type prefix).
    const storedBuffers = [...fakeStore.objects.values()];
    expect(storedBuffers.some((b) => b.equals(bytes)), `${label} stored bytes identical`).toBe(true);
  } else {
    expect(rowsAfter, `${label} refused upload must write no DB row`).toBe(rowsBefore);
    expect(storeAfter, `${label} refused upload must write no stored object`).toBe(storeBefore);
    expect(res.text).not.toMatch(/at Object\.|at async |node:internal/);
  }
}

beforeAll(async () => {
  process.env.VIRUS_SCAN_REQUIRED = 'false';
  owner = new pg.Client({ connectionString: OWNER_URL });
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_binpub_${Date.now()}`])).rows[0].id;
  userA = testUserId(tenantA, 1);
  const entity = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'Bin Pub Ltd') RETURNING id`, [tenantA])).rows[0].id;
  const loc = (await owner.query(`INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'Pune','MH') RETURNING id`, [tenantA, entity])).rows[0].id;
  employeeA = (await owner.query(
    `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_joining, location_id, status) VALUES ($1,'BP-1','Bin Pub Synth','2026-01-01',$2,'ACTIVE') RETURNING id`,
    [tenantA, loc],
  )).rows[0].id;

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  app.use(express.json({ limit: '1mb' }));
  await app.listen(0);
  const address = app.getHttpServer().address();
  if (typeof address !== 'object' || !address) throw new Error('no http address');
  baseUrl = `http://127.0.0.1:${address.port}`;
  const store = app.get<S3DocumentObjectStore>(DOCUMENT_OBJECT_STORE);
  (store as unknown as { store: TenantObjectStore }).store = fakeStore;

  const ct = await fetch(`${baseUrl}/v1/documents/types`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-tenant-id': tenantA, 'x-user-id': userA, 'x-roles': 'hr.write' },
    body: JSON.stringify({ code: DOC_TYPE, label: 'Public corpus document' }),
  });
  if (ct.status !== 201 && ct.status !== 409) throw new Error(`create document type failed: ${ct.status} ${await ct.text()}`);
}, 60_000);

afterAll(async () => {
  await app?.close();
  if (tenantA) await owner.query('SELECT purge_tenant($1)', [tenantA]).catch(() => undefined);
  await owner?.end();
}, 60_000);

describe('document magic-byte vault (self-contained synthetic)', () => {
  it('accepts real PDF/PNG/JPEG magic and refuses disguised bytes, mismatched MIME, and non-upload roles', async () => {
    const pdf = Buffer.from('%PDF-1.4\n% synthetic test pdf body\n%%EOF\n', 'latin1');
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('synthetic png tail', 'latin1')]);
    const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('synthetic jpg tail', 'latin1')]);
    await assertUploadMatchesOracle('pdf as pdf', pdf, 'a.pdf', 'application/pdf');
    await assertUploadMatchesOracle('png as png', png, 'a.png', 'image/png');
    await assertUploadMatchesOracle('jpg as jpg', jpg, 'a.jpg', 'image/jpeg');
    await assertUploadMatchesOracle('pdf named png with png mime', pdf, 'a.png', 'image/png');
    await assertUploadMatchesOracle('png named pdf with pdf mime', png, 'a.pdf', 'application/pdf');
    await assertUploadMatchesOracle('gif bytes named pdf', Buffer.from('GIF89a fake', 'latin1'), 'a.pdf', 'application/pdf');
    await assertUploadMatchesOracle('html named pdf', Buffer.from('<html><script>alert(1)</script></html>', 'utf8'), 'a.pdf', 'application/pdf');
    await assertUploadMatchesOracle('pdf with text/html claim', pdf, 'a.pdf', 'text/html');
    await assertUploadMatchesOracle('empty file', Buffer.alloc(0), 'empty.pdf', 'application/pdf');
    await assertUploadMatchesOracle('3 byte prefix only', Buffer.from('%PD', 'latin1'), 'short.pdf', 'application/pdf');

    // RBAC deny-by-default: hr.view without hr.write is 403 and stores nothing.
    const rowsBefore = await docRowCount();
    const storeBefore = fakeStore.objects.size;
    const forbidden = await upload(pdf, 'rbac.pdf', 'application/pdf', DOC_TYPE, ['hr.view']);
    expect(forbidden.status).toBe(403);
    expect(await docRowCount()).toBe(rowsBefore);
    expect(fakeStore.objects.size).toBe(storeBefore);

    // Verification without a provider never claims VERIFIED.
    const doc = await owner.query(`SELECT id FROM employee_documents WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 1`, [tenantA]);
    const vres = await fetch(`${baseUrl}/v1/documents/${doc.rows[0].id}/verification`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-tenant-id': tenantA, 'x-user-id': userA, 'x-roles': 'hr.write' },
      body: '{}',
    });
    expect(vres.status).toBeLessThan(500);
    const afterV = await owner.query(`SELECT verification_status FROM employee_documents WHERE tenant_id = $1 AND id = $2`, [tenantA, doc.rows[0].id]);
    expect(afterV.rows[0].verification_status).toBe('NOT_VERIFIED');
  }, 60_000);
});

describe.skipIf(!PUBLIC_DIR)('document magic-byte vault against downloaded public tiny-file corpus', () => {
  it('22 public tiny files x 4 filename/MIME disguises obey byte-sniffing and never pollute storage on refusal', async () => {
    const files = fs.readdirSync(PUBLIC_DIR).filter((f) => fs.statSync(path.join(PUBLIC_DIR, f)).isFile()).sort();
    expect(files.length).toBeGreaterThanOrEqual(20);
    let acceptedCount = 0;
    let refusedCount = 0;
    const sniffHistogram: Record<string, number> = {};
    for (const f of files) {
      const bytes = fs.readFileSync(path.join(PUBLIC_DIR, f));
      const sniffed = sniffContentType(bytes) ?? 'REFUSED';
      sniffHistogram[sniffed] = (sniffHistogram[sniffed] ?? 0) + 1;
      const disguises: Array<[string, string]> = [
        [f, sniffed === 'application/pdf' ? 'application/pdf' : sniffed === 'image/png' ? 'image/png' : sniffed === 'image/jpeg' ? 'image/jpeg' : 'application/pdf'],
        ['renamed.pdf', 'application/pdf'],
        ['renamed.png', 'image/png'],
        ['renamed.jpg', 'image/jpeg'],
      ];
      for (const [name, mime] of disguises) {
        if (expectedHttpStatus(bytes, mime) === 201) acceptedCount++; else refusedCount++;
        await assertUploadMatchesOracle(`${f} as ${name} (${mime})`, bytes, name, mime);
      }
    }
    expect(acceptedCount + refusedCount).toBe(files.length * 4);
    expect(refusedCount).toBeGreaterThan(0);
    expect(acceptedCount).toBeGreaterThan(0);
    console.log('PUBLIC_BINARY_CORPUS_STATS=' + JSON.stringify({ files: files.length, uploads: files.length * 4, acceptedCount, refusedCount, sniffHistogram }));
  }, 180_000);
});
