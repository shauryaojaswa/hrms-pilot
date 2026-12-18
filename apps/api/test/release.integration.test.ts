import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { AppModule } from '../src/app.module.js';
import { testUserId } from './test-ids.js';

const OWNER_URL = process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const owner = new pg.Client({ connectionString: OWNER_URL });

let app: INestApplication;
let baseUrl: string;
let tenantA: string;
let tenantB: string;

let USER_1: string;

async function call(path: string, options: any = {}) {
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
  return { status: response.status, json: text.length > 0 ? JSON.parse(text) : null };
}

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant('it_rel_a') AS id`)).rows[0].id;
  // This file's own users, derived from the tenant: no two test files claim
  // the same id, so they cannot quietly interfere with each other.
  USER_1 = testUserId(tenantA, 1);
  tenantB = (await owner.query(`SELECT provision_tenant('it_rel_b') AS id`)).rows[0].id;
  app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 60000);

afterAll(async () => {
  await app?.close();
  await owner.query('SELECT purge_tenant($1)', [tenantA]);
  await owner.query('SELECT purge_tenant($1)', [tenantB]);
  await owner.end();
}, 60000);

describe('release API', () => {
  it('requires tenant context', async () => {
    const res = await call('/v1/payroll/runs/00000000-0000-0000-0000-000000000000/release');
    expect(res.status).toBe(401);
  });

  it('returns 404 for unknown run', async () => {
    const res = await call('/v1/payroll/runs/00000000-0000-0000-0000-000000000000/release', {
      tenantId: tenantA,
      userId: USER_1,
      roles: ['payroll.view'],
    });
    expect(res.status).toBe(404);
  });

  it('tenant isolation: other tenant cannot see release', async () => {
    const res = await call('/v1/payroll/runs/00000000-0000-0000-0000-000000000000/release', {
      tenantId: tenantB,
      userId: USER_1,
      roles: ['payroll.view'],
    });
    expect(res.status).toBe(404);
  });
});
