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

async function call(path: string, options: any = {}): Promise<{ status: number; json: any; headers: Headers }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (options.tenantId) headers['x-tenant-id'] = options.tenantId;
  if (options.userId) headers['x-user-id'] = options.userId;
  if (options.roles) headers['x-roles'] = options.roles.join(',');
  if (options.idempotencyKey) headers['idempotency-key'] = options.idempotencyKey;
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  return { status: response.status, json: text.length > 0 ? JSON.parse(text) : null, headers: response.headers };
}

async function cleanupTenant(tenantId: string): Promise<void> {
  await owner.query('SELECT purge_tenant($1)', [tenantId]);
}

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant('it_idem_a') AS id`)).rows[0].id;
  // This file's own users, derived from the tenant: no two test files claim
  // the same id, so they cannot quietly interfere with each other.
  USER_1 = testUserId(tenantA, 1);
  tenantB = (await owner.query(`SELECT provision_tenant('it_idem_b') AS id`)).rows[0].id;

  // seed entity+location for employee creation
  const entity = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'E') RETURNING id`, [tenantA])).rows[0].id;
  const loc = (await owner.query(`INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'L','MH') RETURNING id`, [tenantA, entity])).rows[0].id;
  (global as any).LOC_A = loc;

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

describe('idempotency', () => {
  it('no key -> normal behaviour', async () => {
    const r = await call('/v1/employees', { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'], body: { employeeCode: 'E1', fullName: 'One', dateOfBirth: '1990-01-01', gender: 'MALE', dateOfJoining: '2020-01-01', locationId: (global as any).LOC_A } });
    expect(r.status).toBe(201);
    expect(r.json.id).toBeTruthy();
  });

  it('same key + same body twice -> one employee, same response', async () => {
    const body = { employeeCode: 'E2', fullName: 'Two', dateOfBirth: '1990-01-01', gender: 'MALE', dateOfJoining: '2020-01-01', locationId: (global as any).LOC_A };
    const r1 = await call('/v1/employees', { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'], body, idempotencyKey: 'k1' });
    const r2 = await call('/v1/employees', { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'], body, idempotencyKey: 'k1' });
    expect(r1.status).toBe(201);
    expect(r2.status).toBe(201);
    expect(r2.json.id).toBe(r1.json.id);
    expect(r1.headers.get('idempotent-replayed')).toBeNull();
    expect(r2.headers.get('idempotent-replayed')).toBe('true');
    const count = await owner.query('SELECT count(*)::int c FROM employees WHERE tenant_id=$1 AND employee_code=$2', [tenantA, 'E2']);
    expect(count.rows[0].c).toBe(1);
  });

  it('same key + different body -> 409', async () => {
    const body1 = { employeeCode: 'E3', fullName: 'Three', dateOfBirth: '1990-01-01', gender: 'MALE', dateOfJoining: '2020-01-01', locationId: (global as any).LOC_A };
    const body2 = { employeeCode: 'E3b', fullName: 'ThreeB', dateOfBirth: '1990-01-01', gender: 'MALE', dateOfJoining: '2020-01-01', locationId: (global as any).LOC_A };
    await call('/v1/employees', { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'], body: body1, idempotencyKey: 'k2' });
    const r2 = await call('/v1/employees', { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'], body: body2, idempotencyKey: 'k2' });
    expect(r2.status).toBe(409);
  });

  it('different tenant same key does not collide', async () => {
    // tenant B needs entity/location
    const entity = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'E') RETURNING id`, [tenantB])).rows[0].id;
    const loc = (await owner.query(`INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'L','MH') RETURNING id`, [tenantB, entity])).rows[0].id;
    (global as any).LOC_B = loc;
    const bodyA = { employeeCode: 'EX', fullName: 'X', dateOfBirth: '1990-01-01', gender: 'MALE', dateOfJoining: '2020-01-01', locationId: (global as any).LOC_A };
    const bodyB = { employeeCode: 'EX', fullName: 'X', dateOfBirth: '1990-01-01', gender: 'MALE', dateOfJoining: '2020-01-01', locationId: (global as any).LOC_B };
    const rA = await call('/v1/employees', { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'], body: bodyA, idempotencyKey: 'shared' });
    const rB = await call('/v1/employees', { method: 'POST', tenantId: tenantB, userId: USER_1, roles: ['hr.write'], body: bodyB, idempotencyKey: 'shared' });
    expect(rA.status).toBe(201);
    expect(rB.status).toBe(201);
    expect(rB.json.id).not.toBe(rA.json.id);
  });

  it('replay is audited', async () => {
    const body = { employeeCode: 'E4', fullName: 'Four', dateOfBirth: '1990-01-01', gender: 'MALE', dateOfJoining: '2020-01-01', locationId: (global as any).LOC_A };
    await call('/v1/employees', { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'], body, idempotencyKey: 'k3' });
    await call('/v1/employees', { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'], body, idempotencyKey: 'k3' });
    const audit = await owner.query(`SELECT count(*)::int c FROM audit_log WHERE tenant_id=$1 AND action='idempotency.replay'`, [tenantA]);
    expect(audit.rows[0].c).toBeGreaterThanOrEqual(1);
  });
});
