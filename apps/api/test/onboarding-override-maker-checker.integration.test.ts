/**
 * THE AUDITED ADMIN OVERRIDE, WITH ITS MAKER-CHECKER (master prompt B5).
 *
 * The four properties this file proves, one test each:
 *
 *   1. TENANT ISOLATION - tenant A cannot ask for, approve, see or be
 *      affected by an override that belongs to tenant B;
 *   2. THE OVERRIDE IS AUDITED - the request and the grant are in the
 *      hash-chained audit trail, the override points at its own audit row,
 *      and the chain still verifies;
 *   3. MAKER-CHECKER IS ENFORCED - the requester cannot approve their own
 *      request, the requester is refused by the service AND by the
 *      database, and a second person is what opens the gate;
 *   4. THE PRE-FLIGHT FINDING APPEARS - `DOCUMENTS_INCOMPLETE` is a BLOCKER
 *      with nothing on file, and it stays visible as a WARNING naming the
 *      override once one is in force. An override is never silent.
 *
 * WHAT CHANGED FROM THE FIRST VERSION OF THE OVERRIDE
 *
 * `POST /v1/employees/:id/onboarding/overrides` used to open the gate by
 * itself. It now records a REQUEST; a DIFFERENT person approves it at
 * `POST /v1/employees/:id/onboarding/overrides/:requestId/approve`. That is
 * the maker-checker B5 asks for, and the request lives in
 * `maker_checker_requests` - the table whose CHECK constraint says
 * `approved_by <> requested_by`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { AppModule } from '../src/app.module.js';
import { AuditService } from '../src/audit/audit.service.js';
import { testUserId } from './test-ids.js';

const OWNER_URL = process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const owner = new pg.Client({ connectionString: OWNER_URL });

let app: INestApplication;
let baseUrl: string;
let tenantA: string;
let tenantB: string;
let employeeA: string;
let employeeB: string;
/** A second employee of tenant A, used where no override may be in force. */
let employeeC: string;
/** The person who asks for the override. */
let maker: string;
/** The person who approves it - a different human. */
let checker: string;
/** A reader with no rights to change anything. */
let viewer: string;

function headers(options: { tenantId?: string; userId?: string; roles?: string[] }): Record<string, string> {
  const h: Record<string, string> = { 'content-type': 'application/json' };
  if (options.tenantId) h['x-tenant-id'] = options.tenantId;
  if (options.userId) h['x-user-id'] = options.userId;
  if (options.roles) h['x-roles'] = options.roles.join(',');
  return h;
}

async function call(path: string, options: any = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers: headers(options),
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  let json: any = null;
  if (text.length > 0) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { status: response.status, json, text };
}

