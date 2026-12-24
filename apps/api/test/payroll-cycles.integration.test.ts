/**
 * THE COMPANY'S PAYROLL CYCLE, EFFECTIVE-DATED - AND THE PERIODS IT GENERATES.
 *
 * Proves over HTTP and Postgres that:
 *   1. `payroll_cycles` is tenant-isolated (two tenants; and zero rows without
 *      a tenant context, proved as the app role);
 *   2. a cycle change is a NEW row that closes the previous one, and a
 *      backdated/overlapping version is refused;
 *   3. a mid-period cycle change generates a TRANSITION window and the next
 *      anchor window with distinct period_keys, labels and cycle ids - and no
 *      window starts before `payroll_start_date`;
 *   4. re-generating is idempotent (no duplicate period_key);
 *   5. `resolvePeriod` keys on period_key: the same range twice returns the
 *      same period id and never rewrites its dates; after 0091 two windows
 *      starting in the same calendar month both store under their own keys.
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
let tenantA: string;
let tenantB: string;
let userA: string;
let userB: string;
let employeeA: string;

async function call(
  path: string,
  opts: { method?: string; body?: unknown; tenantId?: string; userId?: string; roles?: string[] } = {},
): Promise<{ status: number; json: any }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method: opts.method ?? 'GET',
    headers: {
      'content-type': 'application/json',
      'x-tenant-id': opts.tenantId ?? tenantA,
      'x-user-id': opts.userId ?? userA,
      'x-roles': (opts.roles ?? ['payroll.run', 'payroll.view']).join(','),
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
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
  tenantA = (
    await owner.query(`SELECT provision_tenant($1) AS id`, [`it_pcyc_a_${Date.now()}`])
  ).rows[0].id;
  tenantB = (
    await owner.query(`SELECT provision_tenant($1) AS id`, [`it_pcyc_b_${Date.now()}`])
  ).rows[0].id;
  userA = testUserId(tenantA, 1);
  userB = testUserId(tenantB, 1);

  const entityA = (
    await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'Cycle Ltd') RETURNING id`, [tenantA])
  ).rows[0].id;
  const locationA = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1, $2, 'Pune', 'MH') RETURNING id`,
      [tenantA, entityA],
    )
  ).rows[0].id;
  employeeA = (
    await owner.query(
      `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id)
       VALUES ($1, 'CYC-1', 'Cycle Employee', '1990-01-01', 'MALE', '2020-01-01', $2) RETURNING id`,
      [tenantA, locationA],
    )
  ).rows[0].id;
  const structureA = (
    await owner.query(
      `INSERT INTO salary_structures (tenant_id, name, status) VALUES ($1, 'Std', 'PUBLISHED') RETURNING id`,
      [tenantA],
    )
  ).rows[0].id;
  await owner.query(
    `INSERT INTO employee_salary_versions (tenant_id, employee_id, structure_id, ctc_paisa, components, valid_from)
     VALUES ($1, $2, $3, 2400000, $4::jsonb, '2020-01-01')`,
    [
      tenantA,
      employeeA,
      structureA,
      JSON.stringify({
        components: [
          {
            code: 'BASIC',
            name: 'Basic',
            kind: 'EARNING',
            source: 'FIXED',
            rounding: 'PAISE_HALF_UP',
            prorate: true,
            balancing: false,
            character: 'BASIC',
            exemptUnder: 'NONE',
          },
        ],
        monthly: { BASIC: '1000000' },
      }),
    ],
  );
  // Attendance for the June 2026 range the resolvePeriod tests use: the run
  // path refuses a period with no attendance rows.
  for (let day = 1; day <= 30; day++) {
    await owner.query(
      `INSERT INTO attendance_days (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version)
       VALUES ($1, $2, $3, 'PRESENT', 480, 0, 'test')`,
      [tenantA, employeeA, `2026-06-${String(day).padStart(2, '0')}`],
    );
  }

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  app.use(express.json({ limit: '1mb' }));
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 60_000);

afterAll(async () => {
  await app?.close();
  await owner.query('SELECT purge_tenant($1)', [tenantA]).catch(() => undefined);
  await owner.query('SELECT purge_tenant($1)', [tenantB]).catch(() => undefined);
  await owner.end();
}, 60_000);

describe('payroll_cycles', () => {
  let calendarCycleId: string;
  let anchorCycleId: string;

  it('is tenant-isolated: no context sees nothing, tenant B cannot read or write tenant A', async () => {
    const created = await call('/v1/payroll/cycles', {
      method: 'POST',
      body: { cycleKind: 'CALENDAR_MONTH', effectiveFrom: '2020-01-01' },
    });
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    calendarCycleId = created.json.id;

    // The app role, no tenant context: zero rows (the same proof db:verify makes).
    await owner.query('BEGIN');
    await owner.query('SET LOCAL ROLE hrms_app');
    const noContext = await owner.query(`SELECT count(*)::int AS n FROM payroll_cycles`);
    await owner.query('ROLLBACK');
    expect(noContext.rows[0].n).toBe(0);

    // Tenant B's API never sees tenant A's cycle - and with no cycle of its
    // own it answers from the tenant calendar fallback.
    const listB = await call('/v1/payroll/cycles', { tenantId: tenantB, userId: userB });
    expect(listB.status).toBe(200);
    expect(listB.json.source).toBe('TENANT_CALENDAR_FALLBACK');
    expect(JSON.stringify(listB.json)).not.toContain(calendarCycleId);

    // Tenant B cannot read tenant A's rows, nor stamp a row as tenant A.
    await owner.query('BEGIN');
    await owner.query('SET LOCAL ROLE hrms_app');
    await owner.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantB]);
    const readA = await owner.query(`SELECT count(*)::int AS n FROM payroll_cycles WHERE tenant_id = $1`, [tenantA]);
    expect(readA.rows[0].n).toBe(0);
    let writeError: unknown = null;
    try {
      await owner.query(
        `INSERT INTO payroll_cycles (tenant_id, cycle_kind, effective_from)
         VALUES ($1, 'CALENDAR_MONTH', '2020-01-01')`,
        [tenantA],
      );
    } catch (error) {
      writeError = error;
    }
    await owner.query('ROLLBACK');
    expect(String((writeError as Error)?.message ?? '')).toMatch(/row-level security/i);
  });

  it('closes the previous version on a cycle change and refuses a backdated one', async () => {
    const anchor = await call('/v1/payroll/cycles', {
      method: 'POST',
      body: { cycleKind: 'ANCHOR_DAY', anchorDay: 21, payDay: 25, attendanceCutoffDay: 20, effectiveFrom: '2026-11-21' },
    });
    expect(anchor.status, JSON.stringify(anchor.json)).toBe(201);
    anchorCycleId = anchor.json.id;

    const listed = await call('/v1/payroll/cycles');
    expect(listed.status).toBe(200);
    expect(listed.json.source).toBe('PAYROLL_CYCLES');
    const byId = new Map<string, any>(
      listed.json.items.map((item: any) => [item.id, item] as [string, any]),
    );
    expect(byId.get(calendarCycleId).effectiveTo).toBe('2026-11-20');
    expect(byId.get(anchorCycleId).effectiveTo).toBeNull();

    const backdated = await call('/v1/payroll/cycles', {
      method: 'POST',
      body: { cycleKind: 'CALENDAR_MONTH', effectiveFrom: '2026-11-01' },
    });
    expect(backdated.status, JSON.stringify(backdated.json)).toBe(409);

    const overlapping = await call('/v1/payroll/cycles', {
      method: 'POST',
      body: { cycleKind: 'ANCHOR_DAY', anchorDay: 16, effectiveFrom: '2026-11-21' },
    });
    expect(overlapping.status, JSON.stringify(overlapping.json)).toBe(409);
  });

  it('generates a transition window and the next anchor window with distinct keys, labels and cycle ids', async () => {
    const generated = await call('/v1/payroll/cycles/periods/generate', {
      method: 'POST',
      body: { from: '2026-11-01', to: '2026-12-31' },
    });
    expect(generated.status, JSON.stringify(generated.json)).toBe(201);

    const periods: any[] = generated.json.periods;
    const transition = periods.find((p) => p.periodKey === '2026-11-01/2026-11-20');
    const anchor = periods.find((p) => p.periodKey === '2026-11-21/2026-12-20');
    expect(transition, JSON.stringify(periods)).toBeTruthy();
    expect(anchor, JSON.stringify(periods)).toBeTruthy();
    // Both start in November 2026, and they are still two different periods.
    expect(transition.year).toBe(2026);
    expect(transition.month).toBe(11);
    expect(anchor.year).toBe(2026);
    expect(anchor.month).toBe(11);
    expect(transition.label).toBe('Transition 2026-11-01 to 2026-11-20');
    expect(anchor.label).toBe('2026-11-21 to 2026-12-20');
    expect(transition.label).not.toBe(anchor.label);
    expect(transition.cycleId).toBe(calendarCycleId);
    expect(anchor.cycleId).toBe(anchorCycleId);
    expect(transition.cycleId).not.toBe(anchor.cycleId);

    // 0091 dropped the legacy (tenant_id, year, month) unique, so BOTH November
    // windows store under their own period_keys without rewriting either.
    expect(transition.stored).toBe(true);
    expect(anchor.stored).toBe(true);

    const stored = await owner.query(
      `SELECT period_key, start_date::text AS start_date, end_date::text AS end_date
         FROM payroll_periods WHERE tenant_id = $1 AND start_date >= '2026-11-01' ORDER BY start_date`,
      [tenantA],
    );
    const keys = stored.rows.map((row) => row.period_key);
    expect(keys).toContain('2026-11-01/2026-11-20');
    expect(keys).toContain('2026-11-21/2026-12-20');
    expect(transition.id).not.toBe(anchor.id);
  });

  it('re-generating is idempotent: same windows, no duplicate period_key', async () => {
    const first = await call('/v1/payroll/cycles/periods/generate', {
      method: 'POST',
      body: { from: '2026-11-01', to: '2026-12-31' },
    });
    const second = await call('/v1/payroll/cycles/periods/generate', {
      method: 'POST',
      body: { from: '2026-11-01', to: '2026-12-31' },
    });
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    const keys = (json: any) => json.periods.map((p: any) => p.periodKey);
    expect(keys(second.json)).toEqual(keys(first.json));
    expect(second.json.storedCount).toBe(first.json.storedCount);
    expect(second.json.skippedCount).toBe(first.json.skippedCount);

    const counts = await owner.query(
      `SELECT count(*)::int AS rows, count(DISTINCT period_key)::int AS distinct_keys
         FROM payroll_periods WHERE tenant_id = $1 AND start_date >= '2026-11-01'`,
      [tenantA],
    );
    expect(counts.rows[0].rows).toBe(counts.rows[0].distinct_keys);
  });

  it('never generates a period before the company payroll start date', async () => {
    const created = await call('/v1/payroll/cycles', {
      method: 'POST',
      tenantId: tenantB,
      userId: userB,
      body: {
        cycleKind: 'CALENDAR_MONTH',
        payrollStartDate: '2026-11-15',
        effectiveFrom: '2020-01-01',
      },
    });
    expect(created.status, JSON.stringify(created.json)).toBe(201);

    const generated = await call('/v1/payroll/cycles/periods/generate', {
      method: 'POST',
      tenantId: tenantB,
      userId: userB,
      body: { from: '2026-11-01', to: '2026-11-30' },
    });
    expect(generated.status, JSON.stringify(generated.json)).toBe(201);
    const periods: any[] = generated.json.periods;
    expect(periods.length).toBeGreaterThan(0);
    for (const period of periods) expect(period.periodStart >= '2026-11-15').toBe(true);
    // The first period is short: it starts on the payroll start date, not on
    // the 1st.
    expect(periods[0].periodStart).toBe('2026-11-15');
    expect(periods[0].periodEnd).toBe('2026-11-30');
  });
});

describe('resolvePeriod keys on period_key', () => {
  async function runSync(periodStart: string, periodEnd: string) {
    return call('/v1/payroll/runs?sync=true', {
      method: 'POST',
      body: {
        period: { periodStart, periodEnd, financialYear: '2026-27' },
        employeeIds: [employeeA],
        runKind: 'OFF_CYCLE',
      },
    });
  }

  async function periodOf(runId: string) {
    const { rows } = await owner.query(
      `SELECT p.id, p.start_date::text AS start_date, p.end_date::text AS end_date, p.period_key
         FROM payroll_runs r
         JOIN payroll_periods p ON p.tenant_id = r.tenant_id AND p.id = r.period_id
        WHERE r.tenant_id = $1 AND r.id = $2`,
      [tenantA, runId],
    );
    return rows[0];
  }

  it('returns the SAME period id for the same range twice, and never rewrites its dates', async () => {
    const first = await runSync('2026-06-01', '2026-06-30');
    expect(first.status, JSON.stringify(first.json)).toBe(201);
    const firstPeriod = await periodOf(first.json.runId);
    expect(firstPeriod.period_key).toBe('2026-06-01/2026-06-30');

    const second = await runSync('2026-06-01', '2026-06-30');
    expect(second.status, JSON.stringify(second.json)).toBe(201);
    const secondPeriod = await periodOf(second.json.runId);
    expect(secondPeriod.id).toBe(firstPeriod.id);
    expect(secondPeriod.start_date).toBe('2026-06-01');
    expect(secondPeriod.end_date).toBe('2026-06-30');
  });

  it('stores two cycle windows starting in the same calendar month and leaves the first intact', async () => {
    // The transition (2026-11-01..2026-11-20) and anchor (2026-11-21..2026-12-20)
    // windows generated above BOTH start in November 2026 and are real cycle
    // windows (periodFromCycles matches them).
    const createRun = (periodStart: string, periodEnd: string) =>
      call('/v1/payroll/runs', {
        method: 'POST',
        body: {
          period: { periodStart, periodEnd, financialYear: '2026-27' },
          employeeIds: [employeeA],
          runKind: 'OFF_CYCLE',
        },
      });
    const firstRun = await createRun('2026-11-01', '2026-11-20');
    expect(firstRun.status, JSON.stringify(firstRun.json)).toBe(201);
    const secondRun = await createRun('2026-11-21', '2026-12-20');
    expect(secondRun.status, JSON.stringify(secondRun.json)).toBe(201);

    const firstP = await periodOf(firstRun.json.runId);
    const secondP = await periodOf(secondRun.json.runId);
    expect(secondP.id).not.toBe(firstP.id);
    expect(firstP.start_date).toBe('2026-11-01');
    expect(firstP.end_date).toBe('2026-11-20');

    const stored = await owner.query(
      `SELECT period_key FROM payroll_periods
        WHERE tenant_id = $1 AND year = 2026 AND month = 11 AND period_key LIKE '2026-11-%'
        ORDER BY period_key`,
      [tenantA],
    );
    expect(stored.rows.map((r) => r.period_key)).toEqual([
      '2026-11-01/2026-11-20',
      '2026-11-21/2026-12-20',
    ]);
  });
});
