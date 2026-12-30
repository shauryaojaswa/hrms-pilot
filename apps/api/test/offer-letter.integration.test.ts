/**
 * THE OFFER LETTER (design §3.3, §5(e)).
 *
 * The properties this file proves:
 *
 *   1. the letter's amounts are the EMPLOYEE'S ACTUAL compensation - the
 *      effective salary version's own figures, not something typed in;
 *   2. the letter carries a tamper-evident record, and it says in words what
 *      that record is and what it is NOT;
 *   3. the record verifies, and a letter that has been changed does not;
 *   4. the same content renders the same bytes;
 *   5. tenant A cannot see, download or accept tenant B's letter.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { pdfText } from '@hrms/payslip';
import { AppModule } from '../src/app.module.js';
import { AuditService } from '../src/audit/audit.service.js';
import {
  LETTER_OBJECT_STORE,
  S3LetterObjectStore,
} from '../src/letters/letter-storage.js';
import { tenantObjectKey, type TenantObjectStore } from '../src/release/s3-document-store.js';
import { testUserId } from './test-ids.js';

const OWNER_URL = process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const owner = new pg.Client({ connectionString: OWNER_URL });

let app: INestApplication;
let baseUrl: string;
let tenantA: string;
let tenantB: string;
let employeeA: string;
let employeeColleague: string;
let employeeB: string;
let userAdmin: string;
let userSelf: string;
let userColleague: string;
let userSelfB: string;
let salaryVersionA: string;

/** The salary version's own figures - the letter must state exactly these. */
const CTC_PAISE = '6000000';
const ADMIN_ROLES = ['hr.view', 'hr.write', 'payroll.view', 'payroll.run'];
const MONTHLY = { BASIC: '300000', HRA: '150000', SPECIAL_ALLOWANCE: '75000' };

/** The object store, faked - under the real one, so the key layout is the product's. */
class FakeObjectStore implements TenantObjectStore {
  readonly name = 'fake';
  readonly objects = new Map<string, Buffer>();
  readonly puts: { key: string; size: number }[] = [];

  async putObject(
    tenantId: string,
    prefix: string,
    name: string,
    body: Buffer,
  ): Promise<{ key: string; etag?: string }> {
    const key = tenantObjectKey(tenantId, prefix, name);
    this.objects.set(key, body);
    this.puts.push({ key, size: body.byteLength });
    return { key, etag: '"fake-etag"' };
  }

  async getObject(tenantId: string, prefix: string, name: string): Promise<{ body: Buffer; contentType?: string }> {
    return {
      body: this.objects.get(tenantObjectKey(tenantId, prefix, name))!,
      contentType: 'application/pdf',
    };
  }
}

const fakeStore = new FakeObjectStore();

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
  // The RAW bytes: a PDF is binary, and reading it as text would change it.
  const bytes = Buffer.from(await response.arrayBuffer());
  const text = bytes.toString('utf8');
  let json: any = null;
  if (text.length > 0) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { status: response.status, json, text, bytes };
}

