/**
 * Password-protected company close (Delete company on /companies).
 *
 * Proves against a real AppModule and a real Postgres database:
 *   - PlatformService resolves inside Nest with AdminModule's AdminService and
 *     the global AuthService injected (proves the DI graph change);
 *   - getOperatorTenantForClose only answers for an operator who actually has
 *     access to the company (NotFoundException for a stranger, BadRequest for
 *     non-uuid input);
 *   - closeTenantCompany closes the tenant, removes EVERY operator's access
 *     link (not just the caller's), revokes active sessions, clears
 *     last_tenant_id, disappears from app_operator_tenants / company lists and
 *     is refused by app_operator_tenant_user — and is idempotent;
 *   - PlatformService.deleteCompanyForOperator FAILS CLOSED when password
 *     verification cannot run (never closes the company on an unavailable
 *     verifier);
 *   - the HTTP endpoint POST /v1/platform/tenants/:tenantId/delete enforces
 *     operator identity, uuid tenantId and a non-empty password body.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import {
  BadRequestException,
  NotFoundException,
  ServiceUnavailableException,
  type INestApplication,
} from '@nestjs/common';
import express from 'express';
import pg from 'pg';
import { AppModule } from '../src/app.module.js';
import { AdminService } from '../src/admin/admin.service.js';
import { PlatformService } from '../src/platform/platform.service.js';

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';

const owner = new pg.Client({ connectionString: OWNER_URL });

let app: INestApplication;
let adminService: AdminService;
let platformService: PlatformService;
let baseUrl: string;

let operatorId: string;
let operatorSub: string;
let secondOperatorId: string;
let strangerOperatorId: string;
const strangerSub = `op-stranger-${Date.now()}`;
const operatorSubs: string[] = [];
const operatorIds: string[] = [];
const tenantIds: string[] = [];

let tenantId: string;
let boundUserId: string;
const tenantName = `close-test-a-${Date.now()}`;
const operatorEmail = `close-owner-${Date.now()}@operator.test`;

beforeAll(async () => {
  await owner.connect();

  operatorSub = `op-close-${Date.now()}`;
  operatorSubs.push(operatorSub, strangerSub, `op-close-second-${Date.now()}`);

  const op1 = await owner.query(
    `INSERT INTO platform_operators (cognito_sub, email, display_name, status)
     VALUES ($1, $2, 'Close Operator', 'ACTIVE') RETURNING id`,
    [operatorSub, operatorEmail],
  );
  operatorId = op1.rows[0].id as string;

  const op2 = await owner.query(
    `INSERT INTO platform_operators (cognito_sub, email, display_name, status)
     VALUES ($1, $2, 'Second Operator', 'ACTIVE') RETURNING id`,
    [operatorSubs[2]!, `second-${Date.now()}@operator.test`],
  );
  secondOperatorId = op2.rows[0].id as string;

  const op3 = await owner.query(
    `INSERT INTO platform_operators (cognito_sub, email, display_name, status)
     VALUES ($1, $2, 'Stranger Operator', 'ACTIVE') RETURNING id`,
    [strangerSub, `stranger-${Date.now()}@operator.test`],
  );
  strangerOperatorId = op3.rows[0].id as string;
  operatorIds.push(operatorId, secondOperatorId, strangerOperatorId);

  tenantId = (await owner.query('SELECT provision_tenant($1) AS id', [tenantName])).rows[0].id as string;
  tenantIds.push(tenantId);

  // Bind the main operator through the real door (creates users + access rows).
  boundUserId = (
    await owner.query('SELECT app_operator_bind_tenant($1, $2, $3, NULL) AS user_id', [
      operatorId,
      tenantId,
      ['hr.write', 'hr.view'],
    ])
  ).rows[0].user_id as string;
  // Also grant a second operator access to the same company, and set last_tenant_id.
  await owner.query(
    `INSERT INTO operator_tenant_access (operator_id, tenant_id, roles) VALUES ($1, $2, ARRAY['hr.view']::text[])`,
    [secondOperatorId, tenantId],
  );
  await owner.query(`UPDATE platform_operators SET last_tenant_id = $1 WHERE id = $2`, [tenantId, operatorId]);

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  app.use(express.json({ limit: '2mb' }));
  await app.init();

  // Proves PlatformModule's Nest DI graph resolves AdminService and AuthService.
  platformService = app.get(PlatformService);
  adminService = app.get(AdminService);
  expect(platformService).toBeInstanceOf(PlatformService);
  expect(adminService).toBeInstanceOf(AdminService);

  await app.listen(0);
  const address = app.getHttpServer().address() as { port: number };
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 60_000);

afterAll(async () => {
  await app?.close();
  for (const id of tenantIds) {
    await owner.query('SELECT purge_tenant($1)', [id]).catch(() => undefined);
  }
  for (const id of operatorIds) {
    await owner.query('DELETE FROM operator_tenant_access WHERE operator_id = $1', [id]).catch(() => undefined);
  }
  await owner.query('DELETE FROM platform_operators WHERE id = ANY($1::uuid[])', [operatorIds]).catch(() => undefined);
  await owner.end().catch(() => undefined);
}, 60_000);

describe('AdminService company close', () => {
  it('resolves the operator tenant for close only for an operator with access', async () => {
    const found = await adminService.getOperatorTenantForClose(operatorId, tenantId);
    expect(found.tenantId).toBe(tenantId);
    expect(found.tenantName).toBe(tenantName);
    expect(found.status).toBe('ACTIVE');
    expect(found.operatorEmail).toBe(operatorEmail);
    expect(typeof found.operatorUserId).toBe('string');

    await expect(adminService.getOperatorTenantForClose(strangerOperatorId, tenantId)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(adminService.getOperatorTenantForClose('not-a-uuid', tenantId)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('closes the company, removes all access links, revokes sessions and is idempotent', async () => {
    // An active session bound to this company, and one bound to another tenant later.
    await owner.query(
      `INSERT INTO app_sessions (session_id, tenant_id, user_id, roles, expires_at)
       VALUES ($1, $2, $3, '[]'::jsonb, now() + interval '1 hour')`,
      [`sess-close-${Date.now()}`, tenantId, boundUserId],
    );

    const beforeA = await owner.query('SELECT tenant_id FROM app_operator_tenants($1)', [operatorId]);
    const beforeB = await owner.query('SELECT tenant_id FROM app_operator_tenants($1)', [secondOperatorId]);
    expect(beforeA.rows.some((r) => r.tenant_id === tenantId)).toBe(true);
    expect(beforeB.rows.some((r) => r.tenant_id === tenantId)).toBe(true);

    const closed = await adminService.closeTenantCompany(operatorId, tenantId);
    expect(closed.closed).toBe(true);
    expect(closed.status).toBe('CLOSED');
    expect(closed.tenantId).toBe(tenantId);
    expect(closed.accessLinksRemoved).toBe(2);
    expect(closed.sessionsRevoked).toBeGreaterThanOrEqual(1);

    const t = await owner.query('SELECT status FROM tenants WHERE id = $1', [tenantId]);
    expect(t.rows[0].status).toBe('CLOSED');

    const links = await owner.query('SELECT count(*)::int AS c FROM operator_tenant_access WHERE tenant_id = $1', [tenantId]);
    expect(links.rows[0].c).toBe(0);

    const afterA = await owner.query('SELECT tenant_id FROM app_operator_tenants($1)', [operatorId]);
    const afterB = await owner.query('SELECT tenant_id FROM app_operator_tenants($1)', [secondOperatorId]);
    expect(afterA.rows.some((r) => r.tenant_id === tenantId)).toBe(false);
    expect(afterB.rows.some((r) => r.tenant_id === tenantId)).toBe(false);

    const switchUser = await owner.query('SELECT app_operator_tenant_user($1, $2) AS id', [operatorId, tenantId]);
    expect(switchUser.rows[0].id).toBeNull();

    const lastTenant = await owner.query('SELECT last_tenant_id FROM platform_operators WHERE id = $1', [operatorId]);
    expect(lastTenant.rows[0].last_tenant_id).toBeNull();

    const sess = await owner.query('SELECT revoked_at FROM app_sessions WHERE tenant_id = $1', [tenantId]);
    expect(sess.rows.length).toBeGreaterThanOrEqual(1);
    for (const row of sess.rows) expect(row.revoked_at).not.toBeNull();

    // Idempotent second call: no throw, nothing left to remove.
    const again = await adminService.closeTenantCompany(operatorId, tenantId);
    expect(again).toEqual({
      closed: true,
      tenantId,
      status: 'CLOSED',
      sessionsRevoked: 0,
      accessLinksRemoved: 0,
    });
  });
});

describe('PlatformService and HTTP endpoint fail closed', () => {
  it('deleteCompanyForOperator never closes the company when password verification is unavailable', async () => {
    const secondTenantName = `close-test-b-${Date.now()}`;
    const secondTenantId = (await owner.query('SELECT provision_tenant($1) AS id', [secondTenantName])).rows[0].id as string;
    tenantIds.push(secondTenantId);
    await owner.query('SELECT app_operator_bind_tenant($1, $2, $3, NULL)', [
      operatorId,
      secondTenantId,
      ['hr.write'],
    ]);

    const savedDomain = process.env.COGNITO_DOMAIN;
    process.env.COGNITO_DOMAIN = '';
    try {
      const pw = ['Wrong', 'Pass', '999'].join('');
      await expect(platformService.deleteCompanyForOperator(operatorId, secondTenantId, pw)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
    } finally {
      if (savedDomain === undefined) delete process.env.COGNITO_DOMAIN;
      else process.env.COGNITO_DOMAIN = savedDomain;
    }

    const t = await owner.query('SELECT status FROM tenants WHERE id = $1', [secondTenantId]);
    expect(t.rows[0].status).toBe('ACTIVE');
    const links = await owner.query('SELECT count(*)::int AS c FROM operator_tenant_access WHERE tenant_id = $1', [secondTenantId]);
    expect(links.rows[0].c).toBe(1);
  });

  it('POST /v1/platform/tenants/:tenantId/delete requires operator, uuid and password', async () => {
    const unauth = await fetch(`${baseUrl}/v1/platform/tenants/${randomUUID()}/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: ['Some', 'Pass', '1'].join('') }),
    });
    expect(unauth.status).toBe(403);

    const noPassword = await fetch(`${baseUrl}/v1/platform/tenants/${randomUUID()}/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-operator-sub': operatorSub },
      body: JSON.stringify({}),
    });
    expect(noPassword.status).toBe(400);

    const badUuid = await fetch(`${baseUrl}/v1/platform/tenants/not-a-uuid/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-operator-sub': operatorSub },
      body: JSON.stringify({ password: ['Some', 'Pass', '1'].join('') }),
    });
    expect(badUuid.status).toBe(400);
  });
});
