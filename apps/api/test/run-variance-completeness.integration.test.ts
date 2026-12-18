/**
 * Variance attribution: the cases the first test suite only asserted by
 * presence, and the behaviour of a read while a run is still computing.
 *
 * Each test gets its OWN legal entity, because the previous-run lookup is
 * scoped to the entity - sharing one entity let an earlier test's run become
 * a later test's "previous month" and the assertions measured the wrong pair.
 *
 * Requires: docker compose -f db/docker-compose.yml up -d
 *           node db/scripts/migrate.mjs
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

let app: INestApplication;
let baseUrl: string;
let tenantId: string;

let USER: string;

async function call(path: string): Promise<{ status: number; json: any }> {
  const response = await fetch(`${baseUrl}${path}`, {
    headers: {
      'x-tenant-id': tenantId,
      'x-user-id': USER,
      'x-roles': 'payroll.view',
      'content-type': 'application/json',
    },
  });
  const text = await response.text();
  return { status: response.status, json: text.length > 0 ? JSON.parse(text) : null };
}

let seq = 0;

/** A fresh entity + employee + period, so each test is isolated. */
async function fixture(): Promise<{ entityId: string; employeeId: string }> {
  seq += 1;
  const entityId = (
    await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,$2) RETURNING id`, [
      tenantId,
      `Entity ${seq}`,
    ])
  ).rows[0].id;
  const loc = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,$3,'MH') RETURNING id`,
      [tenantId, entityId, `Location ${seq}`],
    )
  ).rows[0].id;
  const employeeId = (
    await owner.query(
      `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags)
       VALUES ($1,$2,'Variance Emp','1990-01-01','MALE','2020-01-01',$3,'{}'::jsonb) RETURNING id`,
      [tenantId, `VP-E${seq}`, loc],
    )
  ).rows[0].id;
  return { entityId, employeeId };
}

/** A run in a chosen state, with its own period (one active run per period). */
async function makeRun(
  entityId: string,
  status: string,
  createdAt: string,
): Promise<string> {
  seq += 1;
  const year = 2020 + Math.floor(seq / 12);
  const month = (seq % 12) + 1;
  const mm = String(month).padStart(2, '0');
  const period = await owner.query(
    `INSERT INTO payroll_periods (tenant_id, year, month, start_date, end_date, status)
     VALUES ($1,$2,$3,$4,$5,'OPEN') RETURNING id`,
    [tenantId, year, month, `${year}-${mm}-01`, `${year}-${mm}-28`],
  );
  const r = await owner.query(
    `INSERT INTO payroll_runs (tenant_id, period_id, entity_id, status, run_kind, engine_version, created_at, updated_at)
     VALUES ($1,$2,$3,$4,'REGULAR','test',$5,$5) RETURNING id`,
    [tenantId, period.rows[0].id, entityId, status, createdAt],
  );
  return r.rows[0].id;
}

async function addLine(
  runId: string,
  employeeId: string,
  code: string,
  paise: number,
  lineSeq: number,
): Promise<void> {
  await owner.query(
    `INSERT INTO payroll_lines
       (tenant_id, run_id, employee_id, component_code, kind, amount_paisa, rule_pack_versions, seq)
     VALUES ($1,$2,$3,$4,'EARNING',$5,'{}'::jsonb,$6)`,
    [tenantId, runId, employeeId, code, paise, lineSeq],
  );
}

beforeAll(async () => {
  await owner.connect();
  tenantId = (await owner.query(`SELECT provision_tenant('it_var_cases') AS id`)).rows[0].id;
  // This file's own users, derived from the tenant: no two test files claim
  // the same id, so they cannot quietly interfere with each other.
  USER = testUserId(tenantId, 1);
  app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.listen(0);
  baseUrl = `http://127.0.0.1:${app.getHttpServer().address().port}`;
}, 120_000);

afterAll(async () => {
  await app?.close();
  await owner.query('SELECT purge_tenant($1)', [tenantId]);
  await owner.end();
}, 60_000);