async function rows(sql: string, params: unknown[] = []) {
  const r = await owner.query(sql, params);
  return r.rows;
}

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant('it_offer_a') AS id`)).rows[0].id;
  tenantB = (await owner.query(`SELECT provision_tenant('it_offer_b') AS id`)).rows[0].id;

  userAdmin = testUserId(tenantA, 1);
  userSelf = testUserId(tenantA, 2);
  userColleague = testUserId(tenantA, 3);
  userSelfB = testUserId(tenantB, 1);

  for (const [tenant, uid, name] of [
    [tenantA, userAdmin, 'offer-admin@test.com'],
    [tenantA, userSelf, 'offer-self@test.com'],
    [tenantA, userColleague, 'offer-colleague@test.com'],
    [tenantB, userSelfB, 'offer-self-b@test.com'],
  ] as Array<[string, string, string]>) {
    await owner.query(
      `INSERT INTO users (tenant_id, id, full_name, email, status) VALUES ($1,$2,$3,$4,'ACTIVE')
       ON CONFLICT (id) DO NOTHING`,
      [tenant, uid, name, name],
    );
  }

  const seed = async (tenant: string, tag: string) => {
    const entity = (
      await owner.query(`INSERT INTO legal_entities (tenant_id, name, pan, gstin) VALUES ($1,$2,$3,$4) RETURNING id`, [
        tenant,
        `Entity ${tag}`,
        'AAAAA0000A',
        '27AAAAA0000A1Z5',
      ])
    ).rows[0].id;
    const location = (
      await owner.query(
        `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,$3,'MH') RETURNING id`,
        [tenant, entity, `Office ${tag}`],
      )
    ).rows[0].id;
    const department = (
      await owner.query(`INSERT INTO departments (tenant_id, name) VALUES ($1,$2) RETURNING id`, [
        tenant,
        `Department ${tag}`,
      ])
    ).rows[0].id;
    const designation = (
      await owner.query(`INSERT INTO designations (tenant_id, name) VALUES ($1,$2) RETURNING id`, [
        tenant,
        `Designation ${tag}`,
      ])
    ).rows[0].id;
    const structure = (
      await owner.query(
        `INSERT INTO salary_structures (tenant_id, name, status) VALUES ($1,$2,'PUBLISHED') RETURNING id`,
        [tenant, 'Standard'],
      )
    ).rows[0].id;
    return { entity, location, department, designation, structure };
  };
  const placeA = await seed(tenantA, 'A');
  const placeB = await seed(tenantB, 'B');

  const addEmployee = async (tenant: string, code: string, name: string, place: any) =>
    (
      await owner.query(
        `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining,
                               location_id, department_id, designation_id)
         VALUES ($1,$2,$3,'1990-01-01','MALE','2024-01-01',$4,$5,$6) RETURNING id`,
        [tenant, code, name, place.location, place.department, place.designation],
      )
    ).rows[0].id as string;

  employeeA = await addEmployee(tenantA, 'OF-A', 'Offer Employee A', placeA);
  employeeColleague = await addEmployee(tenantA, 'OF-A2', 'Offer Colleague', placeA);
  employeeB = await addEmployee(tenantB, 'OF-B', 'Offer Employee B', placeB);

  // THE SALARY VERSION - the employee's actual compensation.
  const components = {
    components: [
      { code: 'BASIC', name: 'Basic Salary', kind: 'EARNING' },
      { code: 'HRA', name: 'House Rent Allowance', kind: 'EARNING' },
      { code: 'SPECIAL_ALLOWANCE', name: 'Special Allowance', kind: 'EARNING' },
      { code: 'PF_EMPLOYER', name: 'Provident Fund (Employer)', kind: 'EMPLOYER' },
    ],
    monthly: { ...MONTHLY, PF_EMPLOYER: '36000' },
  };
  salaryVersionA = (
    await owner.query(
      `INSERT INTO employee_salary_versions (tenant_id, employee_id, structure_id, ctc_paisa, components, valid_from)
       VALUES ($1,$2,$3,$4,$5::jsonb,'2026-01-01') RETURNING id`,
      [tenantA, employeeA, placeA.structure, CTC_PAISE, JSON.stringify(components)],
    )
  ).rows[0].id;

  await owner.query(
    `INSERT INTO memberships (tenant_id, user_id, employee_id, roles) VALUES ($1,$2,$3,$4)`,
    [tenantA, userSelf, employeeA, []],
  );
  await owner.query(
    `INSERT INTO memberships (tenant_id, user_id, employee_id, roles) VALUES ($1,$2,$3,$4)`,
    [tenantA, userColleague, employeeColleague, []],
  );
  await owner.query(
    `INSERT INTO memberships (tenant_id, user_id, employee_id, roles) VALUES ($1,$2,$3,$4)`,
    [tenantB, userSelfB, employeeB, []],
  );

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.listen(0);
  baseUrl = `http://127.0.0.1:${app.getHttpServer().address().port}`;

  const store = app.get<S3LetterObjectStore>(LETTER_OBJECT_STORE);
  (store as unknown as { store: TenantObjectStore }).store = fakeStore;
}, 60_000);

