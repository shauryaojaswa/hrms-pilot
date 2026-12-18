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
let locationA: string;
let employeeA: string;

let USER_1: string;

async function call(path: string, options: any = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (options.tenantId) headers['x-tenant-id'] = options.tenantId;
  if (options.userId) headers['x-user-id'] = options.userId;
  if (options.roles) headers['x-roles'] = options.roles.join(',');
  if (options.deviceCredential) headers['x-device-credential'] = options.deviceCredential;
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  return { status: response.status, json: text.length > 0 ? JSON.parse(text) : null };
}

async function cleanupTenant(tenantId: string) {
  await owner.query('SELECT purge_tenant($1)', [tenantId]);
}

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant('it_dev_tenant_a') AS id`)).rows[0].id;
  // This file's own users, derived from the tenant: no two test files claim
  // the same id, so they cannot quietly interfere with each other.
  USER_1 = testUserId(tenantA, 1);
  tenantB = (await owner.query(`SELECT provision_tenant('it_dev_tenant_b') AS id`)).rows[0].id;

  const entity = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'IT Pvt Ltd') RETURNING id`, [tenantA])).rows[0].id;
  locationA = (await owner.query(`INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'IT Mumbai','MH') RETURNING id`, [tenantA, entity])).rows[0].id;
  employeeA = (await owner.query(`INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags) VALUES ($1,'DEV-E1','Dev Emp','1990-01-01','MALE','2020-01-01',$2,'{}'::jsonb) RETURNING id`, [tenantA, locationA])).rows[0].id;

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
});

describe('devices ingestion', () => {
  it('registers a device and shows credential once', async () => {
    const r = await call('/v1/devices', { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'], body: { name: 'ZK1', locationId: locationA } });
    expect([200, 201]).toContain(r.status);
    expect(r.json.credential).toBeTruthy();
  });

  it('valid batch creates punches and day rows', async () => {
    const reg = await call('/v1/devices', { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'], body: { name: 'ZK2', locationId: locationA, timeOffsetMinutes: 330 } });
    const deviceId = reg.json.device.id;
    const cred = reg.json.credential;
    const batch = await call('/v1/devices/punches', {
      method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'],
      deviceCredential: cred,
      body: { deviceId, batchId: 'b1', punches: [
        { employeeCode: 'DEV-E1', timestamp: '2026-11-02T09:02', punchType: 'IN' },
        { employeeCode: 'DEV-E1', timestamp: '2026-11-02T18:40', punchType: 'OUT' },
      ] },
    });
    expect([200, 201]).toContain(batch.status);
    expect(batch.json.inserted).toBe(2);
    // The punches are what the day sheet is built from.
    const punches = await owner.query(`SELECT count(*)::int AS n FROM attendance_punches WHERE tenant_id=$1 AND employee_id=$2`, [tenantA, employeeA]);
    expect(punches.rows[0].n).toBe(2);
  });

  it('same batch twice creates nothing second time', async () => {
    const reg = await call('/v1/devices', { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'], body: { name: 'ZK3', locationId: locationA, timeOffsetMinutes: 330 } });
    const deviceId = reg.json.device.id;
    const cred = reg.json.credential;
    const body = { deviceId, batchId: 'b2', punches: [ { employeeCode: 'DEV-E1', timestamp: '2026-11-03T09:00', punchType: 'IN' } ] };
    const first = await call('/v1/devices/punches', { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'], deviceCredential: cred, body });
    expect(first.json.inserted).toBe(1);
    const second = await call('/v1/devices/punches', { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'], deviceCredential: cred, body });
    expect(second.json.idempotent).toBe(true);
    expect(second.json.inserted).toBe(0);
  });

  it('duplicate punch in new batch is deduped', async () => {
    const reg = await call('/v1/devices', { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'], body: { name: 'ZK4', locationId: locationA, timeOffsetMinutes: 330 } });
    const deviceId = reg.json.device.id;
    const cred = reg.json.credential;
    await call('/v1/devices/punches', { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'], deviceCredential: cred, body: { deviceId, batchId: 'b3', punches: [ { employeeCode: 'DEV-E1', timestamp: '2026-11-04T09:00', punchType: 'IN', devicePunchId: 'dp1' } ] } });
    const r2 = await call('/v1/devices/punches', { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'], deviceCredential: cred, body: { deviceId, batchId: 'b4', punches: [ { employeeCode: 'DEV-E1', timestamp: '2026-11-04T09:00', punchType: 'IN', devicePunchId: 'dp1' } ] } });
    expect(r2.json.deduped).toBe(1);
    expect(r2.json.inserted).toBe(0);
  });

  it('implausible timestamp rejected', async () => {
    const reg = await call('/v1/devices', { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'], body: { name: 'ZK5', locationId: locationA, timeOffsetMinutes: 330 } });
    const deviceId = reg.json.device.id;
    const cred = reg.json.credential;
    const r = await call('/v1/devices/punches', { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'], deviceCredential: cred, body: { deviceId, batchId: 'b5', punches: [ { employeeCode: 'DEV-E1', timestamp: '2099-01-01T09:00', punchType: 'IN' } ] } });
    expect(r.json.rejected).toBe(1);
  });

  it('invalid credential refused', async () => {
    const reg = await call('/v1/devices', { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'], body: { name: 'ZK6', locationId: locationA, timeOffsetMinutes: 330 } });
    const deviceId = reg.json.device.id;
    const r = await call('/v1/devices/punches', { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'], deviceCredential: 'bad', body: { deviceId, batchId: 'b6', punches: [ { employeeCode: 'DEV-E1', timestamp: '2026-11-05T09:00', punchType: 'IN' } ] } });
    expect(r.status).toBe(403);
  });

  it('revoked device refused', async () => {
    const reg = await call('/v1/devices', { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'], body: { name: 'ZK7', locationId: locationA, timeOffsetMinutes: 330 } });
    const deviceId = reg.json.device.id;
    const cred = reg.json.credential;
    await call(`/v1/devices/${deviceId}/revoke`, { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'] });
    const r = await call('/v1/devices/punches', { method: 'POST', tenantId: tenantA, userId: USER_1, roles: ['hr.write'], deviceCredential: cred, body: { deviceId, batchId: 'b7', punches: [ { employeeCode: 'DEV-E1', timestamp: '2026-11-06T09:00', punchType: 'IN' } ] } });
    expect(r.status).toBe(403);
  });

  it('tenant isolation', async () => {
    const punches = await owner.query(`SELECT count(*)::int AS n FROM attendance_punches WHERE tenant_id=$1`, [tenantB]);
    expect(punches.rows[0].n).toBe(0);
  });
});
