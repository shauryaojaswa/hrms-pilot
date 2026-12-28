/**
 * Regression tests for two production findings from live 90-employee web UI testing:
 *
 * 1. A run containing employees whose TDS (e.g. large Previous Employer Income
 *    declared mid-year) drives net pay below zero used to crash mid-chunk with
 *    SQL 23514 on payment_obligations_amount_paisa_check, leaving a FAILED run
 *    with partial statements persisted. Engine contract (golden scenario 14):
 *    all employees are still computed, the run is COMPUTED with NEGATIVE_NET
 *    blockers, and lock / approval / bank disbursement refuse it.
 *
 * 2. Bulk payslip ZIP used to call PayslipService.build (its own transaction +
 *    ~8 queries) per employee serially — ~90 employees exceeded CloudFront's
 *    origin timeout (HTTP 504). Now batched into one query + bounded parallel
 *    PDF rendering, producing identical payslips in a small fraction of 60s.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { unzipSync } from 'fflate';
import { readEncryptedPdfText } from '@hrms/payslip';
import { AppModule } from '../src/app.module.js';
import { WorkerDatabase, processNextJob } from '../../worker/src/main.js';
import { derivePayslipPassword } from '../src/payslips/payslip-password.js';
import { testUserId } from './test-ids.js';

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const APP_URL =
  process.env.APP_DATABASE_URL ?? 'postgres://hrms_app:hrms_app_dev_only@localhost:55432/hrms';

const QUEUE = `payroll.run.test.negnet.${Date.now()}.${Math.floor(Math.random() * 1e6)}`;
process.env.PAYROLL_QUEUE = QUEUE;

const owner = new pg.Client({ connectionString: OWNER_URL });
const workerDb = new WorkerDatabase(APP_URL, {
  queue: QUEUE,
  maxAttempts: 2,
  deferJitterMs: { min: 0, max: 0 },
});

let app: INestApplication;
let baseUrl: string;
let tenantA: string;
let userA: string;
let userB: string;
let locationA: string;
let structureA: string;

const NEG_NET_MONTHLY = { BASIC: '1500000', SPECIAL_ALLOWANCE: '900000' }; // ₹24,000/mo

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
  monthly: NEG_NET_MONTHLY,
};

async function call(
  path: string,
  options: { method?: string; tenantId?: string; userId?: string; roles?: string[]; body?: unknown } = {},
): Promise<{ status: number; json: any; buffer: Buffer; headers: Record<string, string> }> {
  const headers: Record<string, string> = {};
  if (options.method && options.method !== 'GET') headers['content-type'] = 'application/json';
  if (options.tenantId) headers['x-tenant-id'] = options.tenantId;
  if (options.userId) headers['x-user-id'] = options.userId;
  if (options.roles) headers['x-roles'] = options.roles.join(',');
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const buffer = Buffer.from(await response.arrayBuffer());
  const hdrs: Record<string, string> = {};
  response.headers.forEach((v, k) => { hdrs[k] = v; });
  const text = buffer.toString('utf8');
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* binary */ }
  return { status: response.status, json, buffer, headers: hdrs };
}

async function seedEmployee(code: string, salaryPaiseMonthly: { BASIC: string; SPECIAL_ALLOWANCE: string }): Promise<string> {
  const empId = (
    await owner.query(
      `INSERT INTO employees
         (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags)
       VALUES ($1, $2, $3, '1990-01-01', 'FEMALE', '2020-01-01', $4,
               '{"pf": true, "pfEps": true, "esi": false, "gratuityEligible": true, "bonusDaysWorkedInYear": 240}'::jsonb)
       RETURNING id`,
      [tenantA, code, `Employee ${code}`, locationA],
    )
  ).rows[0].id;
  const gross = Number(salaryPaiseMonthly.BASIC) + Number(salaryPaiseMonthly.SPECIAL_ALLOWANCE);
  await owner.query(
    `INSERT INTO employee_salary_versions
       (tenant_id, employee_id, structure_id, ctc_paisa, components, valid_from)
     VALUES ($1, $2, $3, $4, $5::jsonb, '2026-01-01')`,
    [tenantA, empId, structureA, gross * 12, JSON.stringify({ ...COMPONENTS, monthly: salaryPaiseMonthly })],
  );
  for (const [y, m, days] of [[2026, 11, 30], [2026, 12, 31]] as const) {
    for (let d = 1; d <= days; d++) {
      const date = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      await owner.query(
        `INSERT INTO attendance_days
           (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version)
         VALUES ($1, $2, $3, $4, $5, 0, 'test')
         ON CONFLICT DO NOTHING`,
        [tenantA, empId, date, d % 7 === 0 ? 'WEEKLY_OFF' : 'PRESENT', d % 7 === 0 ? 0 : 480],
      );
    }
  }
  return empId;
}

