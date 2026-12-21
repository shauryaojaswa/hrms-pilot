/**
 * The tenant's logo, end to end.
 *
 * What is proved here, and nothing else:
 *
 *   • a logo that is a real image, of a sane size, is stored and READ BACK;
 *   • a file that is not an image, and a file that is absurdly large, are
 *     REFUSED - and nothing is stored;
 *   • a name that could climb out of the tenant's own prefix is refused;
 *   • tenant A's logo is NOT on tenant B's screens - not in the metadata, not
 *     in the bytes, and not in the database as far as B's own context can
 *     tell;
 *   • the logo is readable by BOTH ends: the administrator AND the employee
 *     bound to their own record;
 *   • changing it is a tenant administrator's job, and everybody else is
 *     refused.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { AppModule } from '../src/app.module.js';
import { testUserId } from './test-ids.js';
import { BrandingService } from '../src/branding/branding.service.js';
import { setBrandingStore } from '../src/branding/branding.store.js';
import { MAX_LOGO_BYTES, safeLogoFileName } from '../src/branding/logo-image.js';
import { payslipObjectKey, type StoredObject, type StoredObjectContent, type TenantDocumentStore } from '../src/release/s3-document-store.js';

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';

const owner = new pg.Client({ connectionString: OWNER_URL });

/**
 * A store that keeps the bytes in memory.
 *
 * It builds its keys with the PRODUCT's key builder - the same one the S3
 * store uses - so the key layout and the refusals under it are the real ones,
 * not a copy of them.
 */
class MemoryStore implements TenantDocumentStore {
  readonly name = 'memory';
  readonly objects = new Map<string, { body: Buffer; contentType: string }>();
  readonly keys: string[] = [];

  async put(tenantId: string, name: string, body: Buffer, contentType: string): Promise<StoredObject> {
    const key = payslipObjectKey(tenantId, name);
    this.keys.push(key);
    this.objects.set(key, { body, contentType });
    return { key };
  }

  async get(tenantId: string, name: string): Promise<StoredObjectContent> {
    const key = payslipObjectKey(tenantId, name);
    const found = this.objects.get(key);
    if (!found) throw new Error(`no object at ${key}`);
    return { body: found.body, contentType: found.contentType };
  }
}

/** A real 1x1 PNG. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

/** A JPEG header that declares 3x2 pixels. */
const JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x02, 0x00, 0x03, 0x03, 0x01, 0x00, 0x00, 0x00,
  0x01, 0x02, 0x11, 0x01, 0xff, 0xd9,
]);

let app: INestApplication;
let baseUrl: string;
let tenantA: string;
let tenantB: string;
let userA: string;
let userB: string;
let employeeA: string;
let userEmployeeA: string;
const store = new MemoryStore();

async function call(path: string, opts: any = {}) {
  const headers: Record<string, string> = {};
  if (opts.tenantId) headers['x-tenant-id'] = opts.tenantId;
  if (opts.userId) headers['x-user-id'] = opts.userId;
  if (opts.roles) headers['x-roles'] = opts.roles.join(',');
  if (opts.contentType) headers['content-type'] = opts.contentType;
  const res = await fetch(`${baseUrl}${path}`, {
    method: opts.method ?? 'GET',
    headers,
    body: opts.body,
  });
  const buffer = Buffer.from(await res.arrayBuffer());
  const text = buffer.toString('utf8');
  let json: any = null;
  try {
    json = text.length > 0 ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, body: buffer, text, json };
}

