/**
 * THE EMPLOYEE'S EMAIL ADDRESS, OVER HTTP AND AGAINST A REAL POSTGRES.
 *
 * The column existed (migration 0036) but nothing ever wrote to it: the
 * create path dropped the address on the floor, so the payslip had nowhere to
 * go and the employee had no way of knowing that the address they gave was
 * never stored.
 *
 * These tests prove that:
 *
 *   1. an address that is given is STORED and comes back;
 *   2. an address that is not an address is REFUSED - by create and by patch
 *      alike - and the refusal writes nothing;
 *   3. an employee who never gave an address still gets one created, and
 *      their address is NULL: never an invented one.
 *
 * Requires: docker compose -f db/docker-compose.yml up -d
 *           npm run db:migrate
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import express from 'express';
import pg from 'pg';
import { AppModule } from '../src/app.module.js';
import { testUserId } from './test-ids.js';

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';

const owner = new pg.Client({ connectionString: OWNER_URL });

let app: INestApplication;
let baseUrl: string;
let tenantId: string;
let locationId: string;
let userId: string;

async function call(
  path: string,
  opts: { method?: string; body?: unknown } = {},
): Promise<{ status: number; json: any }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method: opts.method ?? 'GET',
    headers: {
      'content-type': 'application/json',
      'x-tenant-id': tenantId,
      'x-user-id': userId,
      'x-roles': 'hr.write',
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await response.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, json };
}

/** The employee master data every call below starts from. */
function employee(code: string, extra: Record<string, unknown> = {}) {
  return {
    employeeCode: code,
    fullName: 'Asha Rao',
    dateOfBirth: '1990-01-01',
    gender: 'FEMALE',
    dateOfJoining: '2024-04-01',
    locationId,
    ...extra,
  };
}

beforeAll(async () => {
  await owner.connect();
  tenantId = (
    await owner.query(`SELECT provision_tenant($1) AS id`, [`it_employee_email_${Date.now()}`])
  ).rows[0].id;
  userId = testUserId(tenantId, 1);

  const entityId = (
    await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'Email Ltd') RETURNING id`, [
      tenantId,
    ])
  ).rows[0].id;
  locationId = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1, $2, 'Pune', 'MH') RETURNING id`,
      [tenantId, entityId],
    )
  ).rows[0].id;

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  app.use(express.json({ limit: '1mb' }));
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 60_000);

afterAll(async () => {
  await app?.close();
  // Append-only tables reject plain DELETEs: purge_tenant() is the only
  // sanctioned way to remove a tenant.
  await owner.query('SELECT purge_tenant($1)', [tenantId]).catch(() => undefined);
  await owner.end();
}, 60_000);

describe('the employee email address', () => {
  it('stores the address it was given and returns it', async () => {
    const created = await call('/v1/employees', {
      method: 'POST',
      body: employee('EE-1', { email: 'asha.rao@example.com' }),
    });
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    expect(created.json.email).toBe('asha.rao@example.com');

    // And the address is in the DATABASE, not only in the response.
    const stored = await owner.query(
      `SELECT email FROM employees WHERE tenant_id = $1 AND id = $2`,
      [tenantId, created.json.id],
    );
    expect(stored.rows[0].email).toBe('asha.rao@example.com');
  });

  it('refuses an address that is not an address, and writes nothing', async () => {
    const refused = await call('/v1/employees', {
      method: 'POST',
      body: employee('EE-BAD', { email: 'not-an-address' }),
    });
    expect(refused.status, JSON.stringify(refused.json)).toBe(400);
    expect(String(refused.json?.message ?? refused.json?.error ?? '')).toMatch(
      /email is not a valid address/,
    );

    // Nothing was written: the refused employee does not exist.
    const none = await owner.query(
      `SELECT count(*)::int AS c FROM employees WHERE tenant_id = $1 AND employee_code = $2`,
      [tenantId, 'EE-BAD'],
    );
    expect(none.rows[0].c).toBe(0);

    // The same rule holds for a patch: an address that is not an address is
    // refused there too, and the stored address is left exactly as it was.
    const created = await call('/v1/employees', {
      method: 'POST',
      body: employee('EE-2', { email: 'asha.rao@example.com' }),
    });
    expect(created.status, JSON.stringify(created.json)).toBe(201);

    const bad = await call(`/v1/employees/${created.json.id}`, {
      method: 'PATCH',
      body: { email: 'asha.rao@example.com ' },
    });
    expect(bad.status, JSON.stringify(bad.json)).toBe(400);
    expect(String(bad.json?.message ?? bad.json?.error ?? '')).toMatch(
      /email is not a valid address/,
    );

    const unchanged = await owner.query(
      `SELECT email FROM employees WHERE tenant_id = $1 AND id = $2`,
      [tenantId, created.json.id],
    );
    expect(unchanged.rows[0].email).toBe('asha.rao@example.com');
  });

  it('creates an employee who never gave an address, with a NULL address', async () => {
    const created = await call('/v1/employees', {
      method: 'POST',
      body: employee('EE-3'),
    });
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    // No address was invented for them.
    expect(created.json.email).toBeUndefined();

    const stored = await owner.query(
      `SELECT email FROM employees WHERE tenant_id = $1 AND id = $2`,
      [tenantId, created.json.id],
    );
    expect(stored.rows[0].email).toBeNull();
  });
});
