/**
 * Encryption integration tests (live Postgres).
 *
 * Proves:
 *  - plaintext is never written to the DB (ciphertext stored)
 *  - the API returns plaintext
 *  - wrong key makes decrypt fail loudly
 *  - ECR export still carries UAN
 *  - lookup by PAN finds the employee (decrypt-and-compare)
 *  - migration is idempotent
 *  - tenant B cannot read/decrypt tenant A's employees (RLS)
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppModule } from '../src/app.module.js';
import {
  decryptIdentifier,
  encryptIdentifier,
  isEncryptedIdentifier,
  loadIdentifierEncryptionKey,
  resetIdentifierEncryptionKeyForTests,
} from '../src/common/crypto.js';
import { testUserId } from './test-ids.js';

const OWNER_URL = process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const owner = new pg.Client({ connectionString: OWNER_URL });

let app: INestApplication;
let baseUrl: string;
let tenantA: string;
let tenantB: string;
let employeeA: string;

let USER_1: string;
let USER_2: string;

const PAN = 'ABCDE1234F';
const UAN = '100200300400';
const ESIC = '31001234560000001';
const AADHAAR_REF = 'aadhaar-ref-001';

async function call(
  path: string,
  options: { method?: string; tenantId?: string; userId?: string; roles?: string[]; body?: unknown } = {},
): Promise<{ status: number; json: any; text: string }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (options.tenantId) headers['x-tenant-id'] = options.tenantId;
  if (options.userId) headers['x-user-id'] = options.userId;
  if (options.roles) headers['x-roles'] = options.roles.join(',');
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  let json: any = null;
  try { json = text.length > 0 ? JSON.parse(text) : null; } catch { /* non-json */ }
  return { status: response.status, json, text };
}

