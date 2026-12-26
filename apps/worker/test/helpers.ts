/**
 * Shared seeding helpers for the worker / orchestration integration tests.
 * All data is synthetic; every test tenant is purged in afterAll.
 */
import type pg from 'pg';
import { ENGINE_VERSION, type PayrollPolicy } from '@hrms/payroll-engine';
import { configurePgDateParsers } from '@hrms/payroll-runner';
import {
  computeAndPersistFrozenChunk,
  finalizeFrozenRun,
  freezeRunInputs,
  withFrozenSnapshotTransaction,
  type JobRunKind,
} from '../../../packages/payroll-runner/src/run-orchestration.js';
import { processNextJob, type WorkerDatabase } from '../src/main.js';

configurePgDateParsers();

export const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
export const APP_URL =
  process.env.APP_DATABASE_URL ?? 'postgres://hrms_app:hrms_app_dev_only@localhost:55432/hrms';
export const ACTOR_ID = '00000000-0000-4000-8000-000000000123';

export const DEFAULT_POLICY: PayrollPolicy = {
  lopModel: 'FIXED_DIVISOR',
  lopDivisor: 30,
  otDivisorDays: 26,
  otHoursPerDay: 8,
  otMultiplier: '2',
  wageFloorEnabled: true,
  gratuityProvisionRate: '0.0481',
  bonusProvisionRate: '0.0833',
  minimumNetPaise: null,
};

const COMPONENTS = [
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
];

export interface SeedEmployeeSpec {
  code: string;
  basicPaise?: string;
  specialPaise?: string;
  tds?: boolean;
  state?: string;
}

export interface SeededTenant {
  tenantId: string;
  entityId: string;
  locationId: string;
  periodId: string;
  periodStart: string;
  periodEnd: string;
  employeeIds: string[];
}

export async function provisionTestTenant(
  owner: pg.Client,
  prefix: string,
): Promise<string> {
  const name = `it_${prefix}_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const { rows } = await owner.query<{ id: string }>(`SELECT provision_tenant($1) AS id`, [name]);
  return rows[0]!.id;
}

export async function seedTenant(
  owner: pg.Client,
  opts: {
    prefix: string;
    employees: SeedEmployeeSpec[];
    periodStart?: string;
    periodEnd?: string;
    financialYear?: string;
  },
): Promise<SeededTenant> {
  const periodStart = opts.periodStart ?? '2026-11-01';
  const periodEnd = opts.periodEnd ?? '2026-11-30';
  const financialYear =
    opts.financialYear ?? `${Number(periodStart.slice(0, 4))}-${String((Number(periodStart.slice(0, 4)) + 1) % 100).padStart(2, '0')}`;
  const tenantId = await provisionTestTenant(owner, opts.prefix);
  const entityId = (
    await owner.query<{ id: string }>(
      `INSERT INTO legal_entities (tenant_id, name) VALUES ($1, $2) RETURNING id`,
      [tenantId, `${opts.prefix} Ltd`],
    )
  ).rows[0]!.id;
  const locationId = (
    await owner.query<{ id: string }>(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code)
       VALUES ($1, $2, $3, 'MH') RETURNING id`,
      [tenantId, entityId, `${opts.prefix} Mumbai`],
    )
  ).rows[0]!.id;
  const structureId = (
    await owner.query<{ id: string }>(
      `INSERT INTO salary_structures (tenant_id, name, status)
       VALUES ($1, $2, 'PUBLISHED') RETURNING id`,
      [tenantId, `${opts.prefix} Standard`],
    )
  ).rows[0]!.id;

  const employeeIds: string[] = [];
  for (const spec of opts.employees) {
    const basic = spec.basicPaise ?? '1500000';
    const special = spec.specialPaise ?? '900000';
    const empId = (
      await owner.query<{ id: string }>(
        `INSERT INTO employees
           (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags)
         VALUES ($1, $2, $3, '1992-06-01', 'MALE', '2021-03-01', $4,
                 '{"pf": true, "pfEps": true, "esi": false, "gratuityEligible": true, "bonusDaysWorkedInYear": 240}'::jsonb)
         RETURNING id`,
        [tenantId, spec.code, `Synthetic ${spec.code}`, locationId],
      )
    ).rows[0]!.id;
    employeeIds.push(empId);
    await owner.query(
      `INSERT INTO employee_salary_versions
         (tenant_id, employee_id, structure_id, ctc_paisa, components, valid_from)
       VALUES ($1, $2, $3, $4, $5::jsonb, '2020-01-01')`,
      [
        tenantId,
        empId,
        structureId,
        (BigInt(basic) + BigInt(special)) * 12n,
        JSON.stringify({
          components: COMPONENTS,
          monthly: { BASIC: basic, SPECIAL_ALLOWANCE: special },
        }),
      ],
    );
    if (spec.tds === true) {
      await owner.query(
        `INSERT INTO tds_declarations
           (tenant_id, employee_id, regime, financial_year, annual_claims, deductions, valid_from)
         VALUES ($1, $2, 'NEW', $3, '{}'::jsonb, '{}'::jsonb, $4::date)`,
        [tenantId, empId, financialYear, `${financialYear.slice(0, 4)}-04-01`],
      );
    }
  }

  // Attendance for every employee across the period (Sundays weekly off).
  await owner.query(
    `INSERT INTO attendance_days
       (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version)
     SELECT e.tenant_id, e.id, gs.d::date,
            CASE WHEN extract(dow FROM gs.d) = 0 THEN 'WEEKLY_OFF' ELSE 'PRESENT' END,
            CASE WHEN extract(dow FROM gs.d) = 0 THEN 0 ELSE 480 END,
            0, 'test'
       FROM employees e
       CROSS JOIN generate_series($2::date, $3::date, '1 day') AS gs(d)
      WHERE e.tenant_id = $1`,
    [tenantId, periodStart, periodEnd],
  );

  const periodId = (
    await owner.query<{ id: string }>(
      `INSERT INTO payroll_periods (tenant_id, year, month, start_date, end_date, period_key)
       VALUES ($1, $2, $3, $4::date, $5::date, $6)
       RETURNING id`,
      [
        tenantId,
        Number(periodStart.slice(0, 4)),
        Number(periodStart.slice(5, 7)),
        periodStart,
        periodEnd,
        `${periodStart}/${periodEnd}`,
      ],
    )
  ).rows[0]!.id;

  return { tenantId, entityId, locationId, periodId, periodStart, periodEnd, employeeIds };
}

