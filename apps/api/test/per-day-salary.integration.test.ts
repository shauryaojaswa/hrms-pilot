/**
 * PER-DAY SALARY, TIE-OUT TO THE PAISA.
 *
 * Proves over HTTP and Postgres that:
 *   - the rate view's earned amounts come from the run's component lines and
 *     its monthly / divisor figures are there;
 *   - the day view's rows (including each employee's ROUNDING_RESIDUAL row)
 *     sum to that employee's statement gross to the exact paisa;
 *   - XLSX downloads carry money as numbers whose column sums tie to the
 *     statement, and are audited; unlocked runs are marked DRAFT;
 *   - `payroll.export` gates downloads, and another tenant gets 404.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import express from 'express';
import pg from 'pg';
import readXlsxFile from 'read-excel-file/node';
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
const employees: string[] = [];
let runId: string;

async function call(
  path: string,
  opts: { method?: string; body?: unknown; tenantId?: string; roles?: string[] } = {},
): Promise<{ status: number; json: any; buffer: Buffer; headers: Headers }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method: opts.method ?? 'GET',
    headers: {
      'content-type': 'application/json',
      'x-tenant-id': opts.tenantId ?? tenantA,
      'x-user-id': userA,
      'x-roles': (opts.roles ?? ['payroll.run', 'payroll.view', 'payroll.export']).join(','),
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const buffer = Buffer.from(await response.arrayBuffer());
  const type = response.headers.get('content-type') ?? '';
  return {
    status: response.status,
    json: type.includes('json') && buffer.length > 0 ? JSON.parse(buffer.toString('utf8')) : null,
    buffer,
    headers: response.headers,
  };
}

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_perday_${Date.now()}`])).rows[0].id;
  tenantB = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_perday_b_${Date.now()}`])).rows[0].id;
  userA = testUserId(tenantA, 1);
  const entity = (
    await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'PerDay Ltd') RETURNING id`, [tenantA])
  ).rows[0].id;
  const location = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1, $2, 'Pune', 'MH') RETURNING id`,
      [tenantA, entity],
    )
  ).rows[0].id;

  for (const [index, code] of ['PD-1', 'PD-2'].entries()) {
    const id = (
      await owner.query(
        `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags)
         VALUES ($1, $2, $3, '1990-01-01', 'FEMALE', '2020-01-01', $4, '{"pf": false, "esi": false, "ptExempt": true}'::jsonb) RETURNING id`,
        [tenantA, code, `Per Day ${index + 1}`, location],
      )
    ).rows[0].id;
    employees.push(id);
    const structure = (
      await owner.query(`INSERT INTO salary_structures (tenant_id, name, status) VALUES ($1, $2, 'PUBLISHED') RETURNING id`, [tenantA, `S${index}`])
    ).rows[0].id;
    await owner.query(
      `INSERT INTO employee_salary_versions (tenant_id, employee_id, structure_id, ctc_paisa, components, valid_from)
       VALUES ($1, $2, $3, 2400000, $4::jsonb, '2026-01-01')`,
      [
        tenantA,
        id,
        structure,
        JSON.stringify({
          components: [
            { code: 'BASIC', name: 'Basic', kind: 'EARNING', source: 'FIXED', rounding: 'PAISE_HALF_UP', prorate: true, balancing: false, character: 'BASIC', exemptUnder: 'NONE' },
            { code: 'SPECIAL_ALLOWANCE', name: 'Special', kind: 'EARNING', source: 'FIXED', rounding: 'PAISE_HALF_UP', prorate: true, balancing: false, character: 'SPECIAL_ALLOWANCE', exemptUnder: 'NONE' },
          ],
          monthly: { BASIC: '1500001', SPECIAL_ALLOWANCE: '900001' },
        }),
      ],
    );
  }
  // Mixed attendance for October 2026 (31 days): present, weekly off,
  // holiday, paid leave, half day and LOP days - uneven enough to produce a
  // non-trivial residual.
  for (const [eIdx, employeeId] of employees.entries()) {
    for (let day = 1; day <= 31; day++) {
      let status = 'PRESENT';
      if (day % 7 === 0) status = 'WEEKLY_OFF';
      else if (day === 3 && eIdx === 0) status = 'ABSENT';
      else if (day === 4 && eIdx === 0) status = 'ABSENT';
      else if (day === 15) status = 'PAID_LEAVE';
      else if (day === 16) status = 'HALF_DAY';
      else if (day === 20 && eIdx === 1) status = 'ABSENT';
      await owner.query(
        `INSERT INTO attendance_days (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version)
         VALUES ($1, $2, $3, $4, $5, 0, 'test')`,
        [tenantA, employeeId, `2026-10-${String(day).padStart(2, '0')}`, status, status === 'PRESENT' ? 480 : status === 'HALF_DAY' ? 240 : 0],
      );
    }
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

describe('per-day salary', () => {
  it('computes a run with uneven attendance', async () => {
    const created = await call('/v1/payroll/runs?sync=true', {
      method: 'POST',
      body: {
        period: { periodStart: '2026-10-01', periodEnd: '2026-10-31', financialYear: '2026-27' },
        employeeIds: employees,
      },
    });
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    runId = created.json.runId;
  });

  it('rate view carries monthly, per-day rate, payable days and exact component earned amounts', async () => {
    const res = await call(`/v1/payroll/runs/${runId}/per-day?view=rate`);
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(typeof res.json.summary.componentsTotalPaise).toBe('string');
    for (const row of res.json.rows) {
      expect(Number(row.perDayRatePaise)).toBe(Math.floor(Number(row.monthlyPaise) / 30));
    }
    // Sum of earned in rate view equals sum of EARNING component lines.
    const dbSum = await owner.query(
      `SELECT COALESCE(SUM(amount_paisa), 0)::text AS s FROM payroll_lines WHERE tenant_id = $1 AND run_id = $2 AND kind = 'EARNING'`,
      [tenantA, runId],
    );
    expect(res.json.summary.componentsTotalPaise).toBe(dbSum.rows[0].s);
  });

  it('day view rows (with their residual line) sum to each statement gross to the paisa', async () => {
    const res = await call(`/v1/payroll/runs/${runId}/per-day?view=day`);
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.summary.tiesToStatement).toBe(true);

    for (const employeeId of employees) {
      const stmt = await owner.query(
        `SELECT gross_paisa::text AS gross FROM payroll_statements WHERE tenant_id = $1 AND run_id = $2 AND employee_id = $3`,
        [tenantA, runId, employeeId],
      );
      const gross = BigInt(stmt.rows[0].gross);
      const code = employeeId === employees[0] ? 'PD-1' : 'PD-2';
      const rows = res.json.rows.filter((r: any) => r.employeeCode === code);
      // 31 days + 1 residual row each.
      expect(rows).toHaveLength(32);
      expect(rows[31].kind).toBe('ROUNDING_RESIDUAL');
      const sum = rows.reduce((total: bigint, r: any) => total + BigInt(r.earnedPaise), 0n);
      expect(sum).toBe(gross);
      for (const r of rows.slice(0, 31)) {
        expect(['1', '0.5', '0']).toContain(r.paidWeight);
      }
    }
  });

  it('exports the day view as XLSX whose column sums tie to the statements, marked DRAFT and audited', async () => {
    const res = await call(`/v1/payroll/runs/${runId}/per-day?view=day&format=xlsx`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toContain('-DRAFT.xlsx');
    const sheets = await readXlsxFile(res.buffer);
    const table = sheets.find((s) => s.sheet !== 'About')!;
    const header = table.data[0] as string[];
    const codeCol = header.indexOf('Employee code');
    const earnedCol = header.indexOf('Earned (Rs.)');
    for (const [idx, employeeId] of employees.entries()) {
      const code = `PD-${idx + 1}`;
      const stmt = await owner.query(
        `SELECT gross_paisa::text AS gross FROM payroll_statements WHERE tenant_id = $1 AND run_id = $2 AND employee_id = $3`,
        [tenantA, runId, employeeId],
      );
      const sum = table.data
        .slice(1)
        .filter((r) => r[codeCol] === code)
        .reduce((total: number, r) => total + Number(r[earnedCol] ?? 0), 0);
      expect(Math.round(sum * 100)).toBe(Number(stmt.rows[0].gross));
    }

    const audited = await owner.query(
      `SELECT after->>'format' AS format FROM audit_log WHERE tenant_id = $1 AND action = 'payroll.per_day_salary_exported'`,
      [tenantA],
    );
    expect(audited.rows.some((r) => r.format === 'xlsx')).toBe(true);
  });

  it('enforces roles and tenant isolation', async () => {
    const forbidden = await call(`/v1/payroll/runs/${runId}/per-day?view=day&format=xlsx`, {
      roles: ['payroll.view'],
    });
    expect(forbidden.status).toBe(403);
    const cross = await call(`/v1/payroll/runs/${runId}/per-day?view=rate`, {
      tenantId: tenantB,
      roles: ['payroll.view'],
    });
    expect(cross.status).toBe(404);
  });
});
