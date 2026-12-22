/**
 * THE NOTIFICATION PRODUCERS, END TO END.
 *
 * The dispatcher, the templates and the outbox were built and tested; this
 * file proves the events now actually reach them:
 *
 *   - PAYROLL_READY_FOR_APPROVAL fires when a run becomes COMPUTED, on the
 *     synchronous API path and on the worker path, tells every approver and
 *     NOT the preparer (maker-checker), queues one message per approver (the
 *     dedup key includes the recipient), dedupes a retry, and a notification
 *     that cannot be queued never fails a computed run.
 *   - DECLARATION_WINDOW OPEN is broadcast to every employee with a portal
 *     account when the employer opens the window, and carries the closing
 *     date only when one was recorded - never an invented one. A past
 *     closing date is refused.
 *   - DECLARATION_WINDOW CLOSING fires once per employee when the planned
 *     closing date is within seven days.
 *   - DOCUMENT_PENDING fires for each required document an active employee
 *     with a portal account has not uploaded, repeats once per ISO week, and
 *     stops as soon as the document is on file.
 *
 * Requires: docker compose -f db/docker-compose.yml up -d
 *           npm run db:migrate
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { AppModule } from '../src/app.module.js';
import { DatabaseService } from '../src/db/database.service.js';
import { PayrollService } from '../src/payroll/payroll.service.js';
import { RulePacksService } from '../src/rule-packs/rule-packs.service.js';
import { NotificationDispatcher } from '../src/notifications/notification-dispatcher.js';
import {
  createNotificationDispatcher,
  notifyPayrollReadyForApproval,
  sweepNotificationReminders,
} from '../src/notifications/notification-producers.js';
import { formatDay } from '../src/notifications/notification-text.js';
import { todayInIndia } from '../src/tds/tds-declaration.validation.js';
import type { TenantContext } from '../src/tenancy/tenant-context.js';
import { WorkerDatabase, processNextJob } from '../../worker/src/main.js';
import { testUserId } from './test-ids.js';

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const APP_URL =
  process.env.APP_DATABASE_URL ?? 'postgres://hrms_app:hrms_app_dev_only@localhost:55432/hrms';

const owner = new pg.Client({ connectionString: OWNER_URL });
const QUEUE = `payroll.run.notifproducers.${Date.now()}.${Math.floor(Math.random() * 1e6)}`;
process.env.PAYROLL_QUEUE = QUEUE;
const workerDb = new WorkerDatabase(APP_URL, { queue: QUEUE });
const workerDispatcher = createNotificationDispatcher(workerDb);

let app: INestApplication;
let baseUrl: string;
let tenantId: string;

let PREPARER: string;
let APPROVER_1: string;
let APPROVER_2: string;
let HR_ADMIN: string;
let EMP1_USER: string;
let EMP2_USER: string;
let employee1: string;
let employee2: string;
let employee3: string;
let entityId: string;
let approvedRunId: string;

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
  options: {
    method?: string;
    userId?: string;
    roles?: string[];
    body?: unknown;
  } = {},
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

async function notificationRows(
  filter: { template?: string; idempotencyLike?: string } = {},
): Promise<
  {
    id: string;
    recipient: string;
    subject: string;
    body: string;
    template: string;
    status: string;
    idempotency_key: string;
  }[]
> {
  const params: unknown[] = [tenantId];
  let sql = `SELECT id, recipient, subject, body, template, status, idempotency_key
               FROM notifications
              WHERE tenant_id = $1`;
  if (filter.template) {
    params.push(filter.template);
    sql += ` AND template = $${params.length}`;
  }
  if (filter.idempotencyLike) {
    params.push(filter.idempotencyLike);
    sql += ` AND idempotency_key LIKE $${params.length}`;
  }
  sql += ' ORDER BY created_at, id';
  const { rows } = await owner.query(sql, params);
  return rows;
}

async function seedAttendance(year: number, month: number, days: number): Promise<void> {
  for (let day = 1; day <= days; day++) {
    const date = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    await owner.query(
      `INSERT INTO attendance_days
         (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version)
       VALUES ($1, $2, $3, $4, $5, 0, 'test')`,
      [tenantId, employee1, date, day <= 22 ? 'PRESENT' : 'WEEKLY_OFF', day <= 22 ? 480 : 0],
    );
  }
}

async function periodFor(year: number, month: number, days: number): Promise<string> {
  const pad = String(month).padStart(2, '0');
  const existing = await owner.query<{ id: string }>(
    `SELECT id FROM payroll_periods WHERE tenant_id = $1 AND year = $2 AND month = $3`,
    [tenantId, year, month],
  );
  if (existing.rows[0]) return existing.rows[0].id;
  return (
    await owner.query<{ id: string }>(
      `INSERT INTO payroll_periods (tenant_id, year, month, start_date, end_date)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [tenantId, year, month, `${year}-${pad}-01`, `${year}-${pad}-${String(days).padStart(2, '0')}`],
    )
  ).rows[0]!.id;
}

beforeAll(async () => {
  await owner.connect();
  tenantId = (
    await owner.query(`SELECT provision_tenant($1) AS id`, [`it_notif_producers_${Date.now()}`])
  ).rows[0].id;

  PREPARER = testUserId(tenantId, 1);
  APPROVER_1 = testUserId(tenantId, 2);
  APPROVER_2 = testUserId(tenantId, 3);
  HR_ADMIN = testUserId(tenantId, 4);
  EMP1_USER = testUserId(tenantId, 5);
  EMP2_USER = testUserId(tenantId, 6);

  for (const [id, email, name] of [
    [PREPARER, 'preparer@test.com', 'Preparer Person'],
    [APPROVER_1, 'approver1@test.com', 'Approver One'],
    [APPROVER_2, 'approver2@test.com', 'Approver Two'],
    [HR_ADMIN, 'hr@test.com', 'HR Admin'],
    [EMP1_USER, 'emp1@test.com', 'Anita Desai'],
    [EMP2_USER, 'emp2@test.com', 'Bhola Nair'],
  ] as const) {
    await owner.query(
      `INSERT INTO users (tenant_id, id, full_name, email) VALUES ($1, $2, $3, $4)`,
      [tenantId, id, name, email],
    );
  }
  await owner.query(`INSERT INTO memberships (tenant_id, user_id, roles) VALUES ($1,$2,$3)`, [
    tenantId,
    PREPARER,
    ['payroll.run', 'payroll.view'],
  ]);
  await owner.query(`INSERT INTO memberships (tenant_id, user_id, roles) VALUES ($1,$2,$3)`, [
    tenantId,
    APPROVER_1,
    ['payroll.approve', 'payroll.view'],
  ]);
  await owner.query(`INSERT INTO memberships (tenant_id, user_id, roles) VALUES ($1,$2,$3)`, [
    tenantId,
    APPROVER_2,
    ['payroll.approve'],
  ]);
  await owner.query(`INSERT INTO memberships (tenant_id, user_id, roles) VALUES ($1,$2,$3)`, [
    tenantId,
    HR_ADMIN,
    ['hr.view', 'hr.write'],
  ]);

  entityId = (
    await owner.query(
      `INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'Producers Ltd') RETURNING id`,
      [tenantId],
    )
  ).rows[0].id;
  const location = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code)
       VALUES ($1, $2, 'Pune', 'MH') RETURNING id`,
      [tenantId, entityId],
    )
  ).rows[0].id;

  const insertEmployee = async (code: string, name: string, doj: string): Promise<string> =>
    (
      await owner.query(
        `INSERT INTO employees
           (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags)
         VALUES ($1, $2, $3, '1990-01-01', 'MALE', $4, $5,
                 '{"pf": true, "pfEps": true, "esi": false, "gratuityEligible": true, "bonusDaysWorkedInYear": 240}'::jsonb)
         RETURNING id`,
        [tenantId, code, name, doj, location],
      )
    ).rows[0].id;

  employee1 = await insertEmployee('NP-1', 'Anita Desai', '2024-04-01');
  employee2 = await insertEmployee('NP-2', 'Bhola Nair', '2025-04-01');
  // No portal account: has no way to be told, and a document reminder must
  // not invent a recipient for them.
  employee3 = await insertEmployee('NP-3', 'Chandra Iyer', '2023-04-01');

  await owner.query(
    `INSERT INTO memberships (tenant_id, user_id, employee_id, roles) VALUES ($1,$2,$3,'{}')`,
    [tenantId, EMP1_USER, employee1],
  );
  await owner.query(
    `INSERT INTO memberships (tenant_id, user_id, employee_id, roles) VALUES ($1,$2,$3,'{}')`,
    [tenantId, EMP2_USER, employee2],
  );

  // Payroll inputs for employee1: a salary structure and attendance for the
  // three months the API/worker compute paths will run.
  const structure = (
    await owner.query(
      `INSERT INTO salary_structures (tenant_id, name, status)
       VALUES ($1, 'Producers Standard', 'PUBLISHED') RETURNING id`,
      [tenantId],
    )
  ).rows[0].id;
  await owner.query(
    `INSERT INTO employee_salary_versions
       (tenant_id, employee_id, structure_id, ctc_paisa, components, valid_from)
     VALUES ($1, $2, $3, 2400000, $4::jsonb, '2026-01-01')`,
    [tenantId, employee1, structure, JSON.stringify(COMPONENTS)],
  );
  await seedAttendance(2026, 11, 30);
  await seedAttendance(2026, 12, 31);
  await seedAttendance(2027, 1, 31);

  // A COMPUTED run for the direct producer test (October 2026).
  const october = await periodFor(2026, 10, 31);
  approvedRunId = (
    await owner.query(
      `INSERT INTO payroll_runs (tenant_id, period_id, entity_id, status, engine_version, created_by)
       VALUES ($1, $2, $3, 'COMPUTED', 'test', $4) RETURNING id`,
      [tenantId, october, entityId, PREPARER],
    )
  ).rows[0].id;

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

const RUN_READY = 'PAYROLL_READY_FOR_APPROVAL';

describe('a computed payroll run tells the approvers, not the preparer', () => {
  it('queues one message per approver and dedupes a retried producer', async () => {
    const first = await notifyPayrollReadyForApproval(workerDispatcher, workerDb, {
      tenantId,
      runId: approvedRunId,
      blockers: 1,
      warnings: 2,
    });
    expect(first).toEqual({ recipients: 2, queued: 2 });

    const rows = await notificationRows({ template: RUN_READY });
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.recipient).sort()).toEqual([
      'approver1@test.com',
      'approver2@test.com',
    ]);
    // The preparer is an approver? No - and even a user who could approve is
    // never told about their own run.
    expect(rows.some((row) => row.recipient === 'preparer@test.com')).toBe(false);

    for (const row of rows) {
      expect(row.subject).toBe('Payroll for October 2026 is ready for approval');
      expect(row.body).toContain('Producers Ltd');
      expect(row.body).toContain('It was prepared by Preparer Person.');
      expect(row.body).toContain('There is 1 blocker to clear before it can be approved.');
      expect(row.body).toContain('There are 2 warnings to acknowledge.');
      expect(row.idempotency_key).toContain(approvedRunId);
    }
    // Same event, two recipients: two distinct rows and two distinct keys.
    expect(rows[0]!.idempotency_key).not.toBe(rows[1]!.idempotency_key);

    // The same event produced again lands on the same two rows.
    const retry = await notifyPayrollReadyForApproval(workerDispatcher, workerDb, {
      tenantId,
      runId: approvedRunId,
      blockers: 1,
      warnings: 2,
    });
    expect(retry).toEqual({ recipients: 2, queued: 0 });
    expect(await notificationRows({ template: RUN_READY })).toHaveLength(2);
  });

  it('fires on the synchronous API path when a run is computed, and a replay does not tell twice', async () => {
    const body = {
      period: { periodStart: '2026-11-01', periodEnd: '2026-11-30', financialYear: '2026-27' },
      employeeIds: [employee1],
    };
    const created = await call('/v1/payroll/runs?sync=true', {
      method: 'POST',
      userId: PREPARER,
      roles: ['payroll.run'],
      body,
    });
    expect(created.status).toBe(201);
    expect(created.json.status).toBe('COMPUTED');
    const runId = created.json.runId;

    const rows = await notificationRows({
      template: RUN_READY,
      idempotencyLike: `%:${runId}:%`,
    });
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.recipient).sort()).toEqual([
      'approver1@test.com',
      'approver2@test.com',
    ]);
    for (const row of rows) {
      expect(row.subject).toBe('Payroll for November 2026 is ready for approval');
      expect(row.body).toContain('Producers Ltd');
      expect(row.body).toContain('prepared by Preparer Person');
      // The zero blockers/warnings are not mentioned at all.
      expect(row.body).not.toContain('blocker');
    }

    // The idempotent replay returns the same run and must not queue again.
    const replay = await call('/v1/payroll/runs?sync=true', {
      method: 'POST',
      userId: PREPARER,
      roles: ['payroll.run'],
      body,
    });
    expect(replay.status).toBe(201);
    expect(replay.json.runId).toBe(runId);
    expect(
      await notificationRows({ template: RUN_READY, idempotencyLike: `%:${runId}:%` }),
    ).toHaveLength(2);
  });

  it('a notification that cannot be queued never fails a computed run', async () => {
    const db = app.get(DatabaseService);
    const rulePacks = app.get(RulePacksService);
    const exploding = {
      dispatch: async () => {
        throw new Error('notification store is down');
      },
      dispatchToEmployee: async () => {
        throw new Error('notification store is down');
      },
    } as unknown as NotificationDispatcher;
    const service = new PayrollService(db, rulePacks, exploding);
    const context: TenantContext = {
      tenantId,
      userId: PREPARER,
      roles: ['payroll.run'],
      actorKind: 'TENANT_USER',
      selfEmployeeId: null,
    };

    const summary = await service.createRun(context, {
      period: { periodStart: '2027-01-01', periodEnd: '2027-01-31', financialYear: '2026-27' },
      employeeIds: [employee1],
      sync: true,
    });
    expect(summary.status).toBe('COMPUTED');

    const stored = await owner.query<{ status: string }>(
      `SELECT status FROM payroll_runs WHERE tenant_id = $1 AND id = $2`,
      [tenantId, summary.runId],
    );
    expect(stored.rows[0]?.status).toBe('COMPUTED');
    expect(
      await notificationRows({ template: RUN_READY, idempotencyLike: `%:${summary.runId}:%` }),
    ).toHaveLength(0);
  });

  it('fires on the worker path when the background compute reaches COMPUTED', async () => {
    const december = await periodFor(2026, 12, 31);
    const runId = (
      await owner.query(
        `INSERT INTO payroll_runs
           (tenant_id, period_id, entity_id, status, engine_version, total_employee_count, chunk_size, created_by)
         VALUES ($1, $2, $3, 'COMPUTING', '0.2.0', 1, 25, $4) RETURNING id`,
        [tenantId, december, entityId, PREPARER],
      )
    ).rows[0].id;

    await owner.query(
      `INSERT INTO jobs (tenant_id, queue, payload) VALUES ($1, $2, $3::jsonb)`,
      [
        tenantId,
        QUEUE,
        JSON.stringify({
          runId,
          period: { periodStart: '2026-12-01', periodEnd: '2026-12-31', financialYear: '2026-27' },
          employeeIds: [employee1],
        }),
      ],
    );

    const processed = await processNextJob(workerDb);
    expect(processed).toBe(true);

    const run = await owner.query<{ status: string }>(
      `SELECT status FROM payroll_runs WHERE tenant_id = $1 AND id = $2`,
      [tenantId, runId],
    );
    expect(run.rows[0]?.status).toBe('COMPUTED');

    const rows = await notificationRows({
      template: RUN_READY,
      idempotencyLike: `%:${runId}:%`,
    });
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.recipient).sort()).toEqual([
      'approver1@test.com',
      'approver2@test.com',
    ]);
    expect(rows[0]!.subject).toBe('Payroll for December 2026 is ready for approval');
  });
});

const DECLARATION = 'DECLARATION_WINDOW';

describe('the declaration window tells the employees', () => {
  it('refuses a closing date in the past', async () => {
    const res = await call('/v1/tds/declaration-window/open', {
      method: 'POST',
      userId: HR_ADMIN,
      roles: ['hr.write'],
      body: { financialYear: '2026-27', closesOn: todayInIndia(new Date(Date.now() - 2 * 86_400_000)) },
    });
    expect(res.status).toBe(400);
    expect(String(res.json.message ?? res.json.error)).toMatch(/past/i);
    expect(await notificationRows({ template: DECLARATION })).toHaveLength(0);
  });

  it('opening without a closing date tells every portal employee and invents no date', async () => {
    const open = await call('/v1/tds/declaration-window/open', {
      method: 'POST',
      userId: HR_ADMIN,
      roles: ['hr.write'],
      body: { financialYear: '2026-27', note: 'collection for the year' },
    });
    expect(open.status).toBe(201);
    expect(open.json.status).toBe('OPEN');
    expect(open.json.closesOn).toBeNull();

    const rows = await notificationRows({ template: DECLARATION });
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.recipient).sort()).toEqual(['emp1@test.com', 'emp2@test.com']);
    for (const row of rows) {
      expect(row.subject).toBe('Tax declaration for financial year 2026-27 is open');
      expect(row.body).toContain('The tax declaration window for financial year 2026-27 is open.');
      expect(row.body).toContain('Your payroll team will tell you when it closes.');
      // No deadline was recorded, so no deadline is invented.
      expect(row.body).not.toMatch(/Declare your investments by/);
    }
    // The employee with no portal account is not addressed.
    expect(rows.some((row) => row.recipient === 'hr@test.com')).toBe(false);
  });

  it('opening with a closing date names it, and the CLOSING reminder fires once within seven days', async () => {
    const closed = await call('/v1/tds/declaration-window/close', {
      method: 'POST',
      userId: HR_ADMIN,
      roles: ['hr.write'],
      body: { financialYear: '2026-27' },
    });
    expect(closed.status).toBe(201);
    expect(closed.json.status).toBe('CLOSED');

    // A new opening: give it a distinct millisecond from the first one.
    await new Promise((resolve) => setTimeout(resolve, 5));
    const closesOn = todayInIndia(new Date(Date.now() + 5 * 86_400_000));
    const reopened = await call('/v1/tds/declaration-window/open', {
      method: 'POST',
      userId: HR_ADMIN,
      roles: ['hr.write'],
      body: { financialYear: '2026-27', closesOn },
    });
    expect(reopened.status).toBe(201);
    expect(reopened.json.status).toBe('OPEN');
    expect(reopened.json.closesOn).toBe(closesOn);

    const opened = (await notificationRows({ template: DECLARATION })).filter((row) =>
      row.body.includes('is open'),
    );
    const latestOpen = opened.slice(-2);
    expect(latestOpen).toHaveLength(2);
    expect(latestOpen.map((row) => row.recipient).sort()).toEqual([
      'emp1@test.com',
      'emp2@test.com',
    ]);
    for (const row of latestOpen) {
      expect(row.body).toContain(`Declare your investments by ${formatDay(closesOn)}.`);
    }

    // Seven-day reminder: the window closes in five days, so both employees
    // get ONE CLOSING message.
    const firstSweep = await sweepNotificationReminders(workerDispatcher, workerDb, {
      now: new Date(),
    });
    expect(firstSweep.errors).toBe(0);
    const closing = (await notificationRows({ template: DECLARATION })).filter((row) =>
      row.body.includes('closes on'),
    );
    expect(closing).toHaveLength(2);
    expect(closing.map((row) => row.recipient).sort()).toEqual([
      'emp1@test.com',
      'emp2@test.com',
    ]);
    for (const row of closing) {
      expect(row.subject).toBe(
        `Tax declaration for financial year 2026-27 closes on ${formatDay(closesOn)}`,
      );
      expect(row.body).toContain('The tax declaration window for financial year 2026-27 closes on');
    }

    // Running the sweep again queues nothing new.
    await sweepNotificationReminders(workerDispatcher, workerDb, { now: new Date() });
    expect(
      (await notificationRows({ template: DECLARATION })).filter((row) =>
        row.body.includes('closes on'),
      ),
    ).toHaveLength(2);

    // Eight days before the close, the reminder is not due yet.
    await sweepNotificationReminders(workerDispatcher, workerDb, {
      now: new Date(Date.now() - 3 * 86_400_000),
    });
    expect(
      (await notificationRows({ template: DECLARATION })).filter((row) =>
        row.body.includes('closes on'),
      ),
    ).toHaveLength(2);
  });
});

const DOCUMENT = 'DOCUMENT_PENDING';

describe('a missing document is reminded once a week', () => {
  it('tells each portal employee about each missing required document, and nobody without an account', async () => {
    await owner.query(
      `INSERT INTO document_requirements (tenant_id, document_type, label, required, active)
       VALUES ($1, 'AADHAAR', 'Aadhaar', true, true), ($1, 'PAN', 'PAN', true, true)`,
      [tenantId],
    );
    // Anita has uploaded Aadhaar; she is only missing PAN.
    await owner.query(
      `INSERT INTO employee_documents (tenant_id, employee_id, document_type, status, s3_key, sha256)
       VALUES ($1, $2, 'AADHAAR', 'UPLOADED', 'vault/anita-aadhaar.pdf', repeat('a', 64))`,
      [tenantId, employee1],
    );

    const base = new Date();
    const result = await sweepNotificationReminders(workerDispatcher, workerDb, { now: base });
    expect(result.errors).toBe(0);

    const rows = await notificationRows({ template: DOCUMENT });
    expect(rows).toHaveLength(3);
    const anita = rows.filter((row) => row.recipient === 'emp1@test.com');
    const bhola = rows.filter((row) => row.recipient === 'emp2@test.com');
    expect(anita).toHaveLength(1);
    expect(bhola).toHaveLength(2);
    expect(anita[0]!.subject).toBe('PAN is still pending');
    expect(anita[0]!.body).toContain('Your PAN has not been uploaded yet');
    expect(anita[0]!.body).toContain('It is due on 1 April 2024.');
    expect(bhola.map((row) => row.subject).sort()).toEqual([
      'Aadhaar is still pending',
      'PAN is still pending',
    ]);
    for (const row of bhola) {
      expect(row.body).toContain('It is due on 1 April 2025.');
    }
    // Chandra has no portal account (and HR is not an employee): nobody
    // invented a recipient.
    expect(rows.every((row) => ['emp1@test.com', 'emp2@test.com'].includes(row.recipient))).toBe(
      true,
    );
    expect(rows.some((row) => row.idempotency_key.includes(employee3))).toBe(false);

    // The same week's sweep again queues nothing new.
    await sweepNotificationReminders(workerDispatcher, workerDb, { now: base });
    expect(await notificationRows({ template: DOCUMENT })).toHaveLength(3);

    // Next week: Anita has now uploaded PAN, so only Bhola is reminded (twice).
    await owner.query(
      `INSERT INTO employee_documents (tenant_id, employee_id, document_type, status, s3_key, sha256)
       VALUES ($1, $2, 'PAN', 'UPLOADED', 'vault/anita-pan.pdf', repeat('b', 64))`,
      [tenantId, employee1],
    );
    const nextWeek = new Date(base.getTime() + 8 * 86_400_000);
    const second = await sweepNotificationReminders(workerDispatcher, workerDb, {
      now: nextWeek,
    });
    expect(second.errors).toBe(0);

    const after = await notificationRows({ template: DOCUMENT });
    expect(after).toHaveLength(5);
    expect(after.filter((row) => row.recipient === 'emp1@test.com')).toHaveLength(1);
    expect(after.filter((row) => row.recipient === 'emp2@test.com')).toHaveLength(4);
    // Each reminder carries its ISO week in the dedup key.
    const keys = new Set(after.map((row) => row.idempotency_key));
    expect(keys.size).toBe(5);
    for (const row of after) {
      expect(row.idempotency_key).toMatch(/^notif:DOCUMENT_PENDING:[^:]+:DOC:[A-Z_]+:WEEK:\d{4}-\d{2}-\d{2}:/);
    }
  });
});
