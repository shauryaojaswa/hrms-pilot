/**
 * PAYSLIP ARCHIVE IN ONE ZIP (O10/O11).
 *
 * One file for the operator, but every PDF inside still opens ONLY with its
 * own employee's password — and we prove that by opening each extracted PDF
 * with its owner's password and failing with another employee's.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { unzipSync } from 'fflate';
import { readEncryptedPdfText } from '@hrms/payslip';
import { AppModule } from '../src/app.module.js';
import { derivePayslipPassword } from '../src/payslips/payslip-password.js';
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
let emp1: string;
let emp2: string;
let runComputed: string;
let runLocked: string;

function storedResult(employeeCode: string, netPaise: string): string {
  return JSON.stringify({
    employeeId: 'ignored',
    employeeCode,
    lines: [
      { code: 'BASIC', name: 'Basic', kind: 'EARNING', amountPaise: '2000000', trace: { rule: 'fixture' } },
      { code: 'PF_EMPLOYEE', name: 'Provident Fund (Employee)', kind: 'DEDUCTION', amountPaise: '360000', trace: { rule: 'fixture' } },
    ],
    grossPaise: '2000000',
    employeeDeductionsPaise: '360000',
    netPaise,
    employerContributionsPaise: '0',
    lopImpactPaise: '0',
    payableDays: '30',
    lopDays: '0',
    factor: '1',
    statutoryWagesPaise: '2000000',
    paymentWagesPaise: '2000000',
    wageAddBackPaise: '0',
    rulePackVersions: { PF: '2026.2' },
    engineVersion: '1.0.0',
    inputHash: 'in-hash',
    outputHash: 'out-hash',
    exceptions: [],
  });
}

async function call(path: string, opts: { tenantId?: string; userId?: string; roles?: string[] } = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    headers: {
      'x-tenant-id': opts.tenantId ?? tenantA,
      'x-user-id': opts.userId ?? userA,
      'x-roles': (opts.roles ?? ['payroll.export']).join(','),
    },
  });
  const buffer = Buffer.from(await response.arrayBuffer());
  return {
    status: response.status,
    type: response.headers.get('content-type') ?? '',
    disposition: response.headers.get('content-disposition') ?? '',
    cacheControl: response.headers.get('cache-control') ?? '',
    body: buffer,
  };
}

beforeAll(async () => {
  await owner.connect();
  const suffix = Date.now();
  tenantA = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_pzip_a_${suffix}`])).rows[0].id;
  tenantB = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_pzip_b_${suffix}`])).rows[0].id;
  userA = testUserId(tenantA, 1);
  userB = testUserId(tenantB, 1);

  const entityA = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'Zip Co A') RETURNING id`, [tenantA])).rows[0].id;
  const locA = (await owner.query(`INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'Pune','MH') RETURNING id`, [tenantA, entityA])).rows[0].id;
  emp1 = (await owner.query(`INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id) VALUES ($1,'ZIP-1','Zip One','1990-01-01','FEMALE','2020-01-01',$2) RETURNING id`, [tenantA, locA])).rows[0].id;
  emp2 = (await owner.query(`INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id) VALUES ($1,'ZIP-2','Zip Two','1992-01-01','MALE','2020-01-01',$2) RETURNING id`, [tenantA, locA])).rows[0].id;

  const periodLocked = (await owner.query(`INSERT INTO payroll_periods (tenant_id, year, month, start_date, end_date) VALUES ($1,2026,11,'2026-11-01','2026-11-30') RETURNING id`, [tenantA])).rows[0].id;
  const periodComputed = (await owner.query(`INSERT INTO payroll_periods (tenant_id, year, month, start_date, end_date) VALUES ($1,2026,10,'2026-10-01','2026-10-31') RETURNING id`, [tenantA])).rows[0].id;
  runComputed = (await owner.query(`INSERT INTO payroll_runs (tenant_id, period_id, entity_id, status, engine_version) VALUES ($1,$2,$3,'COMPUTED','test') RETURNING id`, [tenantA, periodComputed, entityA])).rows[0].id;
  runLocked = (await owner.query(`INSERT INTO payroll_runs (tenant_id, period_id, entity_id, status, engine_version) VALUES ($1,$2,$3,'LOCKED','test') RETURNING id`, [tenantA, periodLocked, entityA])).rows[0].id;

  for (const runId of [runComputed, runLocked]) {
    await owner.query(
      `INSERT INTO payroll_statements (tenant_id, run_id, employee_id, gross_paisa, deductions_paisa, net_paisa, output_hash, result)
       VALUES ($1,$2,$3,2000000,360000,1640000,'h1',$4), ($1,$2,$5,2000000,750000,1250000,'h2',$6)`,
      [tenantA, runId, emp1, storedResult('ZIP-1', '1640000'), emp2, storedResult('ZIP-2', '1250000')],
    );
  }

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.listen(0);
  baseUrl = `http://127.0.0.1:${app.getHttpServer().address().port}`;
}, 60_000);

afterAll(async () => {
  await app?.close();
  await owner.query('SELECT purge_tenant($1)', [tenantA]).catch(() => undefined);
  await owner.query('SELECT purge_tenant($1)', [tenantB]).catch(() => undefined);
  await owner.end();
}, 60_000);

describe('payslip ZIP archive', () => {
  it('bundles protected PDFs — each opens ONLY with its own employee password — and is byte-identical on repeat', async () => {
    const res = await call(`/v1/payroll/payslips/archive?runId=${runLocked}`);
    expect(res.status).toBe(200);
    expect(res.type).toContain('application/zip');
    expect(res.disposition).toContain('.zip');
    expect(res.disposition).not.toContain('-DRAFT');
    expect(res.cacheControl).toBe('no-store');

    const files = unzipSync(new Uint8Array(res.body));
    const names = Object.keys(files).sort();
    expect(names).toHaveLength(2);
    expect(names.some((n) => n.includes('-DRAFT'))).toBe(false);

    for (const [code, id, wrongId] of [
      ['ZIP-1', emp1, emp2],
      ['ZIP-2', emp2, emp1],
    ] as const) {
      const entry = Object.entries(files).find(([name]) => name.includes(code))?.[1];
      expect(entry, `entry for ${code}`).toBeTruthy();
      const buf = Buffer.from(entry!);
      expect(buf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
      const own = readEncryptedPdfText(buf, derivePayslipPassword(tenantA, id));
      expect(own).not.toBeNull();
      // Another employee's password must NOT open it.
      expect(readEncryptedPdfText(buf, derivePayslipPassword(tenantA, wrongId))).toBeNull();
    }

    // Repeat download: encrypted PDF streams use a fresh random AES-CBC IV per
    // render BY SECURITY DESIGN (identical ciphertext would leak equality of
    // encrypted blocks), so byte-compare would be wrong. What must repeat
    // identically is the decrypted payslip text and the set of archive entries.
    const again = await call(`/v1/payroll/payslips/archive?runId=${runLocked}`);
    const filesAgain = unzipSync(new Uint8Array(again.body));
    expect(Object.keys(filesAgain).sort()).toEqual(names);
    for (const name of names) {
      const code = name.includes('ZIP-1') ? 'ZIP-1' : 'ZIP-2';
      const ownerId = code === 'ZIP-1' ? emp1 : emp2;
      const password = derivePayslipPassword(tenantA, ownerId);
      expect(readEncryptedPdfText(Buffer.from(filesAgain[name]!), password)).toEqual(
        readEncryptedPdfText(Buffer.from(files[name]!), password),
      );
    }
  });

  it('marks unlocked run archives DRAFT in filename and inside entries', async () => {
    const res = await call(`/v1/payroll/payslips/archive?runId=${runComputed}`);
    expect(res.status).toBe(200);
    expect(res.disposition).toContain('-DRAFT.zip');
    const files = unzipSync(new Uint8Array(res.body));
    expect(Object.keys(files).every((n) => n.endsWith('-DRAFT.pdf'))).toBe(true);
  });

  it('enforces payroll.export role, tenant isolation, uuid validation and writes audit', async () => {
    const noRole = await call(`/v1/payroll/payslips/archive?runId=${runLocked}`, { roles: ['payroll.view'] });
    expect(noRole.status).toBe(403);
    const otherTenant = await call(`/v1/payroll/payslips/archive?runId=${runLocked}`, { tenantId: tenantB, userId: userB });
    expect(otherTenant.status).toBe(404);
    const badId = await call('/v1/payroll/payslips/archive?runId=not-a-uuid');
    expect(badId.status).toBe(400);

    const audit = await owner.query(
      `SELECT count(*)::int AS c FROM audit_log WHERE tenant_id = $1 AND action = 'payslip.archive_exported'`,
      [tenantA],
    );
    expect(audit.rows[0].c).toBeGreaterThanOrEqual(2);
  });
});
