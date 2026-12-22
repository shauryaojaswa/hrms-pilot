/**
 * THE AUDITED ADMIN OVERRIDE (design §3.7 F7, §5(d)).
 *
 * The owner's requirement, in the properties this file proves:
 *
 *   1. an incomplete checklist with NO override -> processing is NOT allowed;
 *   2. WITH an override -> processing IS allowed, and the basis NAMES the
 *      override and the admin who granted it;
 *   3. the identity is still NOT VERIFIED - an override is a decision about
 *      processing, never a verification;
 *   4. an override without a reason is REFUSED, and nothing is written;
 *   5. a non-admin is REFUSED;
 *   6. the audit chain still verifies, and the override points at its row;
 *   7. tenant A cannot override for tenant B's employee;
 *   8. a revoked override stops excusing the missing documents.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { AppModule } from '../src/app.module.js';
import { AuditService } from '../src/audit/audit.service.js';
import {
  DOCUMENT_OBJECT_STORE,
  S3DocumentObjectStore,
} from '../src/documents/document-storage.js';
import { tenantObjectKey, type TenantObjectStore } from '../src/release/s3-document-store.js';
import { testUserId } from './test-ids.js';

const OWNER_URL = process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const owner = new pg.Client({ connectionString: OWNER_URL });

let app: INestApplication;
let baseUrl: string;
let tenantA: string;
let tenantB: string;
let employeeA: string;
let employeeB: string;
let userAdmin: string;
let userViewer: string;
let userSelf: string;
let userSelfBoundAdmin: string;
/** A SECOND administrator: an override is a maker-checker decision (B5). */
let userChecker: string;

/** A PDF-shaped file. The bytes are checked, not the name. */
const PDF_BYTES = Buffer.from('%PDF-1.7\nfake document bytes\n%%EOF\n', 'latin1');

/**
 * The object store, faked.
 *
 * It sits UNDER the real store: the key is built by the real
 * `tenantObjectKey`, so the key layout is the product's and not the test's.
 */
class FakeObjectStore implements TenantObjectStore {
  readonly name = 'fake';
  readonly objects = new Map<string, Buffer>();

  async putObject(
    tenantId: string,
    prefix: string,
    name: string,
    body: Buffer,
  ): Promise<{ key: string; etag?: string }> {
    const key = tenantObjectKey(tenantId, prefix, name);
    this.objects.set(key, body);
    return { key, etag: '"fake-etag"' };
  }

  async getObject(tenantId: string, prefix: string, name: string): Promise<{ body: Buffer; contentType?: string }> {
    return { body: this.objects.get(tenantObjectKey(tenantId, prefix, name))!, contentType: 'application/pdf' };
  }
}

const fakeStore = new FakeObjectStore();

function headers(options: {
  tenantId?: string;
  userId?: string;
  roles?: string[];
  form?: boolean;
}): Record<string, string> {
  const h: Record<string, string> = {};
  if (options.tenantId) h['x-tenant-id'] = options.tenantId;
  if (options.userId) h['x-user-id'] = options.userId;
  if (options.roles) h['x-roles'] = options.roles.join(',');
  // A multipart request must carry its OWN content type, with the boundary.
  if (!options.form) h['content-type'] = 'application/json';
  return h;
}

