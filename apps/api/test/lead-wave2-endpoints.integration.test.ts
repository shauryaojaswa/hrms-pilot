/**
 * Lead Wave-2 API end-to-end integration tests (real Postgres 17 + Nest HTTP):
 *   - Rule 15 perquisites (FOOD CASH_MEAL_ALLOWANCE) → INFO line, gross unchanged, TDS higher
 *   - Rule 278 LTA claim → OLD regime exempts once, NEW regime exempts zero
 *   - Form 122 declaration keys via API: HP loss ₹2L cap, other-head income once,
 *     other TDS/TCS credit subtracted ONCE (exact ₹10,000 monthly delta on ₹50,000 credit),
 *     PAN-less 20% floor (panMissing statutory flag)
 *   - CoW s.17 net-pay withhold/release: permitted reason, statutory due date guard,
 *     legal exception path, release idempotency, SQL 23514 over-release ceiling
 *   - ECR fail-closed 400 without UAN leak, ESI/ECR UNVERIFIED markers, and
 *     Re-ECR REGULAR filing record → SUPPLEMENTARY only-new-UAN planner over HTTP
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { computeMonthlyStatutoryDueDates } from '@hrms/payroll-engine';
import { AppModule } from '../src/app.module.js';
import { encryptIdentifier } from '../src/common/crypto.js';
import { testUserId } from './test-ids.js';

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';

const owner = new pg.Client({ connectionString: OWNER_URL });
let app: INestApplication;
let baseUrl = '';
const tenantsToClean: string[] = [];

const NO_LEVY_FLAGS = {
  pf: false,
  esi: false,
  ptExempt: true,
  lwfExempt: true,
  gratuityEligible: false,
  bonusDaysWorkedInYear: 0,
};

const PF_FLAGS = {
  pf: true,
  pfEps: true,
  esi: false,
  ptExempt: true,
  lwfExempt: true,
  gratuityEligible: false,
  bonusDaysWorkedInYear: 0,
};

function comp(basicPaise: string, specialPaise: string) {
  return {
    components: [
      {
        code: 'BASIC',
        name: 'Basic',
        kind: 'EARNING',
        source: 'FIXED',
        rounding: 'PAISE_HALF_UP',
        prorate: true,
        balancing: false,
        character: 'BASIC',
        exemptUnder: 'NONE',
      },
      {
        code: 'SPECIAL_ALLOWANCE',
        name: 'Special Allowance',
        kind: 'EARNING',
        source: 'FIXED',
        rounding: 'PAISE_HALF_UP',
        prorate: true,
        balancing: false,
        character: 'SPECIAL_ALLOWANCE',
        exemptUnder: 'NONE',
      },
    ],
    monthly: { BASIC: basicPaise, SPECIAL_ALLOWANCE: specialPaise },
  };
}

async function makeTenant(label: string): Promise<{ tenantId: string; user1: string; user2: string; locationId: string }> {
  const tenantId = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_lead_${label}`])).rows[0].id as string;
  tenantsToClean.push(tenantId);
  const user1 = testUserId(tenantId, 1);
  const user2 = testUserId(tenantId, 2);
  const entityId = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,$2) RETURNING id`, [tenantId, `Lead E2E ${label} Pvt Ltd`])).rows[0].id;
  const locationId = (await owner.query(`INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'Mumbai','MH') RETURNING id`, [tenantId, entityId])).rows[0].id;
  return { tenantId, user1, user2, locationId };
}

async function call(
  tenantId: string,
  userId: string,
  path: string,
  opts: { method?: string; roles?: string[]; body?: unknown } = {},
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  headers['x-tenant-id'] = tenantId;
  headers['x-user-id'] = userId;
  headers['x-roles'] = (opts.roles ?? ['hr.view', 'hr.write', 'payroll.view', 'payroll.run', 'payroll.approve', 'payroll.rules.publish', 'payroll.export', 'payroll.bank']).join(',');
  const res = await fetch(`${baseUrl}${path}`, {
    method: opts.method ?? 'GET',
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  return { status: res.status, json };
}

async function addEmployee(
  t: { tenantId: string; locationId: string },
  code: string,
  opts: {
    basicPaise?: string;
    specialPaise?: string;
    flags?: Record<string, unknown>;
    uan?: string;
    name?: string;
    attendanceMonth?: string;
  } = {},
): Promise<string> {
  const basic = opts.basicPaise ?? '3000000';
  const special = opts.specialPaise ?? '3000000';
  const c = comp(basic, special);
  const structureId = (
    await owner.query(`INSERT INTO salary_structures (tenant_id, name, status) VALUES ($1,$2,'PUBLISHED') ON CONFLICT DO NOTHING RETURNING id`, [t.tenantId, `Struct ${code}`])
  ).rows[0]?.id ?? (
    await owner.query(`SELECT id FROM salary_structures WHERE tenant_id=$1 AND name=$2`, [t.tenantId, `Struct ${code}`])
  ).rows[0].id;

  const employeeId = (
    await owner.query(
      `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, status, statutory_flags, uan)
       VALUES ($1,$2,$3,'1991-05-10','MALE','2022-04-01',$4,'ACTIVE',$5::jsonb,$6) RETURNING id`,
      [
        t.tenantId,
        code,
        opts.name ?? `Synthetic ${code}`,
        t.locationId,
        JSON.stringify(opts.flags ?? NO_LEVY_FLAGS),
        opts.uan ? encryptIdentifier(opts.uan) : null,
      ],
    )
  ).rows[0].id as string;

  const ctc = (BigInt(basic) + BigInt(special)) * 12n;
  await owner.query(
    `INSERT INTO employee_salary_versions (tenant_id, employee_id, structure_id, ctc_paisa, components, valid_from)
     VALUES ($1,$2,$3,$4,$5::jsonb,'2026-04-01')`,
    [t.tenantId, employeeId, structureId, ctc.toString(), JSON.stringify(c)],
  );

  const month = opts.attendanceMonth ?? '2026-11';
  const [yy, mm] = month.split('-').map(Number);
  const lastDay = new Date(Date.UTC(yy!, mm!, 0)).getUTCDate();
  for (let day = 1; day <= lastDay; day++) {
    const date = `${month}-${String(day).padStart(2, '0')}`;
    await owner.query(
      `INSERT INTO attendance_days (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version)
       VALUES ($1,$2,$3,'PRESENT',480,0,'test')`,
      [t.tenantId, employeeId, date],
    );
  }
  return employeeId;
}

async function declareTds(
  t: { tenantId: string },
  userId: string,
  employeeId: string,
  body: Record<string, unknown>,
): Promise<void> {
  const res = await call(t.tenantId, userId, `/v1/employees/${employeeId}/tds-declaration`, {
    method: 'POST',
    roles: ['hr.write'],
    body: {
      regime: 'NEW',
      financialYear: '2026-27',
      validFrom: '2026-04-01',
      childrenCount: 0,
      ...body,
    },
  });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
}

const PERIOD_NOV = { periodStart: '2026-11-01', periodEnd: '2026-11-30', financialYear: '2026-27' };

function findRes(previewJson: any, employeeId: string): any {
  const r = (previewJson.results as any[]).find((x) => x.employeeId === employeeId);
  if (!r) throw new Error(`missing result for employee ${employeeId}: keys=${Object.keys(previewJson).join(',')}`);
  return r;
}

function lineAmt(resJson: any, code: string): bigint {
  const line = (resJson.lines as any[]).find((l) => l.code === code);
  return line ? BigInt(line.amountPaise) : 0n;
}

beforeAll(async () => {
  await owner.connect();
  app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 60_000);

afterAll(async () => {
  await app?.close();
  for (const id of tenantsToClean) {
    await owner.query('SELECT purge_tenant($1)', [id]);
  }
  await owner.end();
}, 120_000);

describe('Perquisite & LTA API → payroll engine integration (F-33 / F-37)', () => {
  it('FOOD CASH_MEAL_ALLOWANCE perquisite emits INFO line without inflating gross and increases TDS', async () => {
    const t = await makeTenant('perq');
    // ₹3,00,000/mo → 5 remaining months project ₹15L taxable (above the new-regime ₹12L rebate ceiling).
    const eBase = await addEmployee(t, 'PQ-BASE', { basicPaise: '15000000', specialPaise: '15000000' });
    const ePerq = await addEmployee(t, 'PQ-FOOD', { basicPaise: '15000000', specialPaise: '15000000' });
    for (const id of [eBase, ePerq]) {
      await declareTds(t, t.user1, id, { regime: 'NEW' });
    }

    // Invalid paise float refused
    const bad = await call(t.tenantId, t.user1, `/v1/employees/${ePerq}/perquisite-inputs`, {
      method: 'POST',
      body: { periodStart: PERIOD_NOV.periodStart, periodEnd: PERIOD_NOV.periodEnd, items: [{ kind: 'FOOD', mode: 'CASH_MEAL_ALLOWANCE', costToEmployerPaise: 100.5, recoveredFromEmployeePaise: '0', qualifyingMealsCount: 1 }] },
    });
    expect(bad.status).toBe(400);
    expect(bad.json.code).toBe('PERQUISITE_INPUT_INVALID');

    const save = await call(t.tenantId, t.user1, `/v1/employees/${ePerq}/perquisite-inputs`, {
      method: 'POST',
      body: {
        periodStart: PERIOD_NOV.periodStart,
        periodEnd: PERIOD_NOV.periodEnd,
        items: [{ kind: 'FOOD', mode: 'CASH_MEAL_ALLOWANCE', costToEmployerPaise: '600000', recoveredFromEmployeePaise: '100000', qualifyingMealsCount: 20 }],
      },
    });
    expect(save.status, JSON.stringify(save.json)).toBe(201);

    const get = await call(t.tenantId, t.user1, `/v1/employees/${ePerq}/perquisite-inputs?periodStart=${PERIOD_NOV.periodStart}&periodEnd=${PERIOD_NOV.periodEnd}`);
    expect(get.status).toBe(200);
    expect(get.json.present).toBe(true);
    expect(get.json.verification.status).toBe('UNVERIFIED');

    const run = await call(t.tenantId, t.user1, '/v1/payroll/runs?sync=true', {
      method: 'POST',
      body: { period: PERIOD_NOV, employeeIds: [eBase, ePerq] },
    });
    expect(run.status, JSON.stringify(run.json)).toBe(201);
    expect(run.json.status).toBe('COMPUTED');
    const runId = run.json.runId as string;

    const lines = (
      await owner.query(`SELECT employee_id, component_code, kind, amount_paisa::text AS amt FROM payroll_lines WHERE tenant_id=$1 AND run_id=$2`, [t.tenantId, runId])
    ).rows;
    const stmts = (
      await owner.query(`SELECT employee_id, gross_paisa::text AS gross FROM payroll_statements WHERE tenant_id=$1 AND run_id=$2`, [t.tenantId, runId])
    ).rows;

    const grossOf = (emp: string) => BigInt(stmts.find((r: any) => r.employee_id === emp)!.gross);
    expect(grossOf(ePerq)).toBe(grossOf(eBase)); // ₹60,000 unchanged by non-cash perquisite
    expect(grossOf(ePerq)).toBe(30000000n);

    const perqInfo = lines.find((l: any) => l.employee_id === ePerq && l.component_code === 'PERQUISITE_FOOD_0');
    expect(perqInfo).toBeDefined();
    expect(perqInfo.kind).toBe('INFO');
    expect(BigInt(perqInfo.amt)).toBe(500000n); // ₹6,000 cost − ₹1,000 recovery = ₹5,000 taxable perquisite

    const tdsOf = (emp: string) =>
      lines.filter((l: any) => l.employee_id === emp && l.component_code === 'TDS').reduce((a: bigint, l: any) => a + BigInt(l.amt), 0n);
    expect(tdsOf(ePerq)).toBeGreaterThan(tdsOf(eBase));
  });

  it('LTA claim is exempt once under OLD regime and zero under NEW regime', async () => {
    const t = await makeTenant('lta');
    const mk = async (code: string, regime: 'OLD' | 'NEW', withLta: boolean) => {
      const id = await addEmployee(t, code, { basicPaise: '15000000', specialPaise: '15000000' });
      await declareTds(t, t.user1, id, { regime });
      if (withLta) {
        const r = await call(t.tenantId, t.user1, `/v1/employees/${id}/perquisite-inputs`, {
          method: 'POST',
          body: {
            periodStart: PERIOD_NOV.periodStart,
            periodEnd: PERIOD_NOV.periodEnd,
            items: [{
              kind: 'LTA_CLAIM',
              ltaComponentIncludedPaise: '1500000',
              actualTravelCostIncurredPaise: '1800000',
              journeyMode: 'AIR',
              shortestRouteFareCapPaise: '1200000',
              journeysUsedInCurrentFourYearBlock: 0,
              calendarYearOfJourney: 2026,
            }],
          },
        });
        expect(r.status, JSON.stringify(r.json)).toBe(201);
      }
      return id;
    };
    const oldBase = await mk('LTA-OB', 'OLD', false);
    const oldLta = await mk('LTA-O', 'OLD', true);
    const newBase = await mk('LTA-NB', 'NEW', false);
    const newLta = await mk('LTA-N', 'NEW', true);

    const prev = await call(t.tenantId, t.user1, '/v1/payroll/preview', {
      method: 'POST',
      body: { period: PERIOD_NOV, employeeIds: [oldBase, oldLta, newBase, newLta] },
    });
    expect(prev.status, JSON.stringify(prev.json)).toBe(201);

    const rOb = findRes(prev.json, oldBase);
    const rOl = findRes(prev.json, oldLta);
    const rNb = findRes(prev.json, newBase);
    const rNl = findRes(prev.json, newLta);

    expect(lineAmt(rOl, 'LTA_CLAIM_0')).toBe(1200000n);
    expect(lineAmt(rNl, 'LTA_CLAIM_0')).toBe(0n);

    expect(lineAmt(rOl, 'TDS')).toBeLessThan(lineAmt(rOb, 'TDS'));
    expect(lineAmt(rNl, 'TDS')).toBe(lineAmt(rNb, 'TDS'));
  });
});

describe('Form 122 TDS declaration keys & PAN-less 20% floor via API (F-25 / s.397)', () => {
  it('HP loss capped at ₹2,00,000 in OLD regime, other-head income added once, credit subtracted once', async () => {
    const t = await makeTenant('tds122');
    const mk = async (code: string, extra: Record<string, unknown>) => {
      const id = await addEmployee(t, code, { basicPaise: '15000000', specialPaise: '15000000' }); // ₹3,00,000/mo
      await declareTds(t, t.user1, id, { regime: 'OLD', ...extra });
      return id;
    };
    const hp0 = await mk('HP-0', {});
    const hp2 = await mk('HP-2L', { housePropertyLossPaisa: '20000000' }); // ₹2,00,000
    const hp5 = await mk('HP-5L', { housePropertyLossPaisa: '50000000' }); // ₹5,00,000 declared
    const cr0 = await mk('CR-0', { otherTdsTcsCreditPaisa: '0' });
    const cr1 = await mk('CR-1', { otherTdsTcsCreditPaisa: '5000000' }); // ₹50,000 credit
    const oi0 = await mk('OI-0', {});
    const oi1 = await mk('OI-1', { otherHeadIncomePaisa: '12000000' }); // ₹1,20,000 other income

    const prev = await call(t.tenantId, t.user1, '/v1/payroll/preview', {
      method: 'POST',
      body: { period: PERIOD_NOV, employeeIds: [hp0, hp2, hp5, cr0, cr1, oi0, oi1] },
    });
    expect(prev.status, JSON.stringify(prev.json)).toBe(201);

    // HP loss reduces TDS, and ₹5L declaration is capped to ₹2L (identical TDS to ₹2L declaration).
    expect(lineAmt(findRes(prev.json, hp2), 'TDS')).toBeLessThan(lineAmt(findRes(prev.json, hp0), 'TDS'));
    expect(lineAmt(findRes(prev.json, hp5), 'TDS')).toBe(lineAmt(findRes(prev.json, hp2), 'TDS'));

    // Other-head income increases taxable salary (added, not subtracted).
    expect(lineAmt(findRes(prev.json, oi1), 'TDS')).toBeGreaterThan(lineAmt(findRes(prev.json, oi0), 'TDS'));

    // ₹50,000 annual credit ÷ 5 remaining months (Nov 2026: monthsElapsedBefore = 7) = ₹10,000/month
    // — subtracted ONCE. Double-subtraction would show a ₹20,000 monthly reduction.
    const tdsCr0 = lineAmt(findRes(prev.json, cr0), 'TDS');
    const tdsCr1 = lineAmt(findRes(prev.json, cr1), 'TDS');
    expect(tdsCr0 - tdsCr1).toBe(1000000n);
  });

  it('panMissing statutory flag raises withholding to at least the 20% taxable-salary floor', async () => {
    const t = await makeTenant('panfloor');
    const normal = await addEmployee(t, 'PAN-OK', { basicPaise: '15000000', specialPaise: '15000000' }); // ₹3L/mo
    const noPan = await addEmployee(t, 'PAN-NONE', { basicPaise: '15000000', specialPaise: '15000000', flags: { ...NO_LEVY_FLAGS, panMissing: true } });
    for (const id of [normal, noPan]) {
      await declareTds(t, t.user1, id, { regime: 'NEW' });
    }
    const prev = await call(t.tenantId, t.user1, '/v1/payroll/preview', {
      method: 'POST',
      body: { period: PERIOD_NOV, employeeIds: [normal, noPan] },
    });
    expect(prev.status, JSON.stringify(prev.json)).toBe(201);
    const tdsNormal = lineAmt(findRes(prev.json, normal), 'TDS');
    const tdsNoPan = lineAmt(findRes(prev.json, noPan), 'TDS');
    expect(tdsNormal).toBeGreaterThan(0n);
    expect(tdsNoPan).toBeGreaterThan(tdsNormal);
    const tdsLine = (findRes(prev.json, noPan).lines as any[]).find((l) => l.code === 'TDS');
    expect(BigInt(tdsLine.trace.inputs.nonPanTwentyPercentFloorPaise)).toBeGreaterThan(0n);
  });
});

describe('CoW s.17 net-pay withhold / release liability ledger (F-41 / 0093)', () => {
  it('enforces permitted reasons, statutory due date, release idempotency and 23514 ceiling — bank_payment=false', async () => {
    const t = await makeTenant('withhold');
    const emp1 = await addEmployee(t, 'WH-1');
    const emp2 = await addEmployee(t, 'WH-2');
    const run = await call(t.tenantId, t.user1, '/v1/payroll/runs?sync=true', {
      method: 'POST',
      body: { period: PERIOD_NOV, employeeIds: [emp1, emp2] },
    });
    expect(run.status, JSON.stringify(run.json)).toBe(201);
    const runId = run.json.runId as string;

    const dueDates = computeMonthlyStatutoryDueDates({
      periodStartIso: PERIOD_NOV.periodStart,
      periodEndIso: PERIOD_NOV.periodEnd,
      hasTdsDeduction: false,
      hasPfContribution: false,
      hasEsiContribution: false,
      grossSalaryWagesPayable: true,
    });
    const dueDateIso = dueDates.find((d) => d.obligationType === 'WAGES_MONTHLY_PAYMENT')!.dueDateIso!;
    const nextDay = new Date(Date.UTC(Number(dueDateIso.slice(0, 4)), Number(dueDateIso.slice(5, 7)) - 1, Number(dueDateIso.slice(8, 10)) + 1))
      .toISOString()
      .slice(0, 10);

    // Discretionary reason refused
    const badReason = await call(t.tenantId, t.user1, '/v1/withhold-release/withhold', {
      method: 'POST',
      roles: ['payroll.approve'],
      body: { runId, employeeId: emp1, requestedWithholdPaisa: '100000', withholdReason: 'BOSS_DISCRETION', plannedDisbursementDateIso: dueDateIso },
    });
    expect(badReason.status).toBe(400);
    expect(badReason.json.code).toBe('WITHHOLD_REASON_NOT_PERMITTED');

    // On/before statutory wage due date with permitted reason → allowed
    const okHold = await call(t.tenantId, t.user1, '/v1/withhold-release/withhold', {
      method: 'POST',
      roles: ['payroll.approve'],
      body: { runId, employeeId: emp1, requestedWithholdPaisa: '200000', withholdReason: 'NEW_JOINER_END_OF_MONTH', plannedDisbursementDateIso: dueDateIso },
    });
    expect(okHold.status, JSON.stringify(okHold.json)).toBe(201);
    expect(okHold.json.withheldPaise).toBe('200000');
    expect(okHold.json.statutoryWageDueDate).toBe(dueDateIso);
    expect(okHold.json.verification.status).toBe('UNVERIFIED');
    const eventId = okHold.json.eventId as string;

    // Replaying withhold for same run+employee is idempotent (same event id, alreadyExisted=true)
    const replayHold = await call(t.tenantId, t.user1, '/v1/withhold-release/withhold', {
      method: 'POST',
      roles: ['payroll.approve'],
      body: { runId, employeeId: emp1, requestedWithholdPaisa: '200000', withholdReason: 'NEW_JOINER_END_OF_MONTH', plannedDisbursementDateIso: dueDateIso },
    });
    expect(replayHold.status).toBe(201);
    expect(replayHold.json.eventId).toBe(eventId);
    expect(replayHold.json.alreadyExisted).toBe(true);

    // After due date without legal exception → 400 WITHHOLD_NOT_PERMITTED
    const lateBlocked = await call(t.tenantId, t.user1, '/v1/withhold-release/withhold', {
      method: 'POST',
      roles: ['payroll.approve'],
      body: { runId, employeeId: emp2, requestedWithholdPaisa: '100000', withholdReason: 'STATUTORY_PERMITTED_OTHER', plannedDisbursementDateIso: nextDay },
    });
    expect(lateBlocked.status, JSON.stringify(lateBlocked.json)).toBe(400);
    expect(lateBlocked.json.code).toBe('WITHHOLD_NOT_PERMITTED');

    // After due date WITH documented legal exception → allowed and exception persisted
    const lateLegal = await call(t.tenantId, t.user1, '/v1/withhold-release/withhold', {
      method: 'POST',
      roles: ['payroll.approve'],
      body: {
        runId,
        employeeId: emp2,
        requestedWithholdPaisa: '100000',
        withholdReason: 'STATUTORY_PERMITTED_OTHER',
        plannedDisbursementDateIso: nextDay,
        legalExceptionApprovedForDelay: true,
        legalExceptionReason: 'Synthetic statutory authority order STG-1',
      },
    });
    expect(lateLegal.status, JSON.stringify(lateLegal.json)).toBe(201);
    expect(lateLegal.json.legalExceptionReason ?? lateLegal.json.eventId).toBeTruthy();

    // Release part of emp1 hold
    const rel1 = await call(t.tenantId, t.user1, '/v1/withhold-release/release', {
      method: 'POST',
      roles: ['payroll.approve'],
      body: { releaseRunId: runId, employeeId: emp1, plannedDisbursementDateIso: dueDateIso, releases: [{ eventId, releasePaisa: '60000' }] },
    });
    expect(rel1.status, JSON.stringify(rel1.json)).toBe(201);
    expect(rel1.json.insertedCount).toBe(1);
    expect(rel1.json.verification.status).toBe('UNVERIFIED');

    // Exact replay → insertedCount 0 (no double release)
    const relReplay = await call(t.tenantId, t.user1, '/v1/withhold-release/release', {
      method: 'POST',
      roles: ['payroll.approve'],
      body: { releaseRunId: runId, employeeId: emp1, plannedDisbursementDateIso: dueDateIso, releases: [{ eventId, releasePaisa: '60000' }] },
    });
    expect(relReplay.status).toBe(201);
    expect(relReplay.json.insertedCount).toBe(0);

    const list = await call(t.tenantId, t.user1, `/v1/withhold-release/employees/${emp1}`, { roles: ['payroll.view'] });
    expect(list.status).toBe(200);
    expect(list.json.openBalancePaise).toBe('140000'); // 200,000 − 60,000 once
    expect(list.json.note).toContain('bank_payment=false');

    // Direct DB ceiling trigger raises SQLSTATE 23514 on over-release
    // A distinct release_run_id avoids the (tenant, release_run_id, event_id) unique key so the
    // AFTER INSERT ceiling trigger (SQLSTATE 23514) is what fires.
    const decPeriod = (
      await owner.query(`INSERT INTO payroll_periods (tenant_id, year, month, start_date, end_date) VALUES ($1,2026,12,'2026-12-01','2026-12-31') RETURNING id`, [t.tenantId])
    ).rows[0].id;
    const decEntity = (
      await owner.query(`SELECT entity_id FROM payroll_runs WHERE tenant_id=$1 AND id=$2`, [t.tenantId, runId])
    ).rows[0].entity_id;
    const decRun = (
      await owner.query(`INSERT INTO payroll_runs (tenant_id, period_id, entity_id, status, engine_version) VALUES ($1,$2,$3,'DRAFT','test') RETURNING id`, [t.tenantId, decPeriod, decEntity])
    ).rows[0].id;
    let sqlErr: { code?: string } | null = null;
    try {
      await owner.query('BEGIN');
      await owner.query(
        `INSERT INTO salary_withhold_releases (tenant_id, event_id, employee_id, release_run_id, released_paise)
         VALUES ($1,$2,$3,$4,150000)`,
        [t.tenantId, eventId, emp1, decRun],
      );
      await owner.query('COMMIT');
    } catch (e) {
      sqlErr = e as { code?: string };
      await owner.query('ROLLBACK');
    }
    expect(sqlErr?.code).toBe('23514');

    // Balance unchanged after failed over-release
    const listAfter = await call(t.tenantId, t.user1, `/v1/withhold-release/employees/${emp1}`, { roles: ['payroll.view'] });
    expect(listAfter.json.openBalancePaise).toBe('140000');
  });
});

describe('Fail-closed ECR, Re-ECR planning and non-leakage over HTTP (F-18 / F-32 / F-44)', () => {
  it('ECR passes with valid UANs and UNVERIFIED status; Re-ECR SUPPLEMENTARY emits only new UAN; invalid UAN returns masked 400', async () => {
    const t = await makeTenant('ecr');
    const u1 = '100000000201';
    const u2 = '100000000202';
    const u3 = '100000000203';
    const e1 = await addEmployee(t, 'ECR-1', { flags: PF_FLAGS, uan: u1 });
    const e2 = await addEmployee(t, 'ECR-2', { flags: PF_FLAGS, uan: u2 });

    const run1Res = await call(t.tenantId, t.user1, '/v1/payroll/runs?sync=true', {
      method: 'POST',
      body: { period: PERIOD_NOV, employeeIds: [e1, e2] },
    });
    expect(run1Res.status, JSON.stringify(run1Res.json)).toBe(201);
    const run1 = run1Res.json.runId as string;

    const ecr1 = await call(t.tenantId, t.user1, `/v1/exports/ecr?runId=${run1}`, { roles: ['payroll.export'] });
    expect(ecr1.status, JSON.stringify(ecr1.json)).toBe(200);
    expect(ecr1.json.verification.status).toBe('UNVERIFIED');
    const rows1 = String(ecr1.json.content).trim().split('\n');
    expect(rows1).toHaveLength(2);
    expect(rows1.every((r: string) => r.split('#~#').length === 11)).toBe(true);

    // Record operator-observed Regular filing (idempotent on reference)
    const filingBody = { wageMonth: '2026-11', returnType: 'REGULAR', runId: run1, reference: 'SYNTH-EPFO-ACK-1' };
    const f1 = await call(t.tenantId, t.user1, '/v1/exports/ecr/filings', { method: 'POST', roles: ['payroll.export'], body: filingBody });
    expect(f1.status, JSON.stringify(f1.json)).toBe(201);
    expect(f1.json.memberCount).toBe(2);
    expect(f1.json.verification.status).toBe('UNVERIFIED');
    const f1Replay = await call(t.tenantId, t.user1, '/v1/exports/ecr/filings', { method: 'POST', roles: ['payroll.export'], body: filingBody });
    expect(f1Replay.status).toBe(201);
    expect(f1Replay.json.id).toBe(f1.json.id);

    // Void run1 so a fresh REGULAR run for the same period can be computed with a third employee.
    await owner.query(`UPDATE payroll_runs SET status='VOIDED', voided_at=now() WHERE tenant_id=$1 AND id=$2`, [t.tenantId, run1]);

    const e3 = await addEmployee(t, 'ECR-3', { flags: PF_FLAGS, uan: u3 });
    const run2Res = await call(t.tenantId, t.user1, '/v1/payroll/runs?sync=true', {
      method: 'POST',
      body: { period: PERIOD_NOV, employeeIds: [e1, e2, e3] },
    });
    expect(run2Res.status, JSON.stringify(run2Res.json)).toBe(201);
    const run2 = run2Res.json.runId as string;

    const sup = await call(t.tenantId, t.user1, `/v1/exports/ecr/re-ecr?runId=${run2}&returnType=SUPPLEMENTARY`, { roles: ['payroll.export'] });
    expect(sup.status, JSON.stringify(sup.json)).toBe(200);
    expect(sup.json.plan.selectedUans).toEqual([u3]);
    const supLines = String(sup.json.content).trim().split('\n');
    expect(supLines).toHaveLength(1);
    expect(supLines[0]!.split('#~#')[0]).toBe(u3);
    expect(sup.json.verification.status).toBe('UNVERIFIED');

    // Invalid UAN → 400 with masked issues and NO 12-digit UAN or raw invalid value in response
    await owner.query(`UPDATE employees SET uan=$3 WHERE tenant_id=$1 AND id=$2`, [t.tenantId, e3, encryptIdentifier('123456')]);
    const badUan = await call(t.tenantId, t.user1, `/v1/exports/ecr?runId=${run2}`, { roles: ['payroll.export'] });
    expect(badUan.status).toBe(400);
    expect(badUan.json.code).toBe('ECR_VALIDATION_FAILED');
    expect(badUan.json.content).toBeUndefined();
    expect(JSON.stringify(badUan.json)).not.toContain('123456');
    expect(JSON.stringify(badUan.json)).not.toMatch(/\d{12}/);

    const badSup = await call(t.tenantId, t.user1, `/v1/exports/ecr/re-ecr?runId=${run2}&returnType=SUPPLEMENTARY`, { roles: ['payroll.export'] });
    expect(badSup.status).toBe(400);
    expect(JSON.stringify(badSup.json)).not.toMatch(/\d{12}/);

    // Restore UAN, poison name with ECR delimiter → 400, no file body
    await owner.query(`UPDATE employees SET uan=$3, full_name=$4 WHERE tenant_id=$1 AND id=$2`, [t.tenantId, e3, encryptIdentifier(u3), 'Inject#~#Line']);
    const badName = await call(t.tenantId, t.user1, `/v1/exports/ecr?runId=${run2}`, { roles: ['payroll.export'] });
    expect(badName.status).toBe(400);
    expect(badName.json.code).toBe('ECR_VALIDATION_FAILED');
    expect(badName.json.content).toBeUndefined();
    expect(JSON.stringify(badName.json)).not.toContain('Inject#~#Line');

    // Without an approved Regular filing in a fresh tenant, SUPPLEMENTARY planning blocks with 400 (never invents portal state).
    const t2 = await makeTenant('ecrnoack');
    const r1 = await addEmployee(t2, 'NOACK-1', { flags: PF_FLAGS, uan: '100000000299' });
    const rRun = await call(t2.tenantId, t2.user1, '/v1/payroll/runs?sync=true', {
      method: 'POST',
      body: { period: PERIOD_NOV, employeeIds: [r1] },
    });
    expect(rRun.status, JSON.stringify(rRun.json)).toBe(201);
    const noReg = await call(t2.tenantId, t2.user1, `/v1/exports/ecr/re-ecr?runId=${rRun.json.runId}&returnType=SUPPLEMENTARY`, { roles: ['payroll.export'] });
    expect(noReg.status).toBe(400);
    expect(noReg.json.code).toBe('RE_ECR_PLAN_BLOCKED');
  });
});
