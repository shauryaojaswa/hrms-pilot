/**
 * Platform operators: one identity, many companies.
 *
 * What this proves, end to end against a real database:
 *   - an operator creates companies through the API, and the starter kit lands
 *     (legal entity, one work location per state, departments, designations,
 *     leave types, the document checklist, the operator's own tenant user);
 *   - creating the same company twice provisions nothing twice;
 *   - a caller who is not an operator gets 403 on the platform surface;
 *   - the identity sees every company it may enter, and a company it may NOT
 *     enter is refused - never silently redirected;
 *   - a switch is audited in BOTH companies, and the operator's user row in
 *     each company carries the membership the session is built from;
 *   - the binding on `users.operator_id` cannot be written by hand: the
 *     trigger (0076) refuses it outside the door.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import express from 'express';
import pg from 'pg';
import { AppModule } from '../src/app.module.js';

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';

const owner = new pg.Client({ connectionString: OWNER_URL });

let app: INestApplication;
let baseUrl: string;
let operatorSub: string;
let operatorId: string;
const created: string[] = [];
let companyA: { tenantId: string; userId: string; name: string };
let companyB: { tenantId: string; userId: string; name: string };
let foreignTenantId: string;

/** An ordinary tenant user: a user row and a membership, and nothing else. */
async function createPlainUser(tenantId: string): Promise<string> {
  const id = (
    await owner.query(
      `INSERT INTO users (id, tenant_id, email, full_name, status)
       VALUES (gen_random_uuid(), $1, $2, 'Plain User', 'ACTIVE') RETURNING id`,
      [tenantId, `plain-${Date.now()}-${Math.random().toString(36).slice(2)}@plain.test`],
    )
  ).rows[0].id as string;
  await owner.query(
    `INSERT INTO memberships (tenant_id, user_id, roles, scopes) VALUES ($1, $2, $3, '{}'::jsonb)`,
    [tenantId, id, ['hr.write', 'hr.view']],
  );
  return id;
}

interface CallOptions {
  method?: string;
  tenantId?: string;
  userId?: string;
  roles?: string[];
  operatorSub?: string;
  body?: unknown;
}

async function call(path: string, options: CallOptions = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (options.tenantId) headers['x-tenant-id'] = options.tenantId;
  if (options.userId) headers['x-user-id'] = options.userId;
  if (options.roles) headers['x-roles'] = options.roles.join(',');
  if (options.operatorSub) headers['x-operator-sub'] = options.operatorSub;
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  let json: any = null;
  try {
    json = text.length > 0 ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, text, json };
}