async function call(path: string, options: any = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers: headers(options),
    body: options.form ?? (options.body === undefined ? undefined : JSON.stringify(options.body)),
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

/** The rows of a table, as the OWNER sees them (no RLS). */
async function rows(sql: string, params: unknown[] = []) {
  const r = await owner.query(sql, params);
  return r.rows;
}

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant('it_override_a') AS id`)).rows[0].id;
  tenantB = (await owner.query(`SELECT provision_tenant('it_override_b') AS id`)).rows[0].id;

  userAdmin = testUserId(tenantA, 1);
  userViewer = testUserId(tenantA, 2);
  userSelf = testUserId(tenantA, 3);
  userSelfBoundAdmin = testUserId(tenantA, 4);
  userChecker = testUserId(tenantA, 5);

  for (const [uid, name] of [
    [userAdmin, 'override-admin@test.com'],
    [userViewer, 'override-viewer@test.com'],
    [userSelf, 'override-self@test.com'],
    [userSelfBoundAdmin, 'override-self-admin@test.com'],
    [userChecker, 'override-checker@test.com'],
  ] as Array<[string, string]>) {
    await owner.query(
      `INSERT INTO users (tenant_id, id, full_name, email, status) VALUES ($1,$2,$3,$4,'ACTIVE')
       ON CONFLICT (id) DO NOTHING`,
      [tenantA, uid, name, name],
    );
  }
  await owner.query(
    `INSERT INTO memberships (tenant_id, user_id, roles) VALUES ($1,$2,$3)`,
    [tenantA, userAdmin, ['hr.view', 'hr.write', 'payroll.run']],
  );
  await owner.query(
    `INSERT INTO memberships (tenant_id, user_id, roles) VALUES ($1,$2,$3)`,
    [tenantA, userViewer, ['hr.view']],
  );
  await owner.query(
    `INSERT INTO memberships (tenant_id, user_id, roles) VALUES ($1,$2,$3)`,
    [tenantA, userChecker, ['hr.view', 'hr.write', 'payroll.run']],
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
       VALUES ($1,'O-A','Override Employee A','1990-01-01','MALE','2024-01-01',$2) RETURNING id`,
      [tenantA, placeA.location],
    )
  ).rows[0].id;
  employeeB = (
    await owner.query(
      `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id)
       VALUES ($1,'O-B','Override Employee B','1990-01-01','MALE','2024-01-01',$2) RETURNING id`,
      [tenantB, placeB.location],
    )
  ).rows[0].id;

  // The self principal: bound to employee A, with no roles.
  await owner.query(
    `INSERT INTO memberships (tenant_id, user_id, employee_id, roles) VALUES ($1,$2,$3,$4)`,
    [tenantA, userSelf, employeeA, []],
  );
  // An admin who is ALSO an employee. They may act for other employees; the
  // route they use is the admin route, never the self one.
  await owner.query(
    `INSERT INTO memberships (tenant_id, user_id, employee_id, roles) VALUES ($1,$2,$3,$4)`,
    [tenantA, userSelfBoundAdmin, employeeA, ['hr.view', 'hr.write', 'payroll.run']],
  );

  // The requirement catalogue of tenant A: two required documents, neither
  // of them uploaded yet.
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

  const store = app.get<S3DocumentObjectStore>(DOCUMENT_OBJECT_STORE);
  (store as unknown as { store: TenantObjectStore }).store = fakeStore;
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
    userId: userAdmin,
    roles: ['hr.view'],
  });
  expect(r.status).toBe(200);
  return r.json;
}

/** One marksheet on file, so there is a document row to stay NOT_VERIFIED. */
async function uploadMarksheet() {
  const form = new FormData();
  form.append('file', new Blob([PDF_BYTES], { type: 'application/pdf' }), 'marksheet.pdf');
  form.append('documentType', 'MARKSHEET_10');
  const r = await call(`/v1/employees/${employeeA}/documents`, {
    method: 'POST',
    tenantId: tenantA,
    userId: userAdmin,
    roles: ['hr.write'],
    form,
  });
  expect(r.status).toBe(201);
  return r.json;
}

/**
 * The override, end to end: the MAKER asks, and a DIFFERENT person approves.
 *
 * The request on its own opens nothing - an override that lets a payroll
 * proceed is a decision about money, and it takes two people (B5).
 */
async function grantOverride(reason = 'Aadhaar scan is with the notary, payroll must not wait for it') {
  const asked = await call(`/v1/employees/${employeeA}/onboarding/overrides`, {
    method: 'POST',
    tenantId: tenantA,
    userId: userAdmin,
    roles: ['hr.write', 'payroll.run'],
    body: { reason },
  });
  expect(asked.status).toBe(201);
  expect(asked.json.status).toBe('PENDING');
  const approved = await call(
    `/v1/employees/${employeeA}/onboarding/overrides/${asked.json.id}/approve`,
    {
      method: 'POST',
      tenantId: tenantA,
      userId: userChecker,
      roles: ['hr.write', 'payroll.run'],
      body: {},
    },
  );
  expect(approved.status).toBe(201);
  return approved.json;
}

