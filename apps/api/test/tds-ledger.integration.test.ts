/**
 * THE TDS LEDGER WRITER AND THE YTD IT CARRIES FORWARD.
 *
 * Before this slice `tds_ledger` had a reader (the Form 16 / Form 130
 * certificate) and no writer, and the payroll assembler hard-coded prior-month
 * YTD to zero. These tests prove, on real payroll runs against Postgres:
 *
 *   1. a computed run appends ONE ledger row per employee with the engine's
 *      own figures (`taxable_paisa` is the projected annual taxable income,
 *      `tax_paisa` the month's TDS, `ytd_tax_paisa` the cumulative figure,
 *      `detail` the monthly taxable salary after exemptions and the PT);
 *   2. a replay of the same run adds nothing, and the database itself refuses
 *      a second ledger row for the same (run, employee);
 *   3. the NEXT month's snapshot reads the ledger: `ytdTaxablePaise`,
 *      `ytdTdsPaise` and `ytdPtPaise` carry forward, the annual projection is
 *      unchanged, and the monthly instalment is spread over what is left
 *      after what was already deducted;
 *   4. the WORKER path writes the same ledger row (it persists chunk outputs
 *      itself and does not call persistRunOutput), and a re-claimed job adds
 *      nothing;
 *   5. a recomputed period appends a second run's row (the ledger is
 *      append-only), and the certificate reads ONE figure per period - the
 *      latest run's - instead of adding both.
 *
 * Requires: docker compose -f db/docker-compose.yml up -d
 *           npm run db:migrate
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { AppModule } from '../src/app.module.js';
import { WorkerDatabase, processNextJob } from '../../worker/src/main.js';
import { testUserId } from './test-ids.js';

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const APP_URL =
  process.env.APP_DATABASE_URL ?? 'postgres://hrms_app:hrms_app_dev_only@localhost:55432/hrms';

const owner = new pg.Client({ connectionString: OWNER_URL });
const QUEUE = `payroll.run.tdsledger.${Date.now()}.${Math.floor(Math.random() * 1e6)}`;
process.env.PAYROLL_QUEUE = QUEUE;
const workerDb = new WorkerDatabase(APP_URL, { queue: QUEUE });

let app: INestApplication;
let baseUrl: string;
let tenantId: string;
let entityId: string;
let locationId: string;
let employeeId: string;
let USER_PREPARER: string;
let USER_SELF: string;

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
  monthly: { BASIC: '9000000', SPECIAL_ALLOWANCE: '6000000' },
};

async function call(
  path: string,
  options: { method?: string; userId?: string; roles?: string[]; body?: unknown } = {},
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-tenant-id': tenantId,
  };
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

async function seedAttendance(year: number, month: number, days: number): Promise<void> {
  for (let day = 1; day <= days; day++) {
    const date = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    await owner.query(
      `INSERT INTO attendance_days
         (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version)
       VALUES ($1, $2, $3, $4, $5, 0, 'test')`,
      [tenantId, employeeId, date, day <= 22 ? 'PRESENT' : 'WEEKLY_OFF', day <= 22 ? 480 : 0],
    );
  }
}

interface LineRow {
  amount_paisa: string;
  trace: Record<string, any>;
}

async function runLine(runId: string, code: string): Promise<LineRow | null> {
  const { rows } = await owner.query<LineRow>(
    `SELECT amount_paisa::text AS amount_paisa, trace
       FROM payroll_lines
      WHERE tenant_id = $1 AND run_id = $2 AND employee_id = $3 AND component_code = $4
      ORDER BY seq
      LIMIT 1`,
    [tenantId, runId, employeeId, code],
  );
  return rows[0] ?? null;
}

interface LedgerDbRow {
  id: string;
  fy: string;
  period_id: string;
  run_id: string;
  regime: string;
  taxable_paisa: string;
  tax_paisa: string;
  ytd_tax_paisa: string;
  detail: Record<string, any>;
}

async function ledgerRowsForRun(runId: string): Promise<LedgerDbRow[]> {
  const { rows } = await owner.query<LedgerDbRow>(
    `SELECT id::text AS id, fy, period_id, run_id, regime,
            taxable_paisa::text AS taxable_paisa,
            tax_paisa::text AS tax_paisa,
            ytd_tax_paisa::text AS ytd_tax_paisa,
            detail
       FROM tds_ledger
      WHERE tenant_id = $1 AND employee_id = $2 AND run_id = $3
      ORDER BY id`,
    [tenantId, employeeId, runId],
  );
  return rows;
}

async function snapshotTds(runId: string): Promise<Record<string, string>> {
  const { rows } = await owner.query<{ tds: Record<string, string> | null }>(
    `SELECT payload->'tds' AS tds
       FROM payroll_inputs_snapshot
      WHERE tenant_id = $1 AND run_id = $2 AND employee_id = $3 AND input_rev = 1`,
    [tenantId, runId, employeeId],
  );
  return rows[0]?.tds ?? {};
}

/**
 * The engine's monthly instalment: (annual tax - already deducted) / remaining
 * months, rounded to the nearest rupee, HALF UP, never below zero.
 */
