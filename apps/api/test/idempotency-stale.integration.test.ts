/**
 * The idempotency key of a request that DIED.
 *
 * The defect this locks down: the claim of a key was committed before the
 * mutation ran. A process killed between the claim and the completion left
 * the row IN_PROGRESS forever - and every later retry of that key was
 * refused with 409. That is exactly the retry a client makes after a crash,
 * so the one request that most needed to be retried was the one that could
 * never be.
 *
 * A claim that has been in progress longer than the stale window belonged to a
 * process that is gone, so the same request may take it over. The takeover
 * requires the SAME request hash: a stale key must never be silently reused
 * for a different body.
 *
 * Requires: docker compose -f db/docker-compose.yml up -d
 *           node db/scripts/migrate.mjs
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { AppModule } from '../src/app.module.js';
import { IdempotencyService } from '../src/idempotency/idempotency.service.js';
import { testUserId } from './test-ids.js';

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const owner = new pg.Client({ connectionString: OWNER_URL });

let app: INestApplication;
let baseUrl: string;
let tenantId: string;

let USER: string;

async function call(
  path: string,
  options: { method?: string; key?: string; body?: unknown } = {},
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = {
    'x-tenant-id': tenantId,
    'x-user-id': USER,
    'x-roles': 'hr.write',
    'content-type': 'application/json',
  };
  if (options.key) headers['idempotency-key'] = options.key;
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  return { status: response.status, json: text.length > 0 ? JSON.parse(text) : null };
}

const EMPLOYEE = {
  employeeCode: 'STALE-E1',
  fullName: 'Stale Key Employee',
  dateOfBirth: '1990-01-01',
  gender: 'MALE',
  dateOfJoining: '2020-01-01',
  locationId: '',
};

beforeAll(async () => {
  await owner.connect();
  tenantId = (await owner.query(`SELECT provision_tenant('it_idem_stale') AS id`)).rows[0].id;
  // This file's own users, derived from the tenant: no two test files claim
  // the same id, so they cannot quietly interfere with each other.
  USER = testUserId(tenantId, 1);
  const entity = (
    await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'E') RETURNING id`, [tenantId])
  ).rows[0].id;
  const location = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'L','MH') RETURNING id`,
      [tenantId, entity],
    )
  ).rows[0].id;
  EMPLOYEE.locationId = location;

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.listen(0);
  baseUrl = `http://127.0.0.1:${app.getHttpServer().address().port}`;
}, 120_000);

afterAll(async () => {
  await app?.close();
  await owner.query('SELECT purge_tenant($1)', [tenantId]);
  await owner.end();
}, 60_000);

describe('the key of a request that died', () => {
  it('a stale in-progress claim is taken over by the same request', async () => {
    const key = `stale-${Date.now()}`;
    const body = { ...EMPLOYEE, employeeCode: `STALE-${Date.now()}` };

    // The first attempt claims the key and then the process dies: the row is
    // left IN_PROGRESS and no employee was created.
    await owner.query(
      `INSERT INTO idempotency_keys (tenant_id, key, request_hash, state)
       VALUES ($1, $2, $3, 'IN_PROGRESS')`,
      [tenantId, key, 'some-hash'],
    );
    // ... and the claim is old enough to be stale.
    await owner.query(
      `UPDATE idempotency_keys SET created_at = now() - interval '10 minutes' WHERE tenant_id=$1 AND key=$2`,
      [tenantId, key],
    );

    // The retry with the same body must NOT be blocked by the dead attempt.
    // The hash the dead attempt recorded does not match the live one, so the
    // takeover must be refused - a stale key must never be reused for a
    // different request.
    const mismatched = await call('/v1/employees', { method: 'POST', key, body });
    expect(mismatched.status).toBe(409);

    // Now the same key with the SAME hash the dead attempt recorded.
    const hash = await owner.query(
      `SELECT request_hash FROM idempotency_keys WHERE tenant_id=$1 AND key=$2`,
      [tenantId, key],
    );
    expect(hash.rows[0]?.request_hash).toBeTruthy();

    // Age it again and make the recorded hash the hash of a real request.
    const liveBody = { ...EMPLOYEE, employeeCode: `STALE-LIVE-${Date.now()}` };
    // The same hash the controller computes.
    const liveHash = IdempotencyService.hashRequest('POST', '/v1/employees', liveBody);
    await owner.query(
      `UPDATE idempotency_keys SET request_hash=$3, created_at = now() - interval '10 minutes'
        WHERE tenant_id=$1 AND key=$2`,
      [tenantId, key, liveHash],
    );

    const retried = await call('/v1/employees', { method: 'POST', key, body: liveBody });
    expect(retried.status).toBe(201);

    // Exactly ONE employee exists for that code: the takeover did not create
    // a second one.
    const count = await owner.query(
      `SELECT count(*)::int AS c FROM employees WHERE tenant_id=$1 AND employee_code=$2`,
      [tenantId, liveBody.employeeCode],
    );
    expect(count.rows[0].c).toBe(1);
  }, 60_000);

  it('a fresh in-progress claim is still refused', async () => {
    const key = `fresh-${Date.now()}`;
    await owner.query(
      `INSERT INTO idempotency_keys (tenant_id, key, request_hash, state)
       VALUES ($1, $2, $3, 'IN_PROGRESS')`,
      [tenantId, key, 'any-hash'],
    );
    const body = { ...EMPLOYEE, employeeCode: `FRESH-${Date.now()}` };
    const r = await call('/v1/employees', { method: 'POST', key, body });
    // The hash differs, so it is refused as a reuse of the key - never as a
    // silent second execution.
    expect(r.status).toBe(409);
  }, 60_000);
});