describe('variance attribution', () => {
  it('a component present in only the current run is a row with previous zero', async () => {
    const { entityId, employeeId } = await fixture();
    const previous = await makeRun(entityId, 'LOCKED', '2026-11-01T00:00:00Z');
    await addLine(previous, employeeId, 'BASIC', 1_500_000, 0);

    const current = await makeRun(entityId, 'COMPUTED', '2026-12-01T00:00:00Z');
    await addLine(current, employeeId, 'BASIC', 1_500_000, 0);
    await addLine(current, employeeId, 'NEW_ALLOWANCE', 250_000, 1);

    const r = await call(`/v1/payroll/runs/${current}/variance`);
    expect(r.status).toBe(200);
    expect(r.json.previousRunId).toBe(previous);

    const added = r.json.rows.find((x: any) => x.componentCode === 'NEW_ALLOWANCE');
    expect(added).toBeDefined();
    expect(BigInt(added.previousPaise)).toBe(0n);
    expect(BigInt(added.currentPaise)).toBe(250_000n);
    expect(BigInt(added.deltaPaise)).toBe(250_000n);

    const basic = r.json.rows.find((x: any) => x.componentCode === 'BASIC');
    expect(BigInt(basic.deltaPaise)).toBe(0n);
  }, 60_000);

  it('a component present in only the previous run is a row with current zero', async () => {
    const { entityId, employeeId } = await fixture();
    const previous = await makeRun(entityId, 'LOCKED', '2026-11-01T00:00:00Z');
    await addLine(previous, employeeId, 'BASIC', 1_500_000, 0);
    await addLine(previous, employeeId, 'OLD_ALLOWANCE', 400_000, 1);

    const current = await makeRun(entityId, 'COMPUTED', '2026-12-01T00:00:00Z');
    await addLine(current, employeeId, 'BASIC', 1_500_000, 0);

    const r = await call(`/v1/payroll/runs/${current}/variance`);
    expect(r.status).toBe(200);
    const removed = r.json.rows.find((x: any) => x.componentCode === 'OLD_ALLOWANCE');
    expect(removed).toBeDefined();
    expect(BigInt(removed.currentPaise)).toBe(0n);
    expect(BigInt(removed.previousPaise)).toBe(400_000n);
    expect(BigInt(removed.deltaPaise)).toBe(-400_000n);
  }, 60_000);

  it('a run read while COMPUTING still answers correctly once it finishes', async () => {
    const { entityId, employeeId } = await fixture();
    const previous = await makeRun(entityId, 'LOCKED', '2026-11-01T00:00:00Z');
    await addLine(previous, employeeId, 'BASIC', 1_500_000, 0);

    const current = await makeRun(entityId, 'COMPUTING', '2026-12-01T00:00:00Z');
    await addLine(current, employeeId, 'BASIC', 1_600_000, 0);

    const early = await call(`/v1/payroll/runs/${current}/variance`);
    expect(early.status).toBe(200);

    // The worker finishes: the remaining lines land and the run completes.
    await addLine(current, employeeId, 'SPECIAL_ALLOWANCE', 900_000, 1);
    await owner.query(`UPDATE payroll_runs SET status='COMPUTED' WHERE tenant_id=$1 AND id=$2`, [
      tenantId,
      current,
    ]);

    const late = await call(`/v1/payroll/runs/${current}/variance`);
    expect(late.status).toBe(200);
    expect(late.json.previousRunId).toBe(previous);
    const codes = late.json.rows.map((x: any) => x.componentCode).sort();
    expect(codes).toEqual(['BASIC', 'SPECIAL_ALLOWANCE']);
    for (const row of late.json.rows) {
      expect(BigInt(row.deltaPaise)).toBe(BigInt(row.currentPaise) - BigInt(row.previousPaise));
    }
  }, 60_000);

  it('reading twice records each row once and does not change the amounts', async () => {
    const { entityId, employeeId } = await fixture();
    const previous = await makeRun(entityId, 'LOCKED', '2026-11-01T00:00:00Z');
    await addLine(previous, employeeId, 'BASIC', 1_500_000, 0);
    const current = await makeRun(entityId, 'COMPUTED', '2026-12-01T00:00:00Z');
    await addLine(current, employeeId, 'BASIC', 1_700_000, 0);

    const first = await call(`/v1/payroll/runs/${current}/variance`);
    const second = await call(`/v1/payroll/runs/${current}/variance`);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.json.rows).toEqual(first.json.rows);

    const stored = await owner.query(
      `SELECT count(*)::int AS c FROM payroll_run_variance WHERE tenant_id=$1 AND run_id=$2`,
      [tenantId, current],
    );
    expect(stored.rows[0].c).toBe(1);
  }, 60_000);

  it('the recorded amounts are immutable once written', async () => {
    const { entityId, employeeId } = await fixture();
    const previous = await makeRun(entityId, 'LOCKED', '2026-11-01T00:00:00Z');
    await addLine(previous, employeeId, 'BASIC', 1_500_000, 0);
    const current = await makeRun(entityId, 'COMPUTED', '2026-12-01T00:00:00Z');
    await addLine(current, employeeId, 'BASIC', 1_700_000, 0);
    await call(`/v1/payroll/runs/${current}/variance`);

    // The money columns must refuse an edit, and a delete must refuse too.
    await expect(
      owner.query(
        `UPDATE payroll_run_variance SET delta_paise = 0 WHERE tenant_id=$1 AND run_id=$2`,
        [tenantId, current],
      ),
    ).rejects.toThrow(/immutable/);
    await expect(
      owner.query(`DELETE FROM payroll_run_variance WHERE tenant_id=$1 AND run_id=$2`, [
        tenantId,
        current,
      ]),
    ).rejects.toThrow(/append-only/);
  }, 60_000);
});
