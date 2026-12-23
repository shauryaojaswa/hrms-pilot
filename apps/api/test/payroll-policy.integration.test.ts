/**
 * THE COMPANY'S PAYROLL POLICY, PERSISTED AND HONOURED.
 *
 * Proves over HTTP and Postgres that:
 *   1. PUT /v1/payroll/policy stores an effective-dated row (a second write
 *      closes the first, never edits history), and refuses unknown keys;
 *   2. preview computes with the stored policy, and an explicit request
 *      policy overrides it for that request only;
 *   3. an async run carries the RESOLVED policy in its job payload - the
 *      exact object the worker receives (defect 6.2);
 *   4. another tenant's policy is its own, and roles are checked.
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
  return { status: response.status, json: text ? JSON.parse(text) : null };
}

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_policy_a_${Date.now()}`])).rows[0].id;
  tenantB = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_policy_b_${Date.now()}`])).rows[0].id;
  userA = testUserId(tenantA, 1);
  userB = testUserId(tenantB, 1);
  const entity = (
    await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'Policy Ltd') RETURNING id`, [tenantA])
  ).rows[0].id;
  const location = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1, $2, 'Pune', 'MH') RETURNING id`,
      [tenantA, entity],
    )
  ).rows[0].id;
  employeeA = (
    await owner.query(
      `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags)
       VALUES ($1, 'POL-1', 'Policy Person', '1990-01-01', 'FEMALE', '2020-01-01', $2,
               '{"pf": false, "esi": true, "ptExempt": true}'::jsonb) RETURNING id`,
      [tenantA, location],
    )
  ).rows[0].id;
  const structure = (
    await owner.query(`INSERT INTO salary_structures (tenant_id, name, status) VALUES ($1, 'Std', 'PUBLISHED') RETURNING id`, [tenantA])
  ).rows[0].id;
  await owner.query(
    `INSERT INTO employee_salary_versions (tenant_id, employee_id, structure_id, ctc_paisa, components, valid_from)
     VALUES ($1, $2, $3, 2400000, $4::jsonb, '2020-01-01')`,
    [
      tenantA,
      employeeA,
      structure,
      JSON.stringify({
        components: [
          { code: 'BASIC', name: 'Basic', kind: 'EARNING', source: 'FIXED', rounding: 'PAISE_HALF_UP', prorate: true, balancing: false, character: 'BASIC', exemptUnder: 'NONE' },
          { code: 'HRA', name: 'HRA', kind: 'EARNING', source: 'FIXED', rounding: 'PAISE_HALF_UP', prorate: true, balancing: false, character: 'HOUSE_ACCOMMODATION', exemptUnder: 'HRA' },
        ],
        monthly: { BASIC: '1000000', HRA: '500000' },
      }),
    ],
  );
  for (let day = 1; day <= 30; day++) {
    const date = `2026-11-${String(day).padStart(2, '0')}`;
    await owner.query(
      `INSERT INTO attendance_days (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version)
       VALUES ($1, $2, $3, 'PRESENT', 480, 0, 'test')`,
      [tenantA, employeeA, date],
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

describe('the persisted company payroll policy', () => {
  it('refuses unknown keys and non-positive divisors', async () => {
    const badKey = await call('/v1/payroll/policy', {
      method: 'PUT',
      body: { policy: { lopDivsor: 26 } },
    });
    expect(badKey.status).toBe(400);
    const badDivisor = await call('/v1/payroll/policy', {
      method: 'PUT',
      body: { policy: { lopDivisor: 0 } },
    });
    expect(badDivisor.status).toBe(400);
  });

  it('stores policy effective-dated and closes the prior open row on update', async () => {
    const first = await call('/v1/payroll/policy', {
      method: 'PUT',
      body: {
        validFrom: '2026-01-01',
        policy: { esiWageComponents: ['BASIC', 'HRA'], lopDivisor: 26 },
      },
    });
    expect(first.status, JSON.stringify(first.json)).toBe(200);

    const second = await call('/v1/payroll/policy', {
      method: 'PUT',
      body: {
        validFrom: '2026-06-01',
        policy: { esiWageComponents: ['BASIC'], roundingReconciliation: 'COMPONENT_SUM' },
      },
    });
    expect(second.status, JSON.stringify(second.json)).toBe(200);

    const rows = await owner.query(
      `SELECT value, recorded_until FROM tenant_settings WHERE tenant_id = $1 AND key = 'payroll_policy' ORDER BY valid_from`,
      [tenantA],
    );
    expect(rows.rows).toHaveLength(2);
    expect(rows.rows[0].recorded_until).not.toBeNull();
    expect(rows.rows[1].recorded_until).toBeNull();

    const asOfMarch = await call('/v1/payroll/policy?onDate=2026-03-01');
    expect(asOfMarch.json.policy.esiWageComponents).toEqual(['BASIC', 'HRA']);
    const asOfJuly = await call('/v1/payroll/policy?onDate=2026-07-01');
    expect(asOfJuly.json.policy.esiWageComponents).toEqual(['BASIC']);
    expect(asOfJuly.json.policy.roundingReconciliation).toBe('COMPONENT_SUM');
    // For November 2026 the June policy is in force.
  });

  it('preview uses the stored policy, and a request override wins for that request only', async () => {
    const preview = await call('/v1/payroll/preview', {
      method: 'POST',
      body: { period: { periodStart: '2026-11-01', periodEnd: '2026-11-30', financialYear: '2026-27' }, employeeIds: [employeeA] },
    });
    expect(preview.status, JSON.stringify(preview.json)).toBe(201);
    const esiTrace = preview.json.results[0].lines.find((l: any) => l.code === 'ESI_EMPLOYEE').trace;
    expect(esiTrace.inputs.baseMode).toBe('COMPONENTS');
    expect(esiTrace.inputs.componentCodes).toBe('BASIC');

    const overridden = await call('/v1/payroll/preview', {
      method: 'POST',
      body: {
        period: { periodStart: '2026-11-01', periodEnd: '2026-11-30', financialYear: '2026-27' },
        employeeIds: [employeeA],
        policy: { esiWageComponents: ['BASIC', 'HRA'] },
      },
    });
    expect(overridden.status).toBe(201);
    const overrideTrace = overridden.json.results[0].lines.find((l: any) => l.code === 'ESI_EMPLOYEE').trace;
    expect(overrideTrace.inputs.componentCodes).toBe('BASIC,HRA');

    // And the tenant's stored policy was NOT mutated by the override.
    const after = await call('/v1/payroll/policy?onDate=2026-11-30');
    expect(after.json.policy.esiWageComponents).toEqual(['BASIC']);
  });

  it('carries the resolved policy in the worker job payload and in the run manifest', async () => {
    const created = await call('/v1/payroll/runs', {
      method: 'POST',
      body: { period: { periodStart: '2026-11-01', periodEnd: '2026-11-30', financialYear: '2026-27' }, employeeIds: [employeeA] },
    });
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    const job = await owner.query(
      `SELECT payload FROM jobs WHERE tenant_id = $1 ORDER BY id DESC LIMIT 1`,
      [tenantA],
    );
    expect(job.rows[0].payload.policy.esiWageComponents).toEqual(['BASIC']);
    expect(job.rows[0].payload.policy.roundingReconciliation).toBe('COMPONENT_SUM');
    // A run computed synchronously also applies the stored policy: the ESI
    // line's trace says COMPONENTS on the tenant's single component.
    const syncRun = await call('/v1/payroll/runs?sync=true', {
      method: 'POST',
      body: {
        period: { periodStart: '2026-11-01', periodEnd: '2026-11-30', financialYear: '2026-27' },
        employeeIds: [employeeA],
        runKind: 'OFF_CYCLE',
      },
    });
    expect(syncRun.status, JSON.stringify(syncRun.json)).toBe(201);
    const esiLine = await owner.query(
      `SELECT trace FROM payroll_lines WHERE tenant_id = $1 AND run_id = $2 AND component_code = 'ESI_EMPLOYEE'`,
      [tenantA, syncRun.json.runId],
    );
    expect(esiLine.rows[0].trace.inputs.baseMode).toBe('COMPONENTS');
    expect(esiLine.rows[0].trace.inputs.componentCodes).toBe('BASIC');
  });

  it("is the tenant's own policy, and needs payroll.run to write", async () => {
    const other = await call('/v1/payroll/policy?onDate=2026-11-30', {
      tenantId: tenantB,
      userId: userB,
      roles: ['payroll.view'],
    });
    expect(other.status).toBe(200);
    expect(other.json.stored).toEqual({});

    const forbidden = await call('/v1/payroll/policy', {
      method: 'PUT',
      roles: ['hr.view'],
      body: { policy: { lopDivisor: 26 } },
    });
    expect(forbidden.status).toBe(403);
  });
});
