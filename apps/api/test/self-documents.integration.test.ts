/**
 * THE EMPLOYEE'S OWN DOCUMENTS (design §3.1, §2.1).
 *
 * The properties this file proves:
 *
 *   1. an employee uploads a document for THEMSELVES, and sees their own
 *      documents and nobody else's;
 *   2. an employee cannot NAME a colleague - there is no employee id in the
 *      route, in the body or in a query string, and one that is sent changes
 *      nothing;
 *   3. a session that resolves to no employee is 403;
 *   4. tenant A's employee cannot see tenant B's documents;
 *   5. the upload goes through the VAULT'S OWN path: the same rules, the
 *      same ledger, the same audit chain;
 *   6. the three gates are the same three gates the administrator sees.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { AppModule } from '../src/app.module.js';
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
let employeeSelf: string;
let employeeColleague: string;
let employeeOtherTenant: string;
let userSelf: string;
let userNobody: string;
let userSelfB: string;

/** A PDF-shaped file. The bytes are checked, not the name. */
const PDF_BYTES = Buffer.from('%PDF-1.7\nfake document bytes\n%%EOF\n', 'latin1');

/** The object store, faked - under the real one, so the key layout is the product's. */
class FakeObjectStore implements TenantObjectStore {
  readonly name = 'fake';
  readonly objects = new Map<string, Buffer>();
  readonly puts: { key: string }[] = [];

  async putObject(
    tenantId: string,
    prefix: string,
    name: string,
    body: Buffer,
  ): Promise<{ key: string; etag?: string }> {
    const key = tenantObjectKey(tenantId, prefix, name);
    this.objects.set(key, body);
    this.puts.push({ key });
    return { key, etag: '"fake-etag"' };
  }

  async getObject(tenantId: string, prefix: string, name: string): Promise<{ body: Buffer; contentType?: string }> {
    return {
      body: this.objects.get(tenantObjectKey(tenantId, prefix, name))!,
      contentType: 'application/pdf',
    };
  }
}

const fakeStore = new FakeObjectStore();

function headers(options: { tenantId?: string; userId?: string; form?: boolean }): Record<string, string> {
  const h: Record<string, string> = {};
  if (options.tenantId) h['x-tenant-id'] = options.tenantId;
  if (options.userId) h['x-user-id'] = options.userId;
  if (!options.form) h['content-type'] = 'application/json';
  return h;
}

async function call(path: string, options: any = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers: headers(options),
    body: options.form ?? (options.body === undefined ? undefined : JSON.stringify(options.body)),
  });
  const bytes = Buffer.from(await response.arrayBuffer());
  const text = bytes.toString('utf8');
  let json: any = null;
  if (text.length > 0) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { status: response.status, json, text, bytes, headers: response.headers };
}

/** A multipart upload on the SELF surface. */
async function uploadSelf(options: {
  tenantId: string;
  userId: string;
  documentType: string;
  bytes?: Buffer;
  fileName?: string;
  contentType?: string;
  extra?: Record<string, string>;
}) {
  const form = new FormData();
  form.append(
    'file',
    new Blob([options.bytes ?? PDF_BYTES], { type: options.contentType ?? 'application/pdf' }),
    options.fileName ?? 'scan.pdf',
  );
  form.append('documentType', options.documentType);
  for (const [key, value] of Object.entries(options.extra ?? {})) form.append(key, value);
  return call('/v1/self/documents', {
    method: 'POST',
    tenantId: options.tenantId,
    userId: options.userId,
    form,
  });
}