afterAll(async () => {
  await app?.close();
  await owner.query('SELECT purge_tenant($1)', [tenantA]);
  await owner.query('SELECT purge_tenant($1)', [tenantB]);
  await owner.end();
}, 60_000);

/** Issue a letter for employee A. */
async function issue(): Promise<any> {
  const r = await call(`/v1/employees/${employeeA}/letters`, {
    method: 'POST',
    tenantId: tenantA,
    userId: userAdmin,
    roles: ADMIN_ROLES,
  });
  expect(r.status).toBe(201);
  return r.json;
}

describe('the offer letter', () => {
  it('states the employee\'s ACTUAL compensation, from the salary version', async () => {
    const letter = await issue();
    expect(letter.kind).toBe('OFFER');
    expect(letter.salaryVersionId).toBe(salaryVersionA);
    expect(letter.employeeId).toBe(employeeA);

    // The letter's own content carries the salary version's figures.
    expect(letter.content.salary.annualCtcPaise).toBe(CTC_PAISE);
    const lines = letter.content.salary.monthly;
    expect(lines.find((l: any) => l.code === 'BASIC').amountPaise).toBe(MONTHLY.BASIC);
    expect(lines.find((l: any) => l.code === 'HRA').amountPaise).toBe(MONTHLY.HRA);
    expect(lines.find((l: any) => l.code === 'PF_EMPLOYER').amountPaise).toBe('36000');
    expect(lines.find((l: any) => l.code === 'BASIC').label).toBe('Basic Salary');
    // And the employee is the employee.
    expect(letter.content.employee.employeeCode).toBe('OF-A');
    expect(letter.content.employee.fullName).toBe('Offer Employee A');

    // The row agrees with the content.
    const row = (await rows(`SELECT * FROM employee_letters WHERE id = $1`, [letter.id]))[0];
    expect(row.render_sha256).toBe(letter.renderSha256);
    expect(row.content_sha256).toBe(letter.contentSha256);
    expect(row.signature_digest).toBe(letter.signatureDigest);
    // The bytes are in the tenant's own prefix.
    expect(fakeStore.puts.at(-1)!.key.startsWith(`letters/${tenantA}/${employeeA}/`)).toBe(true);
  });

  it('PRINTS the salary version\'s amounts on the page', async () => {
    const letter = await issue();
    const download = await call(`/v1/letters/${letter.id}/download`, {
      tenantId: tenantA,
      userId: userAdmin,
      roles: ADMIN_ROLES,
    });
    expect(download.status).toBe(200);
    const text = pdfText(download.bytes);
    // 300000 paise is three thousand rupees; 6000000 paise is sixty
    // thousand; 36000 paise is three hundred and sixty.
    expect(text).toContain('₹3,000.00');
    expect(text).toContain('₹1,500.00');
    expect(text).toContain('₹60,000.00');
    expect(text).toContain('₹360.00');
    expect(text).toContain('Basic Salary');
    expect(text).toContain('Offer Employee A');
    expect(text).toContain('OFFER LETTER');
  });

  it('carries a tamper-evident record, and says what it is NOT', async () => {
    const letter = await issue();
    const download = await call(`/v1/letters/${letter.id}/download`, {
      tenantId: tenantA,
      userId: userAdmin,
      roles: ADMIN_ROLES,
    });
    const text = pdfText(download.bytes);

    // The label, exactly.
    expect(text).toContain('Electronically signed - tamper-evident record');
    // Never the words that would be a claim this record cannot support.
    expect(text).not.toMatch(/digitally signed/i);
    expect(text).not.toMatch(/e-signed/i);
    // And the disclaimer says what it is not.
    expect(text).toContain('not a signature in the sense of the');
    expect(text).toContain('Information Technology Act');

    // The response says the same thing, in the same words.
    expect(letter.signatureLabel).toBe('Electronically signed - tamper-evident record');
    expect(letter.signatureDisclaimer).toMatch(/not a signature in the sense of the/i);
    expect(letter.providerId).toBeNull();
    expect(letter.status).toBe('GENERATED');
  });

  it('the record verifies - and a CHANGED letter does not', async () => {
    const letter = await issue();

    const verified = await call(`/v1/letters/${letter.id}/verification`, {
      tenantId: tenantA,
      userId: userAdmin,
      roles: ADMIN_ROLES,
    });
    expect(verified.status).toBe(200);
    expect(verified.json.ok).toBe(true);
    expect(verified.json.contentValid).toBe(true);
    expect(verified.json.signatureValid).toBe(true);
    expect(verified.json.renderValid).toBe(true);
    expect(verified.json.signature.label).toBe('Electronically signed - tamper-evident record');
    expect(verified.json.statement).toMatch(/not a digital signature/i);

    // Now CHANGE the letter. The guard trigger refuses an ordinary edit, so
    // the change is made the way a legacy row or a raw script would make
    // it: with the trigger check suspended for that one statement.
    await owner.query('BEGIN');
    await owner.query('SET LOCAL session_replication_role = replica');
    await owner.query(
      `UPDATE employee_letters
          SET content = jsonb_set(content, '{salary,annualCtcPaise}', '"9999999"'::jsonb)
        WHERE tenant_id = $1 AND id = $2`,
      [tenantA, letter.id],
    );
    await owner.query('COMMIT');

    const after = await call(`/v1/letters/${letter.id}/verification`, {
      tenantId: tenantA,
      userId: userAdmin,
      roles: ADMIN_ROLES,
    });
    expect(after.status).toBe(200);
    expect(after.json.ok).toBe(false);
    expect(after.json.contentValid).toBe(false);
    // And the signature no longer describes the content.
    expect(after.json.signatureValid).toBe(false);
  });

  it('the same content renders the same BYTES', async () => {
    const first = await issue();
    const second = await issue();
    // The two letters differ (different numbers, different moments), but
    // the CONTENT digest of the same content is the same, and the renderer
    // is deterministic: re-rendering the stored content reproduces the
    // stored bytes - which is what the render check proves.
    const verified = await call(`/v1/letters/${first.id}/verification`, {
      tenantId: tenantA,
      userId: userAdmin,
      roles: ADMIN_ROLES,
    });
    expect(verified.json.renderValid).toBe(true);

    const secondVerified = await call(`/v1/letters/${second.id}/verification`, {
      tenantId: tenantA,
      userId: userAdmin,
      roles: ADMIN_ROLES,
    });
    expect(secondVerified.json.renderValid).toBe(true);

    // And the download is the bytes the row says it is.
    const download = await call(`/v1/letters/${first.id}/download`, {
      tenantId: tenantA,
      userId: userAdmin,
      roles: ADMIN_ROLES,
    });
    const { createHash } = await import('node:crypto');
    expect(createHash('sha256').update(download.bytes).digest('hex')).toBe(first.renderSha256);
  });

  it('the download is audited, and the chain still verifies', async () => {
    const letter = await issue();
    await call(`/v1/letters/${letter.id}/download`, { tenantId: tenantA, userId: userAdmin, roles: ADMIN_ROLES });

    const audited = await rows(
      `SELECT action, actor_id, entity, entity_id FROM audit_log
        WHERE tenant_id = $1 AND entity_id = $2 AND action IN ('letter.generated','letter.downloaded')`,
      [tenantA, letter.id],
    );
    expect(audited.map((a) => a.action)).toContain('letter.generated');
    expect(audited.map((a) => a.action)).toContain('letter.downloaded');

    // The chain.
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

  it('the letter is evidence: the application cannot edit its content', async () => {
    const letter = await issue();
    await owner.query('BEGIN');
    await owner.query('SET LOCAL ROLE hrms_app');
    await owner.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantA]);
    let message: string | null = null;
    try {
      await owner.query(
        `UPDATE employee_letters SET content_sha256 = 'tampered' WHERE tenant_id = $1 AND id = $2`,
        [tenantA, letter.id],
      );
    } catch (error) {
      message = String((error as Error).message);
    }
    await owner.query('ROLLBACK');
    expect(message).toMatch(/evidence/i);
  });

  it('an ESIGNED letter needs a provider - the same lock the documents have', async () => {
    const letter = await issue();
    await owner.query('BEGIN');
    await owner.query('SET LOCAL ROLE hrms_app');
    await owner.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantA]);
    let message: string | null = null;
    try {
      await owner.query(
        `UPDATE employee_letters SET status = 'ESIGNED' WHERE tenant_id = $1 AND id = $2`,
        [tenantA, letter.id],
      );
    } catch (error) {
      message = String((error as Error).message);
    }
    await owner.query('ROLLBACK');
    expect(message).toMatch(/check constraint/i);
  });
});

