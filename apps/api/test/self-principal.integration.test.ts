/**
 * The self principal: an employee acting on their OWN record.
 *
 * The properties this file proves, one by one, adversarially:
 *
 *   1. A self-service caller reaches ONLY their own employee record.
 *   2. A self-service caller CANNOT read a colleague's record by ANY means:
 *      no id in the path (there is no path id), no id in the body, no id in a
 *      query string, and no listing that leaks another employee.
 *   3. A self-service caller in tenant A cannot see tenant B's employee.
 *   4. A session that resolves to no employee is 403 on EVERY v1/self route -
 *      never 200, and never 500.
 *   5. An administrator's session behaves EXACTLY as before: the new
 *      principal must not change what an admin can see.
 *   6. A membership that names ANOTHER tenant's employee is refused, not
 *      followed.
 *   7. The self access is in the audit chain, and the chain still verifies.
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

/** The caller: bound to employeeSelf. */
let employeeSelf: string;
/** A colleague in the SAME tenant. */
let employeeColleague: string;
/** An employee of the OTHER tenant. */
let employeeOtherTenant: string;

let USER_SELF: string;
let USER_COLLEAGUE: string;
let USER_ADMIN: string;
/** A user whose membership names another tenant's employee. */
let USER_CROSS: string;
/** A user with no membership row at all. */
let USER_NOBODY: string;

/** Every route on the self surface. */
const SELF_ROUTES = [
  '/v1/self/profile',
  '/v1/self/salary-versions',
  '/v1/self/payslips',
  '/v1/self/leave-requests',
  '/v1/self/documents',
];

async function call(path: string, options: any = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (options.tenantId) headers['x-tenant-id'] = options.tenantId;
  if (options.userId) headers['x-user-id'] = options.userId;
  if (options.roles) headers['x-roles'] = options.roles.join(',');
  // The dev-mode employee header is a CALLER-SUPPLIED NAME. The self surface
  // must ignore it: a self-service caller must not be able to name anyone.
  if (options.employeeId) headers['x-employee-id'] = options.employeeId;
  const res = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await res.text();
  return { status: res.status, text, json: text.length ? JSON.parse(text) : null };
}