async function rows(sql: string, params: unknown[] = []) {
  const r = await owner.query(sql, params);
  return r.rows;
}

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant('it_mc_a') AS id`)).rows[0].id;
  tenantB = (await owner.query(`SELECT provision_tenant('it_mc_b') AS id`)).rows[0].id;

  maker = testUserId(tenantA, 1);
  checker = testUserId(tenantA, 2);
  viewer = testUserId(tenantA, 3);
  const makerInB = testUserId(tenantB, 1);

  for (const [tenant, uid, name] of [
    [tenantA, maker, 'maker@test.com'],
    [tenantA, checker, 'checker@test.com'],
    [tenantA, viewer, 'viewer@test.com'],
    [tenantB, makerInB, 'maker-b@test.com'],
  ] as Array<[string, string, string]>) {
    await owner.query(
      `INSERT INTO users (tenant_id, id, full_name, email, status) VALUES ($1,$2,$3,$4,'ACTIVE')
       ON CONFLICT (id) DO NOTHING`,
      [tenant, uid, name, name],
    );
  }
  await owner.query(
    `INSERT INTO memberships (tenant_id, user_id, roles) VALUES ($1,$2,$3)`,
    [tenantA, maker, ['hr.view', 'hr.write', 'payroll.run']],
  );
  await owner.query(
    `INSERT INTO memberships (tenant_id, user_id, roles) VALUES ($1,$2,$3)`,
    [tenantA, checker, ['hr.view', 'hr.write', 'payroll.run']],
  );
  await owner.query(
    `INSERT INTO memberships (tenant_id, user_id, roles) VALUES ($1,$2,$3)`,
    [tenantA, viewer, ['hr.view']],
  );
  await owner.query(
    `INSERT INTO memberships (tenant_id, user_id, roles) VALUES ($1,$2,$3)`,
    [tenantB, makerInB, ['hr.view', 'hr.write', 'payroll.run']],
  );

  const seed = async (tenant: string, tag: string) => {
    const entity = (
      await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,$2) RETURNING id`, [
        tenant,
        `Entity ${tag}`,
      ])
    ).rows[0].id;
    const location = (
      await owner.query(
        `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,$3,'MH') RETURNING id`,
        [tenant, entity, `Office ${tag}`],
      )
    ).rows[0].id;
    return { entity, location };
  };
  const placeA = await seed(tenantA, 'A');
  const placeB = await seed(tenantB, 'B');

  employeeA = (
    await owner.query(
      `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id)
       VALUES ($1,'MC-A','Maker Checker Employee A','1990-01-01','MALE','2024-01-01',$2) RETURNING id`,
      [tenantA, placeA.location],
    )
  ).rows[0].id;
  employeeB = (
    await owner.query(
      `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id)
       VALUES ($1,'MC-B','Maker Checker Employee B','1990-01-01','MALE','2024-01-01',$2) RETURNING id`,
      [tenantB, placeB.location],
    )
  ).rows[0].id;
  employeeC = (
    await owner.query(
      `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id)
       VALUES ($1,'MC-C','Maker Checker Employee C','1990-01-01','MALE','2024-01-01',$2) RETURNING id`,
      [tenantA, placeA.location],
    )
  ).rows[0].id;

  // The requirement catalogue of tenant A: two required documents, neither on
  // file. Tenant B has no catalogue at all.
  for (const type of ['AADHAAR', 'PAN']) {
    await owner.query(
      `INSERT INTO document_requirements (tenant_id, document_type, label, required)
       VALUES ($1,$2,$3,true)`,
      [tenantA, type, type],
    );
  }

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.listen(0);
  baseUrl = `http://127.0.0.1:${app.getHttpServer().address().port}`;
}, 60_000);

afterAll(async () => {
  await app?.close();
  await owner.query('SELECT purge_tenant($1)', [tenantA]);
  await owner.query('SELECT purge_tenant($1)', [tenantB]);
  await owner.end();
}, 60_000);

/** The checklist of employee A, as the administrator sees it. */
async function checklist() {
  const r = await call(`/v1/employees/${employeeA}/onboarding`, {
    tenantId: tenantA,
    userId: maker,
    roles: ['hr.view'],
  });
  expect(r.status).toBe(200);
  return r.json;
}

/** Ask for an override, as the maker. */
async function requestOverride(userId = maker) {
  return call(`/v1/employees/${employeeA}/onboarding/overrides`, {
    method: 'POST',
    tenantId: tenantA,
    userId,
    roles: ['hr.view', 'hr.write', 'payroll.run'],
    body: { reason: 'The Aadhaar scan is with the notary and the joining date cannot move' },
  });
}