describe("the employee's own letter", () => {
  it('the employee sees their own letter, and can accept it', async () => {
    const letter = await issue();

    const list = await call('/v1/self/letters', { tenantId: tenantA, userId: userSelf });
    expect(list.status).toBe(200);
    expect(list.json.items.some((item: any) => item.id === letter.id)).toBe(true);
    expect(list.json.items.every((item: any) => item.employeeId === employeeA)).toBe(true);

    // The acceptance is an ACCEPTANCE, and it says so.
    const accepted = await call(`/v1/self/letters/${letter.id}/accept`, {
      method: 'POST',
      tenantId: tenantA,
      userId: userSelf,
      body: { name: 'Offer Employee A' },
    });
    expect(accepted.status).toBe(201);
    expect(accepted.json.status).toBe('ACKNOWLEDGED');
    expect(accepted.json.label).toBe('Electronic acceptance - not a digital signature');

    // And it is in the audit chain under the name that does not overclaim.
    const audited = await rows(
      `SELECT action, after FROM audit_log WHERE tenant_id = $1 AND entity_id = $2 AND action = 'letter.accepted'`,
      [tenantA, letter.id],
    );
    expect(audited.length).toBe(1);
    expect(audited[0].after.statement).toBe('electronic acceptance - not a digital signature');
    const signed = await rows(
      `SELECT count(*)::int AS n FROM audit_log WHERE tenant_id = $1 AND action = 'letter.signed'`,
      [tenantA],
    );
    expect(signed[0].n).toBe(0);
  });

  it('the employee cannot read a colleague\'s letter', async () => {
    const letter = await issue();
    // A colleague in the SAME tenant, with their own session: the letter is
    // not theirs, and the transaction names them, so the policy hides it.
    const other = await call(`/v1/self/letters/${letter.id}/download`, {
      tenantId: tenantA,
      userId: userColleague,
    });
    expect(other.status).toBe(404);

    const otherAccept = await call(`/v1/self/letters/${letter.id}/accept`, {
      method: 'POST',
      tenantId: tenantA,
      userId: userColleague,
      body: { name: 'Offer Colleague' },
    });
    expect(otherAccept.status).toBe(404);
  });

  it('a session with NO employee is 403', async () => {
    const list = await call('/v1/self/letters', { tenantId: tenantA, userId: userAdmin, roles: ADMIN_ROLES });
    expect(list.status).toBe(403);
  });
});