function fixtureStoredResult(employeeCode: string, netPaise: string): string {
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
    employerContributionsPaise: '360000',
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
    outputHash: 'out-hash-' + employeeCode,
    exceptions: [],
  });
}

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_negnet_payslip_${Date.now()}`])).rows[0].id;
  userA = testUserId(tenantA, 1);
  userB = testUserId(tenantA, 2);

  const entity = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'NegNet Scale Co') RETURNING id`, [tenantA])).rows[0].id;
  locationA = (await owner.query(`INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1, $2, 'Pune', 'MH') RETURNING id`, [tenantA, entity])).rows[0].id;
  structureA = (await owner.query(`INSERT INTO salary_structures (tenant_id, name, status) VALUES ($1, 'Std', 'PUBLISHED') RETURNING id`, [tenantA])).rows[0].id;

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.listen(0);
  baseUrl = `http://127.0.0.1:${app.getHttpServer().address().port}`;
}, 120_000);

afterAll(async () => {
  await app?.close();
  await workerDb.close();
  await owner.query('SELECT purge_tenant($1, true)', [tenantA]).catch(() => owner.query('SELECT purge_tenant($1)', [tenantA]));
  await owner.end();
}, 120_000);

describe('negative net pay blocker persists a full COMPUTED run with blockers (no SQL 23514 crash)', () => {
  it('async worker multi-chunk run with negative-net employees in chunks 2, 3 and last completes all statements and refuses approve/lock', async () => {
    const empIds: string[] = [];
    for (let i = 1; i <= 30; i++) {
      empIds.push(await seedEmployee(`NN-${String(i).padStart(2, '0')}`, NEG_NET_MONTHLY));
    }
    // Huge previous employer income with zero previous TDS, declared for FY 2026-27:
    // remaining-month balance instalment far exceeds ₹24,000 monthly salary.
    const negativeIndices = [8, 16, 29]; // chunk 2, chunk 3 and final chunk (chunkSize = 7)
    for (const idx of negativeIndices) {
      await owner.query(
        `INSERT INTO tds_declarations
           (tenant_id, employee_id, regime, financial_year, previous_employer_income_paisa, previous_employer_tds_paisa, valid_from)
         VALUES ($1, $2, 'NEW', '2026-27', 300000000, 0, '2026-04-01')`,
        [tenantA, empIds[idx]],
      );
    }

    const created = await call('/v1/payroll/runs', {
      method: 'POST',
      tenantId: tenantA,
      userId: userA,
      roles: ['payroll.run'],
      body: {
        period: { periodStart: '2026-11-01', periodEnd: '2026-11-30', financialYear: '2026-27' },
        employeeIds: empIds,
      },
    });
    expect(created.status).toBe(201);
    const runId = created.json.runId as string;
    // Force small chunks so chunk 1 commits before negative-net employees are reached.
    await owner.query(
      `UPDATE jobs SET payload = jsonb_set(payload, '{chunkSize}', '7') WHERE tenant_id = $1 AND payload->>'runId' = $2`,
      [tenantA, runId],
    );

    let finalStatus = '';
    for (let i = 0; i < 80; i++) {
      const r = await owner.query(`SELECT status FROM payroll_runs WHERE tenant_id = $1 AND id = $2`, [tenantA, runId]);
      finalStatus = r.rows[0].status;
      if (finalStatus !== 'COMPUTING' && finalStatus !== 'PENDING' && finalStatus !== 'DRAFT') break;
      await processNextJob(workerDb);
    }

    const runRow = (await owner.query(
      `SELECT status, failure_reason FROM payroll_runs WHERE tenant_id = $1 AND id = $2`,
      [tenantA, runId],
    )).rows[0];
    expect(runRow.status).toBe('COMPUTED');
    expect(runRow.failure_reason).toBeNull();

    const stmtCount = Number((await owner.query(
      `SELECT count(*)::int AS c FROM payroll_statements WHERE tenant_id = $1 AND run_id = $2`,
      [tenantA, runId],
    )).rows[0].c);
    expect(stmtCount).toBe(30);

    const negStmts = await owner.query(
      `SELECT employee_id, net_paisa, result FROM payroll_statements
        WHERE tenant_id = $1 AND run_id = $2 AND net_paisa < 0 ORDER BY employee_id`,
      [tenantA, runId],
    );
    expect(negStmts.rows.length).toBe(3);
    const negEmpIds = new Set(negStmts.rows.map((r) => r.employee_id));
    for (const idx of negativeIndices) expect(negEmpIds.has(empIds[idx])).toBe(true);
    for (const row of negStmts.rows) {
      const ex = (row.result?.exceptions ?? []) as Array<{ code: string; severity: string }>;
      expect(ex.some((e) => e.code === 'NEGATIVE_NET' && e.severity === 'BLOCKER')).toBe(true);
    }

    const obl = await owner.query(
      `SELECT employee_id, amount_paisa FROM payment_obligations WHERE tenant_id = $1 AND run_id = $2`,
      [tenantA, runId],
    );
    expect(obl.rows.length).toBe(27);
    for (const row of obl.rows) {
      expect(negEmpIds.has(row.employee_id)).toBe(false);
      expect(BigInt(row.amount_paisa)).toBeGreaterThanOrEqual(0n);
    }

    const detail = await call(`/v1/payroll/runs/${runId}`, {
      tenantId: tenantA,
      userId: userA,
      roles: ['payroll.view'],
    });
    expect(detail.status).toBe(200);
    expect(detail.json.run.status).toBe('COMPUTED');
    const blockerCodes = (detail.json.run?.blockers ?? detail.json.blockers ?? []).map((b: { code: string }) => b.code);
    expect(blockerCodes.filter((c: string) => c === 'NEGATIVE_NET').length).toBe(3);

    const approve = await call(`/v1/payroll/runs/${runId}/approve`, {
      method: 'POST',
      tenantId: tenantA,
      userId: userB,
      roles: ['payroll.approve'],
      body: {},
    });
    expect(approve.status).toBe(400);

    const lock = await call(`/v1/payroll/runs/${runId}/lock`, {
      method: 'POST',
      tenantId: tenantA,
      userId: userB,
      roles: ['payroll.approve'],
      body: {},
    });
    expect(lock.status).toBe(400);
  }, 180_000);

  it('sync run with a negative-net employee also returns 201 COMPUTED with all statements and blockers', async () => {
    const all = await owner.query(`SELECT id FROM employees WHERE tenant_id = $1 ORDER BY employee_code LIMIT 2`, [tenantA]);
    const ids = all.rows.map((r) => r.id as string);
    // empIds[0] is not negative-net yet — give it a large declaration too so 2 negative + 0 normal works.
    await owner.query(
      `INSERT INTO tds_declarations
         (tenant_id, employee_id, regime, financial_year, previous_employer_income_paisa, previous_employer_tds_paisa, valid_from)
       VALUES ($1, $2, 'NEW', '2026-27', 500000000, 0, '2026-04-01')`,
      [tenantA, ids[0]],
    );

    const res = await call('/v1/payroll/runs?sync=true', {
      method: 'POST',
      tenantId: tenantA,
      userId: userA,
      roles: ['payroll.run'],
      body: {
        period: { periodStart: '2026-12-01', periodEnd: '2026-12-31', financialYear: '2026-27' },
        employeeIds: ids,
      },
    });
    expect(res.status).toBe(201);
    expect(res.json.status).toBe('COMPUTED');
    expect(res.json.employeeCount).toBe(2);
    expect((res.json.blockers ?? []).some((b: { code: string }) => b.code === 'NEGATIVE_NET')).toBe(true);

    const runId = res.json.runId as string;
    const stmtCount = Number((await owner.query(
      `SELECT count(*)::int AS c FROM payroll_statements WHERE tenant_id = $1 AND run_id = $2`,
      [tenantA, runId],
    )).rows[0].c);
    expect(stmtCount).toBe(2);
  }, 120_000);
});

