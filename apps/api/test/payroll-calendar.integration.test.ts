/**
 * THE COMPANY'S PAYROLL CALENDAR IS APPLIED, NOT JUST RECORDED.
 *
 * `tenants.payroll_calendar` holds the cycle chosen when the company was
 * created. Before this test's code nothing read it: every company was paid on
 * a calendar month whatever the owner had chosen. Now a period that does not
 * exist yet must match the company's cycle and start date, and a stored
 * period is still the frame it was created as.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import express from 'express';
import pg from 'pg';
import { AppModule } from '../src/app.module.js';
import { expectedPeriodRange } from '../src/payroll/payroll-calendar.js';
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
  options: { method?: string; body?: unknown } = {},
): Promise<{ status: number; json: any }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers: {
      'content-type': 'application/json',
      'x-tenant-id': tenantId,
      'x-user-id': userId,
      'x-roles': 'payroll.run',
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

function run(periodStart: string, periodEnd: string): Promise<{ status: number; json: any }> {
  return call('/v1/payroll/runs', {
    method: 'POST',
    body: {
      period: { periodStart, periodEnd, financialYear: '2026-27' },
      employeeIds: [employeeId],
    },
  });
}

async function setCalendar(calendar: Record<string, unknown>): Promise<void> {
  await owner.query(`UPDATE tenants SET payroll_calendar = $2::jsonb WHERE id = $1`, [
    tenantId,
    JSON.stringify(calendar),
  ]);
}

beforeAll(async () => {
  await owner.connect();
  tenantId = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_calendar_${Date.now()}`])).rows[0].id;
  userId = testUserId(tenantId, 1);
  const entityId = (
    await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'Calendar Ltd') RETURNING id`, [tenantId])
  ).rows[0].id;
  const locationId = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1, $2, 'Pune', 'MH') RETURNING id`,
      [tenantId, entityId],
    )
  ).rows[0].id;
  employeeId = (
    await owner.query(
      `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id)
       VALUES ($1, 'CAL-1', 'Calendar Employee', '1990-01-01', 'MALE', '2020-01-01', $2) RETURNING id`,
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

describe("the company's payroll cycle", () => {
  it('accepts a calendar month when no cycle was configured', async () => {
    const res = await run('2026-06-01', '2026-06-30');
    expect(res.status, JSON.stringify(res.json)).toBe(201);
  });

  it('refuses a period that does not match an ANCHOR_DAY cycle, and names the one it expects', async () => {
    await setCalendar({
      cycle: { kind: 'ANCHOR_DAY', anchorDay: 26, payDay: 1, attendanceCutoffDay: 25 },
      payrollStartDate: '2026-12-01',
    });

    const wrong = await run('2027-01-01', '2027-01-31');
    expect(wrong.status, JSON.stringify(wrong.json)).toBe(400);
    const message = String(wrong.json?.message ?? '');
    expect(message).toMatch(/ANCHOR_DAY 26/);
    expect(message).toMatch(/2027-01-26\.\.2027-02-25/);
    expect(message).toMatch(/2027-01-01\.\.2027-01-31/);

    const right = await run('2027-01-26', '2027-02-25');
    expect(right.status, JSON.stringify(right.json)).toBe(201);
  });

  it('starts a first period no earlier than the payroll start date', async () => {
    // The start date is a FLOOR: the cycle's frame stays the frame, and the
    // first period begins on the start date only when the start date falls
    // INSIDE it (anchor 20, payroll starting on the 25th).
    await setCalendar({
      cycle: { kind: 'ANCHOR_DAY', anchorDay: 20 },
      payrollStartDate: '2026-12-25',
    });
    expect(
      expectedPeriodRange(
        { cycle: { kind: 'ANCHOR_DAY', anchorDay: 20 }, payrollStartDate: '2026-12-25' },
        '2026-12-01',
      ),
    ).toEqual({ periodStart: '2026-12-25', periodEnd: '2027-01-19' });

    const res = await run('2026-12-25', '2027-01-19');
    expect(res.status, JSON.stringify(res.json)).toBe(201);

    // A period that would begin before the start date is refused, even when
    // it ends after it.
    const early = await run('2027-03-01', '2027-03-19');
    expect(early.status, JSON.stringify(early.json)).toBe(400);
  });

  it('accepts a floor-shifted first window whose payrollStartDate falls in the next calendar month (no payroll_cycles rows)', async () => {
    // Own tenant + user keep this test independent of the per-tenant+user
    // payroll_run rate-limit bucket (10/min) shared by other cases in this file.
    const savedTenant = tenantId;
    const savedUser = userId;
    const savedEmployee = employeeId;
    const extraTenant = (
      await owner.query(`SELECT provision_tenant($1) AS id`, [`it_calendar_floor_${Date.now()}`])
    ).rows[0].id;
    try {
      tenantId = extraTenant;
      userId = testUserId(extraTenant, 1);
      const entityId = (
        await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'Floor Ltd') RETURNING id`, [tenantId])
      ).rows[0].id;
      const locationId = (
        await owner.query(
          `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1, $2, 'Pune', 'MH') RETURNING id`,
          [tenantId, entityId],
        )
      ).rows[0].id;
      employeeId = (
        await owner.query(
          `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id)
           VALUES ($1, 'FLR-1', 'Floor Employee', '1990-01-01', 'MALE', '2020-01-01', $2) RETURNING id`,
          [tenantId, locationId],
        )
      ).rows[0].id;

      // Natural Nov anchor-20 frame is 2026-11-20..2026-12-19; floor 2026-12-05
      // shortens it to 2026-12-05..2026-12-19 (periodStart in Dec, frame month Nov).
      // provision_tenant creates no payroll_cycles rows -> periodFromCycles is null.
      await setCalendar({
        cycle: { kind: 'ANCHOR_DAY', anchorDay: 20 },
        payrollStartDate: '2026-12-05',
      });
      const range = expectedPeriodRange(
        { cycle: { kind: 'ANCHOR_DAY', anchorDay: 20 }, payrollStartDate: '2026-12-05' },
        '2026-11-01',
      );
      expect(range).toEqual({ periodStart: '2026-12-05', periodEnd: '2026-12-19' });
      const res = await run(range.periodStart, range.periodEnd);
      expect(res.status, JSON.stringify(res.json)).toBe(201);

      // Wrong start inside that same frame must still be refused with 400.
      const wrong = await run('2026-12-06', '2026-12-19');
      expect(wrong.status, JSON.stringify(wrong.json)).toBe(400);
    } finally {
      tenantId = savedTenant;
      userId = savedUser;
      employeeId = savedEmployee;
      await owner.query(`SELECT purge_tenant($1)`, [extraTenant]);
    }
  });

  it('refuses a period that ends before the payroll start date', async () => {
    await setCalendar({
      cycle: { kind: 'CALENDAR_MONTH' },
      payrollStartDate: '2027-01-01',
    });
    const res = await run('2026-11-01', '2026-11-30');
    expect(res.status, JSON.stringify(res.json)).toBe(400);
    expect(String(res.json?.message ?? '')).toMatch(/payroll start date 2027-01-01/);
  });

  it('clamps an anchor day to a shorter month', async () => {
    // Anchor 31 in February: the period starts on the last day of February
    // and ends on the 30th of March.
    expect(expectedPeriodRange({ cycle: { kind: 'ANCHOR_DAY', anchorDay: 31 } }, '2027-02-01')).toEqual({
      periodStart: '2027-02-28',
      periodEnd: '2027-03-30',
    });
    expect(expectedPeriodRange({ cycle: { kind: 'ANCHOR_DAY', anchorDay: 31 } }, '2026-04-01')).toEqual({
      periodStart: '2026-04-30',
      periodEnd: '2026-05-30',
    });
    // Anchor 1 is a calendar month, in both kinds.
    expect(expectedPeriodRange({ cycle: { kind: 'ANCHOR_DAY', anchorDay: 1 } }, '2026-02-01')).toEqual({
      periodStart: '2026-02-01',
      periodEnd: '2026-02-28',
    });
  });

  it('never re-judges a stored period by a calendar set later', async () => {
    // August was created on a calendar month before the company chose an
    // anchor. It stays the frame it was (looked up by period_key before the
    // calendar check); a second window starting in the same month stores under
    // its own period_key after 0091 and never rewrites the August 1 row.
    await setCalendar({ cycle: { kind: 'CALENDAR_MONTH' } });
    const created = await run('2026-08-01', '2026-08-31');
    expect(created.status, JSON.stringify(created.json)).toBe(201);

    await setCalendar({
      cycle: { kind: 'ANCHOR_DAY', anchorDay: 26 },
      payrollStartDate: '2026-01-01',
    });
    const again = await run('2026-08-01', '2026-08-31');
    expect(again.status, JSON.stringify(again.json)).toBe(201);
    const other = await run('2026-08-26', '2026-09-25');
    expect(other.status, JSON.stringify(other.json)).toBe(201);

    const rows = await owner.query(
      `SELECT period_key, start_date::text AS start_date, end_date::text AS end_date
         FROM payroll_periods WHERE tenant_id = $1 AND year = 2026 AND month = 8
        ORDER BY period_key`,
      [tenantId],
    );
    expect(rows.rows).toEqual([
      { period_key: '2026-08-01/2026-08-31', start_date: '2026-08-01', end_date: '2026-08-31' },
      { period_key: '2026-08-26/2026-09-25', start_date: '2026-08-26', end_date: '2026-09-25' },
    ]);
  });
});
