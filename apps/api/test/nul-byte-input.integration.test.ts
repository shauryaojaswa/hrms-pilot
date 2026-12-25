/**
 * HTTP integration: strings carrying NUL (U+0000) or invalid byte sequences are
 * refused as client input errors (HTTP 400), never crash as HTTP 500 (DB_22021),
 * and never write partial rows or leave transactions open. Pure synthetic strings.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import express from 'express';
import pg from 'pg';
import { AppModule } from '../src/app.module.js';
import { testUserId } from './test-ids.js';

const OWNER_URL = process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
let app: INestApplication;
let baseUrl = '';
let owner: pg.Client;
let tenantId = '';
let userId = '';
let locationId = '';

async function call(method: string, path: string, body: unknown): Promise<{ status: number; json: any; text: string }> {
  const r = await fetch(baseUrl + path, {
    method,
    headers: { 'content-type': 'application/json', 'x-tenant-id': tenantId, 'x-user-id': userId, 'x-roles': 'hr.view,hr.write,payroll.view,payroll.run' },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: r.status, json, text };
}

beforeAll(async () => {
  owner = new pg.Client({ connectionString: OWNER_URL });
  await owner.connect();
  tenantId = (await owner.query('SELECT provision_tenant($1) AS id', [`it_nul_${Date.now()}`])).rows[0].id;
  userId = testUserId(tenantId, 1);
  const eid = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'Nul Synth') RETURNING id`, [tenantId])).rows[0].id;
  locationId = (await owner.query(`INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'Loc','MH') RETURNING id`, [tenantId, eid])).rows[0].id;
  app = await NestFactory.create(AppModule, { logger: ['error'] });
  app.use(express.json({ limit: '2mb' }));
  await app.listen(0);
  const addr = app.getHttpServer().address();
  if (typeof addr !== 'object' || !addr) throw new Error('no addr');
  baseUrl = `http://127.0.0.1:${addr.port}`;
}, 60_000);

afterAll(async () => {
  await app?.close();
  if (tenantId) await owner.query('SELECT purge_tenant($1)', [tenantId]).catch(() => undefined);
  await owner?.end();
}, 60_000);

describe('NUL byte (U+0000) string inputs never return 5xx', () => {
  it('POST /v1/employees refuses NUL in fullName, employeeCode, address with 400 and writes zero rows', async () => {
    const before = Number((await owner.query('SELECT count(*)::int AS n FROM employees WHERE tenant_id=$1', [tenantId])).rows[0].n);
    const probes = [
      { fullName: 'Ab\u0000cd', employeeCode: 'NUL-OK1' },
      { fullName: 'Clean Person', employeeCode: 'NU\u0000LC' },
      { fullName: 'Clean Two', employeeCode: 'NUL-OK2', address: 'Street\u0000Lane' },
      { fullName: 'Prefix\ud83d\ude00\u0000tail', employeeCode: 'NUL-OK3' },
    ];
    for (const p of probes) {
      const r = await call('POST', '/v1/employees', {
        ...p, dateOfBirth: '1990-01-01', gender: 'MALE', dateOfJoining: '2026-01-01', locationId, status: 'ACTIVE',
      });
      expect(r.status, `NUL probe must be 400, got ${r.status} ${r.text.slice(0, 200)}`).toBe(400);
      // Either clean validation-layer 400 (ValidationError on code policy) or DB 22021 mapped to 400 — never 500/INTERNAL.
      expect(['DB_22021', 'ValidationError'], `code was ${r.json.code}`).toContain(r.json.code);
      expect(r.json.error).not.toBe('internal error');
      expect(r.text).not.toMatch(/at Object\.|node:internal/);
    }
    const after = Number((await owner.query('SELECT count(*)::int AS n FROM employees WHERE tenant_id=$1', [tenantId])).rows[0].n);
    expect(after).toBe(before);
    // No idle-in-transaction leaks on app pool after rollbacks.
    const idleTx = await owner.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction'`);
    expect(Number(idleTx.rows[0].n)).toBe(0);
  }, 60_000);

  it('PATCH /v1/employees/:id refuses NUL without mutating the employee', async () => {
    const created = await call('POST', '/v1/employees', {
      employeeCode: 'NUL-PATCH1', fullName: 'Original Name', dateOfBirth: '1990-01-01', gender: 'FEMALE', dateOfJoining: '2026-01-01', locationId, status: 'ACTIVE',
    });
    expect(created.status).toBe(201);
    const id = created.json.id ?? created.json.employee?.id;
    const r = await call('PATCH', `/v1/employees/${id}`, { fullName: 'Changed\u0000Bad' });
    expect(r.status, `PATCH NUL must be 400, got ${r.status}`).toBe(400);
    const row = (await owner.query('SELECT full_name FROM employees WHERE tenant_id=$1 AND id=$2', [tenantId, id])).rows[0];
    expect(row.full_name).toBe('Original Name');
  }, 60_000);
});