describe('the maker-checker on the audited override', () => {
  it('a request opens NOTHING: the gate stays shut until a second person agrees', async () => {
    const before = await checklist();
    expect(before.gates.presence.complete).toBe(false);
    expect(before.gates.processing.allowed).toBe(false);
    expect(before.gates.processing.basis).toBe('DOCUMENTS_MISSING');

    const asked = await requestOverride();
    expect(asked.status).toBe(201);
    expect(asked.json.status).toBe('PENDING');
    expect(asked.json.requestedBy).toBe(maker);
    expect(asked.json.reason).toMatch(/notary/);
    expect(asked.json.missing).toEqual(expect.arrayContaining(['AADHAAR', 'PAN']));

    // Nothing is open yet.
    const after = await checklist();
    expect(after.gates.processing.allowed).toBe(false);
    expect(after.gates.processing.basis).toBe('DOCUMENTS_MISSING');
    expect(after.gates.processing.override).toBeNull();

    // And no override row exists yet.
    const overrides = await rows(
      `SELECT id FROM onboarding_overrides WHERE tenant_id = $1 AND employee_id = $2`,
      [tenantA, employeeA],
    );
    expect(overrides.length).toBe(0);
  });

  it('the requester CANNOT approve their own request', async () => {
    const asked = await requestOverride();
    expect(asked.status).toBe(201);
    const requestId = asked.json.id;

    const selfApproved = await call(
      `/v1/employees/${employeeA}/onboarding/overrides/${requestId}/approve`,
      {
        method: 'POST',
        tenantId: tenantA,
        userId: maker,
        roles: ['hr.view', 'hr.write', 'payroll.run'],
        body: {},
      },
    );
    expect(selfApproved.status).toBe(403);
    expect(selfApproved.json.message).toMatch(/maker-checker/i);

    // Nothing was written, and the refusal is in the audit trail.
    const overrides = await rows(
      `SELECT id FROM onboarding_overrides WHERE tenant_id = $1 AND employee_id = $2`,
      [tenantA, employeeA],
    );
    expect(overrides.length).toBe(0);
    const refusals = await rows(
      `SELECT after FROM audit_log
        WHERE tenant_id = $1 AND action = 'ACCESS_DENIED:onboarding.override.granted'`,
      [tenantA],
    );
    expect(refusals.length).toBeGreaterThan(0);
    expect(refusals[refusals.length - 1].after.reason).toBe('MAKER_IS_CHECKER');
  });

  it('the DATABASE refuses to record a self-approval, whatever the service says', async () => {
    // The second line of defence: the table's own CHECK constraint.
    await owner.query('BEGIN');
    await owner.query('SET LOCAL ROLE hrms_app');
    await owner.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantA]);
    let message: string | null = null;
    try {
      await owner.query(
        `INSERT INTO maker_checker_requests
           (tenant_id, action, payload, requested_by, status, approved_by, reason)
         VALUES ($1,'onboarding.override','{}'::jsonb,$2,'APPROVED',$2,'a reason long enough to pass')`,
        [tenantA, maker],
      );
    } catch (error) {
      message = String((error as Error).message);
    }
    await owner.query('ROLLBACK');
    expect(message).toMatch(/maker_checker_requests_check/i);
  });

  it('a DIFFERENT person approves it, and then - and only then - the gate opens', async () => {
    const asked = await requestOverride();
    expect(asked.status).toBe(201);
    const requestId = asked.json.id;

    const approved = await call(
      `/v1/employees/${employeeA}/onboarding/overrides/${requestId}/approve`,
      {
        method: 'POST',
        tenantId: tenantA,
        userId: checker,
        roles: ['hr.view', 'hr.write', 'payroll.run'],
        body: {},
      },
    );
    expect(approved.status).toBe(201);
    expect(approved.json.gate).toBe('DOCUMENTS_INCOMPLETE');
    expect(approved.json.decision).toBe('ALLOW_PAYROLL');
    expect(approved.json.actorId).toBe(checker);
    expect(approved.json.requestedBy).toBe(maker);
    // The snapshot says what was missing when the decision was made.
    expect(approved.json.missingSnapshot.missing).toEqual(expect.arrayContaining(['AADHAAR', 'PAN']));
    expect(approved.json.auditId).toBeTruthy();

    // The gate opens, and it says what opened it.
    const after = await checklist();
    expect(after.gates.processing.allowed).toBe(true);
    expect(after.gates.processing.basis).toBe('OVERRIDE');
    expect(after.gates.processing.override.id).toBe(approved.json.id);
    expect(after.gates.processing.label).toMatch(/allowed by override - identity NOT verified/i);

    // The identity is still NOT verified: an override is a decision about
    // processing and never a verification.
    expect(after.gates.verification.state).toBe('NOT_VERIFIED');
    expect(after.gates.processing.identityVerified).toBe(false);

    // And the request is closed.
    const requests = await rows(
      `SELECT status, approved_by FROM maker_checker_requests WHERE tenant_id = $1 AND id = $2`,
      [tenantA, requestId],
    );
    expect(requests.length).toBe(1);
    expect(requests[0].status).toBe('APPROVED');
    expect(requests[0].approved_by).toBe(checker);
  });

  it('an override without a reason is REFUSED, audited and not written', async () => {
    const before = await rows(`SELECT count(*)::int AS n FROM onboarding_overrides WHERE tenant_id = $1`, [
      tenantA,
    ]);
    const r = await call(`/v1/employees/${employeeA}/onboarding/overrides`, {
      method: 'POST',
      tenantId: tenantA,
      userId: maker,
      roles: ['hr.view', 'hr.write', 'payroll.run'],
      body: { reason: 'urgent' },
    });
    expect(r.status).toBe(400);
    expect(r.json.message).toMatch(/reason/i);

    const after = await rows(`SELECT count(*)::int AS n FROM onboarding_overrides WHERE tenant_id = $1`, [
      tenantA,
    ]);
    expect(after[0].n).toBe(before[0].n);
  });

  it('a viewer cannot ask for one', async () => {
    const r = await call(`/v1/employees/${employeeA}/onboarding/overrides`, {
      method: 'POST',
      tenantId: tenantA,
      userId: viewer,
      roles: ['hr.view'],
      body: { reason: 'I would really like to allow this payroll to proceed' },
    });
    expect(r.status).toBe(403);
  });
});

