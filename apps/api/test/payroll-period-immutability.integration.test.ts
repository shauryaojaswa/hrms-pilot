/**
 * THE PAYROLL PERIOD IS A FRAME, NOT A DRAFT.
 *
 * A run is computed against the stored range of its period. The old upsert
 * (`ON CONFLICT ... DO UPDATE SET start_date = ..., end_date = ...`) rewrote
 * the stored dates under whatever run already existed, so the money of a
 * locked run and the frame it was computed on could disagree. Period identity
 * is `period_key` (0091 CONTRACT, ADR-022): reusing a period_key never rewrites
 * its dates, and two distinct windows starting in the same calendar month
 * coexist as separate rows.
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
  it('reuses a stored period for the same period_key without rewriting its dates', async () => {
    // September 2026 has no period yet. The first request creates it.
    const first = await call('/v1/payroll/runs', {
      method: 'POST',
      body: {
        period: { periodStart: '2026-09-01', periodEnd: '2026-09-30', financialYear: '2026-27' },
        employeeIds: [employeeId],
      },
    });
    expect(first.status, JSON.stringify(first.json)).toBe(201);

    const second = await call('/v1/payroll/runs', {
      method: 'POST',
      body: {
        period: { periodStart: '2026-09-01', periodEnd: '2026-09-30', financialYear: '2026-27' },
        employeeIds: [employeeId],
      },
    });
    expect(second.status, JSON.stringify(second.json)).toBe(201);

    const stored = await owner.query(
      `SELECT start_date, end_date, period_key FROM payroll_periods
        WHERE tenant_id = $1 AND period_key = '2026-09-01/2026-09-30'`,
      [tenantId],
    );
    expect(stored.rows).toEqual([
      { start_date: '2026-09-01', end_date: '2026-09-30', period_key: '2026-09-01/2026-09-30' },
    ]);
  });

  it('0091 dropped month uniqueness and validated cycle FK, so two windows starting in one month both store', async () => {
    const dropped = await owner.query(
      `SELECT count(*)::int AS n FROM pg_constraint WHERE conname = 'payroll_periods_tenant_id_year_month_key'`,
    );
    expect(dropped.rows[0].n).toBe(0);
    const validated = await owner.query(
      `SELECT convalidated FROM pg_constraint WHERE conname = 'payroll_periods_cycle_fk'`,
    );
    expect(validated.rows[0].convalidated).toBe(true);

    const baseCycle = await call('/v1/payroll/cycles', {
      method: 'POST',
      body: { cycleKind: 'CALENDAR_MONTH', effectiveFrom: '2027-01-01' },
    });
    expect(baseCycle.status, JSON.stringify(baseCycle.json)).toBe(201);

    const cycle = await call('/v1/payroll/cycles', {
      method: 'POST',
      body: {
        cycleKind: 'ANCHOR_DAY',
        anchorDay: 21,
        payDay: 25,
        attendanceCutoffDay: 20,
        effectiveFrom: '2027-01-21',
      },
    });
    expect(cycle.status, JSON.stringify(cycle.json)).toBe(201);

    const gen = await call('/v1/payroll/cycles/periods/generate', {
      method: 'POST',
      body: { from: '2027-01-01', to: '2027-02-28' },
    });
    expect(gen.status, JSON.stringify(gen.json)).toBe(201);
    const janWindows = (gen.json.periods as any[]).filter(
      (p) => p.year === 2027 && p.month === 1 && p.stored === true,
    );
    expect(janWindows.length, JSON.stringify(gen.json.periods)).toBe(2);

    const periodIds: string[] = [];
    for (const w of janWindows) {
      const run = await call('/v1/payroll/runs', {
        method: 'POST',
        body: {
          period: { periodStart: w.periodStart, periodEnd: w.periodEnd, financialYear: '2026-27' },
          employeeIds: [employeeId],
        },
      });
      expect(run.status, JSON.stringify(run.json)).toBe(201);
      const r = await owner.query(`SELECT period_id FROM payroll_runs WHERE tenant_id = $1 AND id = $2`, [
        tenantId,
        run.json.runId,
      ]);
      periodIds.push(r.rows[0].period_id);
    }
    expect(periodIds[0]).not.toBe(periodIds[1]);

    const janRows = await owner.query(
      `SELECT period_key FROM payroll_periods
        WHERE tenant_id = $1 AND year = 2027 AND month = 1 ORDER BY period_key`,
      [tenantId],
    );
    expect(janRows.rows).toEqual([
      { period_key: '2027-01-01/2027-01-20' },
      { period_key: '2027-01-21/2027-02-20' },
    ]);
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
    // The legacy row got its period_key backfilled from its exact dates.
    const backfilled = await owner.query(
      `SELECT period_key FROM payroll_periods WHERE tenant_id = $1 AND year = 2026 AND month = 10`,
      [tenantId],
    );
    expect(backfilled.rows).toEqual([{ period_key: '2026-10-01/2026-10-31' }]);

    const again = await call('/v1/payroll/runs', {
      method: 'POST',
      body: {
        period: { periodStart: '2026-10-01', periodEnd: '2026-10-31', financialYear: '2026-27' },
        employeeIds: [employeeId],
      },
    });
    expect(again.status, JSON.stringify(again.json)).toBe(201);
    const stored = await owner.query(
      `SELECT start_date, end_date FROM payroll_periods
        WHERE tenant_id = $1 AND year = 2026 AND month = 10`,
      [tenantId],
    );
    expect(stored.rows).toEqual([{ start_date: '2026-10-01', end_date: '2026-10-31' }]);
  });
});
