/**
 * THE PAYROLL PERIOD IS A FRAME, NOT A DRAFT.
 *
 * A run is computed against the stored range of its month. The old upsert
 * (`ON CONFLICT ... DO UPDATE SET start_date = ..., end_date = ...`) rewrote
 * the stored dates under whatever run already existed, so the money of a
 * locked month and the frame it was computed on could disagree. The period row
 * is now written once; a request that asks for other dates in the same month
 * is refused with a 409 that names both ranges, and the stored row is left
 * exactly as it was.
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
let employeeId: string;

async function call(
  path: string,
  options: { method?: string; body?: unknown; roles?: string[] } = {},
): Promise<{ status: number; json: any }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers: {
      'content-type': 'application/json',
      'x-tenant-id': tenantId,
      'x-user-id': userId,
      'x-roles': (options.roles ?? ['payroll.run']).join(','),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  let json: any = null;
  try {
    json = text.length > 0 ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, json };
}

beforeAll(async () => {
  await owner.connect();
  tenantId = (
    await owner.query(`SELECT provision_tenant($1) AS id`, [`it_period_imm_${Date.now()}`])
  ).rows[0].id;
  userId = testUserId(tenantId, 1);
  const entityId = (
    await owner.query(
      `INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'Period Frame Ltd') RETURNING id`,
      [tenantId],
    )
  ).rows[0].id;
  const locationId = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code)
       VALUES ($1, $2, 'Pune', 'MH') RETURNING id`,
      [tenantId, entityId],
    )
  ).rows[0].id;
  employeeId = (
    await owner.query(
      `INSERT INTO employees
         (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id)
       VALUES ($1, 'PI-1', 'Period Employee', '1990-01-01', 'MALE', '2020-01-01', $2)
       RETURNING id`,
      [tenantId, locationId],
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

describe('the payroll period frame is immutable', () => {
  it('reuses a stored period whose dates match, and refuses other dates in the same month', async () => {
    // September 2026 has no period yet. The first request creates it.
    const first = await call('/v1/payroll/runs', {
      method: 'POST',
      body: {
        period: { periodStart: '2026-09-01', periodEnd: '2026-09-30', financialYear: '2026-27' },
        employeeIds: [employeeId],
      },
    });
    expect(first.status, JSON.stringify(first.json)).toBe(201);

    // The period exists with those dates. A second request for the SAME month
    // asking for a different range is refused, and the stored row is intact.
    const conflict = await call('/v1/payroll/runs', {
      method: 'POST',
      body: {
        period: { periodStart: '2026-09-01', periodEnd: '2026-09-29', financialYear: '2026-27' },
        employeeIds: [employeeId],
      },
    });
    expect(conflict.status, JSON.stringify(conflict.json)).toBe(409);
    const message = String(conflict.json?.message ?? conflict.json?.error ?? '');
    expect(message).toMatch(/already exists with 2026-09-01\.\.2026-09-30/);
    expect(message).toMatch(/2026-09-01\.\.2026-09-29/);
    expect(message).toMatch(/second period in the same month is not supported yet/);

    const stored = await owner.query(
      `SELECT start_date, end_date FROM payroll_periods
        WHERE tenant_id = $1 AND year = 2026 AND month = 9`,
      [tenantId],
    );
    expect(stored.rows).toEqual([{ start_date: '2026-09-01', end_date: '2026-09-30' }]);
  });

  it('reuses a period that was written outside the API when the dates agree', async () => {
    // October 2026 is seeded directly, the way an operator migration would.
    await owner.query(
      `INSERT INTO payroll_periods (tenant_id, year, month, start_date, end_date)
       VALUES ($1, 2026, 10, '2026-10-01', '2026-10-31')`,
      [tenantId],
    );
    const created = await call('/v1/payroll/runs', {
      method: 'POST',
      body: {
        period: { periodStart: '2026-10-01', periodEnd: '2026-10-31', financialYear: '2026-27' },
        employeeIds: [employeeId],
      },
    });
    expect(created.status, JSON.stringify(created.json)).toBe(201);

    // And a differing range for October is refused.
    const conflict = await call('/v1/payroll/runs', {
      method: 'POST',
      body: {
        period: { periodStart: '2026-10-01', periodEnd: '2026-10-30', financialYear: '2026-27' },
        employeeIds: [employeeId],
      },
    });
    expect(conflict.status, JSON.stringify(conflict.json)).toBe(409);
    const stored = await owner.query(
      `SELECT start_date, end_date FROM payroll_periods
        WHERE tenant_id = $1 AND year = 2026 AND month = 10`,
      [tenantId],
    );
    expect(stored.rows).toEqual([{ start_date: '2026-10-01', end_date: '2026-10-31' }]);
  });
});
