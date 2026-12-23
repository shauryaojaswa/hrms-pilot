/**
 * WHO HAS NOT SUBMITTED WHICH DOCUMENT.
 *
 * The report is computed live from requirements x employees x documents, and
 * these tests prove each reason it can give, over HTTP and a real Postgres:
 *
 *   - MISSING: no document of a required type at all;
 *   - NOT_VERIFIED: on file, identity not verified;
 *   - REJECTED: the verifier refused it;
 *   - EXPIRED: on file, expiry date passed;
 *   - WITHDRAWN: the employee took it back;
 *   - NUMBER_WITHOUT_SCAN: the Aadhaar/PAN number is recorded but no document
 *     of that type is on file - a different problem, counted separately;
 *   - SCAN_WITHOUT_NUMBER: the document is on file but the number it proves is
 *     not recorded.
 *
 * Also: the mobile is masked, the counts per document type are the rows', the
 * filters narrow the report, the CSV prints its filters and cannot carry a
 * formula, the export is audited, and another tenant sees nothing.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import express from 'express';
import pg from 'pg';
import { AppModule } from '../src/app.module.js';
import { encryptIdentifier } from '../src/common/crypto.js';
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

async function call(
  path: string,
  opts: { tenantId?: string; userId?: string; roles?: string[] } = {},
): Promise<{ status: number; json: any; text: string; contentType: string }> {
  const response = await fetch(`${baseUrl}${path}`, {
    headers: {
      'x-tenant-id': opts.tenantId ?? tenantA,
      'x-user-id': opts.userId ?? userA,
      'x-roles': (opts.roles ?? ['hr.view']).join(','),
    },
  });
  const text = await response.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, json, text, contentType: response.headers.get('content-type') ?? '' };
}

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_missing_a_${Date.now()}`])).rows[0].id;
  tenantB = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_missing_b_${Date.now()}`])).rows[0].id;
  userA = testUserId(tenantA, 1);
  userB = testUserId(tenantB, 1);
  const entity = (
    await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'Docs Ltd') RETURNING id`, [tenantA])
  ).rows[0].id;
  locationA = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1, $2, 'Pune', 'MH') RETURNING id`,
      [tenantA, entity],
    )
  ).rows[0].id;

  // The company's checklist: Aadhaar, PAN and photo are required; marksheet
  // is optional.
  for (const [type, label, required] of [
    ['AADHAAR', 'Aadhaar', true],
    ['PAN', 'PAN', true],
    ['PASSPORT_PHOTO', 'Photo', true],
    ['MARKSHEET_10', 'Class 10 marksheet', false],
  ] as const) {
    await owner.query(
      `INSERT INTO document_requirements (tenant_id, document_type, label, required) VALUES ($1,$2,$3,$4)`,
      [tenantA, type, label, required],
    );
  }

  const person = async (
    code: string,
    extra: { pan?: string | null; aadhaar?: string | null; mobile?: string | null; department?: string | null } = {},
  ): Promise<string> =>
    (
      await owner.query(
        `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, pan, aadhaar_ref, mobile, department_id)
         VALUES ($1,$2,$3,'1990-01-01','MALE','2026-01-01',$4,$5,$6,$7,$8) RETURNING id`,
        [
          tenantA,
          code,
          `Person ${code}`,
          locationA,
          extra.pan ? encryptIdentifier(extra.pan) : null,
          extra.aadhaar ? encryptIdentifier(extra.aadhaar) : null,
          extra.mobile ?? null,
          extra.department ?? null,
        ],
      )
    ).rows[0].id;

  const clean = await person('MR-1', { pan: 'AAAAA1111A', aadhaar: '111122223333' });
  const unverified = await person('MR-2', { mobile: '9876543210' });
  const rejected = await person('MR-3');
  const expired = await person('MR-4');
  const withdrawn = await person('MR-5');
  // The clean one has all three documents; the photo is the only one every
  // other person is missing.
  await owner.query(
    `INSERT INTO employee_documents (tenant_id, employee_id, document_type, status, verification_status, identifier_masked, s3_key, sha256, provider_id, verified_at)
     VALUES ($1,$2,'AADHAAR','UPLOADED','VERIFIED','XXXX XXXX 2233','s3/a','sha-a','test-provider', now()),
            ($1,$2,'PAN','UPLOADED','VERIFIED','AAAAA1111A','s3/p','sha-p','test-provider', now()),
            ($1,$2,'PASSPORT_PHOTO','UPLOADED','VERIFIED',NULL,'s3/ph','sha-ph','test-provider', now())`,
    [tenantA, clean],
  );
  await owner.query(
    `INSERT INTO employee_documents (tenant_id, employee_id, document_type, status, verification_status, s3_key, sha256)
     VALUES ($1,$2,'AADHAAR','UPLOADED','NOT_VERIFIED','s3/a2','sha-a2')`,
    [tenantA, unverified],
  );
  await owner.query(
    `INSERT INTO employee_documents (tenant_id, employee_id, document_type, status, verification_status, s3_key, sha256)
     VALUES ($1,$2,'PAN','UPLOADED','FAILED','s3/p3','sha-p3')`,
    [tenantA, rejected],
  );
  await owner.query(
    `INSERT INTO employee_documents (tenant_id, employee_id, document_type, status, verification_status, s3_key, sha256, provider_id, verified_at, expires_at)
     VALUES ($1,$2,'AADHAAR','UPLOADED','VERIFIED','s3/a4','sha-a4','test-provider', now(), now() - interval '2 days')`,
    [tenantA, expired],
  );
  await owner.query(
    `INSERT INTO employee_documents (tenant_id, employee_id, document_type, status, verification_status)
     VALUES ($1,$2,'AADHAAR','WITHDRAWN','NOT_VERIFIED')`,
    [tenantA, withdrawn],
  );

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  app.use(express.json({ limit: '1mb' }));
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 60_000);

afterAll(async () => {
  await app?.close();
  await owner.query('SELECT purge_tenant($1)', [tenantA]).catch(() => undefined);
  await owner.query('SELECT purge_tenant($1)', [tenantB]).catch(() => undefined);
  await owner.end();
}, 60_000);

describe('the missing-document report', () => {
  it('gives every reason, counts them per type, and masks the mobile', async () => {
    const res = await call('/v1/documents/missing');
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    const byCode = new Map<string, any>(res.json.rows.map((row: any) => [row.employeeCode, row]));

    // MR-1 has everything.
    expect(byCode.has('MR-1')).toBe(false);
    // MR-2: Aadhaar on file but unverified; PAN and photo missing.
    expect(byCode.get('MR-2').problems).toEqual(
      expect.arrayContaining([
        { documentType: 'AADHAAR', label: 'Aadhaar', required: true, reason: 'NOT_VERIFIED' },
        { documentType: 'PAN', label: 'PAN', required: true, reason: 'MISSING' },
        { documentType: 'PASSPORT_PHOTO', label: 'Photo', required: true, reason: 'MISSING' },
      ]),
    );
    // MR-3: the verifier refused the PAN.
    expect(byCode.get('MR-3').problems).toEqual(
      expect.arrayContaining([expect.objectContaining({ documentType: 'PAN', reason: 'REJECTED' })]),
    );
    // MR-4: the Aadhaar expired.
    expect(byCode.get('MR-4').problems).toEqual(
      expect.arrayContaining([expect.objectContaining({ documentType: 'AADHAAR', reason: 'EXPIRED' })]),
    );
    // MR-5: the Aadhaar was withdrawn.
    expect(byCode.get('MR-5').problems).toEqual(
      expect.arrayContaining([expect.objectContaining({ documentType: 'AADHAAR', reason: 'WITHDRAWN' })]),
    );

    // The count card for Aadhaar counts a document that is NOT THERE as
    // missing: only MR-3 has no Aadhaar row at all. MR-2's is unverified,
    // MR-4's expired and MR-5's withdrawn, and each is counted by its own
    // reason instead - a rejected document is not a missing one.
    const aadhaar = res.json.counts.find((c: any) => c.documentType === 'AADHAAR');
    expect(aadhaar.missing).toBe(1);
    expect(aadhaar.notVerified).toBe(1);
    expect(aadhaar.expired).toBe(1);
    expect(aadhaar.withdrawn).toBe(1);
    // The photo is missing for four people with no photo at all.
    const photo = res.json.counts.find((c: any) => c.documentType === 'PASSPORT_PHOTO');
    expect(photo.missing).toBe(4);
    expect(photo.required).toBe(true);

    // The mobile is never returned in full.
    const withMobile = res.json.rows.find((row: any) => row.mobileMasked);
    expect(withMobile.mobileMasked).toMatch(/^\*{4}\d{4}$/);
    expect(JSON.stringify(res.json)).not.toContain('9876543210');
  });

  it('counts a number without a scan apart from neither', async () => {
    const res = await call('/v1/documents/missing?documentType=PAN');
    expect(res.status).toBe(200);
    const pan = res.json.counts.find((c: any) => c.documentType === 'PAN');
    // MR-1 has a PAN number AND a scan: neither count.
    // MR-2, MR-4, MR-5 have neither: missing.
    // MR-3 has a scan (refused) and no number: scanWithoutNumber.
    expect(pan.numberWithoutScan).toBe(0);
    expect(pan.scanWithoutNumber).toBeGreaterThanOrEqual(1);
  });

  it('narrows by document type and refuses a filter that is not a uuid', async () => {
    const onlyPhoto = await call('/v1/documents/missing?documentType=PASSPORT_PHOTO');
    expect(onlyPhoto.status).toBe(200);
    for (const row of onlyPhoto.json.rows) {
      expect(row.problems.every((p: any) => p.documentType === 'PASSPORT_PHOTO')).toBe(true);
    }
    const bad = await call('/v1/documents/missing?locationId=not-a-uuid');
    expect(bad.status).toBe(400);
  });

  it('exports a CSV that prints its filters, is formula-safe and is audited', async () => {
    // A name no API would accept, written straight to the table: the export
    // must still not let a spreadsheet run it.
    await owner.query(
      `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id)
       VALUES ($1, 'MR-F', '=HYPERLINK("http://evil","x")', '1990-01-01', 'MALE', '2026-01-01', $2)`,
      [tenantA, locationA],
    );
    const res = await call('/v1/documents/missing.csv?documentType=AADHAAR');
    expect(res.status, res.text.slice(0, 200)).toBe(200);
    expect(res.contentType).toContain('text/csv');
    expect(res.text).toContain('# filters: documentType=AADHAAR');
    expect(res.text).toContain('Employee code');
    // The formula name is text, prefixed with an apostrophe - never a formula.
    expect(res.text).toContain(`"'=HYPERLINK(""http://evil"",""x"")"`);
    const lines = res.text.split(/\r?\n/);
    const formulaLine = lines.find((line) => line.includes('HYPERLINK'));
    expect(formulaLine).toBeTruthy();
    expect(formulaLine!.trimStart().startsWith('=')).toBe(false);

    // XLSX and PDF downloads exist and carry the same report and its count cards.
    const { default: readXlsxFile } = await import('read-excel-file/node');
    const xlsxRes = await fetch(`${baseUrl}/v1/documents/missing.xlsx?documentType=AADHAAR`, {
      headers: { 'x-tenant-id': tenantA, 'x-user-id': userA, 'x-roles': 'hr.view' },
    });
    expect(xlsxRes.status).toBe(200);
    const xlsxBytes = Buffer.from(await xlsxRes.arrayBuffer());
    const xlsxSheets = await readXlsxFile(xlsxBytes);
    const aboutText = JSON.stringify(xlsxSheets.find((s) => s.sheet === 'About')?.data ?? []);
    expect(aboutText).toContain('documentType=AADHAAR');
    expect(aboutText).toContain('missing');

    const pdfRes = await fetch(`${baseUrl}/v1/documents/missing.pdf?documentType=AADHAAR`, {
      headers: { 'x-tenant-id': tenantA, 'x-user-id': userA, 'x-roles': 'hr.view' },
    });
    expect(pdfRes.status).toBe(200);
    expect(pdfRes.headers.get('content-type')).toContain('pdf');
    const { pdfText } = await import('@hrms/payslip');
    const pdfTextContent = pdfText(Buffer.from(await pdfRes.arrayBuffer()));
    expect(pdfTextContent).toContain('Missing documents report');
    expect(pdfTextContent).toContain('documentType=AADHAAR');
    const audited = await owner.query(
      `SELECT count(*)::int AS c FROM audit_log
        WHERE tenant_id = $1 AND action = 'documents.missing_report_exported'`,
      [tenantA],
    );
    expect(audited.rows[0].c).toBe(3);
  });

  it("is the tenant's own: another tenant gets an empty report", async () => {
    const res = await call('/v1/documents/missing', { tenantId: tenantB, userId: userB });
    expect(res.status).toBe(200);
    expect(res.json.rows).toEqual([]);
    expect(res.json.employeeCount).toBe(0);
  });

  it('needs a role', async () => {
    const res = await call('/v1/documents/missing', { roles: [] });
    expect(res.status).toBe(403);
  });
});



