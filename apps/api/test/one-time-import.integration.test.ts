/**
 * One-time entries UPLOAD (O5): preview writes nothing, commit is idempotent
 * by content, duplicates inside one file never pay twice, wage_character is
 * stored, and the uploaded incentive lands on the payroll run's lines + trace.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import express from 'express';
import pg from 'pg';
import writeXlsxFile from 'write-excel-file/node';
import { AppModule } from '../src/app.module.js';
import { testUserId } from './test-ids.js';

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const owner = new pg.Client({ connectionString: OWNER_URL });

let app: INestApplication;
let baseUrl: string;
let tenantA: string;
let tenantB: string;
let userA: string;
let userB: string;
let periodId: string;
let emp1: string;
let emp2: string;

async function xlsx(rows: Array<Array<string | number | null>>): Promise<Buffer> {
  return writeXlsxFile(
    rows.map((r) => r.map((v) => (typeof v === 'number' ? { type: Number, value: v } : { type: String, value: v === null ? '' : String(v) }))),
  ).toBuffer();
}

async function upload(
  pathAndQuery: string,
  buf: Buffer,
  opts: { roles?: string[]; tenantId?: string; userId?: string; method?: string } = {},
) {
  const res = await fetch(`${baseUrl}${pathAndQuery}`, {
    method: opts.method ?? 'POST',
    headers: {
      'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'x-tenant-id': opts.tenantId ?? tenantA,
      'x-user-id': opts.userId ?? userA,
      'x-roles': (opts.roles ?? ['payroll.run', 'payroll.view']).join(','),
    },
    body: new Uint8Array(buf),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

beforeAll(async () => {
  await owner.connect();
  const suffix = Date.now();
  tenantA = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_otimp_a_${suffix}`])).rows[0].id;
  tenantB = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_otimp_b_${suffix}`])).rows[0].id;
  userA = testUserId(tenantA, 1);
  userB = testUserId(tenantB, 1);

  const entityA = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'OT Ltd') RETURNING id`, [tenantA])).rows[0].id;
  const locA = (await owner.query(`INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'Pune','MH') RETURNING id`, [tenantA, entityA])).rows[0].id;
  emp1 = (await owner.query(
    `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags)
     VALUES ($1,'OT-1','OneTime One','1990-01-01','MALE','2020-01-01',$2,'{"pf": false, "esi": false, "ptExempt": true}'::jsonb) RETURNING id`,
    [tenantA, locA],
  )).rows[0].id;
  emp2 = (await owner.query(
    `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags)
     VALUES ($1,'OT-2','OneTime Two','1992-01-01','FEMALE','2020-01-01',$2,'{"pf": false, "esi": false, "ptExempt": true}'::jsonb) RETURNING id`,
    [tenantA, locA],
  )).rows[0].id;

  const period = (await owner.query(
    `INSERT INTO payroll_periods (tenant_id, year, month, start_date, end_date) VALUES ($1,2026,10,'2026-10-01','2026-10-31') RETURNING id`,
    [tenantA],
  )).rows[0].id;
  periodId = period;
  // Salary version + full attendance for October so a run can be computed.
  const structureId = (
    await owner.query(
      `INSERT INTO salary_structures (tenant_id, name, status) VALUES ($1, 'OT Structure', 'PUBLISHED') RETURNING id`,
      [tenantA],
    )
  ).rows[0].id;
  for (const [id] of [[emp1], [emp2]] as const) {
    await owner.query(
      `INSERT INTO employee_salary_versions (tenant_id, employee_id, structure_id, ctc_paisa, components, valid_from)
       VALUES ($1, $2, $3, 3600000, '{"components":[{"code":"BASIC","name":"Basic","kind":"EARNING","source":"FIXED","rounding":"PAISE_HALF_UP","prorate":true,"balancing":false,"character":"BASIC","exemptUnder":"NONE"}],"monthly":{"BASIC":"3000000"}}'::jsonb, '2020-01-01')`,
      [tenantA, id, structureId],
    );
    for (let d = 1; d <= 31; d++) {
      await owner.query(
        `INSERT INTO attendance_days (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version)
         VALUES ($1,$2,$3,'PRESENT',480,0,'test')`,
        [tenantA, id, `2026-10-${String(d).padStart(2, '0')}`],
      );
    }
  }

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  app.use(
    express.raw({
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      limit: '20mb',
    }),
  );
  app.use(express.json({ limit: '1mb' }));
  await app.listen(0);
  baseUrl = `http://127.0.0.1:${app.getHttpServer().address().port}`;
}, 60_000);

afterAll(async () => {
  await app?.close();
  await owner.query('SELECT purge_tenant($1)', [tenantA]).catch(() => undefined);
  await owner.query('SELECT purge_tenant($1)', [tenantB]).catch(() => undefined);
  await owner.end();
}, 60_000);

describe('one-time entries upload', () => {
  it('previews without writing, commits idempotently with wage_character and refuses duplicate file rows', async () => {
    const buf = await xlsx([
      ['Emp Code', 'Incentive', 'Travel Reim'],
      ['OT-1', '1500.50', null], // exact paise 150050 (no float error!), Travel Reim blank omitted
      ['OT-2', 2000, 500],       // two entries for OT-2
      ['OT-1', '1500.50', null], // DUPLICATE in same file -> never paid twice
      ['GHOST', 500, null],      // unknown employee -> REJECT, never created
      ['OT-2', null, null],      // sparse blank row -> skipped, not an error row
    ]);

    const before = await owner.query(`SELECT count(*)::int AS c FROM one_time_entries WHERE tenant_id = $1`, [tenantA]);
    const prev = await upload(`/v1/payroll/one-time-entries/import?periodId=${periodId}`, buf);
    expect(prev.status, JSON.stringify(prev.json)).toBe(201);
    expect(prev.json.status).toBe('PREVIEWED');
    const afterPrev = await owner.query(`SELECT count(*)::int AS c FROM one_time_entries WHERE tenant_id = $1`, [tenantA]);
    expect(afterPrev.rows[0].c).toBe(before.rows[0].c); // preview wrote NOTHING!

    expect(prev.json.counts.plannedCreate).toBe(3);
    expect(prev.json.counts.duplicateInFile).toBe(1);
    expect(prev.json.counts.rowsRejected).toBe(1);
    expect(prev.json.counts.skippedBlankRows).toBeGreaterThanOrEqual(1);
    const r1 = prev.json.rows.find((r: any) => r.row === 2);
    expect(r1.items).toHaveLength(1); // blank Travel Reim omitted, not written as 0
    expect(r1.items[0].amountPaisa).toBe('150050');
    expect(r1.items[0].wageCharacter).toBe('SPECIAL_ALLOWANCE');

    // Preview role payroll.view allowed, commit role payroll.run required.
    const noCommitRole = await upload(
      `/v1/payroll/one-time-entries/import?periodId=${periodId}&commit=true`,
      buf,
      { roles: ['payroll.view'] },
    );
    expect(noCommitRole.status).toBe(403);

    // Commit #1 -> 3 entries created.
    const c1 = await upload(`/v1/payroll/one-time-entries/import?periodId=${periodId}&commit=true`, buf);
    expect(c1.json.status).toBe('COMMITTED');
    expect(c1.json.counts.entriesCreated).toBe(3);

    const stored = await owner.query(
      `SELECT code, kind, amount_paisa::text AS amount, wage_character FROM one_time_entries WHERE tenant_id = $1 AND period_id = $2`,
      [tenantA, periodId],
    );
    expect(stored.rows).toHaveLength(3);
    expect(stored.rows.find((r: any) => r.code === 'TRAVEL_REIMBURSEMENT')).toMatchObject({
      kind: 'EARNING',
      amount: '50000',
      wage_character: 'REIMBURSEMENT',
    });

    // Fresh preview of the same file -> 0 planned CREATE, 3 ALREADY_EXISTS.
    const prev2 = await upload(`/v1/payroll/one-time-entries/import?periodId=${periodId}`, buf);
    expect(prev2.json.counts.plannedCreate).toBe(0);
    expect(prev2.json.counts.entriesAlreadyExists).toBe(3);

    // Commit #2 (re-import) -> ZERO new entries created.
    const c2 = await upload(`/v1/payroll/one-time-entries/import?periodId=${periodId}&commit=true`, buf);
    expect(c2.json.counts.entriesCreated).toBe(0);
    const afterC2 = await owner.query(`SELECT count(*)::int AS c FROM one_time_entries WHERE tenant_id = $1 AND period_id = $2`, [tenantA, periodId]);
    expect(afterC2.rows[0].c).toBe(3);

    // Cross-tenant: tenant B cannot use this periodId (404/400), never touches A's rows.
    const cross = await upload(`/v1/payroll/one-time-entries/import?periodId=${periodId}&commit=true`, buf, {
      tenantId: tenantB,
      userId: userB,
    });
    expect([400, 404]).toContain(cross.status);

    // Compute a run -> uploaded incentive appears on lines with its character in trace.
    const runRes = await fetch(`${baseUrl}/v1/payroll/runs?sync=true`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-tenant-id': tenantA,
        'x-user-id': userA,
        'x-roles': 'payroll.run,payroll.view',
      },
      body: JSON.stringify({
        period: { periodStart: '2026-10-01', periodEnd: '2026-10-31', financialYear: '2026-27' },
        employeeIds: [emp1, emp2],
      }),
    });
    expect(runRes.status, await runRes.clone().text()).toBe(201);
    const lines = await owner.query(
      `SELECT result->'lines' AS lines FROM payroll_statements WHERE tenant_id = $1 AND run_id IN (SELECT id FROM payroll_runs WHERE tenant_id = $1 AND period_id = $2) AND employee_id = $3`,
      [tenantA, periodId, emp1],
    );
    expect(lines.rows.length).toBe(1);
    const incentiveLine = lines.rows[0].lines.find((l: any) => l.code === 'INCENTIVE');
    expect(incentiveLine).toBeTruthy();
    expect(String(incentiveLine.amountPaise)).toBe('150050');
    expect(incentiveLine.trace?.inputs?.character ?? incentiveLine.trace?.character).toBe('SPECIAL_ALLOWANCE');
  });
});
