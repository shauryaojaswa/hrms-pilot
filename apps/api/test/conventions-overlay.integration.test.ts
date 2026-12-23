/**
 * O9 conventions as DATA, over HTTP and Postgres:
 *
 *   1. ESI applicability is decided from the salary version only when the
 *      company opts in; the default leaves `statutory_flags` untouched.
 *   2. The pre-flight re-evaluates wage vs ESI limit and the stored flag,
 *      as a WARNING or a BLOCKER per company policy - and emits NOTHING by
 *      default.
 *   3. Manual PT/LWF overrides need a reason, are stored, and reach the run's
 *      lines and statement exceptions.
 *   4. Incentive gross-up is off by default; with a rate it adds exact paise
 *      to the statement and is recorded in the run manifest.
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

const NOV_2026 = { periodStart: '2026-11-01', periodEnd: '2026-11-30', financialYear: '2026-27' };
const ROLES = 'hr.write,payroll.run,payroll.view';

let app: INestApplication;
let baseUrl: string;
let tenantA: string;
let tenantB: string;
let userA: string;
let userB: string;
let locationA: string;
let locationB: string;

async function call(
  path: string,
  opts: {
    method?: string;
    body?: unknown;
    tenantId?: string;
    userId?: string;
    roles?: string;
  } = {},
): Promise<{ status: number; json: any }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method: opts.method ?? 'GET',
    headers: {
      'content-type': 'application/json',
      'x-tenant-id': opts.tenantId ?? tenantA,
      'x-user-id': opts.userId ?? userA,
      'x-roles': opts.roles ?? ROLES,
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await response.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, json };
}

const BASIC = {
  code: 'BASIC',
  name: 'Basic',
  kind: 'EARNING' as const,
  source: 'FIXED' as const,
  rounding: 'PAISE_HALF_UP' as const,
  prorate: true,
  balancing: false,
  character: 'BASIC' as const,
  exemptUnder: 'NONE' as const,
};

async function createEmployee(
  tenantId: string,
  userId: string,
  body: Record<string, unknown>,
): Promise<any> {
  const res = await call('/v1/employees', { method: 'POST', tenantId, userId, body });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return res.json;
}

async function createSalaryVersion(
  tenantId: string,
  userId: string,
  employeeId: string,
  monthly: Record<string, string>,
  validFrom = '2026-11-01',
): Promise<any> {
  const ctc = Object.values(monthly).reduce((total, value) => total + BigInt(value), 0n);
  const res = await call(`/v1/employees/${employeeId}/salary-versions`, {
    method: 'POST',
    tenantId,
    userId,
    body: {
      ctcPaise: ctc.toString(),
      components: { components: [BASIC], monthly },
      validFrom,
    },
  });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return res.json;
}

async function seedAttendance(tenantId: string, employeeId: string, start: string, end: string) {
  const cursor = new Date(`${start}T00:00:00Z`);
  const last = new Date(`${end}T00:00:00Z`);
  while (cursor.getTime() <= last.getTime()) {
    const date = cursor.toISOString().slice(0, 10);
    await owner.query(
      `INSERT INTO attendance_days (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version)
       VALUES ($1, $2, $3, 'PRESENT', 480, 0, 'test')`,
      [tenantId, employeeId, date],
    );
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
}

async function runPayroll(
  tenantId: string,
  userId: string,
  employeeIds: string[],
  runKind = 'REGULAR',
): Promise<any> {
  const res = await call('/v1/payroll/runs?sync=true', {
    method: 'POST',
    tenantId,
    userId,
    body: { period: NOV_2026, employeeIds, runKind },
  });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return res.json;
}

async function flagsOf(employeeId: string): Promise<Record<string, unknown>> {
  const row = await owner.query(`SELECT statutory_flags FROM employees WHERE id = $1`, [employeeId]);
  return row.rows[0]!.statutory_flags;
}

async function flipEsi(employeeId: string, value: boolean): Promise<void> {
  await owner.query(
    `UPDATE employees SET statutory_flags = jsonb_set(statutory_flags, '{esi}', $2::jsonb) WHERE id = $1`,
    [employeeId, JSON.stringify(value)],
  );
}

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_ovly_a_${Date.now()}`])).rows[0].id;
  tenantB = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_ovly_b_${Date.now()}`])).rows[0].id;
  userA = testUserId(tenantA, 1);
  userB = testUserId(tenantB, 1);
  for (const [tenantId] of [[tenantA], [tenantB]] as const) {
    const entity = (
      await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'Overlay Ltd') RETURNING id`, [tenantId])
    ).rows[0].id;
    const location = (
      await owner.query(
        `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1, $2, 'Bengaluru', 'KA') RETURNING id`,
        [tenantId, entity],
      )
    ).rows[0].id;
    if (tenantId === tenantA) locationA = location;
    else locationB = location;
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

describe('ESI auto-applicability at salary-version creation', () => {
  it('leaves statutory flags untouched while the policy is off (the default)', async () => {
    const employee = await createEmployee(tenantA, userA, {
      employeeCode: 'OV-OFF-1',
      fullName: 'Off Person',
      dateOfJoining: '2026-01-01',
      locationId: locationA,
      statutoryFlags: { pf: true, esi: false, ptExempt: true },
    });
    await createSalaryVersion(tenantA, userA, employee.id, { BASIC: '1000000' });
    expect(await flagsOf(employee.id)).toEqual({ pf: true, esi: false, ptExempt: true });
  });

  it('decides ESI from the configured basis once the company opts in, preserving every other flag', async () => {
    const saved = await call('/v1/payroll/policy', {
      method: 'PUT',
      body: {
        validFrom: '2026-01-01',
        policy: {
          esiAutoApplicability: true,
          esiApplicabilityComponents: ['BASIC'],
          incentiveGrossUpRate: '0.0075',
          incentiveGrossUpCodes: ['INCENTIVE'],
          esiWageComponents: ['INCENTIVE'],
        },
      },
    });
    expect(saved.status, JSON.stringify(saved.json)).toBe(200);

    // A bad rate, code list or action is refused, never silently stored.
    for (const policy of [
      { incentiveGrossUpRate: '1.5' },
      { incentiveGrossUpRate: 'abc' },
      { incentiveGrossUpCodes: ['not a code'] },
      { esiLimitCrossingAction: 'MAYBE' },
    ]) {
      const bad = await call('/v1/payroll/policy', { method: 'PUT', body: { policy } });
      expect(bad.status, JSON.stringify(policy)).toBe(400);
    }

    const below = await createEmployee(tenantA, userA, {
      employeeCode: 'OV-BELOW',
      fullName: 'Below Limit',
      dateOfJoining: '2026-01-01',
      locationId: locationA,
      statutoryFlags: { pf: true, esi: false, ptExempt: true },
    });
    await createSalaryVersion(tenantA, userA, below.id, { BASIC: '1000000' });
    expect(await flagsOf(below.id)).toEqual({ pf: true, esi: true, ptExempt: true });

    const above = await createEmployee(tenantA, userA, {
      employeeCode: 'OV-ABOVE',
      fullName: 'Above Limit',
      dateOfJoining: '2026-01-01',
      locationId: locationA,
      statutoryFlags: { pf: true, esi: true, ptExempt: true },
    });
    await createSalaryVersion(tenantA, userA, above.id, { BASIC: '2500000' });
    expect((await flagsOf(above.id)).esi).toBe(false);
    // Everything that is not ESI is preserved.
    expect((await flagsOf(above.id)).pf).toBe(true);
    expect((await flagsOf(above.id)).ptExempt).toBe(true);

    const apprentice = await createEmployee(tenantA, userA, {
      employeeCode: 'OV-APPR',
      fullName: 'Apprentice Person',
      dateOfJoining: '2026-01-01',
      locationId: locationA,
      employmentType: 'APPRENTICE_NAPS',
    });
    await createSalaryVersion(tenantA, userA, apprentice.id, { BASIC: '1000000' });
    expect((await flagsOf(apprentice.id)).esi).toBe(false);

    // The decision is audited with ids and amounts only.
    const audit = await owner.query(
      `SELECT after FROM audit_log WHERE tenant_id = $1 AND entity_id = $2 AND action = 'payroll.esi_applicability_decided'`,
      [tenantA, below.id],
    );
    expect(audit.rows.length).toBeGreaterThan(0);
    expect(audit.rows[0]!.after).toMatchObject({
      basisPaise: '1000000',
      limitPaise: '2100000',
      applicable: true,
      basisCodes: ['BASIC'],
    });
    expect(JSON.stringify(audit.rows[0]!.after)).not.toContain('Below Limit');
  });
});

describe('pre-flight ESI re-evaluation', () => {
  it('reports a wage/flag disagreement, escalates per company policy, and stays silent by default', async () => {
    // The two employees of the previous test now carry a deliberately wrong flag.
    const above = (await owner.query(`SELECT id FROM employees WHERE tenant_id = $1 AND employee_code = 'OV-ABOVE'`, [tenantA])).rows[0].id;
    const below = (await owner.query(`SELECT id FROM employees WHERE tenant_id = $1 AND employee_code = 'OV-BELOW'`, [tenantA])).rows[0].id;
    await flipEsi(above, true); // over the limit but flagged ON
    await flipEsi(below, false); // within the limit but flagged OFF

    const report = await call('/v1/onboarding/preflight?period=2026-11', { roles: 'payroll.view' });
    expect(report.status, JSON.stringify(report.json)).toBe(200);
    const crossing = report.json.findings.find((f: any) => f.code === 'ESI_LIMIT_CROSSING' && f.employeeId === above);
    const mismatch = report.json.findings.find((f: any) => f.code === 'ESI_APPLICABILITY_MISMATCH' && f.employeeId === below);
    expect(crossing?.severity).toBe('WARNING');
    expect(mismatch?.severity).toBe('WARNING');

    // The company may make the crossing a blocker.
    const saved = await call('/v1/payroll/policy', {
      method: 'PUT',
      body: {
        validFrom: '2026-02-01',
        policy: {
          esiAutoApplicability: true,
          esiApplicabilityComponents: ['BASIC'],
          esiLimitCrossingAction: 'BLOCK',
          incentiveGrossUpRate: '0.0075',
          incentiveGrossUpCodes: ['INCENTIVE'],
          esiWageComponents: ['INCENTIVE'],
        },
      },
    });
    expect(saved.status, JSON.stringify(saved.json)).toBe(200);
    const blocked = await call('/v1/onboarding/preflight?period=2026-11', { roles: 'payroll.view' });
    expect(blocked.status, JSON.stringify(blocked.json)).toBe(200);
    const blocker = blocked.json.findings.find((f: any) => f.code === 'ESI_LIMIT_CROSSING' && f.employeeId === above);
    expect(blocker?.severity).toBe('BLOCKER');

    // A tenant with no policy sees no ESI finding at all.
    const other = await createEmployee(tenantB, userB, {
      employeeCode: 'OV-OTHER',
      fullName: 'Other Tenant',
      dateOfJoining: '2026-01-01',
      locationId: locationB,
      statutoryFlags: { esi: true },
    });
    await createSalaryVersion(tenantB, userB, other.id, { BASIC: '2500000' });
    const defaultReport = await call('/v1/onboarding/preflight?period=2026-11', {
      tenantId: tenantB,
      userId: userB,
      roles: 'payroll.view',
    });
    expect(defaultReport.status, JSON.stringify(defaultReport.json)).toBe(200);
    expect(
      defaultReport.json.findings.filter((f: any) => String(f.code).startsWith('ESI_')),
    ).toEqual([]);
  });
});

describe('PT/LWF manual override with a required reason', () => {
  let employeeId: string;

  it('refuses an amount without a reason, a reason without an amount, and non-paise amounts', async () => {
    const base = {
      employeeCode: 'OV-PT-BAD',
      fullName: 'Bad Override',
      dateOfJoining: '2026-01-01',
      locationId: locationA,
    };
    const noReason = await call('/v1/employees', {
      method: 'POST',
      body: { ...base, statutoryFlags: { ptManualOverridePaise: '12345' } },
    });
    expect(noReason.status).toBe(400);

    const noAmount = await call('/v1/employees', {
      method: 'POST',
      body: { ...base, statutoryFlags: { ptManualOverrideReason: 'A real reason' } },
    });
    expect(noAmount.status).toBe(400);

    const negative = await call('/v1/employees', {
      method: 'POST',
      body: { ...base, statutoryFlags: { ptManualOverridePaise: '-100', ptManualOverrideReason: 'A real reason' } },
    });
    expect(negative.status).toBe(400);

    const float = await call('/v1/employees', {
      method: 'POST',
      body: { ...base, statutoryFlags: { ptManualOverridePaise: '12.5', ptManualOverrideReason: 'A real reason' } },
    });
    expect(float.status).toBe(400);
  });

  it('stores the pair, then applies both overrides in a run with loud statement warnings', async () => {
    const employee = await createEmployee(tenantA, userA, {
      employeeCode: 'OV-PT-OK',
      fullName: 'Override Person',
      dateOfJoining: '2026-01-01',
      locationId: locationA,
      statutoryFlags: {
        pf: false,
        esi: false,
        ptExempt: false,
        lwfExempt: false,
        ptManualOverridePaise: '12345',
        ptManualOverrideReason: '  Union flat PT rate  ',
      },
    });
    employeeId = employee.id;
    // The reason is stored trimmed.
    expect((await flagsOf(employeeId)).ptManualOverrideReason).toBe('Union flat PT rate');

    const missingLwfReason = await call(`/v1/employees/${employeeId}`, {
      method: 'PATCH',
      body: {
        statutoryFlags: {
          ...(await flagsOf(employeeId)),
          lwfManualOverridePaise: '54321',
        },
      },
    });
    expect(missingLwfReason.status).toBe(400);

    const patched = await call(`/v1/employees/${employeeId}`, {
      method: 'PATCH',
      body: {
        statutoryFlags: {
          ...(await flagsOf(employeeId)),
          lwfManualOverridePaise: '54321',
          lwfManualOverrideReason: 'Welfare fund entered by hand',
        },
      },
    });
    expect(patched.status, JSON.stringify(patched.json)).toBe(200);
    expect((await flagsOf(employeeId)).lwfManualOverridePaise).toBe('54321');

    // Above the ESI limit so the auto-applicability hook keeps esi false.
    await createSalaryVersion(tenantA, userA, employeeId, { BASIC: '2500000' });
    await seedAttendance(tenantA, employeeId, NOV_2026.periodStart, NOV_2026.periodEnd);
    const summary = await runPayroll(tenantA, userA, [employeeId]);

    const ptLine = await owner.query(
      `SELECT amount_paisa FROM payroll_lines WHERE tenant_id = $1 AND run_id = $2 AND employee_id = $3 AND component_code = 'PT'`,
      [tenantA, summary.runId, employeeId],
    );
    expect(ptLine.rows).toHaveLength(1);
    expect(String(ptLine.rows[0]!.amount_paisa)).toBe('12345');
    const lwfLine = await owner.query(
      `SELECT amount_paisa FROM payroll_lines WHERE tenant_id = $1 AND run_id = $2 AND employee_id = $3 AND component_code = 'LWF_EMPLOYEE'`,
      [tenantA, summary.runId, employeeId],
    );
    expect(lwfLine.rows).toHaveLength(1);
    expect(String(lwfLine.rows[0]!.amount_paisa)).toBe('54321');

    const statement = await owner.query(
      `SELECT result FROM payroll_statements WHERE tenant_id = $1 AND run_id = $2 AND employee_id = $3`,
      [tenantA, summary.runId, employeeId],
    );
    const codes = (statement.rows[0]!.result.exceptions as any[]).map((e) => e.code);
    expect(codes).toContain('PT_MANUAL_OVERRIDE');
    expect(codes).toContain('LWF_MANUAL_OVERRIDE');
  });
});

describe('incentive gross-up', () => {
  let employeeSeq = 0;

  async function incentiveRun(tenantId: string, userId: string, locationId: string, flags: Record<string, unknown>) {
    employeeSeq += 1;
    const employee = await createEmployee(tenantId, userId, {
      employeeCode: `OV-INC-${employeeSeq}`,
      fullName: 'Incentive Person',
      dateOfJoining: '2026-01-01',
      locationId,
      statutoryFlags: flags,
    });
    await createSalaryVersion(tenantId, userId, employee.id, { BASIC: '1000000' });
    await seedAttendance(tenantId, employee.id, NOV_2026.periodStart, NOV_2026.periodEnd);
    // The first run creates the period the one-time entry belongs to. A
    // distinct run kind keeps it apart from the other runs of the month.
    await runPayroll(tenantId, userId, [employee.id], 'SUPPLEMENTARY');
    const period = await owner.query(
      `SELECT id FROM payroll_periods WHERE tenant_id = $1 AND start_date = $2::date AND end_date = $3::date`,
      [tenantId, NOV_2026.periodStart, NOV_2026.periodEnd],
    );
    const entry = await call('/v1/payroll/one-time-entries', {
      method: 'POST',
      tenantId,
      userId,
      body: {
        employeeId: employee.id,
        periodId: period.rows[0]!.id,
        code: 'INCENTIVE',
        label: 'Incentive',
        kind: 'EARNING',
        amountPaisa: '1000000',
        wageCharacter: 'VARIABLE_PAY',
      },
    });
    expect(entry.status, JSON.stringify(entry.json)).toBe(201);
    const summary = await runPayroll(tenantId, userId, [employee.id], 'OFF_CYCLE');
    return { employeeId: employee.id, summary };
  }

  it('adds the exact gross-up line, charges ESIC on it, and records the rate in the run manifest', async () => {
    const { employeeId, summary } = await incentiveRun(tenantA, userA, locationA, {
      pf: false,
      esi: true,
      ptExempt: true,
    });
    const lines = await owner.query(
      `SELECT component_code, amount_paisa, kind FROM payroll_lines WHERE tenant_id = $1 AND run_id = $2 AND employee_id = $3 ORDER BY seq`,
      [tenantA, summary.runId, employeeId],
    );
    const grossUp = lines.rows.find((row) => row.component_code === 'INCENTIVE_GROSS_UP');
    expect(grossUp, JSON.stringify(lines.rows)).toBeTruthy();
    expect(String(grossUp!.amount_paisa)).toBe('7500');
    expect(grossUp!.kind).toBe('EARNING');
    // ESI base = incentive 10,000 + gross-up 75 = ₹10,075 → 0.75% = ₹75.5625 → ₹76.
    const esi = lines.rows.find((row) => row.component_code === 'ESI_EMPLOYEE');
    expect(String(esi!.amount_paisa)).toBe('7600');

    const run = await owner.query(`SELECT manifest FROM payroll_runs WHERE tenant_id = $1 AND id = $2`, [
      tenantA,
      summary.runId,
    ]);
    expect(run.rows[0]!.manifest.policy.incentiveGrossUpRate).toBe('0.0075');
  });

  it('emits no gross-up line for a tenant with the default policy', async () => {
    const { employeeId, summary } = await incentiveRun(tenantB, userB, locationB, {
      pf: false,
      esi: true,
      ptExempt: true,
    });
    const lines = await owner.query(
      `SELECT component_code FROM payroll_lines WHERE tenant_id = $1 AND run_id = $2 AND employee_id = $3`,
      [tenantB, summary.runId, employeeId],
    );
    expect(lines.rows.some((row) => row.component_code === 'INCENTIVE_GROSS_UP')).toBe(false);
    const statement = await owner.query(
      `SELECT result FROM payroll_statements WHERE tenant_id = $1 AND run_id = $2 AND employee_id = $3`,
      [tenantB, summary.runId, employeeId],
    );
    expect(
      (statement.rows[0]!.result.exceptions as any[]).some((e) => e.code === 'INCENTIVE_GROSS_UP_CONVENTION'),
    ).toBe(false);
    const run = await owner.query(`SELECT manifest FROM payroll_runs WHERE tenant_id = $1 AND id = $2`, [
      tenantB,
      summary.runId,
    ]);
    expect(run.rows[0]!.manifest.policy?.incentiveGrossUpRate).toBeUndefined();
  });
});