describe('the override and the audit trail', () => {
  it('the request and the grant are both audited, and the chain still verifies', async () => {
    const asked = await rows(
      `SELECT action, actor_id, entity_id FROM audit_log
        WHERE tenant_id = $1 AND action = 'onboarding.override.requested'`,
      [tenantA],
    );
    expect(asked.length).toBeGreaterThan(0);
    expect(asked[0].actor_id).toBe(maker);
    expect(asked[0].entity_id).toBe(employeeA);

    const granted = await rows(
      `SELECT id, action, actor_id, entity_id FROM audit_log
        WHERE tenant_id = $1 AND action = 'onboarding.override.granted'`,
      [tenantA],
    );
    expect(granted.length).toBe(1);
    expect(granted[0].actor_id).toBe(checker);
    expect(granted[0].entity_id).toBe(employeeA);

    // The override row points at its own audit row.
    const overrides = await rows(
      `SELECT id, audit_id, actor_id FROM onboarding_overrides WHERE tenant_id = $1`,
      [tenantA],
    );
    expect(overrides.length).toBe(1);
    expect(String(overrides[0].audit_id)).toBe(String(granted[0].id));

    // The chain itself is intact.
    const chain = await rows(
      `SELECT id, prev_hash, entry_hash FROM audit_log WHERE tenant_id = $1 ORDER BY id`,
      [tenantA],
    );
    let previous: string | null = null;
    for (const entry of chain) {
      expect(entry.prev_hash).toBe(previous);
      previous = entry.entry_hash;
    }
    const audit = app.get(AuditService);
    const verified = await audit.verify(tenantA);
    expect(verified.ok).toBe(true);
    expect(verified.checked).toBe(chain.length);
  });
});

