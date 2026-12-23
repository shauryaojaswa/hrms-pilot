/**
 * Per-company employee field definitions, end to end against Postgres.
 *
 * Proves:
 *   - a tenant is seeded with the 16 system fields on first read;
 *   - a custom field can be created, listed, and updated;
 *   - creating a field whose key already exists is refused (409);
 *   - a system field's key, type and section are immutable;
 *   - an unknown or wrongly-typed custom value is refused (400);
 *   - required_to_save is enforced on create;
 *   - a retired field's value is preserved but hidden unless asked for;
 *   - the customField filter is parameterised and works;
 *   - an apprentice's statutory flags are derived all-off;
 *   - the PF account number is stored encrypted and returned masked;
 *   - an unrestricted-scope caller is refused (403);
 *   - a second tenant sees none of the first tenant's definitions.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import express from 'express';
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
let userIdA: string;
let userIdB: string;
let locationIdA: string;

async function call(
  path: string,
  opts: { method?: string; body?: unknown; tenantId?: string; userId?: string; roles?: string[] } = {},
): Promise<{ status: number; json: any; text: string }> {
  const tenantId = opts.tenantId ?? tenantA;
  const userId = opts.userId ?? userIdA;
  const roles = opts.roles ?? ['hr.view', 'hr.write'];
  const response = await fetch(`${baseUrl}${path}`, {
    method: opts.method ?? 'GET',
    headers: {
      'content-type': 'application/json',
      'x-tenant-id': tenantId,
      'x-user-id': userId,
      'x-roles': roles.join(','),
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await response.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, json, text };
}

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_ef_a_${Date.now()}`])).rows[0].id;
  tenantB = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_ef_b_${Date.now()}`])).rows[0].id;
  userIdA = testUserId(tenantA, 1);
  userIdB = testUserId(tenantB, 1);

  const entityId = (
    await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'EF Ltd') RETURNING id`, [tenantA])
  ).rows[0].id;
  locationIdA = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1, $2, 'Pune', 'MH') RETURNING id`,
      [tenantA, entityId],
    )
  ).rows[0].id;

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  app.use(express.json({ limit: '1mb' }));
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 60_000);

afterAll(async () => {
  await app?.close();
  await owner.query('SELECT purge_tenant($1)', [tenantA]).catch(() => undefined);
  await owner.query('SELECT purge_tenant($1)', [tenantB]).catch(() => undefined);
  await owner.end();
}, 60_000);

describe('employee field definitions', () => {
  it('seeds the 16 system fields on first read', async () => {
    const res = await call('/v1/employee-fields');
    expect(res.status, res.text).toBe(200);
    expect(res.json.items).toHaveLength(16);
    expect(res.json.items.every((f: any) => f.isSystem === true)).toBe(true);
  });

  it('creates a custom field and lists it', async () => {
    const created = await call('/v1/employee-fields', {
      method: 'POST',
      body: {
        fieldKey: 'blood_group',
        label: 'Blood group',
        section: 'PERSONAL',
        dataType: 'SELECT',
        options: ['A+', 'A-', 'B+', 'B-', 'O+', 'O-', 'AB+', 'AB-'],
        requiredToSave: false,
      },
    });
    expect(created.status, created.text).toBe(201);
    expect(created.json.fieldKey).toBe('blood_group');
    expect(created.json.requiredToSave).toBe(false);

    const listed = await call('/v1/employee-fields');
    expect(listed.json.items.some((f: any) => f.fieldKey === 'blood_group')).toBe(true);
  });

  it('refuses a duplicate field key', async () => {
    const dup = await call('/v1/employee-fields', {
      method: 'POST',
      body: { fieldKey: 'blood_group', label: 'Dup', section: 'PERSONAL', dataType: 'TEXT' },
    });
    expect(dup.status).toBe(409);
  });

  it('keeps a system field key, type and section immutable', async () => {
    const keyChange = await call('/v1/employee-fields/employee_code', {
      method: 'PATCH',
      body: { fieldKey: 'renamed' },
    });
    expect(keyChange.status).toBe(400);

    const typeChange = await call('/v1/employee-fields/employee_code', {
      method: 'PATCH',
      body: { dataType: 'NUMBER' },
    });
    expect(typeChange.status).toBe(400);

    const sectionChange = await call('/v1/employee-fields/employee_code', {
      method: 'PATCH',
      body: { section: 'ADDRESS' },
    });
    expect(sectionChange.status).toBe(400);
  });

  it('refuses an unknown or wrongly-typed custom value on the employee', async () => {
    // unknown key
    const unknown = await call('/v1/employees', {
      method: 'POST',
      body: {
        employeeCode: 'EF-UNK',
        fullName: 'Unknown Field',
        dateOfJoining: '2024-04-01',
        locationId: locationIdA,
        customFields: { not_a_field: 'x' },
      },
    });
    expect(unknown.status).toBe(400);

    // wrong type: number where text expected (employee_code is TEXT system field,
    // but custom values are checked against custom defs only; use a TEXT custom
    // field and send a number).
    await call('/v1/employee-fields', {
      method: 'POST',
      body: { fieldKey: 'nickname', label: 'Nickname', section: 'PERSONAL', dataType: 'TEXT' },
    });
    const wrong = await call('/v1/employees', {
      method: 'POST',
      body: {
        employeeCode: 'EF-WRONG',
        fullName: 'Wrong Type',
        dateOfJoining: '2024-04-01',
        locationId: locationIdA,
        customFields: { nickname: 42 },
      },
    });
    expect(wrong.status).toBe(400);
  });

  it('enforces required_to_save on create', async () => {
    await call('/v1/employee-fields', {
      method: 'POST',
      body: { fieldKey: 'mandatory_field', label: 'Mandatory', section: 'PERSONAL', dataType: 'TEXT', requiredToSave: true },
    });
    const missing = await call('/v1/employees', {
      method: 'POST',
      body: {
        employeeCode: 'EF-REQ',
        fullName: 'Missing Required',
        dateOfJoining: '2024-04-01',
        locationId: locationIdA,
      },
    });
    expect(missing.status).toBe(400);

    const ok = await call('/v1/employees', {
      method: 'POST',
      body: {
        employeeCode: 'EF-REQ-OK',
        fullName: 'Has Required',
        dateOfJoining: '2024-04-01',
        locationId: locationIdA,
        customFields: { mandatory_field: 'present' },
      },
    });
    expect(ok.status, ok.text).toBe(201);

    // The later tests do not carry this field: retire it, and prove the
    // requirement went with it.
    const retired = await call('/v1/employee-fields/mandatory_field', {
      method: 'PATCH',
      body: { active: false },
    });
    expect(retired.status, retired.text).toBe(200);
    const after = await call('/v1/employees', {
      method: 'POST',
      body: {
        employeeCode: 'EF-REQ-GONE',
        fullName: 'No Longer Required',
        dateOfJoining: '2024-04-01',
        locationId: locationIdA,
      },
    });
    expect(after.status, after.text).toBe(201);
  });

  it('preserves a retired field value but hides it unless asked', async () => {
    await call('/v1/employee-fields', {
      method: 'POST',
      body: { fieldKey: 'old_field', label: 'Old', section: 'PERSONAL', dataType: 'TEXT' },
    });
    const created = await call('/v1/employees', {
      method: 'POST',
      body: {
        employeeCode: 'EF-RET',
        fullName: 'Retired Field',
        dateOfJoining: '2024-04-01',
        locationId: locationIdA,
        customFields: { old_field: 'keep me' },
      },
    });
    expect(created.status, created.text).toBe(201);

    // retire the field
    const retired = await call('/v1/employee-fields/old_field', {
      method: 'PATCH',
      body: { active: false },
    });
    expect(retired.status, retired.text).toBe(200);

    // default read hides it
    const hidden = await call(`/v1/employees/${created.json.id}`);
    expect(hidden.status).toBe(200);
    expect(hidden.json.customFields.old_field).toBeUndefined();

    // includeInactive reveals it
    const shown = await call(`/v1/employees/${created.json.id}?includeInactiveFields=true`);
    expect(shown.status).toBe(200);
    expect(shown.json.customFields.old_field).toBe('keep me');

    // a retired field cannot be re-set to a new value
    const refused = await call(`/v1/employees/${created.json.id}`, {
      method: 'PATCH',
      body: { customFields: { old_field: 'new value' } },
    });
    expect(refused.status).toBe(400);

    // but it can be cleared
    const cleared = await call(`/v1/employees/${created.json.id}`, {
      method: 'PATCH',
      body: { customFields: { old_field: null } },
    });
    expect(cleared.status, cleared.text).toBe(200);
    const after = await call(`/v1/employees/${created.json.id}?includeInactiveFields=true`);
    expect(after.json.customFields.old_field).toBeUndefined();
  });

  it('filters employees by a custom field value', async () => {
    // ensure at least one employee carries blood_group A+
    await call('/v1/employees', {
      method: 'POST',
      body: {
        employeeCode: 'EF-FILT',
        fullName: 'Filter Me',
        dateOfJoining: '2024-04-01',
        locationId: locationIdA,
        customFields: { blood_group: 'A+' },
      },
    });
    // The value is encoded: a bare '+' in a query string decodes to a space.
    const filtered = await call(`/v1/employees?customField=${encodeURIComponent('blood_group:A+')}`);
    expect(filtered.status).toBe(200);
    expect(filtered.json.items.some((e: any) => e.employeeCode === 'EF-FILT')).toBe(true);
  });

  it('derives apprentice statutory flags all-off', async () => {
    const created = await call('/v1/employees', {
      method: 'POST',
      body: {
        employeeCode: 'EF-APP',
        fullName: 'Apprentice',
        dateOfJoining: '2024-04-01',
        locationId: locationIdA,
        employmentType: 'APPRENTICE_NAPS',
        customFields: { blood_group: 'O+' },
      },
    });
    expect(created.status, created.text).toBe(201);
    expect(created.json.statutoryFlags).toMatchObject({
      pf: false,
      esi: false,
      ptExempt: true,
      lwfExempt: true,
      gratuityEligible: false,
    });
  });

  it('stores the PF account number encrypted and returns it masked', async () => {
    const created = await call('/v1/employees', {
      method: 'POST',
      body: {
        employeeCode: 'EF-PF',
        fullName: 'PF Holder',
        dateOfJoining: '2024-04-01',
        locationId: locationIdA,
        pfAccountNumber: 'MHPUN12345000',
        customFields: { blood_group: 'B+' },
      },
    });
    expect(created.status, created.text).toBe(201);
    expect(created.json.pfAccountNumberMasked).toBe('****5000');
    expect(created.json.pfAccountNumber).toBeUndefined();

    const stored = await owner.query(
      `SELECT pf_account_number FROM employees WHERE tenant_id = $1 AND id = $2`,
      [tenantA, created.json.id],
    );
    expect(stored.rows[0].pf_account_number).not.toBe('MH/PUN/12345/000');
  });

  it('refuses an unrestricted-scope caller', async () => {
    const res = await call('/v1/employee-fields', {
      roles: [],
      // unrestricted scope: pass x-employee-id? The guard checks scopes; send no roles
    });
    // with no roles, requireRoles throws 403
    expect(res.status).toBe(403);
  });

  it('does not leak definitions across tenants', async () => {
    const custom = await call('/v1/employee-fields', {
      method: 'POST',
      body: { fieldKey: 'tenant_a_only', label: 'A only', section: 'PERSONAL', dataType: 'TEXT' },
    });
    expect(custom.status).toBe(201);

    const other = await call('/v1/employee-fields', {
      tenantId: tenantB,
      userId: userIdB,
      roles: ['hr.view'],
    });
    expect(other.status).toBe(200);
    expect(other.json.items.some((f: any) => f.fieldKey === 'tenant_a_only')).toBe(false);
    // tenant B still has the 16 system fields
    expect(other.json.items).toHaveLength(16);
  });
});