async function rows(sql: string, params: unknown[] = []) {
  const r = await owner.query(sql, params);
  return r.rows;
}

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant('it_self_docs_a') AS id`)).rows[0].id;
  tenantB = (await owner.query(`SELECT provision_tenant('it_self_docs_b') AS id`)).rows[0].id;

  userSelf = testUserId(tenantA, 1);
  userNobody = testUserId(tenantA, 2);
  userSelfB = testUserId(tenantB, 1);

  for (const [tenant, uid, name] of [
    [tenantA, userSelf, 'self-docs@test.com'],
    [tenantA, userNobody, 'self-docs-nobody@test.com'],
    [tenantB, userSelfB, 'self-docs-b@test.com'],
  ] as Array<[string, string, string]>) {
    await owner.query(
      `INSERT INTO users (tenant_id, id, full_name, email, status) VALUES ($1,$2,$3,$4,'ACTIVE')
       ON CONFLICT (id) DO NOTHING`,
      [tenant, uid, name, name],
    );
  }

  const seed = async (tenant: string, tag: string) => {
    const entity = (
      await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,$2) RETURNING id`, [
        tenant,
        `Entity ${tag}`,
      ])
    ).rows[0].id;
    const location = (
      await owner.query(
        `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,$3,'MH') RETURNING id`,
        [tenant, entity, `Office ${tag}`],
      )
    ).rows[0].id;
    return location;
  };
  const placeA = await seed(tenantA, 'A');
  const placeB = await seed(tenantB, 'B');

  const addEmployee = async (tenant: string, code: string, name: string, location: string) =>
    (
      await owner.query(
        `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id)
         VALUES ($1,$2,$3,'1990-01-01','MALE','2024-01-01',$4) RETURNING id`,
        [tenant, code, name, location],
      )
    ).rows[0].id as string;

  employeeSelf = await addEmployee(tenantA, 'SD-A', 'Self Docs Employee', placeA);
  employeeColleague = await addEmployee(tenantA, 'SD-A2', 'Self Docs Colleague', placeA);
  employeeOtherTenant = await addEmployee(tenantB, 'SD-B', 'Self Docs Other Tenant', placeB);

  await owner.query(
    `INSERT INTO memberships (tenant_id, user_id, employee_id, roles) VALUES ($1,$2,$3,$4)`,
    [tenantA, userSelf, employeeSelf, []],
  );
  await owner.query(
    `INSERT INTO memberships (tenant_id, user_id, employee_id, roles) VALUES ($1,$2,$3,$4)`,
    [tenantB, userSelfB, employeeOtherTenant, []],
  );
  // userNobody deliberately has NO membership row.

  // The requirement catalogue of tenant A: one required document.
  await owner.query(
    `INSERT INTO document_requirements (tenant_id, document_type, label, required)
     VALUES ($1,'MARKSHEET_10','Marksheet 10',true)`,
    [tenantA],
  );

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.listen(0);
  baseUrl = `http://127.0.0.1:${app.getHttpServer().address().port}`;

  const store = app.get<S3DocumentObjectStore>(DOCUMENT_OBJECT_STORE);
  (store as unknown as { store: TenantObjectStore }).store = fakeStore;
}, 60_000);

afterAll(async () => {
  await app?.close();
  await owner.query('SELECT purge_tenant($1)', [tenantA]);
  await owner.query('SELECT purge_tenant($1)', [tenantB]);
  await owner.end();
}, 60_000);

