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
let USER_2: string;

let app: INestApplication;
let baseUrl: string;
let tenantA: string;
let tenantB: string;

async function cleanupTenant(tenantId: string): Promise<void> {
  await owner.query('SELECT purge_tenant($1)', [tenantId]);
}

async function postCsv(path: string, csv: string, tenantId: string, userId: string): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = { 'content-type': 'text/csv' };
  headers['x-tenant-id'] = tenantId;
  headers['x-user-id'] = userId;
  headers['x-roles'] = 'hr.write';
  const res = await fetch(`${baseUrl}${path}`, { method: 'POST', headers, body: csv });
  const text = await res.text();
  return { status: res.status, json: text.length > 0 ? JSON.parse(text) : null };
}

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant('it_imp_a') AS id`)).rows[0].id;
  // This file's own users, derived from the tenant: no two test files claim
  // the same id, so they cannot quietly interfere with each other.
  USER_1 = testUserId(tenantA, 1);
  USER_2 = testUserId(tenantA, 2);
  tenantB = (await owner.query(`SELECT provision_tenant('it_imp_b') AS id`)).rows[0].id;

  const entity = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'Imp Ltd') RETURNING id`, [tenantA])).rows[0].id;
  await owner.query(`INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1, $2, 'Imp Loc', 'MH')`, [tenantA, entity]);

  const express = (await import('express')).default;
  app = await NestFactory.create(AppModule, { logger: ['error'], bodyParser: false });
  app.use(express.json({ limit: '2mb' }));
  app.use(express.text({ type: ['text/csv', 'text/plain'], limit: '20mb' }));
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 60_000);

afterAll(async () => {
  await app?.close();
  await cleanupTenant(tenantA);
  await cleanupTenant(tenantB);
  await owner.end();
}, 60_000);

describe('importers', () => {
  it('imports a bank account as PENDING_APPROVAL and never returns the full number', async () => {
    const csv = `employee_code,name,date_of_joining,ctc,account_number,ifsc,bank_name
IMP-001,Imported Emp,2026-05-01,180000,123456789012,HDFC0001234,HDFC Bank`;
    const res = await postCsv('/v1/importers/excel', csv, tenantA, USER_1);
    expect(res.status).toBeGreaterThanOrEqual(200);
    expect(res.status).toBeLessThan(300);
    expect(res.json.imported.bankAccounts).toBe(1);
    expect(res.json.imported.pendingBankAccounts).toBe(1);
    expect(res.json.imported.pendingBankAccounts).toBe(1);

    // find employee id
    const emp = (await owner.query(`SELECT id FROM employees WHERE tenant_id=$1 AND employee_code='IMP-001'`, [tenantA])).rows[0];
    const acc = (await owner.query(`SELECT account_number, status FROM employee_bank_accounts WHERE tenant_id=$1 AND employee_id=$2`, [tenantA, emp.id])).rows[0];
    expect(acc.status).toBe('PENDING_APPROVAL');
    expect(acc.account_number).toBe('123456789012');

    // API response masked: GET employee
    const getRes = await fetch(`${baseUrl}/v1/employees/${emp.id}`, {
      headers: { 'x-tenant-id': tenantA, 'x-user-id': USER_1, 'x-roles': 'hr.view' },
    });
    const getJson: any = await getRes.json();
    const serialized = JSON.stringify(getJson);
    expect(serialized).not.toContain('123456789012');
  });

  it('importing the same file twice does not create two accounts', async () => {
    const csv = `employee_code,name,date_of_joining,ctc,account_number,ifsc,bank_name
IMP-001,Imported Emp,2026-05-01,180000,123456789012,HDFC0001234,HDFC Bank`;
    const res = await postCsv('/v1/importers/excel', csv, tenantA, USER_1);
    expect(res.status, JSON.stringify(res.json)).toBeGreaterThanOrEqual(200);
    expect(res.status, JSON.stringify(res.json)).toBeLessThan(300);
    // second import should not add a new account
    const emp = (await owner.query(`SELECT id FROM employees WHERE tenant_id=$1 AND employee_code='IMP-001'`, [tenantA])).rows[0];
    const cnt = (await owner.query(`SELECT count(*)::int AS c FROM employee_bank_accounts WHERE tenant_id=$1 AND employee_id=$2`, [tenantA, emp.id])).rows[0].c;
    expect(cnt).toBe(1);
  });

  it('imports a TDS declaration', async () => {
    const csv = `employee_code,name,date_of_joining,ctc,regime,financial_year,children_count,declared_rent
IMP-002,TDS Emp,2026-05-01,180000,OLD,2026-27,2,12000`;
    const res = await postCsv('/v1/importers/excel', csv, tenantA, USER_1);
    expect(res.status).toBeGreaterThanOrEqual(200);
    expect(res.status).toBeLessThan(300);
    expect(res.json.imported.tdsDeclarations).toBe(1);

    const emp = (await owner.query(`SELECT id FROM employees WHERE tenant_id=$1 AND employee_code='IMP-002'`, [tenantA])).rows[0];
    const getRes = await fetch(`${baseUrl}/v1/employees/${emp.id}/tds-declaration?financialYear=2026-27`, {
      headers: { 'x-tenant-id': tenantA, 'x-user-id': USER_1, 'x-roles': 'hr.view' },
    });
    expect(getRes.status).toBe(200);
    const j: any = await getRes.json();
    expect(j.regime).toBe('OLD');
    expect(j.childrenCount).toBe(2);
  });

  it('refuses an invalid TDS declaration with a clear message', async () => {
    const csv = `employee_code,name,date_of_joining,ctc,regime,financial_year,children_count
IMP-003,Bad TDS,2026-05-01,180000,INVALID,2026-27,-1`;
    const res = await postCsv('/v1/importers/excel', csv, tenantA, USER_1);
    const hasError = Array.isArray(res.json?.errors) && res.json.errors.some((e: any) => /regime|children/i.test(e.message));
    expect(res.status >= 400 || hasError).toBe(true);
  });

  it('other tenants cannot see imported accounts', async () => {
    const emp = (await owner.query(`SELECT id FROM employees WHERE tenant_id=$1 AND employee_code='IMP-001'`, [tenantA])).rows[0];
    const res = await fetch(`${baseUrl}/v1/employees/${emp.id}`, {
      headers: { 'x-tenant-id': tenantB, 'x-user-id': USER_2, 'x-roles': 'hr.view' },
    });
    expect(res.status).toBe(404);
  });
});