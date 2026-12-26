/**
 * Salary import lane: template instruction/footer rows ("Value", "Y/N",
 * "*Create Componant", formula notes) and repeated header rows are skipped as
 * non-data rows instead of producing bogus REJECT rows. Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import express from 'express';
import pg from 'pg';
import writeXlsxFile from 'write-excel-file/node';
import { AppModule } from '../src/app.module.js';
import { testUserId } from './test-ids.js';

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const OWNER_URL = process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const owner = new pg.Client({ connectionString: OWNER_URL });

let app: INestApplication;
let baseUrl = '';
let tenantA = '';
let userA = '';

const HEADERS = [
  'Emp_Code', 'Basic + DA', 'HRA', 'Mobile', 'TA', 'Washing Allowance', 'Statutory_ Bonus',
  'Gross', 'Emp_PF', 'Emp_Esic', 'PT', 'LWF', 'TDS', 'Advance', 'Total', 'Net Salary',
  'Co_PF', 'CO_ESIC', 'CO_LWF', 'Other', 'CTC',
];

function salaryRow(code: string, basic: number, hra: number, mobile: number, ta: number, wash: number, bonus: number): Array<string | number | null> {
  return [
    code, basic, hra, mobile, ta, wash, bonus,
    null, null, null, null, null, null, null, null, null,
    null, null, null, null, null,
  ];
}

async function call(path: string, opts: { method?: string; raw?: Buffer; body?: unknown; headers?: Record<string, string> } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: opts.method ?? 'GET',
    headers: {
      'content-type': opts.raw ? XLSX : 'application/json',
      'x-tenant-id': tenantA,
      'x-user-id': userA,
      'x-roles': 'hr.view,hr.write',
      ...(opts.headers ?? {}),
    },
    body: opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body)),
  });
  const json: any = await res.json().catch(() => null);
  return { status: res.status, json };
}

async function versionCount(): Promise<number> {
  return (await owner.query('SELECT count(*)::int AS c FROM employee_salary_versions WHERE tenant_id=$1', [tenantA])).rows[0].c;
}

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_sal_instr_${Date.now()}`])).rows[0].id;
  userA = testUserId(tenantA, 1);
  await owner.query(
    `INSERT INTO employees (tenant_id, employee_code, full_name) VALUES ($1,'TPL-1','Template One'),($1,'TPL-2','Template Two')`,
    [tenantA],
  );
  app = await NestFactory.create(AppModule, { logger: ['error'] });
  app.use(express.json({ limit: '2mb' }));
  app.use(express.raw({ type: XLSX, limit: '20mb' }));
  await app.listen(0);
  baseUrl = `http://127.0.0.1:${app.getHttpServer().address().port}`;
}, 90_000);

afterAll(async () => {
  await app?.close();
  await owner.query('SELECT purge_tenant($1)', [tenantA]).catch(() => undefined);
  await owner.end();
}, 90_000);

describe('salary import template instruction-row handling', () => {
  it('skips instruction rows, formula notes, footers and repeated headers; imports exact paise; idempotent on re-import', async () => {
    const rows: Array<Array<string | number | null>> = [
      ['Fixed_Gross', null, 'Deduction', 'E_CTC'],
      HEADERS,
      ['Value', 'Value', 'Value', 'Y/N', 'Value', 'Value', 'Y/N'],
      salaryRow('TPL-1', 15000, 6000, 1000, 800, 200, 500),
      ['=if(basic+DA)>21000,by default'],
      HEADERS, // repeated header inside sheet
      salaryRow('TPL-2', 12000, 5000, 900, 700, 100, 400),
      ['*Create Componant', '*Create Componant'],
    ];
    const wb = await writeXlsxFile(rows, { sheet: 'Salary' }).toBuffer();

    const prev = await call('/v1/salary-imports?validFrom=2026-11-01', { method: 'POST', raw: wb });
    expect(prev.status, JSON.stringify(prev.json)).toBe(201);
    expect(prev.json.counts.create).toBe(2);
    expect(prev.json.counts.rejected).toBe(0);
    const issueCodes = (prev.json.issues ?? []).map((it: any) => it.code);
    expect(issueCodes).toContain('ROW_SKIPPED_INSTRUCTION');
    expect(issueCodes).toContain('REPEATED_HEADER_ROW');

    const importId = prev.json.importId as string;
    const stagedCodes = (await owner.query('SELECT employee_code FROM employee_import_rows WHERE tenant_id=$1 AND batch_id=$2 ORDER BY sheet_row', [tenantA, importId])).rows.map((r: any) => r.employee_code);
    expect(stagedCodes).toEqual(['TPL-1', 'TPL-2']);
    expect(await versionCount()).toBe(0); // preview wrote no versions

    const issuesRes = await call(`/v1/salary-imports/${importId}`);
    expect(issuesRes.status).toBe(200);

    const commit = await call(`/v1/salary-imports/${importId}/commit`, { method: 'POST', headers: { 'idempotency-key': `instr-c1-${Date.now()}` } as any });
    expect(commit.status, JSON.stringify(commit.json)).toBe(201);
    expect(commit.json.committed.created).toBe(2);
    expect(commit.json.committed.failed).toBe(0);
    expect(commit.json.committed.rejected).toBe(0);
    expect(await versionCount()).toBe(2);

    const v1 = await owner.query(
      `SELECT components->'monthly'->>'BASIC' AS basic, components->'monthly'->>'HRA' AS hra
         FROM employee_salary_versions WHERE tenant_id=$1 ORDER BY ctc_paisa DESC LIMIT 1`,
      [tenantA],
    );
    expect(v1.rows[0]).toEqual({ basic: '1500000', hra: '600000' }); // ₹15,000 & ₹6,000 in exact paise

    // Re-import identical file → all UNCHANGED, zero new salary versions
    const prev2 = await call('/v1/salary-imports?validFrom=2026-11-01', { method: 'POST', raw: wb });
    expect(prev2.status).toBe(201);
    expect(prev2.json.counts.unchanged).toBe(2);
    expect(prev2.json.counts.create).toBe(0);
    const commit2 = await call(`/v1/salary-imports/${prev2.json.importId}/commit`, { method: 'POST', headers: { 'idempotency-key': `instr-c2-${Date.now()}` } as any });
    expect(commit2.status).toBe(201);
    expect(await versionCount()).toBe(2);
  });

  it('uploading a blank salary template with only instruction rows stages zero junk rows and commits zero versions', async () => {
    const blankRows: Array<Array<string | number | null>> = [
      ['Fixed_Gross', null, 'Deduction', 'E_CTC'],
      HEADERS,
      ['Value', 'Value', 'Y/N', 'Value'],
      ['*Create Componant', '*Create Componant'],
    ];
    const wb = await writeXlsxFile(blankRows, { sheet: 'Salary' }).toBuffer();
    const before = await versionCount();
    const prev = await call('/v1/salary-imports?validFrom=2026-11-01', { method: 'POST', raw: wb });
    expect(prev.status, JSON.stringify(prev.json)).toBe(201);
    expect(prev.json.counts.create).toBe(0);
    expect(prev.json.counts.rejected).toBe(0);
    expect(prev.json.counts.unchanged).toBe(0);

    const commit = await call(`/v1/salary-imports/${prev.json.importId}/commit`, { method: 'POST', headers: { 'idempotency-key': `instr-blank-${Date.now()}` } as any });
    expect(commit.status).toBe(201);
    expect(commit.json.committed.created).toBe(0);
    expect(commit.json.committed.failed).toBe(0);
    expect(await versionCount()).toBe(before);
  });
});