describe("the employee's own documents", () => {
  it('an employee uploads a document for THEMSELVES and sees it', async () => {
    const uploaded = await uploadSelf({
      tenantId: tenantA,
      userId: userSelf,
      documentType: 'MARKSHEET_10',
    });
    expect(uploaded.status).toBe(201);
    expect(uploaded.json.employeeId).toBe(employeeSelf);
    expect(uploaded.json.status).toBe('UPLOADED');
    expect(uploaded.json.verificationStatus).toBe('NOT_VERIFIED');

    const list = await call('/v1/self/documents', { tenantId: tenantA, userId: userSelf });
    expect(list.status).toBe(200);
    expect(list.json.items.length).toBe(1);
    expect(list.json.items[0].employeeId).toBe(employeeSelf);

    // The bytes went into the tenant's own prefix, under the employee.
    const put = fakeStore.puts.at(-1)!;
    expect(put.key.startsWith(`documents/${tenantA}/${employeeSelf}/`)).toBe(true);
  });

  it('an employee sees ONLY their own documents', async () => {
    // A document of the colleague's, put on file by the administrator.
    const colleagueDocument = (
      await rows(
        `INSERT INTO employee_documents (tenant_id, employee_id, document_type, status, s3_key, sha256)
         VALUES ($1,$2,'QUALIFICATION_OTHER','UPLOADED','documents/x','sha') RETURNING id`,
        [tenantA, employeeColleague],
      )
    )[0].id;

    const list = await call('/v1/self/documents', { tenantId: tenantA, userId: userSelf });
    expect(list.status).toBe(200);
    expect(list.json.items.length).toBe(1);
    expect(list.json.items.every((item: any) => item.employeeId === employeeSelf)).toBe(true);
    expect(JSON.stringify(list.json)).not.toContain(colleagueDocument);
  });

  it('an employee cannot NAME a colleague: there is no employee id to name', async () => {
    // In the body...
    const form = new FormData();
    form.append('file', new Blob([PDF_BYTES], { type: 'application/pdf' }), 'named.pdf');
    form.append('documentType', 'BANK_PROOF');
    form.append('employeeId', employeeColleague);
    const named = await call('/v1/self/documents', {
      method: 'POST',
      tenantId: tenantA,
      userId: userSelf,
      form,
    });
    expect(named.status).toBe(201);
    // The document is the CALLER's, whoever they named.
    expect(named.json.employeeId).toBe(employeeSelf);

    const onColleague = await rows(
      `SELECT count(*)::int AS n FROM employee_documents WHERE tenant_id = $1 AND employee_id = $2`,
      [tenantA, employeeColleague],
    );
    expect(onColleague[0].n).toBe(1); // only the one the administrator seeded

    // ...and in the query string.
    const list = await call(`/v1/self/documents?employeeId=${employeeColleague}`, {
      tenantId: tenantA,
      userId: userSelf,
    });
    expect(list.status).toBe(200);
    expect(list.json.items.every((item: any) => item.employeeId === employeeSelf)).toBe(true);
  });

  it('a session with NO employee is 403 - never 200, never 500', async () => {
    const list = await call('/v1/self/documents', { tenantId: tenantA, userId: userNobody });
    expect(list.status).toBe(403);

    const uploaded = await uploadSelf({
      tenantId: tenantA,
      userId: userNobody,
      documentType: 'MARKSHEET_10',
    });
    expect(uploaded.status).toBe(403);

    // And nothing was written.
    const written = await rows(
      `SELECT count(*)::int AS n FROM employee_documents WHERE tenant_id = $1 AND uploaded_by = $2`,
      [tenantA, userNobody],
    );
    expect(written[0].n).toBe(0);
  });

  it('the upload goes through the VAULT: the same ledger and the same audit chain', async () => {
    const document = (
      await rows(
        `SELECT id FROM employee_documents WHERE tenant_id = $1 AND employee_id = $2 ORDER BY created_at DESC LIMIT 1`,
        [tenantA, employeeSelf],
      )
    )[0];

    const events = await rows(
      `SELECT event FROM employee_document_events WHERE tenant_id = $1 AND document_id = $2`,
      [tenantA, document.id],
    );
    expect(events.map((e) => e.event)).toContain('UPLOADED');

    const audited = await rows(
      `SELECT action, actor_id, entity FROM audit_log
        WHERE tenant_id = $1 AND action = 'documents.uploaded' AND entity_id = $2`,
      [tenantA, document.id],
    );
    expect(audited.length).toBeGreaterThan(0);
    expect(audited[0].actor_id).toBe(userSelf);
    expect(audited[0].entity).toBe('employee_document');
  });

  it('the same rules apply: a file that is not what it says is refused', async () => {
    const r = await uploadSelf({
      tenantId: tenantA,
      userId: userSelf,
      documentType: 'MARKSHEET_12',
      bytes: Buffer.from('this is not a pdf', 'latin1'),
      fileName: 'marksheet.pdf',
    });
    expect(r.status).toBe(400);
    expect(r.json.message).toMatch(/not a PDF, a PNG or a JPEG/i);
  });

  it('the same rules apply: an identity document needs a recorded consent', async () => {
    const r = await uploadSelf({
      tenantId: tenantA,
      userId: userSelf,
      documentType: 'PAN',
      extra: { identifier: 'ABCDE1234F' },
    });
    expect(r.status).toBe(403);
    expect(r.json.message).toMatch(/no recorded consent/i);
  });

  it('the three gates are the SAME three gates the administrator sees', async () => {
    const list = await call('/v1/self/documents', { tenantId: tenantA, userId: userSelf });
    expect(list.status).toBe(200);
    const gates = list.json.gates;

    // Gate 1 - presence: the marksheet is on file, so the checklist is
    // complete for this catalogue.
    expect(gates.presence.requiredCount).toBe(1);
    expect(gates.presence.complete).toBe(true);

    // Gate 2 - verification: nothing has been verified, and no provider
    // exists to verify anything.
    expect(gates.verification.state).toBe('NOT_VERIFIED');
    expect(gates.verification.available).toBe(false);

    // Gate 3 - processing: allowed on the documents on file, and it says
    // that this is NOT an identity verification.
    expect(gates.processing.allowed).toBe(true);
    expect(gates.processing.basis).toBe('DOCUMENTS_PRESENT');
    expect(gates.processing.identityVerified).toBe(false);
    expect(gates.processing.reason).toMatch(/not an identity verification/i);
  });

  it('tenant A\'s employee cannot see tenant B\'s documents', async () => {
    // A document of tenant B's employee.
    const foreign = (
      await rows(
        `INSERT INTO employee_documents (tenant_id, employee_id, document_type, status, s3_key, sha256)
         VALUES ($1,$2,'PASSPORT_PHOTO','UPLOADED','documents/y','sha') RETURNING id`,
        [tenantB, employeeOtherTenant],
      )
    )[0].id;

    const list = await call('/v1/self/documents', { tenantId: tenantA, userId: userSelf });
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.json)).not.toContain(foreign);

    // And the other tenant's employee sees their own, and only their own.
    const other = await call('/v1/self/documents', { tenantId: tenantB, userId: userSelfB });
    expect(other.status).toBe(200);
    expect(other.json.items.length).toBe(1);
    expect(other.json.items[0].employeeId).toBe(employeeOtherTenant);
  });

  it('an employee downloads their OWN document through the API, and the download is audited', async () => {
    const uploaded = await uploadSelf({
      tenantId: tenantA,
      userId: userSelf,
      documentType: 'BANK_PROOF',
      fileName: 'bank-proof.pdf',
    });
    expect(uploaded.status).toBe(201);
    const documentId = uploaded.json.id as string;

    const download = await call(`/v1/self/documents/${documentId}/download`, {
      tenantId: tenantA,
      userId: userSelf,
    });
    expect(download.status).toBe(200);
    expect(download.bytes.equals(PDF_BYTES)).toBe(true);
    expect(String(download.headers.get('content-disposition'))).toContain('attachment;');
    expect(download.headers.get('x-content-type-options')).toBe('nosniff');
    expect(download.headers.get('cache-control')).toBe('no-store');
    expect(download.headers.get('x-hrms-verification')).toBe('NOT_VERIFIED');
    expect(download.headers.get('content-type')).toContain('application/pdf');

    // The same ledger row and audit row the administrator's download writes -
    // with the employee as the actor.
    const events = await rows(
      `SELECT event FROM employee_document_events WHERE tenant_id = $1 AND document_id = $2`,
      [tenantA, documentId],
    );
    expect(events.map((e) => e.event)).toContain('DOWNLOADED');
    const audited = await rows(
      `SELECT action, actor_id FROM audit_log
        WHERE tenant_id = $1 AND action = 'documents.downloaded' AND entity_id = $2`,
      [tenantA, documentId],
    );
    expect(audited).toHaveLength(1);
    expect(audited[0].actor_id).toBe(userSelf);
  });

  it("an employee cannot download a colleague's or another tenant's document: 404, no bytes, no event", async () => {
    // A real object under the colleague, so a lookup that ignored RLS would
    // actually succeed and return the bytes.
    const inserted = (
      await rows(
        `INSERT INTO employee_documents (tenant_id, employee_id, document_type, status, sha256)
         VALUES ($1,$2,'ADDRESS_PROOF','PENDING_UPLOAD',repeat('c',64)) RETURNING id`,
        [tenantA, employeeColleague],
      )
    )[0].id as string;
    const colleagueKey = tenantObjectKey(
      tenantA,
      'documents/',
      `${employeeColleague}/${inserted}/secret.pdf`,
    );
    fakeStore.objects.set(colleagueKey, Buffer.from('%PDF-1.7\ncolleague secret\n'));
    await rows(
      `UPDATE employee_documents SET status = 'UPLOADED', s3_key = $3, file_name = 'secret.pdf'
        WHERE tenant_id = $1 AND id = $2`,
      [tenantA, inserted, colleagueKey],
    );

    const asSelf = await call(`/v1/self/documents/${inserted}/download`, {
      tenantId: tenantA,
      userId: userSelf,
    });
    expect(asSelf.status).toBe(404);
    expect(asSelf.text).not.toContain('colleague secret');
    expect(asSelf.bytes.includes(Buffer.from('colleague secret'))).toBe(false);

    // No ledger row, no audit row for the refused attempt.
    const events = await rows(
      `SELECT event FROM employee_document_events WHERE tenant_id = $1 AND document_id = $2`,
      [tenantA, inserted],
    );
    expect(events).toHaveLength(0);
    const audited = await rows(
      `SELECT action FROM audit_log
        WHERE tenant_id = $1 AND action = 'documents.downloaded' AND entity_id = $2`,
      [tenantA, inserted],
    );
    expect(audited).toHaveLength(0);

    // Another tenant's employee gets the same 404 for tenant A's document.
    const own = await call(`/v1/self/documents/${inserted}/download`, {
      tenantId: tenantB,
      userId: userSelfB,
    });
    expect(own.status).toBe(404);
    expect(own.text).not.toContain('colleague secret');
  });

  it('a session with NO employee is 403 on download, and a malformed id is 400', async () => {
    const uploaded = await uploadSelf({
      tenantId: tenantA,
      userId: userSelf,
      documentType: 'ADDRESS_PROOF',
      fileName: 'address.pdf',
    });
    expect(uploaded.status).toBe(201);

    const nobody = await call(`/v1/self/documents/${uploaded.json.id}/download`, {
      tenantId: tenantA,
      userId: userNobody,
    });
    expect(nobody.status).toBe(403);

    const malformed = await call('/v1/self/documents/not-a-uuid/download', {
      tenantId: tenantA,
      userId: userSelf,
    });
    expect(malformed.status).toBe(400);
  });
});