describe('the audited admin override', () => {
  it('an incomplete checklist with NO override does not allow processing', async () => {
    const checklistBody = await checklist();
    expect(checklistBody.gates.presence.complete).toBe(false);
    expect(checklistBody.gates.presence.missing).toContain('PAN');
    expect(checklistBody.gates.processing.allowed).toBe(false);
    expect(checklistBody.gates.processing.basis).toBe('DOCUMENTS_MISSING');
    expect(checklistBody.gates.processing.override).toBeNull();
    // And the identity is not verified - it never is, without a provider.
    expect(checklistBody.gates.verification.state).toBe('NOT_VERIFIED');
    expect(checklistBody.override).toBeNull();
  });

  it('an override with a reason allows processing, and the basis NAMES it', async () => {
    await uploadMarksheet();

    const granted = await grantOverride();
    expect(granted.gate).toBe('DOCUMENTS_INCOMPLETE');
    expect(granted.decision).toBe('ALLOW_PAYROLL');
    // The person who APPROVED it is the one the record names; the person who
    // asked for it is in the snapshot.
    expect(granted.actorId).toBe(userChecker);
    expect(granted.requestedBy).toBe(userAdmin);
    expect(granted.reason).toMatch(/notary/);
    // The snapshot records what was missing at that moment.
    expect(granted.missingSnapshot.missing).toContain('PAN');
    expect(granted.auditId).toBeTruthy();

    const after = await checklist();
    expect(after.gates.processing.allowed).toBe(true);
    expect(after.gates.processing.basis).toBe('OVERRIDE');
    expect(after.gates.processing.override.id).toBe(granted.id);
    expect(after.gates.processing.override.actorId).toBe(userChecker);
    // The words say what it is: processing allowed by an override, and the
    // identity is NOT verified.
    expect(after.gates.processing.label).toMatch(/allowed by override - identity NOT verified/i);
    expect(after.gates.processing.reason).toMatch(/allowed by override - identity NOT verified/i);
    expect(after.gates.processing.reason).toContain(granted.id);
    expect(after.override.id).toBe(granted.id);
  });

  it('an override NEVER looks like a verification', async () => {
    const documents = await rows(
      `SELECT verification_status, provider_id FROM employee_documents WHERE tenant_id = $1 AND employee_id = $2`,
      [tenantA, employeeA],
    );
    expect(documents.length).toBeGreaterThan(0);
    for (const document of documents) {
      expect(document.verification_status).toBe('NOT_VERIFIED');
      expect(document.provider_id).toBeNull();
    }

    const checklistBody = await checklist();
    // The second gate is untouched by the override.
    expect(checklistBody.gates.verification.state).toBe('NOT_VERIFIED');
    expect(checklistBody.gates.verification.available).toBe(false);
    expect(checklistBody.gates.verification.providerId).toBeNull();
    // The third gate is a decision, and it says the identity is not verified.
    expect(checklistBody.gates.processing.identityVerified).toBe(false);
    // There is no column on the override that says "verified", and none on
    // the document either.
    const overrideColumns = await rows(
      `SELECT column_name FROM information_schema.columns
        WHERE table_name = 'onboarding_overrides' AND column_name LIKE '%verif%'`,
    );
    expect(overrideColumns.length).toBe(0);
  });

  it('the override points at its audit row, and the chain still verifies', async () => {
    const overrides = await rows(
      `SELECT id, audit_id, actor_id, reason FROM onboarding_overrides WHERE tenant_id = $1`,
      [tenantA],
    );
    expect(overrides.length).toBe(1);
    const override = overrides[0];

    const auditRows = await rows(
      `SELECT id, action, entity, entity_id, actor_id FROM audit_log WHERE tenant_id = $1 AND id = $2`,
      [tenantA, override.audit_id],
    );
    expect(auditRows.length).toBe(1);
    expect(auditRows[0].action).toBe('onboarding.override.granted');
    expect(auditRows[0].entity).toBe('employee');
    expect(auditRows[0].entity_id).toBe(employeeA);
    // The person who GRANTED it is the one the audit row names: the maker
    // asked, the checker allowed.
    expect(auditRows[0].actor_id).toBe(userChecker);

    // The chain itself: every entry links to the one before it.
    const chain = await rows(
      `SELECT id, prev_hash, entry_hash FROM audit_log WHERE tenant_id = $1 ORDER BY id`,
      [tenantA],
    );
    let previous: string | null = null;
    for (const entry of chain) {
      expect(entry.prev_hash).toBe(previous);
      previous = entry.entry_hash;
    }

    // And the product's own verifier agrees.
    const audit = app.get(AuditService);
    const verified = await audit.verify(tenantA);
    expect(verified.ok).toBe(true);
    expect(verified.checked).toBe(chain.length);
  });

  it('an override without a reason is REFUSED, and nothing is written', async () => {
    const before = await rows(`SELECT count(*)::int AS n FROM onboarding_overrides WHERE tenant_id = $1`, [
      tenantA,
    ]);

    for (const body of [{}, { reason: '' }, { reason: 'urgent' }, { reason: '   too short   ' }]) {
      const r = await call(`/v1/employees/${employeeA}/onboarding/overrides`, {
        method: 'POST',
        tenantId: tenantA,
        userId: userAdmin,
        roles: ['hr.write', 'payroll.run'],
        body,
      });
      expect(r.status).toBe(400);
      expect(r.json.message).toMatch(/reason/i);
    }

    const after = await rows(`SELECT count(*)::int AS n FROM onboarding_overrides WHERE tenant_id = $1`, [
      tenantA,
    ]);
    expect(after[0].n).toBe(before[0].n);

    // And the refusal is in the audit chain.
    const refusals = await rows(
      `SELECT actor_id, after FROM audit_log
        WHERE tenant_id = $1 AND action = 'ACCESS_DENIED:onboarding.override.requested'`,
      [tenantA],
    );
    expect(refusals.length).toBeGreaterThan(0);
    expect(refusals[refusals.length - 1].after.reason).toBe('NO_REASON');
  });

  it('a NON-ADMIN is refused', async () => {
    const before = await rows(`SELECT count(*)::int AS n FROM onboarding_overrides WHERE tenant_id = $1`, [
      tenantA,
    ]);

    // A viewer: no hr.write, no payroll.run.
    const viewer = await call(`/v1/employees/${employeeA}/onboarding/overrides`, {
      method: 'POST',
      tenantId: tenantA,
      userId: userViewer,
      roles: ['hr.view'],
      body: { reason: 'I would really like to allow this payroll to proceed' },
    });
    expect(viewer.status).toBe(403);

    // No roles at all.
    const nobody = await call(`/v1/employees/${employeeA}/onboarding/overrides`, {
      method: 'POST',
      tenantId: tenantA,
      userId: userSelf,
      roles: [],
      body: { reason: 'I would really like to allow this payroll to proceed' },
    });
    expect(nobody.status).toBe(403);

    // hr.write but not payroll.run: the decision lets a payroll proceed, so
    // it is a payroll decision too (design §3.7).
    const half = await call(`/v1/employees/${employeeA}/onboarding/overrides`, {
      method: 'POST',
      tenantId: tenantA,
      userId: userViewer,
      roles: ['hr.write'],
      body: { reason: 'I would really like to allow this payroll to proceed' },
    });
    expect(half.status).toBe(403);

    const after = await rows(`SELECT count(*)::int AS n FROM onboarding_overrides WHERE tenant_id = $1`, [
      tenantA,
    ]);
    expect(after[0].n).toBe(before[0].n);
  });

  it('a REVOKED override stops excusing the missing documents', async () => {
    const list = await call(`/v1/employees/${employeeA}/onboarding/overrides`, {
      tenantId: tenantA,
      userId: userAdmin,
      roles: ['hr.view'],
    });
    expect(list.status).toBe(200);
    expect(list.json.items.length).toBe(1);
    const overrideId = list.json.items[0].id;

    const revoked = await call(
      `/v1/employees/${employeeA}/onboarding/overrides/${overrideId}/revoke`,
      {
        method: 'POST',
        tenantId: tenantA,
        userId: userAdmin,
        roles: ['hr.write', 'payroll.run'],
        body: { reason: 'The Aadhaar arrived and the override is no longer needed' },
      },
    );
    expect(revoked.status).toBe(201);
    expect(revoked.json.revokedAt).toBeTruthy();
    expect(revoked.json.revokedBy).toBe(userAdmin);

    const after = await checklist();
    expect(after.gates.processing.allowed).toBe(false);
    expect(after.gates.processing.basis).toBe('DOCUMENTS_MISSING');
    expect(after.gates.processing.override).toBeNull();

    const audits = await rows(
      `SELECT action FROM audit_log WHERE tenant_id = $1 AND action = 'onboarding.override.revoked'`,
      [tenantA],
    );
    expect(audits.length).toBe(1);
  });
});