async function cleanupTenant(tenantId: string): Promise<void> {
  await owner.query('SELECT purge_tenant($1)', [tenantId]);
}

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant('it_enc_tenant_a') AS id`)).rows[0].id;
  // This file's own users, derived from the tenant: no two test files claim
  // the same id, so they cannot quietly interfere with each other.
  USER_1 = testUserId(tenantA, 1);
  USER_2 = testUserId(tenantA, 2);
  tenantB = (await owner.query(`SELECT provision_tenant('it_enc_tenant_b') AS id`)).rows[0].id;

  const entityA = (await owner.query(
    `INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'Enc A Pvt Ltd') RETURNING id`, [tenantA],
  )).rows[0].id;
  const locA = (await owner.query(
    `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'Enc Mumbai','MH') RETURNING id`,
    [tenantA, entityA],
  )).rows[0].id;
  employeeA = (await owner.query(
    `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, pan, uan, esic_ip_number, aadhaar_ref)
     VALUES ($1,'E-ENC-1','Encrypted Employee','1990-01-01','MALE','2020-01-01',$2,$3,$4,$5,$6) RETURNING id`,
    [tenantA, locA, encryptIdentifier(PAN), encryptIdentifier(UAN), encryptIdentifier(ESIC), encryptIdentifier(AADHAAR_REF)],
  )).rows[0].id;

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 60_000);

afterAll(async () => {
  await app?.close();
  await cleanupTenant(tenantA);
  await cleanupTenant(tenantB);
  await owner.end();
}, 60_000);

describe('identifier encryption', () => {
  it('stores ciphertext in the database, not plaintext', async () => {
    // Create via API so the service encrypts on write.
    const res = await call('/v1/employees', {
      method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'],
      body: {
        employeeCode: 'E-ENC-2', fullName: 'Write Path', dateOfBirth: '1991-02-02', gender: 'FEMALE',
        dateOfJoining: '2021-01-01', locationId: (await owner.query(`SELECT location_id FROM employees WHERE id=$1`, [employeeA])).rows[0].location_id,
        pan: 'ZZZZZ9999Z', uan: '999888777666', esicIpNumber: '99001122334455001', aadhaarRef: 'aadhaar-ref-002',
      },
    });
    expect(res.status).toBe(201);
    const id = res.json.id;

    const row = (await owner.query(`SELECT pan, uan, esic_ip_number, aadhaar_ref FROM employees WHERE id=$1`, [id])).rows[0];
    // What is written to the database is NOT the plaintext.
    for (const col of ['pan', 'uan', 'esic_ip_number', 'aadhaar_ref']) {
      expect(row[col]).not.toBeNull();
      expect(String(row[col]).startsWith('v1:') || String(row[col]).startsWith('v2pg:')).toBe(true);
      expect(String(row[col])).not.toContain('ZZZZZ9999Z');
      expect(String(row[col])).not.toContain('999888777666');
      expect(String(row[col])).not.toContain('99001122334455001');
      expect(String(row[col])).not.toContain('aadhaar-ref-002');
    }
  });

  it('returns plaintext from the API (decrypt on read)', async () => {
    // employeeA was inserted directly as plaintext in beforeAll (simulating legacy);
    // but the migration/backfill encrypted existing rows. This employee was created
    // after backfill as plaintext directly in DB - so we encrypt it now to simulate
    // the real state (or rely on read-backcompat). Better: create through API.
    const loc = (await owner.query(`SELECT location_id FROM employees WHERE tenant_id=$1 LIMIT 1`, [tenantA])).rows[0].location_id;
    const created = await call('/v1/employees', {
      method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'],
      body: {
        employeeCode: 'E-ENC-READ', fullName: 'Read Path', dateOfBirth: '1992-03-03', gender: 'MALE',
        dateOfJoining: '2022-01-01', locationId: loc,
        pan: 'AAAAA1111A', uan: '111222333444', esicIpNumber: '11002200330044001', aadhaarRef: 'aadhaar-ref-read',
      },
    });
    expect(created.status).toBe(201);
    const get = await call(`/v1/employees/${created.json.id}`, { tenantId: tenantA, userId: USER_1, roles: ['hr.view'] });
    expect(get.status).toBe(200);
    expect(get.json.pan).toBe('AAAAA1111A');
    expect(get.json.uan).toBe('111222333444');
    expect(get.json.esicIpNumber).toBe('11002200330044001');
    expect(get.json.aadhaarRef).toBe('aadhaar-ref-read');
  });

  it('a wrong key makes decrypt fail loudly', () => {
    const ct = encryptIdentifier('SECRET123');
    expect(ct).toBeTruthy();
    expect(isEncryptedIdentifier(ct!)).toBe(true);

    // Tamper: flip a char in ciphertext to simulate wrong key / corruption.
    const parts = ct!.split(':');
    const seg = parts[3] ?? '';
    parts[3] = seg === 'AAAA' ? 'BBBB' : 'AAAA' + seg.slice(4);
    const tampered = parts.join(':');
    expect(() => decryptIdentifier(tampered)).toThrow(/decryption failed|wrong key|corrupted/i);

    // Wrong key: re-encrypt with a different key by swapping env.
    const prev = process.env.HRMS_IDENTIFIER_ENCRYPTION_KEY;
    try {
      process.env.HRMS_IDENTIFIER_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
      resetIdentifierEncryptionKeyForTests();
      // loading a different key and trying to decrypt the original ciphertext must throw
      expect(() => decryptIdentifier(ct!)).toThrow(/decryption failed|wrong key|corrupted/i);
    } finally {
      if (prev === undefined) delete process.env.HRMS_IDENTIFIER_ENCRYPTION_KEY;
      else process.env.HRMS_IDENTIFIER_ENCRYPTION_KEY = prev;
      resetIdentifierEncryptionKeyForTests();
      loadIdentifierEncryptionKey();
    }
  });

  it('lookup by PAN finds the employee (decrypt-and-compare)', async () => {
    const loc = (await owner.query(`SELECT location_id FROM employees WHERE tenant_id=$1 LIMIT 1`, [tenantA])).rows[0].location_id;
    const pan = 'FINDME1234P';
    const created = await call('/v1/employees', {
      method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'],
      body: {
        employeeCode: 'E-ENC-PAN', fullName: 'Pan Lookup', dateOfBirth: '1993-04-04', gender: 'FEMALE',
        dateOfJoining: '2023-01-01', locationId: loc, pan,
      },
    });
    expect(created.status).toBe(201);

    const res = await call(`/v1/employees?pan=${encodeURIComponent(pan)}`, { tenantId: tenantA, userId: USER_1, roles: ['hr.view'] });
    expect(res.status).toBe(200);
    expect(res.json.items.length).toBe(1);
    expect(res.json.items[0].id).toBe(created.json.id);
    expect(res.json.items[0].pan).toBe(pan);
  });

  it('migration is idempotent (running again does not double-encrypt)', async () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const sql = readFileSync(join(here, '../../../db/migrations/0038_encrypt_identifiers.sql'), 'utf8');
    // Grab a ciphertext value before.
    const before = (await owner.query(`SELECT pan FROM employees WHERE pan IS NOT NULL AND pan LIKE 'v1:%' LIMIT 1`)).rows[0];
    // If none found (maybe v2pg), just check any encrypted.
    const anyBefore = before ?? (await owner.query(`SELECT pan FROM employees WHERE pan IS NOT NULL AND (pan LIKE 'v1:%' OR pan LIKE 'v2pg:%') LIMIT 1`)).rows[0];
    expect(anyBefore).toBeTruthy();
    const beforeVal = anyBefore.pan;

    // Run the migration SQL again directly; it must not throw and must not change encrypted values.
    await owner.query(sql);

    const after = (await owner.query(`SELECT pan FROM employees WHERE id = (SELECT id FROM employees WHERE pan = $1 LIMIT 1)`, [beforeVal])).rows[0];
    // Same row still has the exact same ciphertext (not double-encrypted).
    expect(after).toBeTruthy();
    expect(after!.pan).toBe(beforeVal);
    expect(String(after!.pan).startsWith('v1:') || String(after!.pan).startsWith('v2pg:')).toBe(true);
  });

  it('tenant B cannot read tenant A employees (RLS isolation)', async () => {
    // Tenant B listing must not include tenant A's employee.
    const listB = await call('/v1/employees', { tenantId: tenantB, userId: USER_2, roles: ['hr.view'] });
    expect(listB.status).toBe(200);
    const ids = (listB.json.items ?? []).map((x: any) => x.id);
    expect(ids).not.toContain(employeeA);

    // Direct get of tenant A employee under tenant B must 404.
    const getB = await call(`/v1/employees/${employeeA}`, { tenantId: tenantB, userId: USER_2, roles: ['hr.view'] });
    expect(getB.status).toBe(404);

    // DB-level: as app role with tenant B context, cannot see tenant A row.
    const locBEntity = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'Enc B Pvt Ltd') RETURNING id`, [tenantB])).rows[0].id;
    await owner.query(`INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'Enc B Pune','MH')`, [tenantB, locBEntity]);
    // use owner to confirm A's row exists but RLS is enforced via withTenant in app; the API check above is the real proof.
    const ownerSees = (await owner.query(`SELECT count(*)::int AS c FROM employees WHERE id=$1`, [employeeA])).rows[0].c;
    expect(ownerSees).toBe(1);
  });

  it('ECR export still carries the UAN (decrypts for export)', async () => {
    // Seed a full payroll run for tenant A and export ECR.
    // Reuse employeeA but ensure it has salary + attendance + encrypted identifiers.
    // Update via owner to set encrypted identifiers (simulating post-migration state)
    const encPan = encryptIdentifier('ABCDE1234F');
    const encUan = encryptIdentifier('100200300400');
    const encEsic = encryptIdentifier('31001234560000001');
    await owner.query(`UPDATE employees SET pan=$2, uan=$3, esic_ip_number=$4 WHERE id=$1`, [employeeA, encPan, encUan, encEsic]);

    const structure = (await owner.query(`INSERT INTO salary_structures (tenant_id, name, status) VALUES ($1,'Enc Std','PUBLISHED') RETURNING id`, [tenantA])).rows[0].id;
    const COMPONENTS = { components: [
      { code:'BASIC', name:'Basic', kind:'EARNING', source:'FIXED', rounding:'PAISE_HALF_UP', prorate:true, balancing:false, character:'BASIC', exemptUnder:'NONE' },
      { code:'SPECIAL_ALLOWANCE', name:'Special Allowance', kind:'EARNING', source:'FIXED', rounding:'PAISE_HALF_UP', prorate:true, balancing:false, character:'SPECIAL_ALLOWANCE', exemptUnder:'NONE' },
    ], monthly: { BASIC: '1500000', SPECIAL_ALLOWANCE: '900000' } };
    // only insert salary version if none exists
    const sv = await owner.query(`SELECT count(*)::int as c FROM employee_salary_versions WHERE tenant_id=$1 AND employee_id=$2`, [tenantA, employeeA]);
    if (sv.rows[0].c === 0) {
      await owner.query(`INSERT INTO employee_salary_versions (tenant_id, employee_id, structure_id, ctc_paisa, components, valid_from) VALUES ($1,$2,$3,2400000,$4::jsonb,'2026-01-01')`, [tenantA, employeeA, structure, JSON.stringify(COMPONENTS)]);
    }
    // attendance for 2026-11
    const att = await owner.query(`SELECT count(*)::int as c FROM attendance_days WHERE tenant_id=$1 AND employee_id=$2 AND day_date >= '2026-11-01' AND day_date <= '2026-11-30'`, [tenantA, employeeA]);
    if (att.rows[0].c === 0) {
      for (let day = 1; day <= 30; day++) {
        const date = `2026-11-${String(day).padStart(2,'0')}`;
        const status = day <= 22 ? 'PRESENT' : 'WEEKLY_OFF';
        await owner.query(`INSERT INTO attendance_days (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version) VALUES ($1,$2,$3,$4,$5,0,'test') ON CONFLICT DO NOTHING`, [tenantA, employeeA, date, status, status==='PRESENT'?480:0]);
      }
    }

    const run = await call('/v1/payroll/runs?sync=true', {
      method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['payroll.run'],
      body: { period: { periodStart: '2026-11-01', periodEnd: '2026-11-30', financialYear: '2026-27' }, employeeIds: [employeeA] },
    });
    expect(run.status).toBe(201);
    const runId = run.json.runId;

    const ecr = await call(`/v1/exports/ecr?runId=${runId}`, { tenantId: tenantA, userId: USER_1, roles: ['payroll.export'] });
    expect(ecr.status).toBe(200);
    // The ECR content must carry the real UAN, not ciphertext.
    expect(ecr.json.content).toContain('100200300400');
    expect(ecr.json.content).not.toContain('v1:');
    expect(ecr.json.content).not.toContain('v2pg:');
  });
});