describe('bulk payslip ZIP archive scales past 120 payslips within origin timeout', () => {
  it('returns all 120 protected PDFs quickly and matches single-PDF decrypted text exactly', async () => {
    const des1 = (await owner.query(`INSERT INTO designations (tenant_id, name) VALUES ($1, 'Engineer') ON CONFLICT DO NOTHING RETURNING id`, [tenantA])).rows[0]?.id
      ?? (await owner.query(`SELECT id FROM designations WHERE tenant_id = $1 LIMIT 1`, [tenantA])).rows[0].id;
    const dept1 = (await owner.query(`INSERT INTO departments (tenant_id, name) VALUES ($1, 'Production') ON CONFLICT DO NOTHING RETURNING id`, [tenantA])).rows[0]?.id
      ?? (await owner.query(`SELECT id FROM departments WHERE tenant_id = $1 LIMIT 1`, [tenantA])).rows[0].id;

    await owner.query(
      `INSERT INTO payroll_periods (tenant_id, year, month, start_date, end_date)
       VALUES ($1, 2027, 1, '2027-01-01', '2027-01-31') ON CONFLICT DO NOTHING`,
      [tenantA],
    );
    const runId = (
      await owner.query(
        `INSERT INTO payroll_runs (tenant_id, period_id, entity_id, status, engine_version)
         SELECT $1, p.id, l.entity_id, 'COMPUTED', 'test'
           FROM payroll_periods p, work_locations l
          WHERE p.tenant_id = $1 AND p.year = 2027 AND p.month = 1 AND l.tenant_id = $1
          LIMIT 1
         RETURNING id`,
        [tenantA],
      )
    ).rows[0].id as string;

    const empIds: string[] = [];
    for (let i = 1; i <= 120; i++) {
      const eid = (await owner.query(
        `INSERT INTO employees
           (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, designation_id, department_id)
         VALUES ($1, $2, $3, '1992-05-10', 'MALE', '2021-06-15', $4, $5, $6)
         RETURNING id`,
        [tenantA, `ARC-${String(i).padStart(3, '0')}`, `Archive Person ${i}`, locationA, i % 3 === 0 ? null : des1, i % 4 === 0 ? null : dept1],
      )).rows[0].id as string;
      empIds.push(eid);
      await owner.query(
        `INSERT INTO payroll_statements
           (tenant_id, run_id, employee_id, gross_paisa, deductions_paisa, net_paisa, output_hash, result)
         VALUES ($1, $2, $3, 2000000, 360000, $4, $5, $6)`,
        [tenantA, runId, eid, String(1640000 + i), `arc-hash-${i}`, fixtureStoredResult(`ARC-${i}`, String(1640000 + i))],
      );
    }

    // Concurrent health-check prober simulating ALB /health checks while PDF CPU runs.
    let stopProbing = false;
    const pingStatuses: number[] = [];
    let maxPingMs = 0;
    const prober = (async () => {
      while (!stopProbing) {
        const tp = Date.now();
        try {
          const r = await fetch(`${baseUrl}/health/ready`, { headers: { connection: 'close' } });
          pingStatuses.push(r.status);
          await r.arrayBuffer();
        } catch {
          pingStatuses.push(0);
        }
        maxPingMs = Math.max(maxPingMs, Date.now() - tp);
        await new Promise((r) => setTimeout(r, 250));
      }
    })();

    const t0 = Date.now();
    const res = await call(`/v1/payroll/payslips/archive?runId=${runId}`, {
      tenantId: tenantA,
      userId: userA,
      roles: ['payroll.export'],
    });
    const elapsedMs = Date.now() - t0;
    stopProbing = true;
    await prober;

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/zip');
    expect(res.headers['content-disposition']).toContain('-DRAFT.zip');
    // Must finish well inside CloudFront's ~60s origin timeout (old path took >60-90s).
    expect(elapsedMs).toBeLessThan(45000);
    // Health endpoint must stay responsive during archive rendering (ALB timeout=5s, threshold=3).
    expect(pingStatuses.length).toBeGreaterThanOrEqual(3);
    expect(pingStatuses.every((s) => s === 200)).toBe(true);
    expect(maxPingMs).toBeLessThan(2500);

    const files = unzipSync(new Uint8Array(res.buffer));
    const names = Object.keys(files);
    expect(names).toHaveLength(120);
    expect(names.every((n) => n.endsWith('-DRAFT.pdf'))).toBe(true);

    const sampleIndices = [0, 1, 2, 59, 60, 89, 118, 119];
    for (const idx of sampleIndices) {
      const eid = empIds[idx]!;
      const code = `ARC-${String(idx + 1).padStart(3, '0')}`;
      const entryName = names.find((n) => n.includes(code));
      expect(entryName, `archive entry for ${code}`).toBeTruthy();
      const archivePdf = Buffer.from(files[entryName!]!);
      expect(archivePdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');

      const pwd = derivePayslipPassword(tenantA, eid);
      const archiveText = readEncryptedPdfText(archivePdf, pwd);
      expect(archiveText).not.toBeNull();

      const single = await call(`/v1/payroll/payslips/${eid}/pdf?runId=${runId}`, {
        tenantId: tenantA,
        userId: userA,
        roles: ['payroll.view'],
      });
      expect(single.status).toBe(200);
      const singleText = readEncryptedPdfText(single.buffer, pwd);
      expect(singleText).toEqual(archiveText);
    }
  }, 120_000);

  it('returns a clean fast 400 above 120 payslips instead of timing out the task', async () => {
    await owner.query(
      `INSERT INTO payroll_periods (tenant_id, year, month, start_date, end_date)
       VALUES ($1, 2027, 2, '2027-02-01', '2027-02-28') ON CONFLICT DO NOTHING`,
      [tenantA],
    );
    const run121 = (
      await owner.query(
        `INSERT INTO payroll_runs (tenant_id, period_id, entity_id, status, engine_version)
         SELECT $1, p.id, l.entity_id, 'COMPUTED', 'test'
           FROM payroll_periods p, work_locations l
          WHERE p.tenant_id = $1 AND p.year = 2027 AND p.month = 2 AND l.tenant_id = $1
          LIMIT 1
         RETURNING id`,
        [tenantA],
      )
    ).rows[0].id as string;
    for (let i = 1; i <= 121; i++) {
      const eid = (await owner.query(
        `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id)
         VALUES ($1, $2, $3, '1992-05-10', 'FEMALE', '2021-06-15', $4) RETURNING id`,
        [tenantA, `BIG-${String(i).padStart(3, '0')}`, `Big Person ${i}`, locationA],
      )).rows[0].id as string;
      await owner.query(
        `INSERT INTO payroll_statements
           (tenant_id, run_id, employee_id, gross_paisa, deductions_paisa, net_paisa, output_hash, result)
         VALUES ($1, $2, $3, 2000000, 360000, 1640000, $4, $5)`,
        [tenantA, run121, eid, `big-hash-${i}`, fixtureStoredResult(`BIG-${i}`, '1640000')],
      );
    }
    const t0 = Date.now();
    const res = await call(`/v1/payroll/payslips/archive?runId=${run121}`, {
      tenantId: tenantA,
      userId: userA,
      roles: ['payroll.export'],
    });
    const ms = Date.now() - t0;
    expect(res.status).toBe(400);
    expect(res.json.message).toContain('bounded at 120');
    expect(ms).toBeLessThan(5000);
  }, 60_000);
});
