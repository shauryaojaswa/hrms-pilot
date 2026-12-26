/**
 * End-to-end API test against the LIVE Postgres 17 container.
 *
 * It proves the whole chain: provision two tenants → seed one tenant's
 * employee, salary version and attendance → run payroll through the HTTP API →
 * check the money lines landed in the database → and prove the OTHER tenant
 * cannot see the run at all.
 *
 * Requires: docker compose -f db/docker-compose.yml up -d
 *           npm run db:migrate
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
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
let employeeA: string;

// Cognito `sub` values are uuids; the guard rejects anything else.
let USER_1: string;
let USER_2: string;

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
  options: { method?: string; tenantId?: string; userId?: string; roles?: string[]; body?: unknown } = {},
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (options.tenantId) headers['x-tenant-id'] = options.tenantId;
  if (options.userId) headers['x-user-id'] = options.userId;
  if (options.roles) headers['x-roles'] = options.roles.join(',');
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  return { status: response.status, json: text.length > 0 ? JSON.parse(text) : null };
}

/**
 * The warning codes a run carries. Every one of them has to be acknowledged
 * before the run can be approved: the server refuses an approval that does
 * not carry the acknowledgement.
 */
async function warningCodesFor(runId: string): Promise<string[]> {
  const detail = await call(`/v1/payroll/runs/${runId}`, {
    tenantId: tenantA,
    userId: USER_1,
    roles: ['payroll.view'],
  });
  const list = detail.json?.run?.warnings ?? detail.json?.warnings ?? [];
  return [...new Set(list.map((w: any) => String(w.code)))] as string[];
}

