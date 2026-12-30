/**
 * EDITING A LEGAL ENTITY, AND THE EMPLOYER'S TAN.
 *
 * The setup screen offered an Edit button that PATCHed
 * /v1/legal-entities/:id - and no PATCH route existed, so every edit was a
 * 404. The tax certificate made the gap urgent: 0070 added the TAN column,
 * and the certificate printed a dash where the employer's Tax Account Number
 * belongs until somebody could record one.
 *
 * Proved over HTTP against a real database:
 *
 *   1. a TAN can be created and edited, normalised to upper case, and is
 *      format-checked (a malformed TAN on a tax certificate is worse than none);
 *   2. an absent field is left alone and null clears it;
 *   3. editing needs hr.write, and one tenant cannot edit another's entity;
 *   4. the certificate prints the recorded TAN and a dash while there is none
 *      (proved in tds-declaration-window.integration.test.ts).
 *
 * Requires: docker compose -f db/docker-compose.yml up -d
 *           npm run db:migrate
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { AppModule } from '../src/app.module.js';
import { testUserId } from './test-ids.js';

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';

const owner = new pg.Client({ connectionString: OWNER_URL });

let app: INestApplication;
let baseUrl: string;
let tenantA: string;
let tenantB: string;
let USER_WRITER: string;
let USER_VIEWER: string;
let USER_B: string;
let entityA: string;
let entityB: string;

async function call(
  path: string,
  opts: {
    method?: string;
    tenantId?: string;
    userId?: string;
    roles?: string[];
    body?: unknown;
  } = {},
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  headers['x-tenant-id'] = opts.tenantId ?? tenantA;
  headers['x-user-id'] = opts.userId ?? USER_WRITER;
  headers['x-roles'] = (opts.roles ?? ['hr.write']).join(',');
  const response = await fetch(`${baseUrl}${path}`, {
    method: opts.method ?? 'GET',
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) : null };
}

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant('it_legal_patch_a') AS id`)).rows[0].id;
  tenantB = (await owner.query(`SELECT provision_tenant('it_legal_patch_b') AS id`)).rows[0].id;
  USER_WRITER = testUserId(tenantA, 1);
  USER_VIEWER = testUserId(tenantA, 2);
  USER_B = testUserId(tenantB, 1);

  await owner.query(`INSERT INTO users (tenant_id, id, full_name, email) VALUES ($1,$2,'Writer','w@test.com')`, [tenantA, USER_WRITER]);
  await owner.query(`INSERT INTO memberships (tenant_id, user_id, roles) VALUES ($1,$2,$3)`, [tenantA, USER_WRITER, ['hr.write', 'hr.view']]);
  await owner.query(`INSERT INTO users (tenant_id, id, full_name, email) VALUES ($1,$2,'Viewer','v@test.com')`, [tenantA, USER_VIEWER]);
  await owner.query(`INSERT INTO memberships (tenant_id, user_id, roles) VALUES ($1,$2,$3)`, [tenantA, USER_VIEWER, ['hr.view']]);
  await owner.query(`INSERT INTO users (tenant_id, id, full_name, email) VALUES ($1,$2,'Other','o@test.com')`, [tenantB, USER_B]);
  await owner.query(`INSERT INTO memberships (tenant_id, user_id, roles) VALUES ($1,$2,$3)`, [tenantB, USER_B, ['hr.write']]);

  entityA = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'Patch A Ltd') RETURNING id`, [tenantA])).rows[0].id;
  entityB = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'Patch B Ltd') RETURNING id`, [tenantB])).rows[0].id;

  app = await NestFactory.create(AppModule, { logger: ['error'] });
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

describe('editing a legal entity', () => {
  it('records a TAN, normalised to upper case, and the list returns it', async () => {
    const patched = await call(`/v1/legal-entities/${entityA}`, {
      method: 'PATCH',
      body: { tan: 'pnea12345c' },
    });
    expect(patched.status).toBe(200);
    expect(patched.json.tan).toBe('PNEA12345C');

    const list = await call('/v1/legal-entities', { roles: ['hr.view'] });
    expect(list.status).toBe(200);
    const row = list.json.items.find((x: any) => x.id === entityA);
    expect(row.tan).toBe('PNEA12345C');
  });

  it('rejects a malformed TAN and leaves the stored one alone', async () => {
    const bad = await call(`/v1/legal-entities/${entityA}`, {
      method: 'PATCH',
      body: { tan: 'NOT-A-TAN' },
    });
    expect(bad.status).toBe(400);

    const list = await call('/v1/legal-entities');
    expect(list.json.items.find((x: any) => x.id === entityA).tan).toBe('PNEA12345C');
  });

  it('edits the other fields, leaves absent ones alone, and null clears', async () => {
    const patched = await call(`/v1/legal-entities/${entityA}`, {
      method: 'PATCH',
      body: { name: 'Patch A Renamed Ltd', gstin: '27ABCDE1234F1Z5', pan: 'ABCDE1234F', pfCode: 'MH/BOM/12345', esiCode: null },
    });
    expect(patched.status).toBe(200);
    expect(patched.json.name).toBe('Patch A Renamed Ltd');
    expect(patched.json.gstin).toBe('27ABCDE1234F1Z5');
    expect(patched.json.pan).toBe('ABCDE1234F');
    expect(patched.json.pfCode).toBe('MH/BOM/12345');
    expect(patched.json.esiCode).toBeUndefined();
    // tan was not in the body, so it was left as it was.
    expect(patched.json.tan).toBe('PNEA12345C');

    const cleared = await call(`/v1/legal-entities/${entityA}`, {
      method: 'PATCH',
      body: { tan: null },
    });
    expect(cleared.status).toBe(200);
    expect(cleared.json.tan).toBeUndefined();
    const row = await owner.query(`SELECT tan FROM legal_entities WHERE tenant_id = $1 AND id = $2`, [tenantA, entityA]);
    expect(row.rows[0].tan).toBeNull();
  });

  it('refuses an empty edit and an empty name', async () => {
    const empty = await call(`/v1/legal-entities/${entityA}`, { method: 'PATCH', body: {} });
    expect(empty.status).toBe(400);
    const noName = await call(`/v1/legal-entities/${entityA}`, { method: 'PATCH', body: { name: '   ' } });
    expect(noName.status).toBe(400);
  });

  it('needs hr.write, not just hr.view', async () => {
    const viewer = await call(`/v1/legal-entities/${entityA}`, {
      method: 'PATCH',
      userId: USER_VIEWER,
      roles: ['hr.view'],
      body: { tan: 'PNEA12345C' },
    });
    expect(viewer.status).toBe(403);
  });

  it('cannot edit another tenant\'s entity', async () => {
    const cross = await call(`/v1/legal-entities/${entityB}`, {
      method: 'PATCH',
      body: { tan: 'PNEA12345C' },
    });
    expect(cross.status).toBe(404);
    const row = await owner.query(`SELECT tan FROM legal_entities WHERE tenant_id = $1 AND id = $2`, [tenantB, entityB]);
    expect(row.rows[0].tan).toBeNull();

    // And the owning tenant can.
    const own = await call(`/v1/legal-entities/${entityB}`, {
      method: 'PATCH',
      tenantId: tenantB,
      userId: USER_B,
      body: { tan: 'PNEB54321D' },
    });
    expect(own.status).toBe(200);
    expect(own.json.tan).toBe('PNEB54321D');
  });

  it('rejects a non-uuid id and an unknown entity', async () => {
    const bad = await call('/v1/legal-entities/not-a-uuid', { method: 'PATCH', body: { tan: null } });
    expect(bad.status).toBe(400);
    const missing = await call('/v1/legal-entities/00000000-0000-4000-8000-000000000000', {
      method: 'PATCH',
      body: { tan: null },
    });
    expect(missing.status).toBe(404);
  });

  it('create accepts a TAN and refuses a malformed one', async () => {
    const created = await call('/v1/legal-entities', {
      method: 'POST',
      body: { name: 'Tan Create Ltd', tan: 'pnec98765e' },
    });
    expect(created.status).toBe(201);
    expect(created.json.tan).toBe('PNEC98765E');

    const bad = await call('/v1/legal-entities', {
      method: 'POST',
      body: { name: 'Bad Tan Ltd', tan: '12345' },
    });
    expect(bad.status).toBe(400);
  });

  it('creates an entity with addressLines stored under address.lines', async () => {
    const created = await call('/v1/legal-entities', {
      method: 'POST',
      body: { name: 'Address Create Ltd', addressLines: ['#10, MG Road', 'Bengaluru 560001'] },
    });
    expect(created.status).toBe(201);
    expect(created.json.addressLines).toEqual(['#10, MG Road', 'Bengaluru 560001']);

    const raw = await owner.query('SELECT address FROM legal_entities WHERE tenant_id=$1 AND id=$2', [tenantA, created.json.id]);
    expect(raw.rows[0].address.lines).toEqual(['#10, MG Road', 'Bengaluru 560001']);
    const list = await call('/v1/legal-entities', { roles: ['hr.view'] });
    expect(list.json.items.find((x: any) => x.id === created.json.id).addressLines).toEqual(['#10, MG Road', 'Bengaluru 560001']);
  });

  it('patches addressLines alone, merges only lines (preserving other address keys), and [] clears lines', async () => {
    await owner.query(`UPDATE legal_entities SET address=$3::jsonb WHERE tenant_id=$1 AND id=$2`, [
      tenantA, entityA, JSON.stringify({ city: 'Bengaluru', pin: '560001', lines: ['old line'] }),
    ]);
    const beforeTan = await call('/v1/legal-entities');
    const tanBefore = beforeTan.json.items.find((x: any) => x.id === entityA).tan;

    const patched = await call(`/v1/legal-entities/${entityA}`, {
      method: 'PATCH',
      body: { addressLines: ['#88, Alpha Business Park', 'Bengaluru, Karnataka 560034'] },
    });
    expect(patched.status).toBe(200);
    expect(patched.json.addressLines).toEqual(['#88, Alpha Business Park', 'Bengaluru, Karnataka 560034']);
    expect(patched.json.tan).toBe(tanBefore);

    const raw = await owner.query('SELECT address FROM legal_entities WHERE tenant_id=$1 AND id=$2', [tenantA, entityA]);
    expect(raw.rows[0].address).toEqual({
      city: 'Bengaluru',
      pin: '560001',
      lines: ['#88, Alpha Business Park', 'Bengaluru, Karnataka 560034'],
    });

    const cleared = await call(`/v1/legal-entities/${entityA}`, {
      method: 'PATCH',
      body: { addressLines: [] },
    });
    expect(cleared.status).toBe(200);
    expect(cleared.json.addressLines).toEqual([]);
  });

  it('rejects invalid addressLines without storing them and without echoing values', async () => {
    const good = await call(`/v1/legal-entities/${entityA}`, { method: 'PATCH', body: { addressLines: ['Safe Address Line'] } });
    expect(good.status).toBe(200);

    for (const badBody of [
      { addressLines: 'not-an-array-sentinel' },
      { addressLines: ['ok line', 123] },
      { addressLines: Array.from({ length: 11 }, (_, i) => `line ${i}`) },
      { addressLines: ['x'.repeat(201)] },
      { addressLines: ['=cmd-sentinel-formula'] },
    ]) {
      const r = await call(`/v1/legal-entities/${entityA}`, { method: 'PATCH', body: badBody });
      expect(r.status).toBe(400);
      expect(JSON.stringify(r.json)).not.toContain('sentinel');
    }
    const after = await call('/v1/legal-entities');
    expect(after.json.items.find((x: any) => x.id === entityA).addressLines).toEqual(['Safe Address Line']);
  });

  it('hr.view can read addressLines via GET, but needs hr.write to PATCH and cross-tenant PATCH is 404', async () => {
    await call(`/v1/legal-entities/${entityA}`, { method: 'PATCH', body: { addressLines: ['Tenant A Only Street'] } });
    const viewerGet = await call('/v1/legal-entities', { roles: ['hr.view'], userId: USER_VIEWER });
    expect(viewerGet.status).toBe(200);
    expect(viewerGet.json.items.find((x: any) => x.id === entityA).addressLines).toEqual(['Tenant A Only Street']);

    const viewerPatch = await call(`/v1/legal-entities/${entityA}`, {
      method: 'PATCH',
      userId: USER_VIEWER,
      roles: ['hr.view'],
      body: { addressLines: ['Should Not Stick'] },
    });
    expect(viewerPatch.status).toBe(403);

    const cross = await call(`/v1/legal-entities/${entityA}`, {
      method: 'PATCH',
      tenantId: tenantB,
      userId: USER_B,
      body: { addressLines: ['Cross Tenant Should Not Stick'] },
    });
    expect(cross.status).toBe(404);

    const after = await call('/v1/legal-entities');
    expect(after.json.items.find((x: any) => x.id === entityA).addressLines).toEqual(['Tenant A Only Street']);
  });
});
