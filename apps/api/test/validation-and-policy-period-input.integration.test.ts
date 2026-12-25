/**
 * Red -> green regression for Schemathesis findings (SQLSTATE DB_22008):
 *   - GET /v1/validation/report?period=0000-00 returned HTTP 500 (DB_22008)
 *   - GET /v1/payroll/policy?onDate=2024-13-01 returned HTTP 500 (DB_22008)
 * Both are caller date/period mistakes and must be clean HTTP 400 with zero
 * partial rows written; valid dates/months still succeed.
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

async function get(path: string): Promise<{ status: number; json: any; text: string }> {
  const r = await fetch(baseUrl + path, {
    headers: { 'x-tenant-id': tenantId, 'x-user-id': userId, 'x-roles': 'hr.view,hr.write,payroll.view,payroll.run,payroll.approve' },
  });
  const text = await r.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: r.status, json, text };
}

beforeAll(async () => {
  process.env.AUTH_MODE = 'dev';
  owner = new pg.Client({ connectionString: OWNER_URL });
  await owner.connect();
  tenantId = (await owner.query('SELECT provision_tenant($1) AS id', [`it_dtguard_${Date.now()}`])).rows[0].id;
  userId = testUserId(tenantId, 1);
  app = await NestFactory.create(AppModule, { logger: ['error'] });
  app.use(express.json({ limit: '2mb' }));
  await app.listen(0);
  const addr = app.getHttpServer().address();
  if (typeof addr !== 'object' || !addr) throw new Error('no addr');
  baseUrl = `http://127.0.0.1:${addr.port}`;
}, 90_000);

afterAll(async () => {
  await app?.close();
  if (tenantId) await owner.query('SELECT purge_tenant($1)', [tenantId]).catch(() => undefined);
  await owner?.end();
}, 60_000);

describe('date/period query boundary validation (no DB_22008 500s)', () => {
  it('GET /v1/payroll/policy refuses non-calendar onDate with 400 and accepts real leap day', async () => {
    for (const bad of ['2024-13-01', '2025-02-29', '2024-02-30', '0000-01-01', '2026-00-10', '2026-04-31']) {
      const r = await get(`/v1/payroll/policy?onDate=${encodeURIComponent(bad)}`);
      expect(r.status, `onDate=${bad} must be 400, got ${r.status} ${r.text.slice(0, 200)}`).toBe(400);
      expect(r.json.code).not.toBe('INTERNAL');
      expect(r.text).not.toMatch(/at Object\.|node:internal/);
    }
    const ok = await get('/v1/payroll/policy?onDate=2024-02-29');
    expect(ok.status, `leap day must work: ${ok.text.slice(0, 200)}`).toBe(200);
  }, 60_000);

  it('GET /v1/validation/report refuses invalid YYYY-MM period with 400 and writes zero report rows', async () => {
    const before = Number((await owner.query('SELECT count(*)::int AS n FROM validation_reports WHERE tenant_id=$1', [tenantId])).rows[0].n);
    for (const bad of ['0000-00', '2026-13', '2026-00', '2026-99', 'abcd-ef', '2026-2', '']) {
      const r = await get(`/v1/validation/report?period=${encodeURIComponent(bad)}`);
      expect(r.status, `period=${bad} must be 400, got ${r.status} ${r.text.slice(0, 200)}`).toBe(400);
      expect(r.json.code).not.toBe('INTERNAL');
      expect(r.text).not.toMatch(/at Object\.|node:internal/);
    }
    const after = Number((await owner.query('SELECT count(*)::int AS n FROM validation_reports WHERE tenant_id=$1', [tenantId])).rows[0].n);
    expect(after).toBe(before);
    const idleTx = await owner.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction'`);
    expect(Number(idleTx.rows[0].n)).toBe(0);
  }, 60_000);
});