export async function insertRun(
  owner: pg.Client,
  args: {
    tenantId: string;
    periodId: string;
    entityId: string;
    runKind?: string;
    chunkSize?: number | null;
    createdBy?: string | null;
    status?: string;
  },
): Promise<string> {
  return (
    await owner.query<{ id: string }>(
      `INSERT INTO payroll_runs
         (tenant_id, period_id, entity_id, status, engine_version, run_kind,
          total_employee_count, computed_employee_count, chunk_size, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, 0, 0, $7, $8)
       RETURNING id`,
      [
        args.tenantId,
        args.periodId,
        args.entityId,
        args.status ?? 'COMPUTING',
        ENGINE_VERSION,
        args.runKind ?? 'REGULAR',
        args.chunkSize ?? null,
        args.createdBy === undefined ? ACTOR_ID : args.createdBy,
      ],
    )
  ).rows[0]!.id;
}

export async function voidRun(owner: pg.Client, runId: string): Promise<void> {
  await owner.query(
    `UPDATE payroll_runs SET status = 'VOIDED', voided_at = now() WHERE id = $1 AND status NOT IN ('VOIDED','LOCKED','APPROVED')`,
    [runId],
  );
}

export async function insertJob(
  owner: pg.Client,
  args: { tenantId: string; queue: string; payload: Record<string, unknown> },
): Promise<string> {
  return (
    await owner.query<{ id: string }>(
      `INSERT INTO jobs (tenant_id, queue, payload) VALUES ($1, $2, $3::jsonb) RETURNING id`,
      [args.tenantId, args.queue, JSON.stringify(args.payload)],
    )
  ).rows[0]!.id;
}

/** The sync/server side of the shared frozen pipeline (one transaction). */
export async function runSyncFrozen(
  owner: pg.Client,
  args: {
    tenantId: string;
    periodId: string;
    entityId: string;
    employeeIds: readonly string[];
    periodStart: string;
    periodEnd: string;
    financialYear?: string;
    policy?: PayrollPolicy;
    runKind?: string;
    chunkSize?: number | null;
    hashVersion?: 1 | 2;
  },
): Promise<{ runId: string }> {
  const runId = await insertRun(owner, {
    tenantId: args.tenantId,
    periodId: args.periodId,
    entityId: args.entityId,
    chunkSize: args.chunkSize ?? null,
    runKind: args.runKind ?? 'REGULAR',
  });
  await withFrozenSnapshotTransaction(APP_URL, args.tenantId, async (client) => {
    const frozen = await freezeRunInputs(client, {
      tenantId: args.tenantId,
      runId,
      employeeIds: args.employeeIds,
      period: {
        periodStart: args.periodStart,
        periodEnd: args.periodEnd,
        financialYear: args.financialYear,
      },
      policy: args.policy ?? DEFAULT_POLICY,
      runKind: (args.runKind ?? 'REGULAR') as JobRunKind,
      settlementInputs: [],
      engineVersion: ENGINE_VERSION,
      ...(args.hashVersion !== undefined ? { hashVersion: args.hashVersion } : {}),
    });
    if (args.chunkSize && args.chunkSize > 0) {
      for (let offset = 0; offset < frozen.employeeIds.length; offset += args.chunkSize) {
        await computeAndPersistFrozenChunk(client, {
          tenantId: args.tenantId,
          runId,
          employeeIds: frozen.employeeIds.slice(offset, offset + args.chunkSize),
        });
      }
    } else {
      await computeAndPersistFrozenChunk(client, {
        tenantId: args.tenantId,
        runId,
        employeeIds: frozen.employeeIds,
      });
    }
    await finalizeFrozenRun(client, {
      tenantId: args.tenantId,
      runId,
      actorId: ACTOR_ID,
    });
  });
  return { runId };
}

