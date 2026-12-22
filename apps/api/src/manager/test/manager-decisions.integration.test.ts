/**
 * The bulk decision, end to end, against the live Postgres.
 *
 * What is proved here:
 *
 *   - ONE endpoint decides SEVERAL requests (leave requests and attendance
 *     corrections, in one call);
 *   - the call is IDEMPOTENT: the same `Idempotency-Key` with the same body
 *     replays the original answer and decides nothing a second time;
 *   - every decision is AUDITED in the same hash-chained trail as every
 *     other action, and so is the bulk action itself;
 *   - a decision OUTSIDE the caller's scope is REFUSED with a 403 that names
 *     the reason, decides NOTHING, and is audited;
 *   - a rejection without a reason is refused.
 *
 * Requires: docker compose -f db/docker-compose.yml up -d
 *           npm run db:migrate
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import { Module } from '@nestjs/common';
import type { INestApplication } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import pg from 'pg';
import { AuthModule } from '../../auth/auth.module.js';
import { AttendanceModule } from '../../attendance/attendance.module.js';
import { DatabaseModule } from '../../db/database.module.js';
import { IdempotencyModule } from '../../idempotency/idempotency.module.js';
import { LeaveModule } from '../../leave/leave.module.js';
import { NotificationsModule } from '../../notifications/notifications.module.js';
import { RateLimitModule } from '../../ratelimit/rate-limit.module.js';
import { SessionModule } from '../../session/session.module.js';
import { HttpExceptionFilter } from '../../common/error.filter.js';
import { ManagerModule } from '../manager.module.js';
import { testUserId } from '../../../test/test-ids.js';

/**
 * The application this file exercises.
 *
 * It is the manager's own world - the modules the manager's decisions touch -
 * rather than the whole application, so this file proves the manager's
 * workflow without depending on every other module being wired.
 */
@Module({
  imports: [
    DatabaseModule,
    IdempotencyModule,
    SessionModule,
    RateLimitModule,
    AuthModule,
    LeaveModule,
    AttendanceModule,
    NotificationsModule,
    ManagerModule,
  ],
  providers: [{ provide: APP_FILTER, useClass: HttpExceptionFilter }],
})
class ManagerTestModule {}

const OWNER_URL = process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const owner = new pg.Client({ connectionString: OWNER_URL });

let app: INestApplication;
let baseUrl: string;
let tenant: string;
let mgrA: string;
let mgrB: string;
let reportA: string;
let reportB: string;
let USER_MGRA: string;
let USER_MGRB: string;
let USER_ADMIN: string;
let USER_REQUESTER: string;
let leaveTypeId: string;

/** The two leave requests of manager A's report, and one of manager B's. */
let leaveOne: string;
let leaveTwo: string;
let leaveThree: string;
let leaveOfB: string;
let correction: string;

async function call(
  path: string,
  options: {
    method?: string;
    tenantId?: string;
    userId?: string;
    roles?: string[];
    body?: unknown;
    idempotencyKey?: string;
  } = {},
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (options.tenantId) headers['x-tenant-id'] = options.tenantId;
  if (options.userId) headers['x-user-id'] = options.userId;
  if (options.roles) headers['x-roles'] = options.roles.join(',');
  if (options.idempotencyKey) headers['idempotency-key'] = options.idempotencyKey;
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  return { status: response.status, json: text.length > 0 ? JSON.parse(text) : null };
}