describe('the letter and the tenant boundary', () => {
  it('tenant A cannot see, download or verify tenant B\'s letter', async () => {
    // A letter of tenant B's employee.
    const entityB = (
      await rows(`SELECT id FROM legal_entities WHERE tenant_id = $1 LIMIT 1`, [tenantB])
    )[0].id;
    const locationB = (
      await rows(`SELECT id FROM work_locations WHERE tenant_id = $1 LIMIT 1`, [tenantB])
    )[0].id;
    const structureB = (
      await rows(`SELECT id FROM salary_structures WHERE tenant_id = $1 LIMIT 1`, [tenantB])
    )[0].id;
    await owner.query(
      `INSERT INTO employee_salary_versions (tenant_id, employee_id, structure_id, ctc_paisa, components, valid_from)
       VALUES ($1,$2,$3,$4,$5::jsonb,'2026-01-01')`,
      [
        tenantB,
        employeeB,
        structureB,
        CTC_PAISE,
        JSON.stringify({
          components: [{ code: 'BASIC', name: 'Basic Salary', kind: 'EARNING' }],
          monthly: { BASIC: MONTHLY.BASIC },
        }),
      ],
    );
    void entityB;
    void locationB;

    // Tenant B issues its own letter, through its own admin.
    const adminB = testUserId(tenantB, 9);
    await owner.query(
      `INSERT INTO users (tenant_id, id, full_name, email, status) VALUES ($1,$2,$3,$4,'ACTIVE')
       ON CONFLICT (id) DO NOTHING`,
      [tenantB, adminB, 'offer-admin-b@test.com', 'offer-admin-b@test.com'],
    );
    const issued = await call(`/v1/employees/${employeeB}/letters`, {
      method: 'POST',
      tenantId: tenantB,
      userId: adminB,
      roles: ADMIN_ROLES,
    });
    expect(issued.status).toBe(201);
    const letterB = issued.json;

    // Tenant A cannot read it, download it or verify it.
    const read = await call(`/v1/letters/${letterB.id}`, { tenantId: tenantA, userId: userAdmin, roles: ADMIN_ROLES });
    expect(read.status).toBe(404);
    const download = await call(`/v1/letters/${letterB.id}/download`, {
      tenantId: tenantA,
      userId: userAdmin,
      roles: ADMIN_ROLES,
    });
    expect(download.status).toBe(404);
    const verify = await call(`/v1/letters/${letterB.id}/verification`, {
      tenantId: tenantA,
      userId: userAdmin,
      roles: ADMIN_ROLES,
    });
    expect(verify.status).toBe(404);

    // And tenant A's listing does not contain it.
    const list = await call(`/v1/employees/${employeeA}/letters`, {
      tenantId: tenantA,
      userId: userAdmin,
      roles: ADMIN_ROLES,
    });
    expect(list.status).toBe(200);
    expect(list.json.items.some((item: any) => item.id === letterB.id)).toBe(false);
  });
});