/** Every uuid that appears anywhere in a response body. */
function idsIn(value: unknown, found: Set<string> = new Set()): Set<string> {
  if (typeof value === 'string') {
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
      found.add(value);
    }
  } else if (Array.isArray(value)) {
    for (const item of value) idsIn(item, found);
  } else if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value as Record<string, unknown>)) idsIn(item, found);
  }
  return found;
}

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant('it_self_principal_a') AS id`)).rows[0].id;
  tenantB = (await owner.query(`SELECT provision_tenant('it_self_principal_b') AS id`)).rows[0].id;

  // This file's own users, derived from the tenant: no two test files claim
  // the same id, so they cannot quietly interfere with each other.
  USER_SELF = testUserId(tenantA, 1);
  USER_COLLEAGUE = testUserId(tenantA, 2);
  USER_ADMIN = testUserId(tenantA, 3);
  USER_CROSS = testUserId(tenantA, 4);
  USER_NOBODY = testUserId(tenantA, 5);

  const entityA = (
    await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'SPA') RETURNING id`, [tenantA])
  ).rows[0].id;
  const locationA = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'Pune','MH') RETURNING id`,
      [tenantA, entityA],
    )
  ).rows[0].id;
  const entityB = (
    await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'SPB') RETURNING id`, [tenantB])
  ).rows[0].id;
  const locationB = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'Pune','MH') RETURNING id`,
      [tenantB, entityB],
    )
  ).rows[0].id;

  employeeSelf = (
    await owner.query(
      `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id)
       VALUES ($1,'E-SELF','Self Employee','1990-01-01','MALE','2020-01-01',$2) RETURNING id`,
      [tenantA, locationA],
    )
  ).rows[0].id;
  employeeColleague = (
    await owner.query(
      `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id)
       VALUES ($1,'E-COL','Colleague Employee','1991-02-02','FEMALE','2021-01-01',$2) RETURNING id`,
      [tenantA, locationA],
    )
  ).rows[0].id;
  employeeOtherTenant = (
    await owner.query(
      `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id)
       VALUES ($1,'E-OTH','Other Tenant Employee','1992-03-03','OTHER','2022-01-01',$2) RETURNING id`,
      [tenantB, locationB],
    )
  ).rows[0].id;

  for (const [uid, name] of [
    [USER_SELF, 'self@test.com'],
    [USER_COLLEAGUE, 'colleague@test.com'],
    [USER_ADMIN, 'admin@test.com'],
    [USER_CROSS, 'cross@test.com'],
    [USER_NOBODY, 'nobody@test.com'],
  ] as Array<[string, string]>) {
    await owner.query(
      `INSERT INTO users (tenant_id, id, full_name, email, status) VALUES ($1,$2,$3,$4,'ACTIVE')
       ON CONFLICT (id) DO NOTHING`,
      [tenantA, uid, name, name],
    );
  }
  await owner.query(
    `INSERT INTO memberships (tenant_id, user_id, employee_id, roles) VALUES ($1,$2,$3,$4)`,
    [tenantA, USER_SELF, employeeSelf, []],
  );
  await owner.query(
    `INSERT INTO memberships (tenant_id, user_id, employee_id, roles) VALUES ($1,$2,$3,$4)`,
    [tenantA, USER_COLLEAGUE, employeeColleague, []],
  );
  // An administrator: no employee binding, no entity binding.
  await owner.query(
    `INSERT INTO memberships (tenant_id, user_id, roles) VALUES ($1,$2,$3)`,
    [tenantA, USER_ADMIN, ['hr.view', 'hr.write', 'payroll.view']],
  );
  // USER_NOBODY deliberately has NO membership row at all.

  // A CROSS-TENANT binding: the membership of a user in tenant A names an
  // employee of tenant B. The database now refuses to create such a row (the
  // composite foreign key added in 0055), so it is created the way a legacy
  // row - one that predates the constraint, or one written by SQL - would
  // exist: with the constraint check suspended for that one statement. This
  // is the same mechanism `purge_tenant` uses to clean up test data.
  await owner.query(`SET session_replication_role = replica`);
  try {
    await owner.query(
      `INSERT INTO memberships (tenant_id, user_id, employee_id, roles) VALUES ($1,$2,$3,$4)`,
      [tenantA, USER_CROSS, employeeOtherTenant, []],
    );
  } finally {
    await owner.query(`SET session_replication_role = origin`);
  }

  // The data the self surface serves: two employees' worth, so a leak would
  // be visible.
  const structureA = (
    await owner.query(
      `INSERT INTO salary_structures (tenant_id, name) VALUES ($1,'Standard') RETURNING id`,
      [tenantA],
    )
  ).rows[0].id;
  await owner.query(
    `INSERT INTO employee_salary_versions (tenant_id, employee_id, structure_id, ctc_paisa, components, valid_from)
     VALUES ($1,$2,$3,6000000,'{}'::jsonb,'2026-01-01')`,
    [tenantA, employeeSelf, structureA],
  );
  await owner.query(
    `INSERT INTO employee_salary_versions (tenant_id, employee_id, structure_id, ctc_paisa, components, valid_from)
     VALUES ($1,$2,$3,9000000,'{}'::jsonb,'2026-01-01')`,
    [tenantA, employeeColleague, structureA],
  );

  const period = (
    await owner.query(
      `INSERT INTO payroll_periods (tenant_id, year, month, start_date, end_date)
       VALUES ($1,2026,11,'2026-11-01','2026-11-30') RETURNING id`,
      [tenantA],
    )
  ).rows[0].id;
  const run = (
    await owner.query(
      `INSERT INTO payroll_runs (tenant_id, period_id, entity_id, status, engine_version)
       VALUES ($1,$2,$3,'COMPUTED','test') RETURNING id`,
      [tenantA, period, entityA],
    )
  ).rows[0].id;
  await owner.query(
    `INSERT INTO payroll_statements (tenant_id, run_id, employee_id, gross_paisa, deductions_paisa, net_paisa, output_hash)
     VALUES ($1,$2,$3,100000,10000,90000,'self')`,
    [tenantA, run, employeeSelf],
  );
  await owner.query(
    `INSERT INTO payroll_statements (tenant_id, run_id, employee_id, gross_paisa, deductions_paisa, net_paisa, output_hash)
     VALUES ($1,$2,$3,200000,20000,180000,'colleague')`,
    [tenantA, run, employeeColleague],
  );

  const leaveType = (
    await owner.query(
      `INSERT INTO leave_types (tenant_id, code, name) VALUES ($1,'EL','Earned Leave') RETURNING id`,
      [tenantA],
    )
  ).rows[0].id;
  await owner.query(
    `INSERT INTO leave_requests (tenant_id, employee_id, leave_type_id, start_date, end_date, days, status, reason)
     VALUES ($1,$2,$3,'2026-11-01','2026-11-02',2,'PENDING','self reason')`,
    [tenantA, employeeSelf, leaveType],
  );
  await owner.query(
    `INSERT INTO leave_requests (tenant_id, employee_id, leave_type_id, start_date, end_date, days, status, reason)
     VALUES ($1,$2,$3,'2026-11-05','2026-11-06',2,'APPROVED','colleague reason')`,
    [tenantA, employeeColleague, leaveType],
  );

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.listen(0);
  baseUrl = `http://127.0.0.1:${app.getHttpServer().address().port}`;
}, 60000);

