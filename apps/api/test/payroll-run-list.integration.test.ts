import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { AppModule } from '../src/app.module.js';
import { testUserId } from './test-ids.js';

/**
 * The run LIST must carry the reason a run failed and when it started.
 *
 * The live pilot caught this: the run detail carried the reason, the list
 * did not - and the list is where a manager looks for the run that needs
 * attention. A failed row that does not say why is a row a manager has to
 * open before learning what to do about it.
 */
const OWNER_URL = process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const owner = new pg.Client({ connectionString: OWNER_URL });

let app: INestApplication;
let baseUrl: string;
let tenantId: string;
let USER_1: string;
let failedRunId: string;
let computedRunId: string;

async function call(path: string, options: any = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (options.tenantId) headers['x-tenant-id'] = options.tenantId;
  if (options.userId) headers['x-user-id'] = options.userId;
  if (options.roles) headers['x-roles'] = options.roles.join(',');
  const response = await fetch(`${baseUrl}${path}`, { method: options.method ?? 'GET', headers });
  const text = await response.text();
  return { status: response.status, json: text.length > 0 ? JSON.parse(text) : null };
}

beforeAll(async () => {
  await owner.connect();
  tenantId = (await owner.query(`SELECT provision_tenant('it_runlist') AS id`)).rows[0].id;
  USER_1 = testUserId(tenantId, 1);

  const entity = (
    await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'Run List Ltd') RETURNING id`, [tenantId])
  ).rows[0].id;
  const period = (
    await owner.query(
      `INSERT INTO payroll_periods (tenant_id, year, month, start_date, end_date) VALUES ($1,2026,12,'2026-12-01','2026-12-31') RETURNING id`,
      [tenantId],
    )
  ).rows[0].id;

  failedRunId = (
    await owner.query(
      `INSERT INTO payroll_runs (tenant_id, period_id, entity_id, status, engine_version, failure_reason, created_at)
       VALUES ($1,$2,$3,'FAILED','test',$4, now() - interval '3 days') RETURNING id`,
      [tenantId, period, entity, 'Employee DEMO-001 has no attendance rows in service for 2026-12-01..2026-12-31.'],
    )
  ).rows[0].id;

  computedRunId = (
    await owner.query(
      `INSERT INTO payroll_runs (tenant_id, period_id, entity_id, status, engine_version, created_at)
       VALUES ($1,$2,$3,'COMPUTED','test', now() - interval '1 day') RETURNING id`,
      [tenantId, period, entity],
    )
  ).rows[0].id;

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 60_000);

afterAll(async () => {
  await app?.close();
  await owner.query('SELECT purge_tenant($1)', [tenantId]).catch(() => undefined);
  await owner.end();
}, 60_000);

describe('the run list', () => {
  it('carries the reason a run failed', async () => {
    const res = await call('/v1/payroll/runs', { tenantId, userId: USER_1, roles: ['payroll.view'] });
    expect(res.status).toBe(200);
    const items = res.json?.items ?? res.json ?? [];
    const failed = items.find((r: any) => r.runId === failedRunId);
    expect(failed, 'the failed run must be in the list').toBeDefined();
    expect(failed.status).toBe('FAILED');
    expect(failed.failureReason).toContain('no attendance rows');
  });

  it('carries when each run started', async () => {
    const res = await call('/v1/payroll/runs', { tenantId, userId: USER_1, roles: ['payroll.view'] });
    const items = res.json?.items ?? res.json ?? [];
    for (const run of items) {
      expect(typeof run.createdAt, `the run ${run.runId} must say when it started`).toBe('string');
      expect(Number.isNaN(Date.parse(run.createdAt))).toBe(false);
    }
    const computed = items.find((r: any) => r.runId === computedRunId);
    expect(computed).toBeDefined();
    expect(computed.failureReason ?? null).toBeNull();
  });

  it("does not leak another tenant's runs", async () => {
    const other = (await owner.query(`SELECT provision_tenant('it_runlist_b') AS id`)).rows[0].id;
    const res = await call('/v1/payroll/runs', { tenantId: other, userId: USER_1, roles: ['payroll.view'] });
    expect(res.status).toBe(200);
    const items = res.json?.items ?? res.json ?? [];
    expect(items.every((r: any) => r.runId !== failedRunId)).toBe(true);
    await owner.query('SELECT purge_tenant($1)', [other]);
  });
});