describe('the override and the tenant boundary', () => {
  it('tenant A cannot override for tenant B\'s employee', async () => {
    const r = await call(`/v1/employees/${employeeB}/onboarding/overrides`, {
      method: 'POST',
      tenantId: tenantA,
      userId: userAdmin,
      roles: ['hr.write', 'payroll.run'],
      body: { reason: 'This employee belongs to another tenant entirely' },
    });
    // The employee is not a row of this tenant, so there is nothing to
    // override.
    expect(r.status).toBe(404);

    const inB = await rows(`SELECT count(*)::int AS n FROM onboarding_overrides WHERE tenant_id = $1`, [
      tenantB,
    ]);
    expect(inB[0].n).toBe(0);
  });

  it('tenant A cannot SEE tenant B\'s overrides', async () => {
    const r = await call(`/v1/employees/${employeeB}/onboarding/overrides`, {
      tenantId: tenantA,
      userId: userAdmin,
      roles: ['hr.view'],
    });
    expect(r.status).toBe(200);
    expect(r.json.items.length).toBe(0);
  });

  it('the database refuses an override whose audit row belongs to another tenant', async () => {
    // An audit row of tenant B, inserted as the owner (the application role
    // may only write audit rows inside its own tenant).
    const foreign = (
      await owner.query(
        `INSERT INTO audit_log (tenant_id, action, entity) VALUES ($1,'verify.foreign','test') RETURNING id`,
        [tenantB],
      )
    ).rows[0].id;

    await owner.query('BEGIN');
    await owner.query('SET LOCAL ROLE hrms_app');
    await owner.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantA]);
    let message: string | null = null;
    try {
      await owner.query(
        `INSERT INTO onboarding_overrides
           (tenant_id, employee_id, gate, decision, reason, actor_id, audit_id)
         VALUES ($1,$2,'DOCUMENTS_INCOMPLETE','ALLOW_PAYROLL','a reason long enough to pass',$3,$4)`,
        [tenantA, employeeA, userAdmin, foreign],
      );
    } catch (error) {
      message = String((error as Error).message);
    }
    await owner.query('ROLLBACK');
    expect(message).toMatch(/not a row of this tenant/i);
  });

  it('the override row is evidence: it cannot be edited, and only a revocation moves', async () => {
    const override = (
      await rows(`SELECT id FROM onboarding_overrides WHERE tenant_id = $1 LIMIT 1`, [tenantA])
    )[0];

    await owner.query('BEGIN');
    await owner.query('SET LOCAL ROLE hrms_app');
    await owner.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantA]);
    let message: string | null = null;
    try {
      await owner.query(
        `UPDATE onboarding_overrides SET reason = 'a different reason entirely' WHERE tenant_id = $1 AND id = $2`,
        [tenantA, override.id],
      );
    } catch (error) {
      message = String((error as Error).message);
    }
    await owner.query('ROLLBACK');
    expect(message).toMatch(/evidence/i);
  });

  it('the application cannot DELETE an override', async () => {
    const override = (
      await rows(`SELECT id FROM onboarding_overrides WHERE tenant_id = $1 LIMIT 1`, [tenantA])
    )[0];
    await owner.query('BEGIN');
    await owner.query('SET LOCAL ROLE hrms_app');
    await owner.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantA]);
    let message: string | null = null;
    try {
      await owner.query(`DELETE FROM onboarding_overrides WHERE tenant_id = $1 AND id = $2`, [
        tenantA,
        override.id,
      ]);
    } catch (error) {
      message = String((error as Error).message);
    }
    await owner.query('ROLLBACK');
    expect(message).toMatch(/permission denied/i);
  });
});
