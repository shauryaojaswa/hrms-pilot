/**
 * THE SALARY REGISTER FILE, BEFORE AND AFTER LOCK.
 *
 * Proves, end to end against Postgres:
 *
 *   - an unlocked run produces the DRAFT file, watermarked `DRAFT - not final`,
 *     named with `-DRAFT`, and marked `x-hrms-run-locked: false`;
 *   - a locked run produces the FINAL file: company name, period, run id and
 *     hash, finalizer, page numbers and totals, and NO watermark;
 *   - re-downloading a locked run yields byte-identical XLSX and PDF, the
 *     `x-hrms-sha256` header matches the bytes, and the audit log records the
 *     same hash;
 *   - the XLSX carries money as numbers and its totals row equals the sum of
 *     `payroll_statements.net_paisa` to the paisa;
 *   - `payroll.export` is required, and another tenant gets a 404.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import express from 'express';
import pg from 'pg';
import readXlsxFile from 'read-excel-file/node';
import { pdfText } from '@hrms/payslip';
import { AppModule } from '../src/app.module.js';
import { testUserId } from './test-ids.js';

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const owner = new pg.Client({ connectionString: OWNER_URL });

let app: INestApplication;
let baseUrl: string;
let tenantA: string;
let tenantB: string;
let USER_1: string;
let USER_2: string;
let employeeId: string;
let runId: string;
let expectedNetPaise = 0n;

const COMPONENTS = {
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
    {
      code: 'SPECIAL_ALLOWANCE',
      name: 'Special Allowance',
      kind: 'EARNING',
      source: 'FIXED',
      rounding: 'PAISE_HALF_UP',
      prorate: true,
      balancing: false,
      character: 'SPECIAL_ALLOWANCE',
      exemptUnder: 'NONE',
    },
  ],
  monthly: { BASIC: '1500000', SPECIAL_ALLOWANCE: '900000' },
};

async function call(
  path: string,
  opts: { method?: string; userId?: string; roles?: string[]; body?: unknown; tenantId?: string } = {},
): Promise<{ status: number; json: any; buffer: Buffer; headers: Headers }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method: opts.method ?? 'GET',
    headers: {
      'content-type': 'application/json',
      'x-tenant-id': opts.tenantId ?? tenantA,
      'x-user-id': opts.userId ?? USER_1,
      'x-roles': (opts.roles ?? ['payroll.run', 'payroll.view', 'payroll.approve', 'payroll.export']).join(','),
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
  tenantA = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_regexp_${Date.now()}`])).rows[0].id;
  tenantB = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_regexp_b_${Date.now()}`])).rows[0].id;
  USER_1 = testUserId(tenantA, 1);
  USER_2 = testUserId(tenantA, 2);
  // A named approver: the register's "finalized by" reads users.full_name.
  await owner.query(`INSERT INTO users (tenant_id, id, full_name, email) VALUES ($1,$2,'Approver Person','approver@test.example')`, [tenantA, USER_2]);

  const entity = (
    await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'Register Export Ltd') RETURNING id`, [tenantA])
  ).rows[0].id;
  const location = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1, $2, 'Pune', 'MH') RETURNING id`,
      [tenantA, entity],
    )
  ).rows[0].id;
  employeeId = (
    await owner.query(
      `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags)
       VALUES ($1, 'REG-1', 'Register Person', '1990-01-01', 'FEMALE', '2020-01-01', $2, '{"pf": false, "esi": false}'::jsonb) RETURNING id`,
      [tenantA, location],
    )
  ).rows[0].id;
  const structure = (
    await owner.query(`INSERT INTO salary_structures (tenant_id, name, status) VALUES ($1, 'Std', 'PUBLISHED') RETURNING id`, [tenantA])
  ).rows[0].id;
  await owner.query(
    `INSERT INTO employee_salary_versions (tenant_id, employee_id, structure_id, ctc_paisa, components, valid_from)
     VALUES ($1, $2, $3, 2880000, $4::jsonb, '2026-01-01')`,
    [tenantA, employeeId, structure, JSON.stringify(COMPONENTS)],
  );
  // Every day of October 2026 present (31 days).
  for (let day = 1; day <= 31; day++) {
    const date = `2026-10-${String(day).padStart(2, '0')}`;
    await owner.query(
      `INSERT INTO attendance_days (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version)
       VALUES ($1, $2, $3, 'PRESENT', 480, 0, 'test')`,
      [tenantA, employeeId, date],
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

describe('the salary register export', () => {
  it('computes a run and watermarks the unlocked register DRAFT', async () => {
    const created = await call('/v1/payroll/runs?sync=true', {
      method: 'POST',
      body: {
        period: { periodStart: '2026-10-01', periodEnd: '2026-10-31', financialYear: '2026-27' },
        employeeIds: [employeeId],
      },
    });
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    runId = created.json.runId;
    expect(created.json.status).toBe('COMPUTED');

    const stmt = await owner.query(
      `SELECT net_paisa::text AS net FROM payroll_statements WHERE tenant_id = $1 AND run_id = $2`,
      [tenantA, runId],
    );
    expectedNetPaise = BigInt(stmt.rows[0].net);
    expect(expectedNetPaise).toBeGreaterThan(0n);

    const pdf = await call(`/v1/payroll/runs/${runId}/register.pdf`);
    expect(pdf.status, pdf.buffer.subarray(0, 200).toString()).toBe(200);
    expect(pdf.headers.get('x-hrms-run-locked')).toBe('false');
    expect(pdf.headers.get('content-disposition')).toContain('-DRAFT.pdf');
    const text = pdfText(pdf.buffer);
    expect(text).toContain('DRAFT - not final');
    expect(text).not.toContain('Finalized by');
  });

  it('locks the run through maker-checker', async () => {
    const detail = await call(`/v1/payroll/runs/${runId}`);
    const warnings = (detail.json?.run?.warnings ?? detail.json?.warnings ?? []).map((w: any) => String(w.code));
    const approve = await call(`/v1/payroll/runs/${runId}/approve`, {
      method: 'POST',
      userId: USER_2,
      body: { acknowledgedWarnings: [...new Set(warnings)] },
    });
    expect(approve.status, JSON.stringify(approve.json)).toBe(201);
    const lock = await call(`/v1/payroll/runs/${runId}/lock`, { method: 'POST', userId: USER_2 });
    expect(lock.status, JSON.stringify(lock.json)).toBe(201);
  });

  it('gives the final register after lock, byte-identical on re-download and audited', async () => {
    const xlsx1 = await call(`/v1/payroll/runs/${runId}/register.xlsx`);
    expect(xlsx1.status).toBe(200);
    expect(xlsx1.headers.get('x-hrms-run-locked')).toBe('true');
    const xlsx2 = await call(`/v1/payroll/runs/${runId}/register.xlsx`);
    const hash = createHash('sha256').update(xlsx1.buffer).digest('hex');
    expect(xlsx1.headers.get('x-hrms-sha256')).toBe(hash);
    expect(xlsx2.buffer.equals(xlsx1.buffer)).toBe(true);

    // Totals tie to the statement to the paisa.
    const sheets = await readXlsxFile(xlsx1.buffer);
    const table = sheets.find((s) => s.sheet !== 'About')!;
    const header = table.data[0] as string[];
    const netCol = header.indexOf('Net pay');
    expect(netCol).toBeGreaterThan(0);
    const netValue = Number(table.data[1]![netCol]) * 100;
    expect(Math.round(netValue)).toBe(Number(expectedNetPaise));
    const last = table.data[table.data.length - 1]!;
    expect(last[0]).toBe('Total');
    expect(Math.round(Number(last[netCol]) * 100)).toBe(Number(expectedNetPaise));

    const pdf1 = await call(`/v1/payroll/runs/${runId}/register.pdf`);
    const pdf2 = await call(`/v1/payroll/runs/${runId}/register.pdf`);
    expect(pdf1.buffer.equals(pdf2.buffer)).toBe(true);
    const text = pdfText(pdf1.buffer);
    expect(text).not.toContain('DRAFT - not final');
    expect(text).toContain('Finalized by Approver Person');
    expect(text).toContain(runId);
    expect(text).toMatch(/Page 1 of \d+/);

    const csv = await call(`/v1/payroll/runs/${runId}/register.csv`);
    expect(csv.status).toBe(200);
    expect(csv.buffer.toString('utf8')).not.toContain('WATERMARK');

    const audited = await owner.query(
      `SELECT after->>'sha256' AS sha FROM audit_log WHERE tenant_id = $1 AND action = 'payroll.salary_register_exported'`,
      [tenantA],
    );
    expect(audited.rows.map((r) => r.sha)).toContain(hash);
  });

  it('requires payroll.export and is tenant-scoped', async () => {
    const forbidden = await call(`/v1/payroll/runs/${runId}/register.xlsx`, { roles: ['hr.view'] });
    expect(forbidden.status).toBe(403);
    const other = await call(`/v1/payroll/runs/${runId}/register.xlsx`, { tenantId: tenantB });
    expect(other.status).toBe(404);
  });
});