/** A multipart upload of a file, the way a browser sends one. */
function upload(fileName: string, bytes: Buffer, type: string): FormData {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(bytes)], { type }), fileName);
  return form;
}

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant('it_branding_a') AS id`)).rows[0].id;
  tenantB = (await owner.query(`SELECT provision_tenant('it_branding_b') AS id`)).rows[0].id;
  userA = testUserId(tenantA, 1);
  userB = testUserId(tenantB, 1);
  userEmployeeA = testUserId(tenantA, 2);

  const entity = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'Branding Ltd') RETURNING id`, [tenantA])).rows[0].id;
  const location = (await owner.query(`INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'Pune','MH') RETURNING id`, [tenantA, entity])).rows[0].id;
  employeeA = (await owner.query(`INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags) VALUES ($1,'BR-A','Branding Employee','1990-01-01','FEMALE','2020-01-01',$2,'{}'::jsonb) RETURNING id`, [tenantA, location])).rows[0].id;

  // The administrator of tenant A: hr.write and NO scope at all.
  await owner.query(`INSERT INTO users (tenant_id, id, full_name, email) VALUES ($1,$2,'Brand Admin','brand@test.com')`, [tenantA, userA]);
  await owner.query(`INSERT INTO memberships (tenant_id, user_id, roles) VALUES ($1,$2,$3)`, [tenantA, userA, ['hr.view', 'hr.write']]);

  // The administrator of tenant B.
  await owner.query(`INSERT INTO users (tenant_id, id, full_name, email) VALUES ($1,$2,'Other Admin','other@test.com')`, [tenantB, userB]);
  await owner.query(`INSERT INTO memberships (tenant_id, user_id, roles) VALUES ($1,$2,$3)`, [tenantB, userB, ['hr.view', 'hr.write']]);

  // An EMPLOYEE of tenant A: bound to their own record, with no role at all.
  await owner.query(`INSERT INTO users (tenant_id, id, full_name, email) VALUES ($1,$2,'Brand Employee','emp@test.com')`, [tenantA, userEmployeeA]);
  await owner.query(`INSERT INTO memberships (tenant_id, user_id, employee_id, roles) VALUES ($1,$2,$3,$4)`, [tenantA, userEmployeeA, employeeA, []]);

  // The store is put in place BEFORE the application is built: the provider
  // resolves it once, when the module is created.
  setBrandingStore(store);

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 60_000);

afterAll(async () => {
  setBrandingStore(null);
  await app?.close();
  await owner.query('SELECT purge_tenant($1)', [tenantA]);
  await owner.query('SELECT purge_tenant($1)', [tenantB]);
  await owner.end();
}, 60_000);

