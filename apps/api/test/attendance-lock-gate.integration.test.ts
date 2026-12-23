/**
 * THE ATTENDANCE-LOCK APPROVAL GATE, OPT-IN PER COMPANY (O8).
 *
 * Default (flag off): approval succeeds on an unlocked sheet, exactly as before.
 * With `requireLockedAttendance: true` in the company's payroll policy:
 * approval is refused (400) naming the lock and leaving the run COMPUTED, and
 * once attendance is locked the same run approves cleanly.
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
let creator: string;
let approver: string;
let employeeId: string;

async function call(path: string, opts: { method?: string; body?: unknown; userId?: string; roles?: string[] } = {}): Promise<{ status: number; json: any }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method: opts.method ?? 'GET',
    headers: {
      'content-type': 'application/json',
      'x-tenant-id': tenantId,
      'x-user-id': opts.userId ?? creator,
      'x-roles': (opts.roles ?? ['payroll.run', 'payroll.view', 'payroll.approve']).join(','),
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) : null };
}

beforeAll(async () => {
  await owner.connect();
  tenantId = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_lockgate_${Date.now()}`])).rows[0].id;
  creator = testUserId(tenantId, 1);
  approver = testUserId(tenantId, 2);
  const entity = (
    await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'Lock Gate Ltd') RETURNING id`, [tenantId])
  ).rows[0].id;
  const location = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1, $2, 'Pune', 'MH') RETURNING id`,
      [tenantId, entity],
    )
  ).rows[0].id;
  employeeId = (
    await owner.query(
      `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags)
       VALUES ($1, 'LG-1', 'Lock Gate Person', '1990-01-01', 'FEMALE', '2020-01-01', $2, '{"pf": false, "esi": false, "ptExempt": true}'::jsonb) RETURNING id`,
      [tenantId, location],
    )
  ).rows[0].id;
  const structure = (
    await owner.query(`INSERT INTO salary_structures (tenant_id, name, status) VALUES ($1, 'S', 'PUBLISHED') RETURNING id`, [tenantId])
  ).rows[0].id;
  await owner.query(
    `INSERT INTO employee_salary_versions (tenant_id, employee_id, structure_id, ctc_paisa, components, valid_from)
     VALUES ($1, $2, $3, 2400000, $4::jsonb, '2020-01-01')`,
    [
      tenantId,
      employeeId,
      structure,
      JSON.stringify({
        components: [
          { code: 'BASIC', name: 'Basic', kind: 'EARNING', source: 'FIXED', rounding: 'PAISE_HALF_UP', prorate: true, balancing: false, character: 'BASIC', exemptUnder: 'NONE' },
        ],
        monthly: { BASIC: '2000000' },
      }),
    ],
  );
  // December 2026 (31 days) all PRESENT and UNLOCKED.
  for (let day = 1; day <= 31; day++) {
    await owner.query(
      `INSERT INTO attendance_days (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version)
       VALUES ($1, $2, $3, 'PRESENT', 480, 0, 'test')`,
      [tenantId, employeeId, `2026-12-${String(day).padStart(2, '0')}`],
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
  await owner.query('SELECT purge_tenant($1)', [tenantId]).catch(() => undefined);
  await owner.end();
}, 60_000);

describe('the attendance-lock approval gate', () => {
  let regularRun: string;
  let offCycleRun: string;

  const warningCodes = async (id: string) => {
    const detail = await call(`/v1/payroll/runs/${id}`, { roles: ['payroll.view'] });
    const w = detail.json?.run?.warnings ?? detail.json?.warnings ?? [];
    return [...new Set(w.map((x: any) => String(x.code)))];
  };

  it('approves an unlocked run when the flag is off (default)', async () => {
    const created = await call('/v1/payroll/runs?sync=true', {
      method: 'POST',
      body: {
        period: { periodStart: '2026-12-01', periodEnd: '2026-12-31', financialYear: '2026-27' },
        employeeIds: [employeeId],
      },
    });
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    regularRun = created.json.runId;
    const approve = await call(`/v1/payroll/runs/${regularRun}/approve`, {
      method: 'POST',
      userId: approver,
      body: { acknowledgedWarnings: await warningCodes(regularRun) },
    });
    expect(approve.status, JSON.stringify(approve.json)).toBe(201);
  });

  it('refuses approval with the flag on until attendance is locked, then allows it', async () => {
    const setPolicy = await call('/v1/payroll/policy', {
      method: 'PUT',
      body: {
        validFrom: '2026-12-01',
        policy: { requireLockedAttendance: true },
      },
    });
    expect(setPolicy.status, JSON.stringify(setPolicy.json)).toBe(200);

    const created = await call('/v1/payroll/runs?sync=true', {
      method: 'POST',
      body: {
        period: { periodStart: '2026-12-01', periodEnd: '2026-12-31', financialYear: '2026-27' },
        employeeIds: [employeeId],
        runKind: 'OFF_CYCLE',
      },
    });
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    offCycleRun = created.json.runId;
    const codes = await warningCodes(offCycleRun);

    const refused = await call(`/v1/payroll/runs/${offCycleRun}/approve`, {
      method: 'POST',
      userId: approver,
      body: { acknowledgedWarnings: codes },
    });
    expect(refused.status, JSON.stringify(refused.json)).toBe(400);
    const message = String(refused.json?.message ?? '');
    expect(message).toMatch(/attendance is not locked/);
    expect(message).toMatch(/\/v1\/attendance\/lock/);
    expect(message).toContain('31');

    const state = await owner.query(`SELECT status FROM payroll_runs WHERE tenant_id = $1 AND id = $2`, [
      tenantId,
      offCycleRun,
    ]);
    expect(state.rows[0].status).toBe('COMPUTED');

    // Lock every attendance day of December and approve again.
    await owner.query(
      `UPDATE attendance_days SET locked_at = now() WHERE tenant_id = $1 AND employee_id = $2`,
      [tenantId, employeeId],
    );
    const allowed = await call(`/v1/payroll/runs/${offCycleRun}/approve`, {
      method: 'POST',
      userId: approver,
      body: { acknowledgedWarnings: codes },
    });
    expect(allowed.status, JSON.stringify(allowed.json)).toBe(201);
  });
});
