/**
 * THE `personal` BAG IS RETIRED.
 *
 * `employees.personal` was an untyped jsonb bag with no name, no type and no
 * check: the email it sometimes held was never the email the payslip read, and
 * the address it sometimes held was never the address the tax certificate
 * printed. The named columns (email, address, mobile, fatherName) replaced it.
 *
 * A request that still sends it is REFUSED, not quietly ignored: an address
 * dropped without a word is an address the payslip never reaches.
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
let userId: string;
let locationId: string;

async function call(
  path: string,
  options: { method?: string; body?: unknown } = {},
): Promise<{ status: number; json: any }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers: {
      'content-type': 'application/json',
      'x-tenant-id': tenantId,
      'x-user-id': userId,
      'x-roles': 'hr.write',
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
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

beforeAll(async () => {
  await owner.connect();
  tenantId = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_personal_${Date.now()}`])).rows[0].id;
  userId = testUserId(tenantId, 1);
  const entity = (
    await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'Personal Ltd') RETURNING id`, [tenantId])
  ).rows[0].id;
  locationId = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1, $2, 'Pune', 'MH') RETURNING id`,
      [tenantId, entity],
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
  await owner.query('SELECT purge_tenant($1)', [tenantId]).catch(() => undefined);
  await owner.end();
}, 60_000);

describe('the retired personal bag', () => {
  it('is refused on create, with a message that names the fields to use', async () => {
    const res = await call('/v1/employees', {
      method: 'POST',
      body: {
        employeeCode: 'P-1',
        fullName: 'Personal Person',
        dateOfJoining: '2024-04-01',
        locationId,
        personal: { email: 'ignored@example.com', lines: ['ignored'] },
      },
    });
    expect(res.status).toBe(400);
    const message = String(res.json?.message ?? res.json?.error ?? '');
    expect(message).toMatch(/personal is retired/);
    expect(message).toMatch(/address/);
    const count = await owner.query(`SELECT count(*)::int AS c FROM employees WHERE tenant_id = $1`, [tenantId]);
    expect(count.rows[0].c).toBe(0);
  });

  it('is refused on patch, and the stored employee is not changed', async () => {
    const created = await call('/v1/employees', {
      method: 'POST',
      body: { employeeCode: 'P-2', fullName: 'Keep Me', dateOfJoining: '2024-04-01', locationId },
    });
    expect(created.status).toBe(201);
    const res = await call(`/v1/employees/${created.json.id}`, {
      method: 'PATCH',
      body: { personal: { email: 'ignored@example.com' } },
    });
    expect(res.status).toBe(400);
    const stored = await owner.query(`SELECT email FROM employees WHERE tenant_id = $1 AND id = $2`, [
      tenantId,
      created.json.id,
    ]);
    expect(stored.rows[0].email).toBeNull();
  });
});