describe('the logo of a tenant', () => {
  it('is stored, and read back by the tenant that uploaded it', async () => {
    const res = await call('/v1/branding/logo', {
      method: 'PUT',
      tenantId: tenantA,
      userId: userA,
      roles: ['hr.view', 'hr.write'],
      body: upload('logo.png', PNG, 'image/png'),
    });

    expect(res.status, res.text).toBe(200);

    const read = await call('/v1/branding', { tenantId: tenantA, userId: userA, roles: ['hr.view'] });
    expect(read.status).toBe(200);
    expect(read.json.logo).not.toBeNull();
    expect(read.json.logo.contentType).toBe('image/png');
    expect(read.json.logo.sizeBytes).toBe(PNG.length);
    expect(read.json.logo.width).toBe(1);
    expect(read.json.logo.height).toBe(1);
    expect(read.json.logo.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(read.json.tenantName).toBe('it_branding_a');

    // The bytes are the bytes that went in.
    const bytes = await call('/v1/branding/logo', { tenantId: tenantA, userId: userA, roles: ['hr.view'] });
    expect(bytes.status).toBe(200);
    expect(bytes.headers.get('content-type')).toContain('image/png');
    expect(bytes.body.equals(PNG)).toBe(true);

    // The key is built from the tenant: it is addressable only through that
    // tenant's own prefix.
    const key = read.json.logo.key as string;
    expect(key.startsWith(`payslips/${tenantA}/`)).toBe(true);
    expect(key).toContain('/branding/');
    expect(store.keys.some((k) => k === key)).toBe(true);

    // The change is audited.
    const audit = await owner.query(
      `SELECT action FROM audit_log WHERE tenant_id = $1 AND action = 'branding.logo.uploaded'`,
      [tenantA],
    );
    expect(audit.rows).toHaveLength(1);
  });

  it('is refused when the file is not an image, and nothing is stored', async () => {
    const before = store.objects.size;
    const res = await call('/v1/branding/logo', {
      method: 'PUT',
      tenantId: tenantA,
      userId: userA,
      roles: ['hr.view', 'hr.write'],
      body: upload('logo.png', Buffer.from('this is not an image at all'), 'image/png'),
    });

    expect(res.status).toBe(400);
    expect(String(res.json?.message ?? '')).toMatch(/PNG|JPEG|image/i);
    expect(store.objects.size).toBe(before);

    // The tenant's logo is still the one that was there.
    const read = await call('/v1/branding', { tenantId: tenantA, userId: userA, roles: ['hr.view'] });
    expect(read.json.logo.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is refused when the file is an SVG, and nothing is stored', async () => {
    const before = store.objects.size;
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const res = await call('/v1/branding/logo', {
      method: 'PUT',
      tenantId: tenantA,
      userId: userA,
      roles: ['hr.view', 'hr.write'],
      body: upload('logo.svg', svg, 'image/svg+xml'),
    });

    expect(res.status).toBe(400);
    expect(store.objects.size).toBe(before);
  });

  it('is refused when the file is absurdly large, and nothing is stored', async () => {
    const before = store.objects.size;
    const huge = Buffer.alloc(MAX_LOGO_BYTES + 1024, 0x41);
    const res = await call('/v1/branding/logo', {
      method: 'PUT',
      tenantId: tenantA,
      userId: userA,
      roles: ['hr.view', 'hr.write'],
      body: upload('huge.png', huge, 'image/png'),
    });

    expect(res.status).toBe(400);
    expect(String(res.json?.message ?? '')).toMatch(/bytes|at most/i);
    expect(store.objects.size).toBe(before);
  });

  it('is refused when the name could climb out of the tenant prefix', async () => {
    const service = app.get(BrandingService);
    const context: any = { tenantId: tenantA, userId: userA, roles: ['hr.view', 'hr.write'] };

    await expect(
      service.uploadLogo(context, { buffer: PNG, originalname: '../../other-tenant.png', mimetype: 'image/png' }),
    ).rejects.toThrow(/path/i);
    await expect(
      service.uploadLogo(context, { buffer: PNG, originalname: '/etc/passwd.png', mimetype: 'image/png' }),
    ).rejects.toThrow(/path/i);
    await expect(
      service.uploadLogo(context, { buffer: PNG, originalname: 'a\\b.png', mimetype: 'image/png' }),
    ).rejects.toThrow(/path/i);
    await expect(
      service.uploadLogo(context, { buffer: PNG, originalname: '..', mimetype: 'image/png' }),
    ).rejects.toThrow(/dot/i);

    // The store's own key builder refuses the same names, so a name that
    // reached the store could not address another tenant's prefix either.
    expect(() => payslipObjectKey(tenantA, '../evil.png')).toThrow();
    expect(() => payslipObjectKey(tenantA, '/etc/passwd')).toThrow();
    expect(() => payslipObjectKey('..', 'logo.png')).toThrow();

    // And the checker itself refuses them.
    expect(() => safeLogoFileName('../evil.png')).toThrow();
    expect(() => safeLogoFileName('/etc/passwd.png')).toThrow();
    expect(() => safeLogoFileName('..')).toThrow();
  });

  it('is NOT on another tenant\'s screens', async () => {
    // The metadata.
    const read = await call('/v1/branding', { tenantId: tenantB, userId: userB, roles: ['hr.view'] });
    expect(read.status).toBe(200);
    expect(read.json.logo).toBeNull();
    expect(read.json.tenantName).toBe('it_branding_b');

    // The bytes.
    const bytes = await call('/v1/branding/logo', { tenantId: tenantB, userId: userB, roles: ['hr.view'] });
    expect(bytes.status).toBe(404);

    // The row: with tenant B in context, tenant A's row is not even visible.
    await owner.query('BEGIN');
    await owner.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantB]);
    await owner.query('SET LOCAL ROLE hrms_app');
    const visible = await owner.query(
      `SELECT count(*)::int AS n FROM tenant_settings WHERE key = 'branding.logo'`,
    );
    expect(visible.rows[0].n).toBe(0);
    await owner.query('ROLLBACK');

    // And tenant B has no row of its own to point at.
    const rows = await owner.query(
      `SELECT count(*)::int AS n FROM tenant_settings WHERE tenant_id = $1 AND key = 'branding.logo'`,
      [tenantB],
    );
    expect(rows.rows[0].n).toBe(0);
  });

  it('is read by BOTH ends: the administrator and the employee', async () => {
    const admin = await call('/v1/branding', { tenantId: tenantA, userId: userA, roles: ['hr.view', 'hr.write'] });
    expect(admin.status).toBe(200);
    expect(admin.json.logo).not.toBeNull();

    // The employee: bound to their own employee record, with no role at all.
    const employee = await call('/v1/branding', { tenantId: tenantA, userId: userEmployeeA, roles: [] });
    expect(employee.status).toBe(200);
    expect(employee.json.logo).not.toBeNull();
    expect(employee.json.logo.sha256).toBe(admin.json.logo.sha256);

    // And the employee sees the same BYTES the administrator sees.
    const bytes = await call('/v1/branding/logo', { tenantId: tenantA, userId: userEmployeeA, roles: [] });
    expect(bytes.status).toBe(200);
    expect(bytes.body.equals(PNG)).toBe(true);
  });

  it('can only be changed by a tenant administrator', async () => {
    // No role at all.
    const noRole = await call('/v1/branding/logo', {
      method: 'PUT',
      tenantId: tenantA,
      userId: userEmployeeA,
      roles: [],
      body: upload('logo.png', PNG, 'image/png'),
    });
    expect(noRole.status).toBe(403);

    // A role, but bound to an employee: the scope is not unrestricted.
    await owner.query(
      `UPDATE memberships SET roles = $3 WHERE tenant_id = $1 AND user_id = $2`,
      [tenantA, userEmployeeA, ['hr.write']],
    );
    const scoped = await call('/v1/branding/logo', {
      method: 'PUT',
      tenantId: tenantA,
      userId: userEmployeeA,
      roles: ['hr.write'],
      body: upload('logo.png', PNG, 'image/png'),
    });
    expect(scoped.status).toBe(403);

    // Another tenant's administrator cannot change this tenant's logo.
    //
    // In dev mode the tenant comes from the header, so this is proved at the
    // DATABASE, where the isolation actually lives: with tenant B in
    // context, the app role may not write a row stamped tenant A.
    await owner.query('BEGIN');
    await owner.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantB]);
    await owner.query('SET LOCAL ROLE hrms_app');
    await expect(
      owner.query(
        `INSERT INTO tenant_settings (tenant_id, key, value, valid_from)
         VALUES ($1, 'branding.logo', '{"logo":{}}'::jsonb, current_date)`,
        [tenantA],
      ),
    ).rejects.toThrow(/row-level security/i);
    await owner.query('ROLLBACK');
  });

  it('can be removed, and the tenant falls back to its name', async () => {
    const res = await call('/v1/branding/logo', {
      method: 'DELETE',
      tenantId: tenantA,
      userId: userA,
      roles: ['hr.view', 'hr.write'],
    });
    expect(res.status).toBe(200);
    expect(res.json.logo).toBeNull();

    const read = await call('/v1/branding', { tenantId: tenantA, userId: userA, roles: ['hr.view'] });
    expect(read.json.logo).toBeNull();
    expect(read.json.tenantName).toBe('it_branding_a');
  });

  it('accepts a JPEG, and reads its dimensions out of the file', async () => {
    const res = await call('/v1/branding/logo', {
      method: 'PUT',
      tenantId: tenantB,
      userId: userB,
      roles: ['hr.view', 'hr.write'],
      body: upload('logo.jpg', JPEG, 'image/jpeg'),
    });

    expect(res.status, res.text).toBe(200);
    const read = await call('/v1/branding', { tenantId: tenantB, userId: userB, roles: ['hr.view'] });
    expect(read.json.logo.contentType).toBe('image/jpeg');
    expect(read.json.logo.width).toBe(3);
    expect(read.json.logo.height).toBe(2);

    // The bytes are served back as the type they are.
    const bytes = await call('/v1/branding/logo', { tenantId: tenantB, userId: userB, roles: ['hr.view'] });
    expect(bytes.headers.get('content-type')).toContain('image/jpeg');
    expect(bytes.body.equals(JPEG)).toBe(true);
  });
});