afterAll(async () => {
  await app?.close();
  await owner.query('SELECT purge_tenant($1)', [tenantA]);
  await owner.query('SELECT purge_tenant($1)', [tenantB]);
  await owner.end();
}, 60000);

describe('the self principal', () => {
  it('a self caller reaches ONLY their own employee record', async () => {
    const r = await call('/v1/self/profile', { tenantId: tenantA, userId: USER_SELF });
    expect(r.status).toBe(200);
    expect(r.json.id).toBe(employeeSelf);
    expect(r.json.fullName).toBe('Self Employee');
    // Nothing of the colleague's is in the body.
    expect(idsIn(r.json).has(employeeColleague)).toBe(false);
  });

  it('a self caller cannot NAME a colleague: an employee id in the query string changes nothing', async () => {
    for (const route of SELF_ROUTES) {
      for (const named of [employeeColleague, employeeOtherTenant]) {
        const r = await call(`${route}?employeeId=${named}`, {
          tenantId: tenantA,
          userId: USER_SELF,
        });
        expect(r.status).toBe(200);
        expect(idsIn(r.json).has(named)).toBe(false);
      }
    }
  });

  it('a self caller cannot name a colleague in the body either', async () => {
    // The self surface has no write route, so a body is never read. The
    // request must still not answer with anybody else's record.
    const r = await call('/v1/self/profile', {
      method: 'POST',
      tenantId: tenantA,
      userId: USER_SELF,
      body: { employeeId: employeeColleague },
    });
    expect(r.status).not.toBe(200);
    expect(idsIn(r.json).has(employeeColleague)).toBe(false);
  });

  it('a self caller cannot use the dev-mode employee header to name a colleague', async () => {
    // The header is something the CALLER typed. A self-service caller must
    // not be able to name anyone - not even in development.
    const r = await call('/v1/self/profile', {
      tenantId: tenantA,
      userId: USER_SELF,
      employeeId: employeeColleague,
    });
    expect(r.status).toBe(200);
    expect(r.json.id).toBe(employeeSelf);
    expect(idsIn(r.json).has(employeeColleague)).toBe(false);
  });

  it('a self caller sees only their own salary versions', async () => {
    const r = await call('/v1/self/salary-versions', { tenantId: tenantA, userId: USER_SELF });
    expect(r.status).toBe(200);
    expect(r.json.items.length).toBe(1);
    expect(r.json.items[0].ctcPaise).toBe('6000000');
  });

  it('a self caller sees only their own payslips', async () => {
    const r = await call('/v1/self/payslips', { tenantId: tenantA, userId: USER_SELF });
    expect(r.status).toBe(200);
    expect(r.json.items.length).toBe(1);
    expect(r.json.items[0].grossPaisa).toBe('100000');
    expect(r.json.items[0].netPaisa).toBe('90000');
  });

  it('a self caller sees only their own leave requests', async () => {
    const r = await call('/v1/self/leave-requests', { tenantId: tenantA, userId: USER_SELF });
    expect(r.status).toBe(200);
    expect(r.json.items.length).toBe(1);
    expect(r.json.items[0].reason).toBe('self reason');
  });

  it('a self caller in tenant A cannot see tenant B\'s employee', async () => {
    const r = await call('/v1/self/profile', { tenantId: tenantA, userId: USER_SELF });
    expect(r.status).toBe(200);
    expect(idsIn(r.json).has(employeeOtherTenant)).toBe(false);
    expect(r.json.id).not.toBe(employeeOtherTenant);
  });

  it('a session with NO employee is 403 on EVERY v1/self route - never 200, never 500', async () => {
    for (const userId of [USER_ADMIN, USER_NOBODY]) {
      for (const route of SELF_ROUTES) {
        const r = await call(route, { tenantId: tenantA, userId });
        expect(r.status).toBe(403);
      }
    }
  });

  it('a membership that names another tenant\'s employee is REFUSED, not followed', async () => {
    for (const route of SELF_ROUTES) {
      const r = await call(route, { tenantId: tenantA, userId: USER_CROSS });
      expect(r.status).toBe(403);
      expect(idsIn(r.json).has(employeeOtherTenant)).toBe(false);
    }
  });

  it('the database refuses to create a cross-tenant binding at all', async () => {
    // The constraint added in 0055: a membership may only name an employee of
    // its own tenant. This is the first line of defence; the refusal above is
    // the second.
    await expect(
      owner.query(
        `INSERT INTO memberships (tenant_id, user_id, employee_id, roles) VALUES ($1,$2,$3,$4)`,
        [tenantA, USER_NOBODY, employeeOtherTenant, []],
      ),
    ).rejects.toThrow(/foreign key/i);
  });

  it('an administrator sees EXACTLY what it saw before', async () => {
    // The new principal must not change what an admin can see. The admin has
    // no employee binding, so the narrowing policy is inert for it.
    const list = await call('/v1/employees', { tenantId: tenantA, userId: USER_ADMIN, roles: ['hr.view'] });
    expect(list.status).toBe(200);
    const ids = idsIn(list.json);
    expect(ids.has(employeeSelf)).toBe(true);
    expect(ids.has(employeeColleague)).toBe(true);

    const one = await call(`/v1/employees/${employeeColleague}`, {
      tenantId: tenantA,
      userId: USER_ADMIN,
      roles: ['hr.view'],
    });
    expect(one.status).toBe(200);
    expect(one.json.id).toBe(employeeColleague);

    // And the admin's payslips are still readable through the ordinary
    // route, for the whole tenant.
    const payslips = await call(`/v1/payroll/payslips?employeeId=${employeeColleague}`, {
      tenantId: tenantA,
      userId: USER_ADMIN,
      roles: ['payroll.view'],
    });
    expect(payslips.status).toBe(200);
    expect(payslips.json.items.length).toBe(1);
  });

  it('a self caller still cannot read a colleague through the OLD routes', async () => {
    // The old routes keep their own checks; the self surface does not
    // replace them, it adds a boundary of its own.
    const r = await call(`/v1/employees/${employeeColleague}`, { tenantId: tenantA, userId: USER_SELF });
    expect(r.status).toBe(403);
  });

  it('the self access is in the audit chain, and the chain still verifies', async () => {
    await call('/v1/self/profile', { tenantId: tenantA, userId: USER_SELF });
    const { rows } = await owner.query(
      `SELECT actor_id, action, entity, entity_id, after FROM audit_log
        WHERE tenant_id = $1 AND action = 'self.profile.read'`,
      [tenantA],
    );
    expect(rows.length).toBeGreaterThan(0);
    const last = rows[rows.length - 1];
    expect(last.actor_id).toBe(USER_SELF);
    expect(last.entity).toBe('employee');
    expect(last.entity_id).toBe(employeeSelf);
    expect(last.after.actorKind).toBe('EMPLOYEE_SELF');

    const verified = await call('/v1/audit/verify', {
      tenantId: tenantA,
      userId: USER_ADMIN,
      roles: ['payroll.view'],
    });
    expect(verified.status).toBe(200);
    expect(verified.json.ok).toBe(true);
  });

  it('a refusal is in the audit chain too, without the other tenant\'s id', async () => {
    await call('/v1/self/profile', { tenantId: tenantA, userId: USER_CROSS });
    // No ORDER BY and no "last row": the audit table is written by every test
    // file at once and Postgres returns rows in whatever physical order they
    // landed, so "the last one" was a race that failed under full-suite load
    // while passing alone. What is asserted below holds for EVERY refusal of
    // this kind, so it is checked on every one of them - stronger than the
    // single row it replaces, and no longer dependent on order.
    const { rows } = await owner.query(
      `SELECT actor_id, action, entity_id, after FROM audit_log
        WHERE tenant_id = $1 AND action = 'ACCESS_DENIED:self.principal'`,
      [tenantA],
    );
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      // The employee id of ANOTHER tenant is not this tenant's to record.
      expect(row.entity_id).toBeNull();
      expect(JSON.stringify(row.after)).not.toContain(employeeOtherTenant);
    }
    // And this call's own refusal is among them, saying why it refused.
    const mine = rows.filter((r) => r.actor_id === USER_CROSS);
    expect(mine.length).toBeGreaterThan(0);
    for (const row of mine) {
      expect(row.after.reason).toBe('CROSS_TENANT_BINDING');
    }
  });
});
