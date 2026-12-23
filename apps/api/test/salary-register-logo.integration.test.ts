/**
 * Company logo on the salary register PDF (O10): uploaded logo from the
 * tenant's branding store appears in the PDF header, re-download stays
 * byte-identical, and a tenant with no logo still gets a clean register.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { AppModule } from '../src/app.module.js';
import { setBrandingStore } from '../src/branding/branding.store.js';
import type { StoredObject, StoredObjectContent, TenantDocumentStore } from '../src/release/s3-document-store.js';
import { payslipObjectKey } from '../src/release/s3-document-store.js';
import { testUserId } from './test-ids.js';

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const owner = new pg.Client({ connectionString: OWNER_URL });

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

class MemoryStore implements TenantDocumentStore {
  readonly name = 'memory';
  readonly objects = new Map<string, { body: Buffer; contentType: string }>();
  async put(tenantId: string, name: string, body: Buffer, contentType: string): Promise<StoredObject> {
    const key = payslipObjectKey(tenantId, name);
    this.objects.set(key, { body, contentType });
    return { key };
  }
  async get(tenantId: string, name: string): Promise<StoredObjectContent> {
    const found = this.objects.get(payslipObjectKey(tenantId, name));
    if (!found) throw new Error('no object at key');
    return { body: found.body, contentType: found.contentType };
  }
}

const store = new MemoryStore();

let app: INestApplication;
let baseUrl: string;
let tenantA: string;
let tenantB: string;
let userA: string;
let userB: string;
let runA: string;

async function pdf(tenantId: string, userId: string, runId: string) {
  const res = await fetch(`${baseUrl}/v1/payroll/runs/${runId}/register.pdf`, {
    headers: { 'x-tenant-id': tenantId, 'x-user-id': userId, 'x-roles': 'payroll.export' },
  });
  return { status: res.status, body: Buffer.from(await res.arrayBuffer()), disposition: res.headers.get('content-disposition') ?? '' };
}

beforeAll(async () => {
  setBrandingStore(store);
  await owner.connect();
  const suffix = Date.now();
  tenantA = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_rlogo_a_${suffix}`])).rows[0].id;
  tenantB = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_rlogo_b_${suffix}`])).rows[0].id;
  userA = testUserId(tenantA, 1);
  userB = testUserId(tenantB, 1);

  const entityA = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'Logo Reg A') RETURNING id`, [tenantA])).rows[0].id;
  const locA = (await owner.query(`INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'Pune','MH') RETURNING id`, [tenantA, entityA])).rows[0].id;
  const emp = (await owner.query(`INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id) VALUES ($1,'RL-1','Reg Logo Person','1990-01-01','MALE','2020-01-01',$2) RETURNING id`, [tenantA, locA])).rows[0].id;

  // Write branding.logo tenant_setting + object bytes directly via the same key layout.
  const name = 'branding/logo.png';
  const key = payslipObjectKey(tenantA, name);
  store.objects.set(key, { body: PNG, contentType: 'image/png' });
  await owner.query(
    `INSERT INTO tenant_settings (tenant_id, key, value, valid_from, recorded_at)
     VALUES ($1, 'branding.logo', $2::jsonb, current_date, now())`,
    [
      tenantA,
      JSON.stringify({
        logo: {
          name,
          key,
          fileName: 'logo.png',
          contentType: 'image/png',
          sha256: 'a'.repeat(64),
          sizeBytes: PNG.length,
          width: 1,
          height: 1,
          uploadedAt: new Date().toISOString(),
        },
      }),
    ],
  );

  const period = (await owner.query(`INSERT INTO payroll_periods (tenant_id, year, month, start_date, end_date, period_key) VALUES ($1,2026,11,'2026-11-01','2026-11-30','2026-11-01/2026-11-30') RETURNING id`, [tenantA])).rows[0].id;
  runA = (await owner.query(`INSERT INTO payroll_runs (tenant_id, period_id, entity_id, status, engine_version) VALUES ($1,$2,$3,'LOCKED','test') RETURNING id`, [tenantA, period, entityA])).rows[0].id;
  await owner.query(
    `INSERT INTO payroll_statements (tenant_id, run_id, employee_id, gross_paisa, deductions_paisa, net_paisa, output_hash, result)
     VALUES ($1,$2,$3,100000,0,100000,'h',$4::jsonb)`,
    [tenantA, runA, emp, JSON.stringify({ lines: [] })],
  );

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.listen(0);
  baseUrl = `http://127.0.0.1:${app.getHttpServer().address().port}`;
}, 60_000);

afterAll(async () => {
  setBrandingStore(null);
  await app?.close();
  await owner.query('SELECT purge_tenant($1)', [tenantA]).catch(() => undefined);
  await owner.query('SELECT purge_tenant($1)', [tenantB]).catch(() => undefined);
  await owner.end();
}, 60_000);

describe('salary register PDF logo', () => {
  it('embeds the uploaded logo and re-downloads byte-identically, and omits cleanly for a tenant without logo', async () => {
    const one = await pdf(tenantA, userA, runA);
    expect(one.status, one.body.toString('utf8')).toBe(200);
    expect(one.disposition).not.toContain('-DRAFT');
    expect(one.body.includes('/Subtype /Image')).toBe(true);

    const two = await pdf(tenantA, userA, runA);
    expect(Buffer.compare(one.body, two.body)).toBe(0);

    // Tenant B has its own run without a logo -> 200 PDF with no /Image.
    const entityB = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'Logo Reg B') RETURNING id`, [tenantB])).rows[0].id;
    const periodB = (await owner.query(`INSERT INTO payroll_periods (tenant_id, year, month, start_date, end_date, period_key) VALUES ($1,2026,11,'2026-11-01','2026-11-30','2026-11-01/2026-11-30') RETURNING id`, [tenantB])).rows[0].id;
    const runB = (await owner.query(`INSERT INTO payroll_runs (tenant_id, period_id, entity_id, status, engine_version) VALUES ($1,$2,$3,'LOCKED','test') RETURNING id`, [tenantB, periodB, entityB])).rows[0].id;
    const noLogo = await pdf(tenantB, userB, runB);
    expect(noLogo.status).toBe(200);
    expect(noLogo.body.includes('/Subtype /Image')).toBe(false);
  });
});
