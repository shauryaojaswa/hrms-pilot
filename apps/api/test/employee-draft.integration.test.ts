/**
 * AN EMPLOYEE MAY BE SAVED AS A DRAFT.
 *
 * The owner's own register carries name-only rows, and "nothing is compulsory
 * unless the company says so" cannot be true while the database refuses to
 * store a person without a date of birth. Migration 0079 drops the NOT NULL on
 * date_of_birth, gender and location_id; these tests prove the API side of it:
 *
 *   1. an employee with a code, a name and a joining date is created, and the
 *      three fields come back NULL - never invented;
 *   2. the fields can be filled in later by patch, and cleared again by an
 *      explicit null;
 *   3. the joining date is still required - a draft may lack the optional
 *      facts, never the date the employment began;
 *   4. payroll for a draft with no work location is REFUSED, not silently
 *      paid as zero: the location decides the statutory state.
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
      'x-roles': 'hr.write,payroll.run',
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

beforeAll(async () => {
  await owner.connect();
  tenantId = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_emp_draft_${Date.now()}`])).rows[0].id;
  userId = testUserId(tenantId, 1);
  // Payroll needs a legal entity before it can even look at the employees.
  await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'Draft Ltd')`, [
    tenantId,
  ]);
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

describe('an employee saved as a draft', () => {
  it('is created with a name and a joining date, and the optional facts are NULL', async () => {
    const created = await call('/v1/employees', {
      method: 'POST',
      body: { employeeCode: 'DRAFT-1', fullName: 'Draft Person', dateOfJoining: '2026-01-05' },
    });
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    expect(created.json.dateOfBirth).toBeNull();
    expect(created.json.gender).toBeNull();
    expect(created.json.locationId).toBeNull();

    const stored = await owner.query(
      `SELECT date_of_birth, gender, location_id FROM employees WHERE tenant_id = $1 AND id = $2`,
      [tenantId, created.json.id],
    );
    expect(stored.rows[0]).toEqual({ date_of_birth: null, gender: null, location_id: null });
  });

  it('can be filled in later, and cleared with an explicit null', async () => {
    const created = await call('/v1/employees', {
      method: 'POST',
      body: { employeeCode: 'DRAFT-2', fullName: 'Filled Later', dateOfJoining: '2026-01-05' },
    });
    expect(created.status).toBe(201);
    const id = created.json.id;

    const filled = await call(`/v1/employees/${id}`, {
      method: 'PATCH',
      body: { dateOfBirth: '1995-06-15', gender: 'FEMALE' },
    });
    expect(filled.status, JSON.stringify(filled.json)).toBe(200);
    expect(filled.json.dateOfBirth).toBe('1995-06-15');
    expect(filled.json.gender).toBe('FEMALE');

    const cleared = await call(`/v1/employees/${id}`, {
      method: 'PATCH',
      body: { dateOfBirth: null, gender: null },
    });
    expect(cleared.status, JSON.stringify(cleared.json)).toBe(200);
    expect(cleared.json.dateOfBirth).toBeNull();
    expect(cleared.json.gender).toBeNull();
  });

  it('may have no joining date as a DRAFT, but a non-draft must have one, and it cannot be cleared', async () => {
    // The owner's register carries name-only rows: a draft is saved without
    // a joining date, and the date stays NULL.
    const missing = await call('/v1/employees', {
      method: 'POST',
      body: { employeeCode: 'DRAFT-3', fullName: 'No Joining Date' },
    });
    expect(missing.status, JSON.stringify(missing.json)).toBe(201);
    expect(missing.json.dateOfJoining).toBeNull();

    // A person who is ACTIVE is not a draft: the date is required.
    const active = await call('/v1/employees', {
      method: 'POST',
      body: { employeeCode: 'DRAFT-3B', fullName: 'Active Person', status: 'ACTIVE' },
    });
    expect(active.status).toBe(400);
    expect(String(active.json?.message ?? active.json?.error ?? '')).toMatch(/dateOfJoining/);

    // A date that exists cannot be cleared by a patch.
    const created = await call('/v1/employees', {
      method: 'POST',
      body: { employeeCode: 'DRAFT-4', fullName: 'Keeps Joining', dateOfJoining: '2026-01-05' },
    });
    expect(created.status).toBe(201);
    const cleared = await call(`/v1/employees/${created.json.id}`, {
      method: 'PATCH',
      body: { dateOfJoining: null },
    });
    expect(cleared.status).toBe(400);
    const stored = await owner.query(
      `SELECT date_of_joining FROM employees WHERE tenant_id = $1 AND id = $2`,
      [tenantId, created.json.id],
    );
    expect(stored.rows[0].date_of_joining).toBe('2026-01-05');
  });

  it('is refused by payroll when it has no work location, rather than paid as zero', async () => {
    const created = await call('/v1/employees', {
      method: 'POST',
      body: { employeeCode: 'DRAFT-5', fullName: 'No Location', dateOfJoining: '2026-01-05' },
    });
    expect(created.status).toBe(201);
    // The PREVIEW computes synchronously: it is the dry run that must say
    // what is missing before a run is queued.
    const preview = await call('/v1/payroll/preview', {
      method: 'POST',
      body: {
        period: { periodStart: '2026-08-01', periodEnd: '2026-08-31', financialYear: '2026-27' },
        employeeIds: [created.json.id],
      },
    });
    const text = JSON.stringify(preview.json);
    expect(preview.status, text).toBeGreaterThanOrEqual(400);
    expect(preview.status, text).toBeLessThan(500);
    expect(text).toMatch(/location/i);
  });

  it('is refused by payroll when it has no joining date, rather than counting days from 1970', async () => {
    const entityId = (
      await owner.query(`SELECT id FROM legal_entities WHERE tenant_id = $1 LIMIT 1`, [tenantId])
    ).rows[0].id;
    const locationId = (
      await owner.query(
        `INSERT INTO work_locations (tenant_id, entity_id, name, state_code)
         VALUES ($1, $2, 'Pune', 'MH') RETURNING id`,
        [tenantId, entityId],
      )
    ).rows[0].id;
    const created = await call('/v1/employees', {
      method: 'POST',
      body: { employeeCode: 'DRAFT-6', fullName: 'No Joining', locationId },
    });
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    expect(created.json.dateOfJoining).toBeNull();
    const preview = await call('/v1/payroll/preview', {
      method: 'POST',
      body: {
        period: { periodStart: '2026-08-01', periodEnd: '2026-08-31', financialYear: '2026-27' },
        employeeIds: [created.json.id],
      },
    });
    const text = JSON.stringify(preview.json);
    expect(preview.status, text).toBeGreaterThanOrEqual(400);
    expect(preview.status, text).toBeLessThan(500);
    expect(text).toMatch(/date of joining/i);
  });
});