async function auditCount(action: string): Promise<number> {
  const rows = await owner.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM audit_log WHERE tenant_id = $1 AND action = $2`,
    [tenant, action],
  );
  return Number(rows.rows[0]?.n ?? 0);
}

beforeAll(async () => {
  await owner.connect();
  tenant = (await owner.query(`SELECT provision_tenant('it_mgr_decisions') AS id`)).rows[0].id;
  USER_MGRA = testUserId(tenant, 1);
  USER_MGRB = testUserId(tenant, 2);
  USER_ADMIN = testUserId(tenant, 3);
  USER_REQUESTER = testUserId(tenant, 4);

  const entity = (
    await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'Ent') RETURNING id`, [tenant])
  ).rows[0].id;
  const loc = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'Loc','MH') RETURNING id`,
      [tenant, entity],
    )
  ).rows[0].id;

  const insertEmployee = async (code: string, name: string, manager: string | null) => {
    const row = await owner.query(
      `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, manager_id, statutory_flags)
       VALUES ($1,$2,$3,'1990-01-01','MALE','2020-01-01',$4,$5,'{}'::jsonb) RETURNING id`,
      [tenant, code, name, loc, manager],
    );
    return row.rows[0].id as string;
  };
  mgrA = await insertEmployee('MDA', 'Manager A', null);
  mgrB = await insertEmployee('MDB', 'Manager B', null);
  reportA = await insertEmployee('RDA', 'Report A', mgrA);
  reportB = await insertEmployee('RDB', 'Report B', mgrB);

  const insertUser = async (userId: string, fullName: string) => {
    await owner.query(
      `INSERT INTO users (id, tenant_id, email, full_name, status) VALUES ($1,$2,$3,$4,'ACTIVE') ON CONFLICT (id) DO NOTHING`,
      [userId, tenant, `${userId}@test.com`, fullName],
    );
  };
  await insertUser(USER_MGRA, 'Manager A');
  await insertUser(USER_MGRB, 'Manager B');
  await insertUser(USER_ADMIN, 'Tenant admin');
  await insertUser(USER_REQUESTER, 'The requester');

  // Manager A manages Report A; Manager B manages Report B. The requester is
  // bound to Report A, so the requester has an account of their own.
  await owner.query(
    `INSERT INTO memberships (tenant_id, user_id, employee_id, roles, scopes) VALUES ($1,$2,$3,$4,'{}'::jsonb)
     ON CONFLICT (tenant_id,user_id) DO UPDATE SET employee_id=EXCLUDED.employee_id, roles=EXCLUDED.roles`,
    [tenant, USER_MGRA, mgrA, ['hr.view', 'hr.write']],
  );
  await owner.query(
    `INSERT INTO memberships (tenant_id, user_id, employee_id, roles, scopes) VALUES ($1,$2,$3,$4,'{}'::jsonb)
     ON CONFLICT (tenant_id,user_id) DO UPDATE SET employee_id=EXCLUDED.employee_id, roles=EXCLUDED.roles`,
    [tenant, USER_MGRB, mgrB, ['hr.view', 'hr.write']],
  );
  await owner.query(
    `INSERT INTO memberships (tenant_id, user_id, roles, scopes) VALUES ($1,$2,$3,'{}'::jsonb)
     ON CONFLICT (tenant_id,user_id) DO UPDATE SET roles=EXCLUDED.roles`,
    [tenant, USER_ADMIN, ['hr.view', 'hr.write']],
  );
  await owner.query(
    `INSERT INTO memberships (tenant_id, user_id, employee_id, roles, scopes) VALUES ($1,$2,$3,$4,'{}'::jsonb)
     ON CONFLICT (tenant_id,user_id) DO UPDATE SET employee_id=EXCLUDED.employee_id, roles=EXCLUDED.roles`,
    [tenant, USER_REQUESTER, reportA, ['hr.view']],
  );

  leaveTypeId = (
    await owner.query(
      `INSERT INTO leave_types (tenant_id, code, name, is_paid) VALUES ($1,'CL','Casual leave',true) RETURNING id`,
      [tenant],
    )
  ).rows[0].id;
  for (const employee of [reportA, reportB]) {
    await owner.query(
      `INSERT INTO leave_ledger (tenant_id, employee_id, leave_type_id, day_date, qty, reference_type)
       VALUES ($1,$2,$3,'2026-04-01',10,'OPENING')`,
      [tenant, employee, leaveTypeId],
    );
  }

  const insertLeave = async (employee: string, start: string, end: string) => {
    const row = await owner.query(
      `INSERT INTO leave_requests (tenant_id, employee_id, leave_type_id, start_date, end_date, days, reason, requested_by, status)
       VALUES ($1,$2,$3,$4,$5,2,'Family function',$6,'PENDING') RETURNING id`,
      [tenant, employee, leaveTypeId, start, end, USER_REQUESTER],
    );
    return row.rows[0].id as string;
  };
  leaveOne = await insertLeave(reportA, '2026-04-01', '2026-04-02');
  leaveTwo = await insertLeave(reportA, '2026-04-06', '2026-04-07');
  leaveThree = await insertLeave(reportA, '2026-04-11', '2026-04-12');
  leaveOfB = await insertLeave(reportB, '2026-04-01', '2026-04-02');

  correction = (
    await owner.query(
      `INSERT INTO attendance_regularizations (tenant_id, employee_id, day_date, requested_status, requested_worked_minutes, requested_ot_minutes, reason, requested_by, status)
       VALUES ($1,$2,'2026-04-09','PRESENT',480,0,'The device did not record the punch',$3,'PENDING') RETURNING id`,
      [tenant, reportA, USER_REQUESTER],
    )
  ).rows[0].id;

  app = await NestFactory.create(ManagerTestModule, { logger: ['error'] });
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 120_000);

afterAll(async () => {
  await app?.close();
  await owner.query('SELECT purge_tenant($1)', [tenant]).catch(() => undefined);
  await owner.end();
}, 120_000);

describe('the manager inbox', () => {
  it('lists only this manager\'s own requests, grouped by kind', async () => {
    const res = await call('/v1/manager/approvals', {
      tenantId: tenant,
      userId: USER_MGRA,
      roles: ['hr.view', 'hr.write'],
    });
    expect(res.status).toBe(200);
    const ids = res.json.items.map((item: any) => item.id);
    expect(ids).toContain(leaveOne);
    expect(ids).toContain(leaveTwo);
    expect(ids).toContain(correction);
    expect(ids).not.toContain(leaveOfB);

    // Every item says what it is, in words, and whether it touches pay.
    const leave = res.json.items.find((item: any) => item.id === leaveOne);
    expect(leave.kindLabel).toBe('Leave requests');
    expect(leave.kindName).toBe('leave request');
    expect(leave.title).toBe('Casual leave');
    expect(leave.affectsPay).toBe(true);
    expect(typeof leave.affectsPayReason).toBe('string');
    expect(res.json.counts.pending).toBe(4);
  });
});

describe('the bulk decision', () => {
  it('decides several requests in one call, and audits every one of them', async () => {
    const res = await call('/v1/manager/decisions', {
      method: 'POST',
      tenantId: tenant,
      userId: USER_MGRA,
      roles: ['hr.view', 'hr.write'],
      idempotencyKey: 'bulk-one',
      body: {
        decisions: [
          { kind: 'leave', id: leaveOne, decision: 'APPROVE' },
          { kind: 'leave', id: leaveTwo, decision: 'APPROVE' },
          { kind: 'regularization', id: correction, decision: 'APPROVE' },
        ],
      },
    });
    expect(res.status).toBe(201);
    expect(res.json.decided).toHaveLength(3);
    expect(res.json.refused).toHaveLength(0);
    expect(res.json.summary).toMatchObject({ approved: 3, rejected: 0, refused: 0 });

    // The requests really are decided.
    const leaveRows = await owner.query(
      `SELECT status FROM leave_requests WHERE tenant_id = $1 AND id = ANY($2::uuid[])`,
      [tenant, [leaveOne, leaveTwo]],
    );
    expect(leaveRows.rows.every((row: any) => row.status === 'APPROVED')).toBe(true);
    const correctionRows = await owner.query(
      `SELECT status FROM attendance_regularizations WHERE tenant_id = $1 AND id = $2`,
      [tenant, correction],
    );
    expect(correctionRows.rows[0].status).toBe('APPROVED');

    // The trail has one row per decision, plus one row for the bulk action.
    expect(await auditCount('leave.request.approved')).toBe(2);
    expect(await auditCount('attendance.regularization.approved')).toBe(1);
    expect(await auditCount('manager.decision.bulk')).toBe(1);
  });

  it('the same Idempotency-Key replays the answer and decides nothing twice', async () => {
    const body = {
      decisions: [
        { kind: 'leave', id: leaveOne, decision: 'APPROVE' },
        { kind: 'leave', id: leaveTwo, decision: 'APPROVE' },
        { kind: 'regularization', id: correction, decision: 'APPROVE' },
      ],
    };
    const replay = await call('/v1/manager/decisions', {
      method: 'POST',
      tenantId: tenant,
      userId: USER_MGRA,
      roles: ['hr.view', 'hr.write'],
      idempotencyKey: 'bulk-one',
      body,
    });
    expect(replay.status).toBe(201);
    expect(replay.json.decided).toHaveLength(3);
    expect(replay.json.summary).toMatchObject({ approved: 3, rejected: 0, refused: 0 });

    // Nothing was decided a second time.
    expect(await auditCount('leave.request.approved')).toBe(2);
    expect(await auditCount('attendance.regularization.approved')).toBe(1);
    expect(await auditCount('manager.decision.bulk')).toBe(1);
    // And the replay itself is in the trail.
    expect(await auditCount('idempotency.replay')).toBe(1);
  });

  it('the same key with a different body is a conflict', async () => {
    const res = await call('/v1/manager/decisions', {
      method: 'POST',
      tenantId: tenant,
      userId: USER_MGRA,
      roles: ['hr.view', 'hr.write'],
      idempotencyKey: 'bulk-one',
      body: { decisions: [{ kind: 'leave', id: leaveOne, decision: 'REJECT', reason: 'Different' }] },
    });
    expect(res.status).toBe(409);
  });

  it('refuses a decision outside the manager\'s scope, decides nothing, and audits it', async () => {
    // Manager B tries to decide a request of Manager A's report.
    const res = await call('/v1/manager/decisions', {
      method: 'POST',
      tenantId: tenant,
      userId: USER_MGRB,
      roles: ['hr.view', 'hr.write'],
      body: { decisions: [{ kind: 'leave', id: leaveThree, decision: 'APPROVE' }] },
    });
    expect(res.status).toBe(403);
    expect(String(res.json?.message ?? '')).toMatch(/another manager/i);

    // Nothing was decided.
    const row = await owner.query(`SELECT status FROM leave_requests WHERE tenant_id = $1 AND id = $2`, [
      tenant,
      leaveThree,
    ]);
    expect(row.rows[0].status).toBe('PENDING');

    // And the refusal is in the trail.
    expect(await auditCount('manager.decision.refused')).toBe(1);
  });

  it('refuses a rejection without a reason', async () => {
    const res = await call('/v1/manager/decisions', {
      method: 'POST',
      tenantId: tenant,
      userId: USER_ADMIN,
      roles: ['hr.view', 'hr.write'],
      body: { decisions: [{ kind: 'leave', id: leaveOfB, decision: 'REJECT' }] },
    });
    expect(res.status).toBe(400);
    expect(String(res.json?.message ?? '')).toMatch(/reason/i);
  });

  it('rejects a request with a reason, and keeps the reason', async () => {
    const res = await call('/v1/manager/decisions', {
      method: 'POST',
      tenantId: tenant,
      userId: USER_ADMIN,
      roles: ['hr.view', 'hr.write'],
      body: {
        decisions: [{ kind: 'leave', id: leaveOfB, decision: 'REJECT', reason: 'The dates clash with the release week' }],
      },
    });
    expect(res.status).toBe(201);
    expect(res.json.summary).toMatchObject({ approved: 0, rejected: 1, refused: 0 });
    expect(await auditCount('leave.request.rejected')).toBe(1);

    // The reason is in the trail, with the decision.
    const note = await owner.query(
      `SELECT after->>'decisionNote' AS note FROM audit_log
        WHERE tenant_id = $1 AND action = 'leave.request.rejected' AND entity_id = $2`,
      [tenant, leaveOfB],
    );
    expect(note.rows[0].note).toBe('The dates clash with the release week');

    // And it is readable on the request itself, so the person who asked can
    // see why it was turned down.
    const list = await call('/v1/leave/requests', {
      tenantId: tenant,
      userId: USER_ADMIN,
      roles: ['hr.view', 'hr.write'],
    });
    expect(list.status).toBe(200);
    const rejected = (list.json.items ?? list.json ?? []).find(
      (row: any) => row.id === leaveOfB,
    );
    expect(rejected.status).toBe('REJECTED');
    expect(rejected.decision_note).toBe('The dates clash with the release week');
  });
});