beforeAll(async () => {
  await owner.connect();
  operatorSub = `op-${Date.now()}`;
  const operator = await owner.query(
    `INSERT INTO platform_operators (cognito_sub, email, display_name)
     VALUES ($1, $2, 'Operator Under Test') RETURNING id`,
    [operatorSub, `${operatorSub}@operator.test`],
  );
  operatorId = operator.rows[0].id;

  // A company this operator was never given access to.
  foreignTenantId = (await owner.query(`SELECT provision_tenant('it_op_foreign') AS id`)).rows[0].id;
  created.push(foreignTenantId);

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  app.use(express.json({ limit: '1mb' }));
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 60_000);

afterAll(async () => {
  await app?.close();
  for (const tenantId of created) {
    await owner.query('SELECT purge_tenant($1)', [tenantId]).catch(() => undefined);
  }
  await owner.query('DELETE FROM platform_operators WHERE id = $1', [operatorId]).catch(() => undefined);
  await owner.end();
}, 60_000);

describe('creating companies', () => {
  it('provisions a company, binds the operator and applies the starter kit', async () => {
    const name = `it_op_a_${Date.now()}`;
    const res = await call('/v1/platform/tenants', {
      method: 'POST',
      operatorSub,
      body: {
        name,
        legalEntityName: `${name} Pvt Ltd`,
        states: ['MH', 'KA'],
        payrollStartDate: '2026-12-01',
        cycle: { kind: 'CALENDAR_MONTH', payDay: 1 },
      },
    });

    expect(res.status, res.text).toBe(201);
    expect(res.json.reused).toBe(false);
    expect(res.json.roles).toHaveLength(8);
    companyA = { tenantId: res.json.tenantId, userId: res.json.userId, name };
    created.push(companyA.tenantId);

    const entities = await owner.query('SELECT name FROM legal_entities WHERE tenant_id = $1', [companyA.tenantId]);
    expect(entities.rows.map((r) => r.name)).toEqual([`${name} Pvt Ltd`]);

    const locations = await owner.query(
      'SELECT state_code FROM work_locations WHERE tenant_id = $1 ORDER BY state_code',
      [companyA.tenantId],
    );
    expect(locations.rows.map((r) => r.state_code)).toEqual(['KA', 'MH']);

    const departments = await owner.query('SELECT count(*)::int AS c FROM departments WHERE tenant_id = $1', [companyA.tenantId]);
    expect(departments.rows[0].c).toBe(5);

    const leaveTypes = await owner.query('SELECT code FROM leave_types WHERE tenant_id = $1 ORDER BY code', [companyA.tenantId]);
    expect(leaveTypes.rows.map((r) => r.code)).toEqual(['CL', 'PL']);

    const documents = await owner.query(
      'SELECT document_type, required FROM document_requirements WHERE tenant_id = $1 AND active',
      [companyA.tenantId],
    );
    expect(documents.rows).toHaveLength(9);
    const mandatory = documents.rows.filter((r) => r.required).map((r) => r.document_type).sort();
    expect(mandatory).toEqual(['AADHAAR', 'BANK_PROOF', 'PAN', 'PASSPORT_PHOTO']);

    const user = await owner.query(
      'SELECT operator_id FROM users WHERE tenant_id = $1 AND id = $2',
      [companyA.tenantId, companyA.userId],
    );
    expect(user.rows[0].operator_id).toBe(operatorId);

    const membership = await owner.query(
      'SELECT roles FROM memberships WHERE tenant_id = $1 AND user_id = $2',
      [companyA.tenantId, companyA.userId],
    );
    expect(membership.rows[0].roles).toHaveLength(8);

    const calendar = await owner.query('SELECT payroll_calendar FROM tenants WHERE id = $1', [companyA.tenantId]);
    expect(calendar.rows[0].payroll_calendar.cycle.kind).toBe('CALENDAR_MONTH');
    expect(calendar.rows[0].payroll_calendar.payrollStartDate).toBe('2026-12-01');

    // Every company created through the platform is seeded with the system
    // field set, so its first employee already carries the fields the product
    // reads by name. Same rows as migration 0077 seeds for older tenants.
    const seeded = await owner.query(
      'SELECT field_key, is_system FROM employee_field_definitions WHERE tenant_id = $1 ORDER BY sort_order',
      [companyA.tenantId],
    );
    expect(seeded.rows).toHaveLength(16);
    expect(seeded.rows.every((r) => r.is_system === true)).toBe(true);
    const listed = await call('/v1/employee-fields', {
      tenantId: companyA.tenantId,
      userId: companyA.userId,
      roles: ['hr.view'],
    });
    expect(listed.status, listed.text).toBe(200);
    expect(listed.json.items.map((f: any) => f.fieldKey)).toEqual(
      seeded.rows.map((r) => r.field_key),
    );
  });

  it('is idempotent by name: the same company twice provisions nothing twice', async () => {
    const res = await call('/v1/platform/tenants', {
      method: 'POST',
      operatorSub,
      body: { name: companyA.name, states: ['MH'] },
    });
    expect(res.status, res.text).toBe(201);
    expect(res.json.reused).toBe(true);
    expect(res.json.tenantId).toBe(companyA.tenantId);

    const entities = await owner.query('SELECT count(*)::int AS c FROM legal_entities WHERE tenant_id = $1', [companyA.tenantId]);
    expect(entities.rows[0].c).toBe(1);
  });

  it('refuses a body that is not a company', async () => {
    const noName = await call('/v1/platform/tenants', { method: 'POST', operatorSub, body: { states: ['MH'] } });
    expect(noName.status).toBe(400);
    const noStates = await call('/v1/platform/tenants', { method: 'POST', operatorSub, body: { name: 'it_op_bad' } });
    expect(noStates.status).toBe(400);
    const badState = await call('/v1/platform/tenants', {
      method: 'POST',
      operatorSub,
      body: { name: 'it_op_bad', states: ['Maharashtra'] },
    });
    expect(badState.status).toBe(400);
    const anchorless = await call('/v1/platform/tenants', {
      method: 'POST',
      operatorSub,
      body: { name: 'it_op_bad', states: ['MH'], cycle: { kind: 'ANCHOR_DAY' } },
    });
    expect(anchorless.status).toBe(400);
  });

  it('refuses a caller who is not an operator', async () => {
    const list = await call('/v1/platform/tenants');
    expect(list.status).toBe(403);
    const create = await call('/v1/platform/tenants', {
      method: 'POST',
      body: { name: 'it_op_denied', states: ['MH'] },
    });
    expect(create.status).toBe(403);
    // A perfectly valid TENANT session is not an operator either.
    const plainUser = await createPlainUser(companyA.tenantId);
    const asTenantUser = await call('/v1/platform/tenants', {
      tenantId: companyA.tenantId,
      userId: plainUser,
      roles: ['hr.write'],
    });
    expect(asTenantUser.status).toBe(403);
    // The operator's own tenant user row IS an operator identity, exactly as
    // a session for it would be in production.
    const asOperatorUser = await call('/v1/platform/tenants', {
      tenantId: companyA.tenantId,
      userId: companyA.userId,
      roles: ['hr.write'],
    });
    expect(asOperatorUser.status).toBe(200);
  });

  it('creates a second company on its own cycle', async () => {
    const name = `it_op_b_${Date.now()}`;
    const res = await call('/v1/platform/tenants', {
      method: 'POST',
      operatorSub,
      body: { name, states: ['DL'], cycle: { kind: 'ANCHOR_DAY', anchorDay: 21, payDay: 1 } },
    });
    expect(res.status, res.text).toBe(201);
    companyB = { tenantId: res.json.tenantId, userId: res.json.userId, name };
    created.push(companyB.tenantId);
    const calendar = await owner.query('SELECT payroll_calendar FROM tenants WHERE id = $1', [companyB.tenantId]);
    expect(calendar.rows[0].payroll_calendar.cycle).toEqual({
      kind: 'ANCHOR_DAY',
      anchorDay: 21,
      payDay: 1,
      attendanceCutoffDay: null,
    });
  });
});

describe('the companies an identity may enter', () => {
  it('lists every company for an operator, and only one for an ordinary user', async () => {
    const asOperator = await call('/v1/auth/tenants', {
      tenantId: companyA.tenantId,
      userId: companyA.userId,
      roles: ['hr.write'],
      operatorSub,
    });
    expect(asOperator.status, asOperator.text).toBe(200);
    expect(asOperator.json.operator).toBe(true);
    const ids = asOperator.json.tenants.map((t: any) => t.tenantId).sort();
    expect(ids).toEqual([companyA.tenantId, companyB.tenantId].sort());
    expect(asOperator.json.tenants.find((t: any) => t.current).tenantId).toBe(companyA.tenantId);

    const asOrdinary = await call('/v1/auth/tenants', {
      tenantId: companyA.tenantId,
      userId: await createPlainUser(companyA.tenantId),
      roles: ['hr.write'],
    });
    expect(asOrdinary.status).toBe(200);
    expect(asOrdinary.json.operator).toBe(false);
    expect(asOrdinary.json.tenants).toHaveLength(1);
  });

  it('switches companies, audits both sides, and refuses a company it may not enter', async () => {
    const switched = await call('/v1/auth/switch-tenant', {
      method: 'POST',
      tenantId: companyA.tenantId,
      userId: companyA.userId,
      roles: ['hr.write'],
      operatorSub,
      body: { tenantId: companyB.tenantId },
    });
    expect(switched.status, switched.text).toBe(201);
    expect(switched.json.tenantId).toBe(companyB.tenantId);
    expect(switched.json.userId).toBe(companyB.userId);
    expect(switched.json.roles).toHaveLength(8);

    const inTarget = await owner.query(
      `SELECT count(*)::int AS c FROM audit_log WHERE tenant_id = $1 AND action = 'auth.tenant.switch'`,
      [companyB.tenantId],
    );
    expect(inTarget.rows[0].c).toBe(1);
    const inSource = await owner.query(
      `SELECT count(*)::int AS c FROM audit_log WHERE tenant_id = $1 AND action = 'auth.tenant.switch'`,
      [companyA.tenantId],
    );
    expect(inSource.rows[0].c).toBe(1);

    const foreign = await call('/v1/auth/switch-tenant', {
      method: 'POST',
      tenantId: companyA.tenantId,
      userId: companyA.userId,
      roles: ['hr.write'],
      operatorSub,
      body: { tenantId: foreignTenantId },
    });
    expect(foreign.status).toBe(403);

    const notUuid = await call('/v1/auth/switch-tenant', {
      method: 'POST',
      tenantId: companyA.tenantId,
      userId: companyA.userId,
      roles: ['hr.write'],
      operatorSub,
      body: { tenantId: 'not-a-uuid' },
    });
    expect(notUuid.status).toBe(400);
  });

  it('refuses a switch for a caller who is not an operator', async () => {
    const res = await call('/v1/auth/switch-tenant', {
      method: 'POST',
      tenantId: companyA.tenantId,
      userId: await createPlainUser(companyA.tenantId),
      roles: ['hr.write'],
      body: { tenantId: companyB.tenantId },
    });
    expect(res.status).toBe(403);
  });
});

describe('the operator binding cannot be written by hand', () => {
  it('refuses a direct write to users.operator_id', async () => {
    // A write that CHANGES the binding is the one the door owns. (Writing the
    // value it already holds is not a change, and the guard deliberately does
    // not fire for it.)
    await expect(
      owner.query('UPDATE users SET operator_id = NULL WHERE tenant_id = $1 AND id = $2', [
        companyA.tenantId,
        companyA.userId,
      ]),
    ).rejects.toThrow(/app_operator_bind_tenant/);

    const still = await owner.query('SELECT operator_id FROM users WHERE tenant_id = $1 AND id = $2', [
      companyA.tenantId,
      companyA.userId,
    ]);
    expect(still.rows[0].operator_id).toBe(operatorId);
  });

  it('lets the app role read a company it is inside, and nothing else', async () => {
    const app_ = new pg.Client({
      connectionString:
        process.env.APP_DATABASE_URL ?? 'postgres://hrms_app:hrms_app_dev_only@localhost:55432/hrms',
    });
    await app_.connect();
    try {
      await app_.query('BEGIN');
      await app_.query(`SELECT set_config('app.tenant_id', $1, true)`, [companyA.tenantId]);
      // Inside its own company the app role sees exactly what the owner sees;
      // in another company it sees nothing.
      const ownerCount = (
        await owner.query('SELECT count(*)::int AS c FROM users WHERE tenant_id = $1', [companyA.tenantId])
      ).rows[0].c;
      const own = await app_.query('SELECT count(*)::int AS c FROM users WHERE tenant_id = $1', [companyA.tenantId]);
      expect(own.rows[0].c).toBe(ownerCount);
      expect(ownerCount).toBeGreaterThan(0);
      const other = await app_.query('SELECT count(*)::int AS c FROM users WHERE tenant_id = $1', [companyB.tenantId]);
      expect(other.rows[0].c).toBe(0);
      // The platform registry is not merely empty for the app role: it holds
      // no privilege on it at all, so even a query that forgot the tenant
      // predicate cannot read it.
      await expect(app_.query('SELECT count(*)::int AS c FROM platform_operators')).rejects.toThrow(
        /permission denied/,
      );
      await app_.query('ROLLBACK');
    } finally {
      await app_.end();
    }
  });
});