/** Drive the real worker until the run reaches COMPUTED (or FAILED). */
export async function runWorkerUntilDone(
  db: WorkerDatabase,
  owner: pg.Client,
  tenantId: string,
  runId: string,
  maxSteps = 120,
): Promise<string> {
  for (let step = 0; step < maxSteps; step++) {
    const statusRow = await owner.query<{ status: string }>(
      `SELECT status FROM payroll_runs WHERE tenant_id = $1 AND id = $2`,
      [tenantId, runId],
    );
    const status = statusRow.rows[0]?.status ?? '';
    if (status === 'COMPUTED' || status === 'FAILED') return status;
    const processed = await processNextJob(db);
    if (!processed) await new Promise((resolve) => setTimeout(resolve, 3));
  }
  const finalStatus = await owner.query<{ status: string }>(
    `SELECT status FROM payroll_runs WHERE tenant_id = $1 AND id = $2`,
    [tenantId, runId],
  );
  return finalStatus.rows[0]?.status ?? '';
}

export interface RunMoneySnapshot {
  statements: Array<{
    employee_id: string;
    gross_paisa: string;
    deductions_paisa: string;
    net_paisa: string;
    employer_cost_paisa: string;
    output_hash: string;
    input_hash: string | null;
    result: Record<string, unknown> | null;
  }>;
  lines: Array<{
    employee_id: string;
    component_code: string;
    kind: string;
    amount_paisa: string;
    seq: number;
    rule_pack_versions: unknown;
  }>;
  obligations: Array<{ employee_id: string; amount_paisa: string; status: string }>;
  tds: Array<{
    employee_id: string;
    fy: string;
    regime: string;
    taxable_paisa: string;
    tax_paisa: string;
    ytd_tax_paisa: string;
    detail: Record<string, unknown>;
  }>;
  run: {
    status: string;
    snapshot_hash: string | null;
    result_hash: string | null;
    input_hash: string | null;
    hash_version: number;
    pf_admin_top_up_paisa: string;
    lwf_employer_min_top_up_paisa: string;
    manifest: Record<string, unknown> | null;
  };
}

export async function readRunMoney(
  owner: pg.Client,
  tenantId: string,
  runId: string,
): Promise<RunMoneySnapshot> {
  const run = (
    await owner.query<RunMoneySnapshot['run']>(
      `SELECT status, snapshot_hash, result_hash, input_hash, hash_version::int AS hash_version,
              coalesce(pf_admin_top_up_paisa, 0)::text AS pf_admin_top_up_paisa,
              coalesce(lwf_employer_min_top_up_paisa, 0)::text AS lwf_employer_min_top_up_paisa,
              manifest
         FROM payroll_runs WHERE tenant_id = $1 AND id = $2`,
      [tenantId, runId],
    )
  ).rows[0]!;
  const statements = (
    await owner.query<RunMoneySnapshot['statements'][number]>(
      `SELECT employee_id, gross_paisa::text AS gross_paisa, deductions_paisa::text AS deductions_paisa,
              net_paisa::text AS net_paisa, employer_cost_paisa::text AS employer_cost_paisa,
              output_hash, input_hash, result
         FROM payroll_statements
        WHERE tenant_id = $1 AND run_id = $2
        ORDER BY employee_id`,
      [tenantId, runId],
    )
  ).rows;
  const lines = (
    await owner.query<RunMoneySnapshot['lines'][number]>(
      `SELECT employee_id, component_code, kind, amount_paisa::text AS amount_paisa, seq, rule_pack_versions
         FROM payroll_lines
        WHERE tenant_id = $1 AND run_id = $2
        ORDER BY employee_id, seq`,
      [tenantId, runId],
    )
  ).rows;
  const obligations = (
    await owner.query<RunMoneySnapshot['obligations'][number]>(
      `SELECT employee_id, amount_paisa::text AS amount_paisa, status
         FROM payment_obligations
        WHERE tenant_id = $1 AND run_id = $2
        ORDER BY employee_id`,
      [tenantId, runId],
    )
  ).rows;
  const tds = (
    await owner.query<RunMoneySnapshot['tds'][number]>(
      `SELECT employee_id, fy, regime, taxable_paisa::text AS taxable_paisa,
              tax_paisa::text AS tax_paisa, ytd_tax_paisa::text AS ytd_tax_paisa, detail
         FROM tds_ledger
        WHERE tenant_id = $1 AND run_id = $2
        ORDER BY employee_id`,
      [tenantId, runId],
    )
  ).rows;
  return { statements, lines, obligations, tds, run };
}