describe('offer letter when the employee has NO work location', () => {
  it('generates without 22P02 and uses the tenant legal entity fallback for company name/address', async () => {
    const firstEntity = (
      await rows(`SELECT id, name FROM legal_entities WHERE tenant_id = $1 ORDER BY created_at LIMIT 1`, [tenantA])
    )[0];
    const lines = ['No 1 Fallback Avenue', 'Bengaluru 560001'];
    await owner.query('UPDATE legal_entities SET address=$3::jsonb WHERE tenant_id=$1 AND id=$2', [
      tenantA,
      firstEntity.id,
      JSON.stringify({ lines }),
    ]);
    const structureId = (
      await rows(`SELECT id FROM salary_structures WHERE tenant_id = $1 ORDER BY created_at LIMIT 1`, [tenantA])
    )[0].id;
    const noLocEmp = (
      await owner.query(
        `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id)
         VALUES ($1,$2,'No Location Employee','1990-01-01','MALE','2024-01-01',NULL) RETURNING id`,
        [tenantA, 'OF-NOLOC-' + Date.now()],
      )
    ).rows[0].id;
    await owner.query(
      `INSERT INTO employee_salary_versions (tenant_id, employee_id, structure_id, ctc_paisa, components, valid_from)
       VALUES ($1,$2,$3,$4,$5::jsonb,'2026-01-01')`,
      [
        tenantA,
        noLocEmp,
        structureId,
        CTC_PAISE,
        JSON.stringify({
          components: [{ code: 'BASIC', name: 'Basic Salary', kind: 'EARNING' }],
          monthly: { BASIC: MONTHLY.BASIC },
        }),
      ],
    );

    const r = await call(`/v1/employees/${noLocEmp}/letters`, {
      method: 'POST',
      tenantId: tenantA,
      userId: userAdmin,
      roles: ADMIN_ROLES,
    });
    expect(r.status).toBe(201);
    expect(r.json.status).toBe('GENERATED');
    expect(r.json.content.company.name).toBe(firstEntity.name);
    expect(r.json.content.company.addressLines).toEqual(lines);
    expect(r.json.content.employee.location).toBeUndefined();
  });
});