async function cleanupTenant(tenantId: string): Promise<void> {
  // Append-only tables reject plain DELETEs. purge_tenant() is the sanctioned
  // path and only accepts test-prefixed tenants.
  await owner.query('SELECT purge_tenant($1)', [tenantId]);
}
beforeAll(async () => {
  await owner.connect();

  tenantA = (await owner.query(`SELECT provision_tenant('it_tenant_a') AS id`)).rows[0].id;
  // This file's own users, derived from the tenant: no two test files claim
  // the same id, so they cannot quietly interfere with each other.
  USER_1 = testUserId(tenantA, 1);
  USER_2 = testUserId(tenantA, 2);
  tenantB = (await owner.query(`SELECT provision_tenant('it_tenant_b') AS id`)).rows[0].id;

  // Seed tenant A: entity → location (Maharashtra) → employee → salary version → attendance.
  const entity = (
    await owner.query(
      `INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'IT Pvt Ltd') RETURNING id`,
      [tenantA],
    )
  ).rows[0].id;
  const location = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code)
       VALUES ($1, $2, 'IT Mumbai', 'MH') RETURNING id`,
      [tenantA, entity],
    )
  ).rows[0].id;
  employeeA = (
    await owner.query(
      `INSERT INTO employees
         (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags)
       VALUES ($1, 'IT-E1', 'Integration Test Employee', '1990-01-01', 'MALE', '2020-01-01', $2,
               '{"pf": true, "pfEps": true, "esi": false, "gratuityEligible": true, "bonusDaysWorkedInYear": 240}'::jsonb)
       RETURNING id`,
      [tenantA, location],
    )
  ).rows[0].id;
  const structure = (
    await owner.query(
      `INSERT INTO salary_structures (tenant_id, name, status)
       VALUES ($1, 'IT Standard', 'PUBLISHED') RETURNING id`,
      [tenantA],
    )
  ).rows[0].id;
  await owner.query(
    `INSERT INTO employee_salary_versions
       (tenant_id, employee_id, structure_id, ctc_paisa, components, valid_from)
     VALUES ($1, $2, $3, 2400000, $4::jsonb, '2026-01-01')`,
    [tenantA, employeeA, structure, JSON.stringify(COMPONENTS)],
  );

  // Every day of each test month on the sheet (present up to day 22, weekly
  // off after), so a full calendar month is fully covered.
  for (const month of ['2026-10', '2026-11']) {
  const lastDay = new Date(Date.UTC(2026, Number(month.slice(5, 7)), 0)).getUTCDate();
  for (let day = 1; day <= lastDay; day++) {
    const date = `${month}-${String(day).padStart(2, '0')}`;
    const status = day <= 22 ? 'PRESENT' : 'WEEKLY_OFF';
    await owner.query(
      `INSERT INTO attendance_days
         (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version)
       VALUES ($1, $2, $3, $4, $5, 0, 'test')`,
      [tenantA, employeeA, date, status, status === 'PRESENT' ? 480 : 0],
    );
  }
  }

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 60_000);

afterAll(async () => {
  await app?.close();
  await cleanupTenant(tenantA);
  await cleanupTenant(tenantB);
  await owner.end();
}, 60_000);

describe('payroll API', () => {
  it('rejects a request with no tenant context', async () => {
    const response = await call('/v1/payroll/runs?sync=true', { method: 'POST', body: {} });
    expect(response.status).toBe(401);
  });

  it('rejects a request whose tenant id is not a uuid', async () => {
    const response = await call('/v1/payroll/runs?sync=true', {
      method: 'POST',
      tenantId: 'not-a-uuid',
      userId: USER_1,
      roles: ['payroll.run'],
      body: {},
    });
    expect(response.status).toBe(401);
  });

  it('computes and persists a run for the tenant', async () => {
    const response = await call('/v1/payroll/runs?sync=true', {
      method: 'POST',
      tenantId: tenantA,
      userId: USER_1,
      roles: ['payroll.run'],
      body: {
        period: { periodStart: '2026-11-01', periodEnd: '2026-11-30', financialYear: '2026-27' },
        employeeIds: [employeeA],
      },
    });

    expect(response.status).toBe(201);
    const run = response.json;
    expect(run.employeeCount).toBe(1);
    expect(run.totalGrossPaise).toBe('2400000'); // ₹15,000 + ₹9,000
    expect(run.status).toBe('COMPUTED');
    expect(run.runHash).toBeTruthy();

    // Gross = sum of earning lines; net = gross − deductions.
    const detail = await call(`/v1/payroll/runs/${run.runId}`, {
      tenantId: tenantA,
      userId: USER_1,
      roles: ['payroll.view', 'payroll.run'],
    });
    expect(detail.status).toBe(200);

    const earnings = detail.json.lines
      .filter((line: any) => line.kind === 'EARNING')
      .reduce((total: number, line: any) => total + Number(line.amount_paisa), 0);
    expect(earnings).toBe(2_400_000);

    const statement = detail.json.statements[0];
    expect(Number(statement.gross_paisa)).toBe(2_400_000);
    expect(Number(statement.net_paisa)).toBe(
      Number(statement.gross_paisa) - Number(statement.deductions_paisa),
    );

    // Maharashtra professional tax on ₹24,000 gross = ₹200.
    const pt = detail.json.lines.find((line: any) => line.component_code === 'PT');
    expect(Number(pt.amount_paisa)).toBe(20_000);

    // The frozen input snapshot was stored with the engine's input hash.
    const snapshots = await owner.query(
      'SELECT hash FROM payroll_inputs_snapshot WHERE tenant_id = $1 AND run_id = $2',
      [tenantA, run.runId],
    );
    expect(snapshots.rows.length).toBe(1);
    expect(snapshots.rows[0].hash).toBeTruthy();
  });

  it('hides the run from the other tenant', async () => {
    const created = await call('/v1/payroll/runs?sync=true', {
      method: 'POST',
      tenantId: tenantA,
      userId: USER_1,
      roles: ['payroll.run'],
      body: {
        period: { periodStart: '2026-11-01', periodEnd: '2026-11-30', financialYear: '2026-27' },
        employeeIds: [employeeA],
      },
    });
    const runId = created.json.runId;

    const foreign = await call(`/v1/payroll/runs/${runId}`, {
      tenantId: tenantB,
      userId: USER_2,
      roles: ['payroll.view', 'payroll.run'],
    });
    expect(foreign.status).toBe(404);
  });

  it('enforces maker-checker on approval', async () => {
    const created = await call('/v1/payroll/runs?sync=true', {
      method: 'POST',
      tenantId: tenantA,
      userId: USER_1,
      roles: ['payroll.run'],
      body: {
        period: { periodStart: '2026-11-01', periodEnd: '2026-11-30', financialYear: '2026-27' },
        employeeIds: [employeeA],
      },
    });
    const runId = created.json.runId;

    // The creator cannot approve their own run.
    const selfApprove = await call(`/v1/payroll/runs/${runId}/approve`, {
      method: 'POST',
      tenantId: tenantA,
      userId: USER_1,
      roles: ['payroll.approve'],
    });
    expect(selfApprove.status).toBe(400);

    // Warnings have to be acknowledged: an approval that does not carry the
    // acknowledgement is refused, whatever the approver's role.
    const warningCodes = await warningCodesFor(runId);
    if (warningCodes.length > 0) {
      const unacknowledged = await call(`/v1/payroll/runs/${runId}/approve`, {
        method: 'POST',
        tenantId: tenantA,
        userId: USER_2,
        roles: ['payroll.approve'],
      });
      expect(unacknowledged.status).toBe(400);
      expect(String(unacknowledged.json?.message ?? '')).toMatch(/acknowledge/i);
    }

    // A second user can.
    const approve = await call(`/v1/payroll/runs/${runId}/approve`, {
      method: 'POST',
      tenantId: tenantA,
      userId: USER_2,
      roles: ['payroll.approve'],
      body: { acknowledgedWarnings: warningCodes },
    });
    expect(approve.status, JSON.stringify(approve.json)).toBe(201);
    expect(approve.json.status).toBe('APPROVED');

    // And the approval is in the audit trail.
    const audit = await owner.query(
      `SELECT action FROM audit_log WHERE tenant_id = $1 AND entity_id = $2 ORDER BY id`,
      [tenantA, runId],
    );
    const actions = audit.rows.map((row: any) => row.action);
    expect(actions).toContain('payroll.run.computed');
    expect(actions).toContain('payroll.run.approved');
  });

  it('rejects a caller without the required role', async () => {
    const response = await call('/v1/payroll/runs?sync=true', {
      method: 'POST',
      tenantId: tenantA,
      userId: USER_1,
      // Deliberately missing payroll.run — the run endpoint must refuse it.
      roles: ['payroll.view'],
      body: {
        period: { periodStart: '2026-11-01', periodEnd: '2026-11-30', financialYear: '2026-27' },
        employeeIds: [employeeA],
      },
    });
    expect(response.status).toBe(403);
  });

  it('locks an approved run and refuses to lock an unapproved one', async () => {
    const created = await call('/v1/payroll/runs?sync=true', {
      method: 'POST',
      tenantId: tenantA,
      userId: USER_1,
      roles: ['payroll.run'],
      body: {
        period: { periodStart: '2026-10-01', periodEnd: '2026-10-31', financialYear: '2026-27' },
        employeeIds: [employeeA],
      },
    });
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    const runId = created.json.runId;

    // A run that has not been approved cannot be locked.
    const earlyLock = await call(`/v1/payroll/runs/${runId}/lock`, {
      method: 'POST',
      tenantId: tenantA,
      userId: USER_2,
      roles: ['payroll.approve'],
    });
    expect(earlyLock.status).toBe(400);

    // A second user approves it, then it locks.
    const warningCodes = await warningCodesFor(runId);
    const approved = await call(`/v1/payroll/runs/${runId}/approve`, {
      method: 'POST',
      tenantId: tenantA,
      userId: USER_2,
      roles: ['payroll.approve'],
      body: { acknowledgedWarnings: warningCodes },
    });
    expect(approved.status, JSON.stringify(approved.json)).toBe(201);
    expect(approved.json.status).toBe('APPROVED');

    const locked = await call(`/v1/payroll/runs/${runId}/lock`, {
      method: 'POST',
      tenantId: tenantA,
      userId: USER_2,
      roles: ['payroll.approve'],
    });
    expect(locked.status, JSON.stringify(locked.json)).toBe(201);
    expect(locked.json.status).toBe('LOCKED');
  });

  it('serves the effective rule-packs for the tenant', async () => {
    const response = await call('/v1/rule-packs?code=PT&state=MH', {
      tenantId: tenantA,
      userId: USER_1,
      roles: ['payroll.view', 'payroll.run'],
    });
    expect(response.status).toBe(200);
    expect(response.json.count).toBeGreaterThan(0);
    expect(response.json.packs.every((pack: any) => pack.code === 'PT')).toBe(true);
  });

  it('a tenant rule-pack replaces the platform pack in a real payroll run', async () => {
    // Before: platform Maharashtra PT on ₹24,000 = ₹200.
    const before = await call('/v1/payroll/preview', {
      method: 'POST',
      tenantId: tenantA,
      userId: USER_1,
      roles: ['payroll.view', 'payroll.run'],
      body: {
        period: { periodStart: '2026-11-01', periodEnd: '2026-11-30', financialYear: '2026-27' },
        employeeIds: [employeeA],
      },
    });
    const ptBefore = before.json.results[0].lines.find((line: any) => line.code === 'PT');
    expect(ptBefore.amountPaise).toBe('20000');

    // Publish a tenant override: flat ₹300 for everyone in MH (maker = caller, checker = USER_2).
    const proposed = await call('/v1/rule-packs', {
      method: 'POST',
      tenantId: tenantA,
      userId: USER_1,
      roles: ['payroll.rules.publish'],
      body: {
        code: 'PT',
        state: 'MH',
        version: 'tenant-mh-flat-300',
        effectiveFrom: '2026-01-01',
        notes: ['Integration test override.'],
        payload: {
          variants: [
            {
              gender: null,
              ageMinYears: null,
              ageMaxYears: null,
              frequency: 'MONTHLY',
              chargeMonths: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
              basis: 'GROSS',
              slabBasis: 'MONTHLY',
              monthOverride: null,
              slabs: [{ minPaise: '0', maxPaise: null, amountPaise: '30000' }],
            },
          ],
        },
      },
    });
    expect(proposed.status, JSON.stringify(proposed.json)).toBe(201);
    expect(proposed.json.status).toBe('PENDING_APPROVAL');

    // A pack is never applied until a DIFFERENT authenticated user approves it.
    const published = await call(`/v1/rule-packs/requests/${proposed.json.requestId}/approve`, {
      method: 'POST',
      tenantId: tenantA,
      userId: USER_2,
      roles: ['payroll.rules.publish'],
    });
    expect(published.status).toBe(201);
    expect(published.json.status).toBe('PUBLISHED');

    // Interval-aware replacement (F-02): tenant and platform intervals are
    // pairwise disjoint (never stacked), and the override interval covers Nov 2026.
    const listed = await call('/v1/rule-packs?code=PT&state=MH', {
      tenantId: tenantA,
      userId: USER_1,
      roles: ['payroll.view', 'payroll.run'],
    });
    const packs = listed.json.packs as Array<{ version: string; effectiveFrom: string; effectiveTo: string | null }>;
    expect(packs.map((pack) => pack.version)).toContain('tenant-mh-flat-300');
    const sortedPacks = [...packs].sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom));
    for (let i = 1; i < sortedPacks.length; i++) {
      const prevTo = sortedPacks[i - 1]!.effectiveTo ?? '9999-12-31';
      expect(sortedPacks[i]!.effectiveFrom > prevTo).toBe(true);
    }
    const coveringNov = packs.filter(
      (p) => p.effectiveFrom <= '2026-11-15' && (p.effectiveTo === null || p.effectiveTo >= '2026-11-15'),
    );
    expect(coveringNov.map((p) => p.version)).toEqual(['tenant-mh-flat-300']);

    // And the payroll uses it.
    const after = await call('/v1/payroll/preview', {
      method: 'POST',
      tenantId: tenantA,
      userId: USER_1,
      roles: ['payroll.view', 'payroll.run'],
      body: {
        period: { periodStart: '2026-11-01', periodEnd: '2026-11-30', financialYear: '2026-27' },
        employeeIds: [employeeA],
      },
    });
    const ptAfter = after.json.results[0].lines.find((line: any) => line.code === 'PT');
    expect(ptAfter.amountPaise).toBe('30000');
  });

  it('refuses self-approval of a proposed rule-pack', async () => {
    const proposed = await call('/v1/rule-packs', {
      method: 'POST',
      tenantId: tenantA,
      userId: USER_1,
      roles: ['payroll.rules.publish'],
      body: {
        code: 'PT',
        state: 'MH',
        version: 'self-approved',
        effectiveFrom: '2026-01-01',
        payload: {
          variants: [
            {
              gender: null,
              ageMinYears: null,
              ageMaxYears: null,
              frequency: 'MONTHLY',
              chargeMonths: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
              basis: 'GROSS',
              slabBasis: 'MONTHLY',
              monthOverride: null,
              slabs: [{ minPaise: '0', maxPaise: null, amountPaise: '30000' }],
            },
          ],
        },
      },
    });
    expect(proposed.status, JSON.stringify(proposed.json)).toBe(201);

    const selfApprove = await call(`/v1/rule-packs/requests/${proposed.json.requestId}/approve`, {
      method: 'POST',
      tenantId: tenantA,
      userId: USER_1,
      roles: ['payroll.rules.publish'],
    });
    expect(selfApprove.status).toBe(400);
  });

  it('creates a top-level department when the parent is null', async () => {
    // The UI sends parentId: null for a department with no parent. Refusing
    // null made it impossible to create a top-level department through the UI.
    const name = `Top level ${Date.now()}`;
    const created = await call('/v1/departments', {
      method: 'POST',
      tenantId: tenantA,
      userId: USER_1,
      roles: ['hr.write'],
      body: { name, parentId: null },
    });
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    expect(created.json.name).toBe(name);
    expect(created.json.parentId ?? null).toBeNull();

    // A parent that is not a uuid is still refused.
    const bad = await call('/v1/departments', {
      method: 'POST',
      tenantId: tenantA,
      userId: USER_1,
      roles: ['hr.write'],
      body: { name: `Bad parent ${Date.now()}`, parentId: 'not-a-uuid' },
    });
    expect(bad.status).toBe(400);
  });

  it('reports health without a tenant context', async () => {
    const live = await call('/health');
    expect(live.status).toBe(200);
    const ready = await call('/health/ready');
    expect(ready.status).toBe(200);
  });
});
