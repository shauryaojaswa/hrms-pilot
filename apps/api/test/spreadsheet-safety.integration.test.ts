/**
 * A name that a spreadsheet would READ AS A FORMULA must never reach the
 * master.
 *
 * The risk is real and specific: an employee's name is free text, the
 * statutory files are CSVs, and a payroll manager opens those files in
 * Excel. A name like `=HYPERLINK("http://evil","click")` becomes a live link
 * on the payroll manager's machine the moment they double-click it.
 *
 * The rule is enforced where the value is WRITTEN - the API, the reference
 * data, the leave types and the BULK IMPORT (which writes employees itself,
 * and so needs the rule of its own). That way no export, in any format, can
 * carry a formula, and no legitimate name is silently mangled on its way to a
 * statutory portal.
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

let USER_1: string;
let app: INestApplication;
let baseUrl: string;
let tenantId: string;
let locationId: string;

const FORMULA = '=HYPERLINK("http://evil.example","click me")';
const FORMULA_PLUS = '+1+1';

async function call(
  path: string,
  options: { method?: string; body?: unknown; roles?: string[] } = {},
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-tenant-id': tenantId,
    'x-user-id': USER_1,
    'x-roles': (options.roles ?? ['hr.view', 'hr.write']).join(','),
  };
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  return { status: response.status, json: text.length > 0 ? JSON.parse(text) : null };
}

beforeAll(async () => {
  await owner.connect();
  tenantId = (await owner.query(`SELECT provision_tenant('it_sheet_safe') AS id`)).rows[0].id;
  USER_1 = testUserId(tenantId, 1);
  const entity = (
    await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'Safe Ltd') RETURNING id`, [tenantId])
  ).rows[0].id;
  locationId = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'Loc','MH') RETURNING id`,
      [tenantId, entity],
    )
  ).rows[0].id;
  await owner.query(
    `INSERT INTO users (id, tenant_id, email, full_name, status) VALUES ($1,$2,$3,'u','ACTIVE') ON CONFLICT (id) DO NOTHING`,
    [USER_1, tenantId, USER_1 + '@test.com'],
  );
  await owner.query(
    `INSERT INTO memberships (tenant_id, user_id, roles, scopes) VALUES ($1,$2,$3,'{}'::jsonb)
     ON CONFLICT (tenant_id,user_id) DO UPDATE SET roles=EXCLUDED.roles`,
    [tenantId, USER_1, ['hr.view', 'hr.write', 'payroll.view']],
  );

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.listen(0);
  baseUrl = `http://127.0.0.1:${app.getHttpServer().address().port}`;
}, 120_000);

afterAll(async () => {
  await app?.close();
  await owner.query('SELECT purge_tenant($1)', [tenantId]);
  await owner.end();
}, 60_000);

describe('spreadsheet safety', () => {
  it('refuses an employee whose name a spreadsheet would read as a formula', async () => {
    const res = await call('/v1/employees', {
      method: 'POST',
      body: {
        employeeCode: 'SAFE-1',
        fullName: FORMULA,
        dateOfBirth: '1990-01-01',
        gender: 'MALE',
        dateOfJoining: '2026-04-01',
        locationId,
      },
    });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.json)).toContain('fullName');

    // Nothing was written.
    const rows = await owner.query(
      `SELECT count(*)::int AS c FROM employees WHERE tenant_id=$1 AND employee_code='SAFE-1'`,
      [tenantId],
    );
    expect(rows.rows[0].c).toBe(0);
  });

  it('refuses an employee code that begins with a formula character', async () => {
    const res = await call('/v1/employees', {
      method: 'POST',
      body: {
        employeeCode: FORMULA,
        fullName: 'Ordinary Name',
        dateOfBirth: '1990-01-01',
        gender: 'MALE',
        dateOfJoining: '2026-04-01',
        locationId,
      },
    });
    expect(res.status).toBe(400);
  });

  it('refuses a department, a leave type and a shift whose names are formulas', async () => {
    const department = await call('/v1/departments', {
      method: 'POST',
      body: { name: FORMULA },
    });
    expect(department.status).toBe(400);

    const leaveType = await call('/v1/leave/types', {
      method: 'POST',
      body: { code: 'CL', name: FORMULA },
    });
    expect(leaveType.status).toBe(400);

    const shift = await call('/v1/shifts', {
      method: 'POST',
      body: { code: 'SH', name: FORMULA, startTime: '09:00', endTime: '18:00', breakMinutes: 60 },
    });
    expect(shift.status).toBe(400);
  });

  it('still accepts an ordinary name', async () => {
    const res = await call('/v1/employees', {
      method: 'POST',
      body: {
        employeeCode: 'SAFE-OK',
        fullName: 'An Ordinary Name',
        dateOfBirth: '1990-01-01',
        gender: 'MALE',
        dateOfJoining: '2026-04-01',
        locationId,
      },
    });
    expect(res.status).toBe(201);
  });

  it('the bulk import skips a formula row, says so, and keeps the good rows', async () => {
    // The importer writes employees ITSELF, so it needs the rule of its own -
    // and it reports a ROW error rather than refusing the whole file.
    const csv = [
      'employee_code,name,date_of_birth,gender,date_of_joining,state_code',
      `SAFE-IMP-1,${FORMULA},1990-01-01,MALE,2026-04-01,MH`,
      'SAFE-IMP-2,A Good Employee,1990-01-01,MALE,2026-04-01,MH',
    ].join('\n');
    const res = await call('/v1/importers/excel', {
      method: 'POST',
      body: { csv },
    });
    expect(res.status).toBe(201);

    // The good row landed.
    const good = await owner.query(
      `SELECT count(*)::int AS c FROM employees WHERE tenant_id=$1 AND employee_code='SAFE-IMP-2'`,
      [tenantId],
    );
    expect(good.rows[0].c).toBe(1);

    // The formula row did not, and the error names it.
    const bad = await owner.query(
      `SELECT count(*)::int AS c FROM employees WHERE tenant_id=$1 AND employee_code='SAFE-IMP-1'`,
      [tenantId],
    );
    expect(bad.rows[0].c).toBe(0);
    expect(JSON.stringify(res.json)).toContain('SAFE-IMP-1');
  });

  it('a leading + is refused as well', async () => {
    const res = await call('/v1/employees', {
      method: 'POST',
      body: {
        employeeCode: 'SAFE-2',
        fullName: FORMULA_PLUS,
        dateOfBirth: '1990-01-01',
        gender: 'MALE',
        dateOfJoining: '2026-04-01',
        locationId,
      },
    });
    expect(res.status).toBe(400);
  });
});
