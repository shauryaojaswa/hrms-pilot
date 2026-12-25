/**
 * Rigorous RBAC / tenancy / idempotency integration tests (HTTP + real Postgres).
 *
 * Lanes: deny-by-default RBAC, cross-tenant RLS isolation, idempotency
 * replay/conflict, invite lifecycle guards.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import express from 'express';
import pg from 'pg';
import { AppModule } from '../src/app.module.js';

process.env.AUTH_MODE = 'dev';
delete process.env.DEPLOYMENT;

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const owner = new pg.Client({ connectionString: OWNER_URL });

let app: INestApplication;
let baseUrl = '';

const tenantIds: string[] = [];
let tenantA = '';
let tenantB = '';
let locationA = '';
let locationB = '';
let employeeA = '';
let employeeB = '';
let employeeBName = 'Rigorous B Employee';
let employeeBCode = 'RIG-B-001';
let employeeAEmail = 'rig-a@example.test';

async function seedTenant(name: string): Promise<{ tenantId: string; locationId: string }> {
  const tenantId = (await owner.query(`SELECT provision_tenant($1) AS id`, [name])).rows[0].id as string;
  tenantIds.push(tenantId);
  const entityId = (
    await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, $2) RETURNING id`, [
      tenantId,
      `${name} Ltd`,
    ])
  ).rows[0].id as string;
  const locationId = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1, $2, $3, 'MH') RETURNING id`,
      [tenantId, entityId, `${name} Office`],
    )
  ).rows[0].id as string;
  return { tenantId, locationId };
}

function headersFor(opts: {
  tenantId?: string;
  userId?: string;
  roles?: string[];
  entityIds?: string[];
  extra?: Record<string, string>;
}): Record<string, string> {
  const h: Record<string, string> = {};
  if (opts.tenantId) h['x-tenant-id'] = opts.tenantId;
  if (opts.userId) h['x-user-id'] = opts.userId;
  if (opts.roles) h['x-roles'] = opts.roles.join(',');
  if (opts.entityIds && opts.entityIds.length > 0) h['x-entity-ids'] = opts.entityIds.join(',');
  if (opts.extra) Object.assign(h, opts.extra);
  return h;
}

async function call(
  path: string,
  opts: {
    method?: string;
    body?: unknown;
    tenantId?: string;
    userId?: string;
    roles?: string[];
    entityIds?: string[];
    headers?: Record<string, string>;
    noAuth?: boolean;
  } = {},
): Promise<{ status: number; json: any; text: string }> {
  const headers: Record<string, string> = {};
  if (!opts.noAuth) {
    Object.assign(
      headers,
      headersFor({
        tenantId: opts.tenantId,
        userId: opts.userId ?? (opts.tenantId ? randomUUID() : undefined),
        roles: opts.roles,
        entityIds: opts.entityIds,
        extra: opts.headers,
      }),
    );
  } else if (opts.headers) {
    Object.assign(headers, opts.headers);
  }
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${baseUrl}${path}`, {
    method: opts.method ?? 'GET',
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await res.text();
  let json: any = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { status: res.status, json, text };
}

beforeAll(async () => {
  await owner.connect();
  const a = await seedTenant(`it_rig_a_${Date.now()}`);
  tenantA = a.tenantId;
  locationA = a.locationId;
  const b = await seedTenant(`it_rig_b_${Date.now()}`);
  tenantB = b.tenantId;
  locationB = b.locationId;

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  app.use(express.json({ limit: '2mb' }));
  await app.listen(0, '127.0.0.1');
  const addr = app.getHttpServer().address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}`;

  // Create an employee in tenant A (admin, unrestricted).
  const createdA = await call('/v1/employees', {
    method: 'POST',
    tenantId: tenantA,
    roles: ['hr.view', 'hr.write'],
    body: { employeeCode: 'RIG-A-001', fullName: 'Rigorous A Employee', locationId: locationA, email: employeeAEmail },
  });
  expect(createdA.status).toBe(201);
  employeeA = createdA.json.id as string;

  // Create an employee in tenant B.
  const createdB = await call('/v1/employees', {
    method: 'POST',
    tenantId: tenantB,
    roles: ['hr.view', 'hr.write'],
    body: { employeeCode: employeeBCode, fullName: employeeBName, locationId: locationB, email: 'rig-b@example.test' },
  });
  expect(createdB.status).toBe(201);
  employeeB = createdB.json.id as string;
}, 120_000);

afterAll(async () => {
  await app?.close();
  for (const tid of tenantIds) {
    await owner.query('SELECT purge_tenant($1)', [tid]);
  }
  const remaining = await owner.query<{ c: number }>(
    `SELECT count(*)::int AS c FROM tenants WHERE id = ANY($1::uuid[])`,
    [tenantIds],
  );
  expect(remaining.rows[0]!.c).toBe(0);
  await owner.end();
}, 120_000);

describe('RBAC deny-by-default', () => {
  it('unauthenticated GET /v1/employees -> 401', async () => {
    const r = await call('/v1/employees', { noAuth: true });
    expect(r.status).toBe(401);
  });

  it('unauthenticated POST /v1/employees/:id/invites -> 401', async () => {
    const r = await call(`/v1/employees/${employeeA}/invites`, {
      method: 'POST',
      noAuth: true,
      body: {},
    });
    expect(r.status).toBe(401);
  });

  it('hr.view only: POST /v1/employees -> 403', async () => {
    const r = await call('/v1/employees', {
      method: 'POST',
      tenantId: tenantA,
      roles: ['hr.view'],
      body: { employeeCode: 'RIG-X', fullName: 'X', locationId: locationA },
    });
    expect(r.status).toBe(403);
  });

  it('hr.view only: POST /v1/employees/:id/invites -> 403', async () => {
    const r = await call(`/v1/employees/${employeeA}/invites`, {
      method: 'POST',
      tenantId: tenantA,
      roles: ['hr.view'],
      body: {},
    });
    expect(r.status).toBe(403);
  });

  it('hr.view only: PUT /v1/employee-code-policy -> 403', async () => {
    const r = await call('/v1/employee-code-policy', {
      method: 'PUT',
      tenantId: tenantA,
      roles: ['hr.view'],
      body: { enabled: true },
    });
    expect(r.status).toBe(403);
  });

  it('entity-bound caller minting invite -> 403', async () => {
    const r = await call(`/v1/employees/${employeeA}/invites`, {
      method: 'POST',
      tenantId: tenantA,
      roles: ['hr.view', 'hr.write'],
      entityIds: [randomUUID()],
      body: {},
    });
    expect(r.status).toBe(403);
  });
});

describe('Cross-tenant RLS isolation over HTTP', () => {
  it('tenant A admin GET employee B -> not 200 with B data', async () => {
    const r = await call(`/v1/employees/${employeeB}`, {
      tenantId: tenantA,
      roles: ['hr.view', 'hr.write'],
    });
    expect(r.status === 404 || r.status === 403 || r.status === 400).toBe(true);
    expect(r.text).not.toContain(employeeBName);
    expect(r.text).not.toContain(employeeBCode);
  });

  it('tenant A admin GET employee B documents -> no B data', async () => {
    const r = await call(`/v1/employees/${employeeB}/documents`, {
      tenantId: tenantA,
      roles: ['hr.view', 'hr.write'],
    });
    if (r.status === 200) {
      const items = r.json?.items ?? [];
      expect(items).toHaveLength(0);
    } else {
      expect(r.status === 404 || r.status === 403 || r.status === 400).toBe(true);
    }
    expect(r.text).not.toContain(employeeBName);
  });

  it('tenant A admin POST invite for employee B -> refused', async () => {
    const r = await call(`/v1/employees/${employeeB}/invites`, {
      method: 'POST',
      tenantId: tenantA,
      roles: ['hr.view', 'hr.write'],
      body: {},
    });
    expect(r.status === 404 || r.status === 403 || r.status === 400).toBe(true);
    expect(r.text).not.toContain('code');
  });
});

describe('Idempotency on POST /v1/employees', () => {
  const key = `rig-idem-${randomUUID()}`;
  let firstId = '';

  it('replay with same key+body returns same employee id; DB count stays 1', async () => {
    const body = { employeeCode: `RIG-IDEM-${Date.now()}`, fullName: 'Idempotency Probe', locationId: locationA };
    const r1 = await call('/v1/employees', {
      method: 'POST',
      tenantId: tenantA,
      roles: ['hr.view', 'hr.write'],
      headers: { 'idempotency-key': key },
      body,
    });
    expect(r1.status).toBe(201);
    firstId = r1.json.id as string;
    expect(firstId).toBeTruthy();

    const r2 = await call('/v1/employees', {
      method: 'POST',
      tenantId: tenantA,
      roles: ['hr.view', 'hr.write'],
      headers: { 'idempotency-key': key },
      body,
    });
    expect(r2.status === 200 || r2.status === 201).toBe(true);
    expect(r2.json.id).toBe(firstId);

    const cnt = await owner.query<{ c: number }>(
      `SELECT count(*)::int AS c FROM employees WHERE tenant_id = $1 AND employee_code = $2`,
      [tenantA, body.employeeCode],
    );
    expect(cnt.rows[0]!.c).toBe(1);
  });

  it('same key with different body -> 409 Conflict', async () => {
    const r = await call('/v1/employees', {
      method: 'POST',
      tenantId: tenantA,
      roles: ['hr.view', 'hr.write'],
      headers: { 'idempotency-key': key },
      body: { employeeCode: `RIG-IDEM-DIFF-${Date.now()}`, fullName: 'Different Body', locationId: locationA },
    });
    expect(r.status).toBe(409);
  });
});

describe('Invite lifecycle & redemption guards', () => {
  let inviteEmployeeId = '';
  let inviteId = '';
  let inviteCode = '';

  beforeAll(async () => {
    // Create employee with email in tenant A.
    const created = await call('/v1/employees', {
      method: 'POST',
      tenantId: tenantA,
      roles: ['hr.view', 'hr.write'],
      body: { employeeCode: `RIG-INV-${Date.now()}`, fullName: 'Invite Probe Employee', locationId: locationA, email: 'rig-invite@example.test' },
    });
    expect(created.status).toBe(201);
    inviteEmployeeId = created.json.id as string;
  });

  it('mint invite -> 201 with code', async () => {
    const r = await call(`/v1/employees/${inviteEmployeeId}/invites`, {
      method: 'POST',
      tenantId: tenantA,
      roles: ['hr.view', 'hr.write'],
      body: { sendEmail: false },
    });
    expect(r.status).toBe(201);
    expect(r.json.code).toBeTruthy();
    expect(r.json.invite?.id).toBeTruthy();
    inviteId = r.json.invite.id as string;
    inviteCode = r.json.code as string;
  });

  it('revoke invite -> success; subsequent join -> 400', async () => {
    const r = await call(`/v1/employees/${inviteEmployeeId}/invites/${inviteId}/revoke`, {
      method: 'POST',
      tenantId: tenantA,
      roles: ['hr.view', 'hr.write'],
      body: { reason: 'rigor probe revocation' },
    });
    expect(r.status === 200 || r.status === 201).toBe(true);

    const join = await fetch(`${baseUrl}/v1/auth/join`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: inviteCode }),
    });
    const text = await join.text();
    expect(join.status).toBe(400);
    expect(text).not.toContain(inviteCode);
  });

  it('invalid expiresInHours 0 / -1 -> 400 and no invite row created', async () => {
    for (const bad of [0, -1]) {
      const before = await owner.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM employee_invites WHERE tenant_id = $1 AND employee_id = $2`,
        [tenantA, inviteEmployeeId],
      );
      const r = await call(`/v1/employees/${inviteEmployeeId}/invites`, {
        method: 'POST',
        tenantId: tenantA,
        roles: ['hr.view', 'hr.write'],
        body: { expiresInHours: bad, sendEmail: false },
      });
      expect(r.status, `expiresInHours=${bad}`).toBe(400);
      const after = await owner.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM employee_invites WHERE tenant_id = $1 AND employee_id = $2`,
        [tenantA, inviteEmployeeId],
      );
      expect(after.rows[0]!.n).toBe(before.rows[0]!.n);
    }
  });

  it('expiresInHours 9999 is capped to max (accepted, 201)', async () => {
    const r = await call(`/v1/employees/${inviteEmployeeId}/invites`, {
      method: 'POST',
      tenantId: tenantA,
      roles: ['hr.view', 'hr.write'],
      body: { expiresInHours: 9999, sendEmail: false },
    });
    expect(r.status).toBe(201);
  });
});