function expectedMonthlyTds(annualTaxPaise: string, alreadyDeductedPaise: string, remaining: bigint): bigint {
  const annual = BigInt(annualTaxPaise);
  const already = BigInt(alreadyDeductedPaise);
  if (annual <= already) return 0n;
  const diff = annual - already;
  const rupees = (diff + 50n * remaining) / (100n * remaining);
  return rupees * 100n;
}

let aprilRunId: string;
let aprilTdsPaise: bigint;
let aprilPtPaise: bigint;
let aprilMonthlyTaxablePaise: string;
let aprilAnnualTaxPaise: string;

let mayRunId: string;
let mayTdsPaise: bigint;
let mayPtPaise: bigint;
let mayMonthlyTaxablePaise: string;

let juneRunId: string;
let juneTdsPaise: bigint;

beforeAll(async () => {
  await owner.connect();
  tenantId = (
    await owner.query(`SELECT provision_tenant($1) AS id`, [`it_tds_ledger_${Date.now()}`])
  ).rows[0].id;

  USER_PREPARER = testUserId(tenantId, 1);
  USER_SELF = testUserId(tenantId, 2);

  for (const [id, email, name] of [
    [USER_PREPARER, 'preparer@test.com', 'Preparer Person'],
    [USER_SELF, 'anita@test.com', 'Anita Desai'],
  ] as const) {
    await owner.query(
      `INSERT INTO users (tenant_id, id, full_name, email) VALUES ($1, $2, $3, $4)`,
      [tenantId, id, name, email],
    );
  }
  await owner.query(`INSERT INTO memberships (tenant_id, user_id, roles) VALUES ($1,$2,$3)`, [
    tenantId,
    USER_PREPARER,
    ['payroll.run'],
  ]);

  entityId = (
    await owner.query(
      `INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'Ledger Ltd') RETURNING id`,
      [tenantId],
    )
  ).rows[0].id;
  locationId = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code)
       VALUES ($1, $2, 'Mumbai', 'MH') RETURNING id`,
      [tenantId, entityId],
    )
  ).rows[0].id;

  employeeId = (
    await owner.query(
      `INSERT INTO employees
         (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags)
       VALUES ($1, 'TL-1', 'Anita Desai', '1990-01-01', 'FEMALE', '2024-04-01', $2,
               '{"pf": false, "esi": false, "gratuityEligible": false, "bonusDaysWorkedInYear": 240}'::jsonb)
       RETURNING id`,
      [tenantId, locationId],
    )
  ).rows[0].id;
  await owner.query(
    `INSERT INTO memberships (tenant_id, user_id, employee_id, roles) VALUES ($1,$2,$3,'{}')`,
    [tenantId, USER_SELF, employeeId],
  );

  const structure = (
    await owner.query(
      `INSERT INTO salary_structures (tenant_id, name, status)
       VALUES ($1, 'Ledger Standard', 'PUBLISHED') RETURNING id`,
      [tenantId],
    )
  ).rows[0].id;
  await owner.query(
    `INSERT INTO employee_salary_versions
       (tenant_id, employee_id, structure_id, ctc_paisa, components, valid_from)
     VALUES ($1, $2, $3, 1800000, $4::jsonb, '2026-01-01')`,
    [tenantId, employeeId, structure, JSON.stringify(COMPONENTS)],
  );

  await seedAttendance(2026, 4, 30);
  await seedAttendance(2026, 5, 31);
  await seedAttendance(2026, 6, 30);

  await owner.query(
    `INSERT INTO tds_declarations
       (tenant_id, employee_id, regime, valid_from, financial_year, children_count, annual_claims, deductions,
        previous_employer_income_paisa, previous_employer_tds_paisa, annual_employer_nps_paisa)
     VALUES ($1, $2, 'NEW', '2026-04-01', '2026-27', 0, '{}'::jsonb, '{}'::jsonb, 0, 0, 0)`,
    [tenantId, employeeId],
  );

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 120_000);

afterAll(async () => {
  await app?.close();
  await workerDb.close();
  await owner.query('SELECT purge_tenant($1)', [tenantId]).catch(() => undefined);
  await owner.end();
}, 120_000);

describe('the TDS ledger is written by the run and carried into the next month', () => {
  it('april: the synchronous run appends one ledger row with the engine figures', async () => {
    const created = await call('/v1/payroll/runs?sync=true', {
      method: 'POST',
      userId: USER_PREPARER,
      roles: ['payroll.run'],
      body: {
        period: { periodStart: '2026-04-01', periodEnd: '2026-04-30', financialYear: '2026-27' },
        employeeIds: [employeeId],
      },
    });
    expect(created.status).toBe(201);
    expect(created.json.status).toBe('COMPUTED');
    aprilRunId = created.json.runId;

    const tds = await runLine(aprilRunId, 'TDS');
    expect(tds).not.toBeNull();
    aprilTdsPaise = BigInt(tds!.amount_paisa);
    expect(aprilTdsPaise).toBeGreaterThan(0n);
    expect(tds!.trace.inputs.ytdTdsPaise).toBe('0');

    const pt = await runLine(aprilRunId, 'PT');
    aprilPtPaise = pt ? BigInt(pt.amount_paisa) : 0n;
    aprilMonthlyTaxablePaise = tds!.trace.inputs.currentMonthTaxablePaise as string;
    aprilAnnualTaxPaise = tds!.trace.inputs.annualTaxPaise as string;

    const ledger = await ledgerRowsForRun(aprilRunId);
    expect(ledger).toHaveLength(1);
    const row = ledger[0]!;
    expect(row.fy).toBe('2026-27');
    expect(row.regime).toBe('NEW');
    expect(row.tax_paisa).toBe(aprilTdsPaise.toString());
    expect(row.ytd_tax_paisa).toBe(aprilTdsPaise.toString());
    expect(row.taxable_paisa).toBe(tds!.trace.inputs.taxableIncomePaise);
    expect(row.detail.monthlyTaxablePaise).toBe(aprilMonthlyTaxablePaise);
    expect(row.detail.ptPaise).toBe(aprilPtPaise.toString());
    expect(row.detail.monthsElapsedBefore).toBe(0);
    expect(row.detail.ytdTaxableBeforePaise).toBe('0');
    expect(row.detail.ytdTdsBeforePaise).toBe('0');

    // April is the first month of the financial year: the year's projected
    // taxable income is twelve times the month's taxable salary.
    expect(BigInt(tds!.trace.inputs.projectedTaxableSalaryPaise)).toBe(
      BigInt(aprilMonthlyTaxablePaise) * 12n,
    );
  });

  it('a replayed run adds nothing, and the database refuses a duplicate ledger row', async () => {
    const replay = await call('/v1/payroll/runs?sync=true', {
      method: 'POST',
      userId: USER_PREPARER,
      roles: ['payroll.run'],
      body: {
        period: { periodStart: '2026-04-01', periodEnd: '2026-04-30', financialYear: '2026-27' },
        employeeIds: [employeeId],
      },
    });
    expect(replay.status).toBe(201);
    expect(replay.json.runId).toBe(aprilRunId);
    expect(await ledgerRowsForRun(aprilRunId)).toHaveLength(1);

    // Even a direct insert cannot put a second row on the same run: the unique
    // index backs the writer's ON CONFLICT DO NOTHING.
    await expect(
      owner.query(
        `INSERT INTO tds_ledger
           (tenant_id, employee_id, fy, period_id, run_id, regime, taxable_paisa, tax_paisa, ytd_tax_paisa)
         SELECT tenant_id, employee_id, fy, period_id, run_id, regime, taxable_paisa, tax_paisa, ytd_tax_paisa
           FROM tds_ledger
          WHERE tenant_id = $1 AND run_id = $2`,
        [tenantId, aprilRunId],
      ),
    ).rejects.toMatchObject({ code: '23505', constraint: 'tds_ledger_run_employee_uidx' });

    expect(await ledgerRowsForRun(aprilRunId)).toHaveLength(1);
  });

  it('may: the snapshot carries April forward from the ledger and the instalment uses it', async () => {
    const created = await call('/v1/payroll/runs?sync=true', {
      method: 'POST',
      userId: USER_PREPARER,
      roles: ['payroll.run'],
      body: {
        period: { periodStart: '2026-05-01', periodEnd: '2026-05-31', financialYear: '2026-27' },
        employeeIds: [employeeId],
      },
    });
    expect(created.status).toBe(201);
    expect(created.json.status).toBe('COMPUTED');
    mayRunId = created.json.runId;
    expect(mayRunId).not.toBe(aprilRunId);

    // The snapshot the engine received carries April's ledger figures.
    const snapshot = await snapshotTds(mayRunId);
    expect(snapshot.ytdTaxablePaise).toBe(aprilMonthlyTaxablePaise);
    expect(snapshot.ytdTdsPaise).toBe(aprilTdsPaise.toString());
    expect(snapshot.ytdPtPaise).toBe(aprilPtPaise.toString());

    const tds = await runLine(mayRunId, 'TDS');
    expect(tds).not.toBeNull();
    mayTdsPaise = BigInt(tds!.amount_paisa);
    mayMonthlyTaxablePaise = tds!.trace.inputs.currentMonthTaxablePaise as string;
    expect(tds!.trace.inputs.ytdTdsPaise).toBe(aprilTdsPaise.toString());
    expect(tds!.trace.inputs.monthsElapsedBefore).toBe(1);

    // With the YTD taxable salary carried forward the annual projection is the
    // SAME as April's (twelve months at the same salary). Without it the
    // projection would only cover the remaining eleven months.
    expect(tds!.trace.inputs.annualTaxPaise).toBe(aprilAnnualTaxPaise);
    expect(tds!.trace.inputs.projectedTaxableSalaryPaise).toBe(
      (BigInt(aprilMonthlyTaxablePaise) * 12n).toString(),
    );
    // The instalment spreads the year's remaining tax over the 11 months left.
    expect(mayTdsPaise).toBe(
      expectedMonthlyTds(aprilAnnualTaxPaise, aprilTdsPaise.toString(), 11n),
    );
    // The old zero-YTD behaviour would have spread the whole tax over 11 months.
    expect(mayTdsPaise).not.toBe(expectedMonthlyTds(aprilAnnualTaxPaise, '0', 11n));

    const pt = await runLine(mayRunId, 'PT');
    mayPtPaise = pt ? BigInt(pt.amount_paisa) : 0n;

    const ledger = await ledgerRowsForRun(mayRunId);
    expect(ledger).toHaveLength(1);
    const row = ledger[0]!;
    expect(row.fy).toBe('2026-27');
    expect(row.tax_paisa).toBe(mayTdsPaise.toString());
    expect(row.ytd_tax_paisa).toBe((aprilTdsPaise + mayTdsPaise).toString());
    expect(row.taxable_paisa).toBe(tds!.trace.inputs.taxableIncomePaise);
    expect(row.detail.monthlyTaxablePaise).toBe(mayMonthlyTaxablePaise);
    expect(row.detail.ptPaise).toBe(mayPtPaise.toString());
    expect(row.detail.monthsElapsedBefore).toBe(1);
    expect(row.detail.ytdTaxableBeforePaise).toBe(aprilMonthlyTaxablePaise);
    expect(row.detail.ytdTdsBeforePaise).toBe(aprilTdsPaise.toString());
  });

  it('june: the WORKER path writes the same ledger row, and a re-claimed job adds nothing', async () => {
    const created = await call('/v1/payroll/runs', {
      method: 'POST',
      userId: USER_PREPARER,
      roles: ['payroll.run'],
      body: {
        period: { periodStart: '2026-06-01', periodEnd: '2026-06-30', financialYear: '2026-27' },
        employeeIds: [employeeId],
      },
    });
    expect(created.status).toBe(201);
    expect(created.json.status).toBe('COMPUTING');
    juneRunId = created.json.runId;

    for (let i = 0; i < 10; i++) {
      const status = await owner.query<{ status: string }>(
        `SELECT status FROM payroll_runs WHERE tenant_id = $1 AND id = $2`,
        [tenantId, juneRunId],
      );
      if (status.rows[0]?.status === 'COMPUTED') break;
      await processNextJob(workerDb);
    }
    const run = await owner.query<{ status: string }>(
      `SELECT status FROM payroll_runs WHERE tenant_id = $1 AND id = $2`,
      [tenantId, juneRunId],
    );
    expect(run.rows[0]?.status).toBe('COMPUTED');

    const snapshot = await snapshotTds(juneRunId);
    expect(snapshot.ytdTaxablePaise).toBe(
      (BigInt(aprilMonthlyTaxablePaise) + BigInt(mayMonthlyTaxablePaise)).toString(),
    );
    expect(snapshot.ytdTdsPaise).toBe((aprilTdsPaise + mayTdsPaise).toString());
    expect(snapshot.ytdPtPaise).toBe((aprilPtPaise + mayPtPaise).toString());

    const tds = await runLine(juneRunId, 'TDS');
    expect(tds).not.toBeNull();
    juneTdsPaise = BigInt(tds!.amount_paisa);
    expect(tds!.trace.inputs.ytdTdsPaise).toBe((aprilTdsPaise + mayTdsPaise).toString());
    expect(tds!.trace.inputs.monthsElapsedBefore).toBe(2);
    expect(tds!.trace.inputs.annualTaxPaise).toBe(aprilAnnualTaxPaise);
    expect(juneTdsPaise).toBe(
      expectedMonthlyTds(aprilAnnualTaxPaise, (aprilTdsPaise + mayTdsPaise).toString(), 10n),
    );

    const ledger = await ledgerRowsForRun(juneRunId);
    expect(ledger).toHaveLength(1);
    const row = ledger[0]!;
    expect(row.tax_paisa).toBe(juneTdsPaise.toString());
    expect(row.ytd_tax_paisa).toBe((aprilTdsPaise + mayTdsPaise + juneTdsPaise).toString());
    expect(row.taxable_paisa).toBe(tds!.trace.inputs.taxableIncomePaise);
    expect(row.detail.monthlyTaxablePaise).toBe(tds!.trace.inputs.currentMonthTaxablePaise);
    expect(row.detail.ytdTaxableBeforePaise).toBe(
      (BigInt(aprilMonthlyTaxablePaise) + BigInt(mayMonthlyTaxablePaise)).toString(),
    );
    expect(row.detail.ytdTdsBeforePaise).toBe((aprilTdsPaise + mayTdsPaise).toString());
    expect(row.detail.monthsElapsedBefore).toBe(2);

    // Re-claim a job for the already-COMPUTED run: the worker returns early
    // and must not append a second ledger row.
    await owner.query(
      `INSERT INTO jobs (tenant_id, queue, payload) VALUES ($1, $2, $3::jsonb)`,
      [
        tenantId,
        QUEUE,
        JSON.stringify({
          runId: juneRunId,
          period: { periodStart: '2026-06-01', periodEnd: '2026-06-30', financialYear: '2026-27' },
          employeeIds: [],
        }),
      ],
    );
    await processNextJob(workerDb);
    expect(await ledgerRowsForRun(juneRunId)).toHaveLength(1);
  });

  it('a recomputed period keeps the latest run in the certificate, not the sum of both', async () => {
    // A revised salary from April onwards, and a second April run (a different
    // run kind -> a different request, the same period).
    await owner.query(
      `UPDATE employee_salary_versions SET valid_to = '2026-03-31'
        WHERE tenant_id = $1 AND employee_id = $2 AND valid_from = '2026-01-01'`,
      [tenantId, employeeId],
    );
    const structure = (
      await owner.query(`SELECT id FROM salary_structures WHERE tenant_id = $1 LIMIT 1`, [tenantId])
    ).rows[0].id;
    await owner.query(
      `INSERT INTO employee_salary_versions
         (tenant_id, employee_id, structure_id, ctc_paisa, components, valid_from)
       VALUES ($1, $2, $3, 2160000, $4::jsonb, '2026-04-01')`,
      [
        tenantId,
        employeeId,
        structure,
        JSON.stringify({
          ...COMPONENTS,
          monthly: { BASIC: '12000000', SPECIAL_ALLOWANCE: '6000000' },
        }),
      ],
    );

    const recomputed = await call('/v1/payroll/runs?sync=true', {
      method: 'POST',
      userId: USER_PREPARER,
      roles: ['payroll.run'],
      body: {
        period: { periodStart: '2026-04-01', periodEnd: '2026-04-30', financialYear: '2026-27' },
        employeeIds: [employeeId],
        runKind: 'OFF_CYCLE',
      },
    });
    expect(recomputed.status).toBe(201);
    expect(recomputed.json.status).toBe('COMPUTED');
    const aprilRecomputeRunId = recomputed.json.runId;
    expect(aprilRecomputeRunId).not.toBe(aprilRunId);

    const recomputedTdsLine = await runLine(aprilRecomputeRunId, 'TDS');
    expect(recomputedTdsLine).not.toBeNull();
    const recomputedTds = BigInt(recomputedTdsLine!.amount_paisa);
    expect(recomputedTds).toBeGreaterThan(aprilTdsPaise);

    // The ledger is append-only: both April runs have their row.
    const allRows = await owner.query<{ run_id: string; period_id: string }>(
      `SELECT run_id, period_id FROM tds_ledger
        WHERE tenant_id = $1 AND employee_id = $2 AND fy = '2026-27' ORDER BY id`,
      [tenantId, employeeId],
    );
    expect(allRows.rows).toHaveLength(4);
    expect(new Set(allRows.rows.map((row) => row.period_id)).size).toBe(3);
    expect(allRows.rows.filter((row) => row.run_id === aprilRunId)).toHaveLength(1);
    expect(allRows.rows.filter((row) => row.run_id === aprilRecomputeRunId)).toHaveLength(1);

    // The Form 130 certificate reads ONE figure per period: the latest run's.
    const certificate = await call('/v1/self/tds-form16?financialYear=2026-27', {
      userId: USER_SELF,
    });
    expect(certificate.status).toBe(200);
    expect(certificate.json.formLabel).toBe('Form 130');
    expect(certificate.json.ledger.source).toBe('TDS_LEDGER');
    expect(certificate.json.ledger.periods).toBe(3);

    const totalTds = recomputedTds + mayTdsPaise + juneTdsPaise;
    expect(certificate.json.totals.tdsPaise).toBe(totalTds.toString());
    expect(certificate.json.quarters[0].label).toBe('Q1 (Apr - Jun)');
    expect(certificate.json.quarters[0].tdsPaise).toBe(totalTds.toString());

    const gross = await owner.query<{ run_id: string; gross_paisa: string }>(
      `SELECT run_id, gross_paisa::text AS gross_paisa
         FROM payroll_statements
        WHERE tenant_id = $1 AND employee_id = $2 AND run_id = ANY($3::uuid[])`,
      [tenantId, employeeId, [aprilRecomputeRunId, mayRunId, juneRunId]],
    );
    const totalSalary = gross.rows.reduce((sum, row) => sum + BigInt(row.gross_paisa), 0n);
    expect(certificate.json.totals.salaryPaise).toBe(totalSalary.toString());

    const juneLedger = await ledgerRowsForRun(juneRunId);
    expect(certificate.json.taxableIncomePaise).toBe(juneLedger[0]!.taxable_paisa);
  });
});