describe('the pre-flight finding', () => {
  it('DOCUMENTS_INCOMPLETE is a BLOCKER while the documents are missing', async () => {
    // Employee C has no override in force, so the finding is a BLOCKER.
    const r = await call(`/v1/onboarding/preflight?employeeId=${employeeC}`, {
      tenantId: tenantA,
      userId: maker,
      roles: ['payroll.view'],
    });
    expect(r.status).toBe(200);
    const finding = r.json.findings.find((item: any) => item.code === 'DOCUMENTS_INCOMPLETE');
    expect(finding).toBeTruthy();
    expect(finding.employeeId).toBe(employeeC);
    expect(finding.severity).toBe('BLOCKER');
    expect(finding.missing).toEqual(expect.arrayContaining(['AADHAAR', 'PAN']));
    expect(finding.overrideId).toBeNull();
  });

  it('with an override in force the finding STAYS, as a WARNING that names it', async () => {
    const r = await call(`/v1/onboarding/preflight?employeeId=${employeeA}`, {
      tenantId: tenantA,
      userId: maker,
      roles: ['payroll.view'],
    });
    expect(r.status).toBe(200);
    const finding = r.json.findings.find((item: any) => item.code === 'DOCUMENTS_INCOMPLETE');
    expect(finding).toBeTruthy();
    // Never a resolved finding: the override downgrades it, it does not
    // remove it.
    expect(finding.severity).toBe('WARNING');
    expect(finding.overrideId).toBeTruthy();
    expect(finding.message).toMatch(/audited override/i);
    // And it says in words that nothing was verified.
    expect(finding.message).toMatch(/NOT verified/i);
    // The grantor is named. This is the loudest sentence in the product - it is
    // what a payroll officer reads before deciding to proceed - and it used to
    // name the person by UUID, which no reader can use.
    expect(finding.message, 'the grantor is named').toContain('checker@test.com');
    expect(finding.message, 'the grantor is not a uuid').not.toContain(checker);
  });
});

describe('the override and the tenant boundary', () => {
  it('tenant A cannot ask for an override for tenant B\'s employee', async () => {
    const r = await call(`/v1/employees/${employeeB}/onboarding/overrides`, {
      method: 'POST',
      tenantId: tenantA,
      userId: maker,
      roles: ['hr.view', 'hr.write', 'payroll.run'],
      body: { reason: 'This employee belongs to another tenant entirely' },
    });
    expect(r.status).toBe(404);

    const inB = await rows(`SELECT count(*)::int AS n FROM onboarding_overrides WHERE tenant_id = $1`, [
      tenantB,
    ]);
    expect(inB[0].n).toBe(0);
  });

  it('tenant A cannot SEE tenant B\'s requests or overrides', async () => {
    const requests = await call(`/v1/onboarding/override-requests`, {
      tenantId: tenantA,
      userId: maker,
      roles: ['hr.view'],
    });
    expect(requests.status).toBe(200);
    expect((requests.json.items ?? []).length).toBeGreaterThan(0);
    for (const item of requests.json.items) {
      expect(item.employeeId).toBe(employeeA);
    }

    const overrides = await call(`/v1/employees/${employeeB}/onboarding/overrides`, {
      tenantId: tenantA,
      userId: maker,
      roles: ['hr.view'],
    });
    expect(overrides.status).toBe(200);
    expect(overrides.json.items.length).toBe(0);
  });

  it('tenant A\'s pre-flight says nothing about tenant B', async () => {
    const r = await call(`/v1/onboarding/preflight`, {
      tenantId: tenantA,
      userId: maker,
      roles: ['payroll.view'],
    });
    expect(r.status).toBe(200);
    for (const finding of r.json.findings) {
      expect(finding.employeeId).not.toBe(employeeB);
    }
  });

  it('tenant B\'s own employee is a separate row, with its own state', async () => {
    const asked = await call(`/v1/employees/${employeeB}/onboarding/overrides`, {
      method: 'POST',
      tenantId: tenantB,
      userId: testUserId(tenantB, 1),
      roles: ['hr.view', 'hr.write', 'payroll.run'],
      body: { reason: 'A reason long enough to be stored by the database' },
    });
    expect(asked.status).toBe(201);
    expect(asked.json.employeeId).toBe(employeeB);

    // Tenant A still sees nothing of it.
    const overrides = await call(`/v1/employees/${employeeB}/onboarding/overrides`, {
      tenantId: tenantA,
      userId: maker,
      roles: ['hr.view'],
    });
    expect(overrides.json.items.length).toBe(0);
  });
});
