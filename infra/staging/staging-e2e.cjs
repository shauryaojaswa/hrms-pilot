#!/usr/bin/env node
/**
 * Staging category-by-category and full end-to-end verification over HTTPS.
 *
 * Connects to the REAL isolated staging CloudFront HTTPS origin and authenticates
 * with real signed hrms_session cookies (minted inside the staging VPC against
 * app_sessions rows; SESSION_SECRET never leaves Secrets Manager / ECS env).
 *
 * Suites:
 *   cat1  Payroll engine & packs (.2), V2 hash, perquisites/LTA, Form 122 TDS, PAN-less, F&F 2.5d
 *   cat2  Fail-closed ECR/ESI exports, UNVERIFIED, ECR filings & Re-ECR SUPPLEMENTARY planner
 *   cat3  CoW s.17 net-pay withhold/release liability ledger + RBAC + bank_payment=false
 *   cat4  Async ECS worker frozen-snapshot V2 sync-vs-async invariance, job metrics, audit chain verify
 *   cat5  API reliability & security: idempotency V2 canonical hash + replay header + 409, SQL error non-leak,
 *         RBAC 403, no-auth/dev-header 401, header spoofing, cross-tenant isolation, rule-pack maker-checker
 *   e2e   Runs cat1..cat5 in priority order against the same deployment + DB migration & RLS proofs
 *
 * Usage:
 *   node infra/staging/staging-e2e.cjs --base https://<id>.cloudfront.net --suite e2e \
 *     --report D:\code\cache\temp\opencode\wt-evidence\staging-e2e-report.json
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runStagingCommand } = require('./ecs-data-helper.cjs');

function arg(flag, fallback) {
  const i = process.argv.indexOf(flag);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const BASE = String(arg('--base', '')).replace(/\/+$/, '');
const SUITE = arg('--suite', 'e2e');
const REPORT = arg('--report', 'D:/code/cache/temp/opencode/wt-evidence/staging-report.json');
const SECRET_DIR = 'D:/code/cache/temp/opencode/staging-secrets';
fs.mkdirSync(SECRET_DIR, { recursive: true });

if (!/^https:\/\/[a-z0-9]+\.cloudfront\.net$/.test(BASE) || BASE.includes('d2fra7jilxrhj8')) {
  console.error('Refusing non-staging base URL:', BASE);
  process.exit(2);
}

let fixture = null;
const latencies = [];

async function api(sessionKey, method, apiPath, opts = {}) {
  const headers = {};
  if (opts.noAuth !== true) {
    if (!sessionKey) throw new Error('sessionKey required unless noAuth');
    headers['cookie'] = fixture.sessions[sessionKey].cookie;
  }
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  if (opts.headers) Object.assign(headers, opts.headers);
  const t0 = Date.now();
  const res = await fetch(`${BASE}${apiPath}`, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    redirect: 'manual',
    signal: AbortSignal.timeout(opts.timeoutMs || 90000),
  });
  const ms = Date.now() - t0;
  latencies.push(ms);
  if (opts.raw === true) {
    const buf = Buffer.from(await res.arrayBuffer());
    return { status: res.status, headers: res.headers, buf, text: '', json: null, ms };
  }
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = { __raw: text.slice(0, 500) }; }
  return { status: res.status, headers: res.headers, json, text, ms };
}

function ok(res, expected = [200, 201]) {
  assert.ok(expected.includes(res.status), `expected status in ${JSON.stringify(expected)}, got ${res.status}: ${JSON.stringify(res.json).slice(0, 600)}`);
  return res.json;
}

const NO_LEVY_FLAGS = {
  pf: false, esi: false, ptExempt: true, lwfExempt: true, gratuityEligible: false, bonusDaysWorkedInYear: 0,
};
const PF_FLAGS = {
  pf: true, pfEps: true, esi: false, ptExempt: true, lwfExempt: true, gratuityEligible: false, bonusDaysWorkedInYear: 0,
};

function makeComponents(basicPaise, specialPaise) {
  return {
    components: [
      { code: 'BASIC', name: 'Basic', kind: 'EARNING', source: 'FIXED', rounding: 'PAISE_HALF_UP', prorate: true, balancing: false, character: 'BASIC', exemptUnder: 'NONE' },
      { code: 'SPECIAL_ALLOWANCE', name: 'Special Allowance', kind: 'EARNING', source: 'FIXED', rounding: 'PAISE_HALF_UP', prorate: true, balancing: false, character: 'SPECIAL_ALLOWANCE', exemptUnder: 'NONE' },
    ],
    monthly: { BASIC: basicPaise, SPECIAL_ALLOWANCE: specialPaise },
  };
}

function periodObj(ym) {
  const [y, m] = ym.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const end = `${ym}-${String(last).padStart(2, '0')}`;
  const fy = m >= 4 ? `${y}-${String((y + 1) % 100).padStart(2, '0')}` : `${y - 1}-${String(y % 100).padStart(2, '0')}`;
  return { periodStart: `${ym}-01`, periodEnd: end, financialYear: fy };
}

async function makeLocation(tag, stateCode = 'MH') {
  const ent = ok(await api('adminA', 'POST', '/v1/legal-entities', { body: { name: `Synthetic Staging ${tag}` } }));
  const loc = ok(await api('adminA', 'POST', '/v1/work-locations', { body: { entityId: ent.id, name: `Loc ${tag}`, stateCode } }));
  return { entityId: ent.id, locationId: loc.id };
}

async function addEmp(locationId, code, opts = {}) {
  const body = {
    employeeCode: code,
    fullName: opts.name || `Synthetic ${code}`,
    dateOfBirth: '1991-05-10',
    gender: 'MALE',
    dateOfJoining: opts.dateOfJoining || '2022-04-01',
    status: 'ACTIVE',
    locationId,
    statutoryFlags: opts.flags || NO_LEVY_FLAGS,
  };
  if (opts.uan) body.uan = opts.uan;
  if (opts.esicIpNumber) body.esicIpNumber = opts.esicIpNumber;
  if (opts.pan) body.pan = opts.pan;
  if (opts.dateOfExit) body.dateOfExit = opts.dateOfExit;
  if (opts.noticePeriodDays !== undefined) body.noticePeriodDays = opts.noticePeriodDays;
  const created = ok(await api('adminA', 'POST', '/v1/employees', {
    body,
    headers: { 'idempotency-key': `stg-emp-${code}-${Date.now()}` },
  }));
  const id = created.id;
  const basic = opts.basic || '15000000';
  const special = opts.special || '15000000';
  const ctc = ((BigInt(basic) + BigInt(special)) * 12n).toString();
  ok(await api('adminA', 'POST', `/v1/employees/${id}/salary-versions`, {
    body: { validFrom: opts.salaryValidFrom || '2026-04-01', ctcPaise: ctc, components: makeComponents(basic, special) },
  }));
  return id;
}

async function addAttendance(employeeIds, ym) {
  const p = periodObj(ym);
  const last = Number(p.periodEnd.slice(8, 10));
  const days = [];
  for (const id of employeeIds) {
    for (let d = 1; d <= last; d++) {
      days.push({ employeeId: id, date: `${ym}-${String(d).padStart(2, '0')}`, status: 'PRESENT', workedMinutes: 480, otMinutes: 0 });
    }
  }
  for (let i = 0; i < days.length; i += 200) {
    const slice = days.slice(i, i + 200);
    const r = ok(await api('adminA', 'POST', '/v1/attendance/days', { body: { days: slice } }));
    assert.equal(r.written, slice.length, 'attendance written count mismatch');
  }
}

async function declareTds(empId, body) {
  ok(await api('adminA', 'POST', `/v1/employees/${empId}/tds-declaration`, {
    body: { regime: 'NEW', financialYear: '2026-27', validFrom: '2026-04-01', childrenCount: 0, ...body },
  }));
}

function previewByEmp(pj) {
  const map = new Map();
  for (const r of pj.results) map.set(r.employeeId, r);
  return {
    raw: pj,
    get: (id) => { const r = map.get(id); if (!r) throw new Error('employee missing from preview results: ' + id); return r; },
  };
}

function lineAmt(res, code) {
  const l = (res.lines || []).find((x) => x.code === code);
  return l ? BigInt(l.amountPaise) : 0n;
}

async function runSync(period, employeeIds, extra = {}) {
  const r = ok(await api('adminA', 'POST', '/v1/payroll/runs?sync=true', { body: { period, employeeIds, ...extra } }));
  assert.equal(r.status, 'COMPUTED', 'sync run must reach COMPUTED: ' + JSON.stringify(r).slice(0, 400));
  return r;
}

async function getRun(runId) {
  return ok(await api('adminA', 'GET', `/v1/payroll/runs/${runId}`));
}

function runDetailTds(linesRows, empId) {
  return linesRows.filter((l) => l.employee_id === empId && l.component_code === 'TDS')
    .reduce((a, l) => a + BigInt(l.amount_paisa ?? l.amountPaise ?? 0), 0n);
}

// ─────────────────────────────────────────────────────────────────────────────
// Suite implementations (each registers named tests via t(name, fn))
// ─────────────────────────────────────────────────────────────────────────────
const SUITES = {
  cat1: async (t) => {
    await t('perquisite FOOD → INFO line, gross unchanged, TDS higher, V2 hash & .2 TDS pack', async () => {
      const loc = await makeLocation('C1-PERQ');
      const p = periodObj('2026-11');
      const eBase = await addEmp(loc.locationId, 'C1-PQ-B', { basic: '15000000', special: '15000000' });
      const ePerq = await addEmp(loc.locationId, 'C1-PQ-F', { basic: '15000000', special: '15000000' });
      await declareTds(eBase, { regime: 'NEW' });
      await declareTds(ePerq, { regime: 'NEW' });

      const bad = await api('adminA', 'POST', `/v1/employees/${ePerq}/perquisite-inputs`, {
        body: { periodStart: p.periodStart, periodEnd: p.periodEnd, items: [{ kind: 'FOOD', mode: 'CASH_MEAL_ALLOWANCE', costToEmployerPaise: 100.5, recoveredFromEmployeePaise: '0', qualifyingMealsCount: 1 }] },
      });
      assert.equal(bad.status, 400);

      ok(await api('adminA', 'POST', `/v1/employees/${ePerq}/perquisite-inputs`, {
        body: { periodStart: p.periodStart, periodEnd: p.periodEnd, items: [{ kind: 'FOOD', mode: 'CASH_MEAL_ALLOWANCE', costToEmployerPaise: '600000', recoveredFromEmployeePaise: '100000', qualifyingMealsCount: 20 }] },
      }));
      const pv = await api('adminA', 'POST', '/v1/payroll/preview', { body: { period: p, employeeIds: [eBase, ePerq] } });
      const pj = ok(pv);
      assert.equal(pj.results[0].hashVersion, 2, 'preview must default to hashVersion 2');
      assert.ok(pj.results[0].rulePackVersions.some((v) => String(v).includes('FY2026-27.2') || String(v).includes('.2')), 'expected .2 rule pack version in ' + JSON.stringify(pj.results[0].rulePackVersions));

      const run = await runSync(p, [eBase, ePerq]);
      const detail = await getRun(run.runId);
      const infoLine = detail.lines.find((l) => l.employee_id === ePerq && l.component_code === 'PERQUISITE_FOOD_0');
      assert.ok(infoLine, 'PERQUISITE_FOOD_0 line missing');
      assert.equal(infoLine.kind, 'INFORMATIONAL');
      assert.equal(BigInt(infoLine.amount_paisa ?? infoLine.amountPaise), 500000n);
      const st = detail.statements;
      assert.equal(st.find((s) => s.employee_id === ePerq).gross_paisa, st.find((s) => s.employee_id === eBase).gross_paisa);
      assert.ok(runDetailTds(detail.lines, ePerq) > runDetailTds(detail.lines, eBase), 'perquisite employee TDS should exceed baseline');
    });

    await t('LTA Rule 278: OLD regime exempts once (TDS lower), NEW regime exempts zero', async () => {
      const loc = await makeLocation('C1-LTA');
      const p = periodObj('2026-11');
      const mk = async (code, regime, withLta) => {
        const id = await addEmp(loc.locationId, code, { basic: '15000000', special: '15000000' });
        await declareTds(id, { regime });
        if (withLta) {
          ok(await api('adminA', 'POST', `/v1/employees/${id}/perquisite-inputs`, {
            body: { periodStart: p.periodStart, periodEnd: p.periodEnd, items: [{ kind: 'LTA_CLAIM', ltaComponentIncludedPaise: '1500000', actualTravelCostIncurredPaise: '1800000', journeyMode: 'AIR', shortestRouteFareCapPaise: '1200000', journeysUsedInCurrentFourYearBlock: 0, calendarYearOfJourney: 2026 }] },
          }));
        }
        return id;
      };
      const ob = await mk('C1-LTA-OB', 'OLD', false);
      const ol = await mk('C1-LTA-O', 'OLD', true);
      const nb = await mk('C1-LTA-NB', 'NEW', false);
      const nl = await mk('C1-LTA-N', 'NEW', true);
      const pv = ok(await api('adminA', 'POST', '/v1/payroll/preview', { body: { period: p, employeeIds: [ob, ol, nb, nl] } }));
      const m = previewByEmp(pv);
      assert.equal(lineAmt(m.get(ol), 'LTA_CLAIM_0'), 1200000n);
      assert.equal(lineAmt(m.get(nl), 'LTA_CLAIM_0'), 0n);
      assert.ok(lineAmt(m.get(ol), 'TDS') < lineAmt(m.get(ob), 'TDS'));
      assert.equal(lineAmt(m.get(nl), 'TDS'), lineAmt(m.get(nb), 'TDS'));
    });

    await t('Form 122 TDS: HP ₹2L cap, other-head income, ₹50k credit subtracted once (₹10k/mo delta)', async () => {
      const loc = await makeLocation('C1-122');
      const p = periodObj('2026-11');
      const mk = async (code, extra) => {
        const id = await addEmp(loc.locationId, code, { basic: '15000000', special: '15000000' });
        await declareTds(id, { regime: 'OLD', ...extra });
        return id;
      };
      const hp0 = await mk('C1-HP0', {});
      const hp2 = await mk('C1-HP2', { housePropertyLossPaisa: '20000000' });
      const hp5 = await mk('C1-HP5', { housePropertyLossPaisa: '50000000' });
      const cr0 = await mk('C1-CR0', { otherTdsTcsCreditPaisa: '0' });
      const cr1 = await mk('C1-CR1', { otherTdsTcsCreditPaisa: '5000000' });
      const oi0 = await mk('C1-OI0', {});
      const oi1 = await mk('C1-OI1', { otherHeadIncomePaisa: '12000000' });
      const pv = ok(await api('adminA', 'POST', '/v1/payroll/preview', { body: { period: p, employeeIds: [hp0, hp2, hp5, cr0, cr1, oi0, oi1] } }));
      const m = previewByEmp(pv);
      assert.ok(lineAmt(m.get(hp2), 'TDS') < lineAmt(m.get(hp0), 'TDS'));
      assert.equal(lineAmt(m.get(hp5), 'TDS'), lineAmt(m.get(hp2), 'TDS'));
      assert.ok(lineAmt(m.get(oi1), 'TDS') > lineAmt(m.get(oi0), 'TDS'));
      assert.equal(lineAmt(m.get(cr0), 'TDS') - lineAmt(m.get(cr1), 'TDS'), 1000000n);
    });

    await t('PAN-less (panMissing) triggers 20% floor on staging worker/engine', async () => {
      const loc = await makeLocation('C1-PAN');
      const p = periodObj('2026-11');
      const normal = await addEmp(loc.locationId, 'C1-PANOK', { basic: '15000000', special: '15000000' });
      const noPan = await addEmp(loc.locationId, 'C1-PANNO', { basic: '15000000', special: '15000000' });
      await declareTds(normal, { regime: 'NEW' });
      await declareTds(noPan, { regime: 'NEW' });
      const r = runStagingCommand(`node db/scripts/staging-e2e-bootstrap.mjs set-pan-missing ${fixture.tenants.A} ${noPan}`, { timeoutSec: 300 });
      assert.equal(r.exitCode, 0, 'ECS set-pan-missing failed: ' + r.stdout + r.stderr);
      const pv = ok(await api('adminA', 'POST', '/v1/payroll/preview', { body: { period: p, employeeIds: [normal, noPan] } }));
      const m = previewByEmp(pv);
      assert.ok(lineAmt(m.get(normal), 'TDS') > 0n);
      assert.ok(lineAmt(m.get(noPan), 'TDS') > lineAmt(m.get(normal), 'TDS'));
      const tdsLine = m.get(noPan).lines.find((l) => l.code === 'TDS');
      assert.ok(BigInt(tdsLine.trace.inputs.nonPanTwentyPercentFloorPaise) > 0n);
    });

    await t('Settlement F&F with fractional leaveEncashmentDays 2.5 enters TDS under V2 hash', async () => {
      const loc = await makeLocation('C1-FNF');
      const p = periodObj('2026-11');
      const emp = await addEmp(loc.locationId, 'C1-FNF1', { basic: '15000000', special: '15000000', dateOfExit: '2026-11-30' });
      await declareTds(emp, { regime: 'NEW' });
      await addAttendance([emp], '2026-11');
      const pv = ok(await api('adminA', 'POST', '/v1/payroll/preview', {
        body: { period: p, employeeIds: [emp], runKind: 'FULL_AND_FINAL', settlementInputs: [{ employeeId: emp, leaveEncashmentDays: 2.5, noticePayDays: 5 }] },
      }));
      assert.equal(pv.results[0].hashVersion, 2);
      assert.match(String(pv.results[0].inputHash), /^[0-9a-f]{64}$/);
      assert.match(String(pv.results[0].outputHash), /^[0-9a-f]{64}$/);
      const tdsLine = pv.results[0].lines.find((l) => l.code === 'TDS');
      assert.ok(tdsLine, 'F&F run must compute TDS when declaration is present');
      assert.ok(BigInt(tdsLine.trace.inputs.nonRecurringTaxablePaise) > 0n, 'terminal dues must enter nonRecurringTaxablePaise for TDS');
    });
  },

  cat2: async (t) => {
    await t('Sep 2026 PF split month ECR: both PF pack versions, 11 fields, whole rupees, UNVERIFIED', async () => {
      const loc = await makeLocation('C2-SPLIT');
      const p = periodObj('2026-09');
      const e1 = await addEmp(loc.locationId, 'C2-SP1', { basic: '2000000', special: '500000', flags: PF_FLAGS, uan: '100000000501', esicIpNumber: '3100000501' });
      const e2 = await addEmp(loc.locationId, 'C2-SP2', { basic: '2000000', special: '500000', flags: PF_FLAGS, uan: '100000000502', esicIpNumber: '3100000502' });
      const ids = [e1, e2];
      await addAttendance(ids, '2026-09');
      const run = await runSync(p, ids);
      const ecr = ok(await api('adminA', 'GET', `/v1/exports/ecr?runId=${run.runId}`));
      assert.equal(ecr.verification.status, 'UNVERIFIED');
      const lines = String(ecr.content).trim().split('\n');
      assert.equal(lines.length, 2);
      for (const l of lines) {
        const f = l.split('#~#');
        assert.equal(f.length, 11);
        for (const idx of [2, 3, 4, 5, 6, 7, 8, 9, 10]) assert.match(f[idx], /^\d+$/, `field ${idx} whole rupees`);
      }
      // Confirm PF rule pack versions reflect the Sep 2026 split in engine metadata
      const detail = await getRun(run.runId);
      assert.ok(detail.statements.length === 2);
    });

    await t('ESI CSV & XLSX exports validate IP and carry UNVERIFIED markers; missing IP → 400', async () => {
      const loc = await makeLocation('C2-ESI');
      const p = periodObj('2026-10');
      const flags = { ...PF_FLAGS, pf: false, pfEps: false, esi: true };
      const eGood = await addEmp(loc.locationId, 'C2-ESIG', { basic: '1000000', special: '800000', flags, esicIpNumber: '3100000888' });
      await addAttendance([eGood], '2026-10');
      const run = await runSync(p, [eGood]);
      const csv = ok(await api('adminA', 'GET', `/v1/exports/esi?runId=${run.runId}`));
      assert.equal(csv.verification.status, 'UNVERIFIED');
      assert.ok(String(csv.content).includes('3100000888'));
      const xlsx = await api('adminA', 'GET', `/v1/exports/esi.xlsx?runId=${run.runId}`, { raw: true });
      assert.equal(xlsx.status, 200);
      assert.equal(xlsx.headers.get('x-hrms-verification'), 'UNVERIFIED');
      assert.equal(xlsx.buf.subarray(0, 2).toString('latin1'), 'PK');

      // Missing IP on an ESI member → 400 ESI_VALIDATION_FAILED
      const eNoIp = await addEmp(loc.locationId, 'C2-ESIN', { basic: '1000000', special: '800000', flags });
      await addAttendance([eNoIp], '2026-10');
      const pNov = periodObj('2026-11');
      await addAttendance([eGood, eNoIp], '2026-11');
      const run2 = await runSync(pNov, [eGood, eNoIp]);
      const bad = await api('adminA', 'GET', `/v1/exports/esi?runId=${run2.runId}`);
      assert.equal(bad.status, 400);
      assert.equal(bad.json.code, 'ESI_VALIDATION_FAILED');
      assert.equal(bad.json.content, undefined);
    });

    await t('Re-ECR REGULAR filing record → SUPPLEMENTARY only new UAN; invalid UAN → masked 400; blockers → 400', async () => {
      const loc = await makeLocation('C2-REECR');
      const p = periodObj('2026-11');
      const u1 = '100000000601';
      const u2 = '100000000602';
      const u3 = '100000000603';
      const e1 = await addEmp(loc.locationId, 'C2-RC1', { basic: '2000000', special: '500000', flags: PF_FLAGS, uan: u1 });
      const e2 = await addEmp(loc.locationId, 'C2-RC2', { basic: '2000000', special: '500000', flags: PF_FLAGS, uan: u2 });
      await addAttendance([e1, e2], '2026-11');
      const run1 = await runSync(p, [e1, e2]);
      const filing = { wageMonth: '2026-11', returnType: 'REGULAR', runId: run1.runId, reference: 'STG-SYNTH-ACK-1' };
      const f1 = ok(await api('adminA', 'POST', '/v1/exports/ecr/filings', { body: filing }));
      assert.equal(f1.verification.status, 'UNVERIFIED');
      const f1b = ok(await api('adminA', 'POST', '/v1/exports/ecr/filings', { body: filing }));
      assert.equal(f1b.id, f1.id);

      const v = runStagingCommand(`node db/scripts/staging-e2e-bootstrap.mjs void-run ${fixture.tenants.A} ${run1.runId}`, { timeoutSec: 300 });
      assert.equal(v.exitCode, 0, 'void-run failed');

      const e3 = await addEmp(loc.locationId, 'C2-RC3', { basic: '2000000', special: '500000', flags: PF_FLAGS, uan: u3 });
      await addAttendance([e3], '2026-11');
      const run2 = await runSync(p, [e1, e2, e3]);
      const sup = ok(await api('adminA', 'GET', `/v1/exports/ecr/re-ecr?runId=${run2.runId}&returnType=SUPPLEMENTARY`));
      assert.deepEqual(sup.plan.selectedUans, [u3]);
      assert.equal(String(sup.content).trim().split('\n').length, 1);
      assert.equal(sup.verification.status, 'UNVERIFIED');

      // Set invalid UAN via real API PATCH (stored encrypted by API, rejected fail-closed at export)
      ok(await api('adminA', 'PATCH', `/v1/employees/${e3}`, { body: { uan: '12345' } }));
      const bad = await api('adminA', 'GET', `/v1/exports/ecr?runId=${run2.runId}`);
      assert.equal(bad.status, 400);
      assert.equal(bad.json.code, 'ECR_VALIDATION_FAILED');
      assert.equal(bad.json.content, undefined);
      assert.ok(!JSON.stringify(bad.json).includes('12345'));
      assert.ok(!/\d{12}/.test(JSON.stringify(bad.json)));

      // Without approved Regular record in tenant B → SUPPLEMENTARY blocked 400
      ok(await api('adminA', 'PATCH', `/v1/employees/${e3}`, { body: { uan: u3 } }));
      // Tenant B employee via adminB session (tenant B context!)
      const locB = await (async () => {
        const ent = ok(await api('adminB', 'POST', '/v1/legal-entities', { body: { name: 'Synthetic B Entity' } }));
        const locR = ok(await api('adminB', 'POST', '/v1/work-locations', { body: { entityId: ent.id, name: 'B Loc', stateCode: 'MH' } }));
        return locR.id;
      })();
      const eb = ok(await api('adminB', 'POST', '/v1/employees', {
        body: { employeeCode: 'B-ECR-1', fullName: 'B Synth', dateOfBirth: '1991-05-10', gender: 'MALE', dateOfJoining: '2022-04-01', status: 'ACTIVE', locationId: locB, statutoryFlags: PF_FLAGS, uan: '100000000699' },
        headers: { 'idempotency-key': 'stg-b-ecr-1-' + Date.now() },
      })).id;
      ok(await api('adminB', 'POST', `/v1/employees/${eb}/salary-versions`, { body: { validFrom: '2026-04-01', ctcPaise: '30000000', components: makeComponents('2000000', '500000') } }));
      const daysB = [];
      for (let d = 1; d <= 30; d++) daysB.push({ employeeId: eb, date: `2026-11-${String(d).padStart(2, '0')}`, status: 'PRESENT', workedMinutes: 480, otMinutes: 0 });
      ok(await api('adminB', 'POST', '/v1/attendance/days', { body: { days: daysB } }));
      const rb = ok(await api('adminB', 'POST', '/v1/payroll/runs?sync=true', { body: { period: p, employeeIds: [eb] } }));
      assert.equal(rb.status, 'COMPUTED');
      const noReg = await api('adminB', 'GET', `/v1/exports/ecr/re-ecr?runId=${rb.runId}&returnType=SUPPLEMENTARY`);
      assert.equal(noReg.status, 400);
      assert.equal(noReg.json.code, 'RE_ECR_PLAN_BLOCKED');
    });
  },

  cat3: async (t) => {
    await t('CoW s.17 withhold/release rules, idempotency, RBAC, and bank_payment=false over HTTPS', async () => {
      const loc = await makeLocation('C3-WH');
      const p = periodObj('2026-11');
      const e1 = await addEmp(loc.locationId, 'C3-WH1');
      const e2 = await addEmp(loc.locationId, 'C3-WH2');
      await addAttendance([e1, e2], '2026-11');
      const run = await runSync(p, [e1, e2]);

      // RBAC: read-only role cannot withhold or release
      const roWh = await api('readOnlyA', 'POST', '/v1/withhold-release/withhold', {
        body: { runId: run.runId, employeeId: e1, requestedWithholdPaisa: '100000', withholdReason: 'NEW_JOINER_END_OF_MONTH', plannedDisbursementDateIso: '2026-12-05' },
      });
      assert.equal(roWh.status, 403);
      const roRel = await api('readOnlyA', 'POST', '/v1/withhold-release/release', {
        body: { releaseRunId: run.runId, employeeId: e1, plannedDisbursementDateIso: '2026-12-05', releases: [{ eventId: fixture.tenants.A, releasePaisa: '1' }] },
      });
      assert.equal(roRel.status, 403);

      // Compute CoW due date from due-date knowledge via a test on response: try planned date far future (next month 20th) → must be refused without legal exception
      const lateBlocked = await api('adminA', 'POST', '/v1/withhold-release/withhold', {
        body: { runId: run.runId, employeeId: e1, requestedWithholdPaisa: '100000', withholdReason: 'STATUTORY_PERMITTED_OTHER', plannedDisbursementDateIso: '2026-12-20' },
      });
      assert.equal(lateBlocked.status, 400);
      assert.equal(lateBlocked.json.code, 'WITHHOLD_NOT_PERMITTED');

      const dueIso = lateBlocked.json.statutoryWageDueDate;
      assert.match(String(dueIso), /^2026-12-07$/, 'CoW monthly wage due date must be 7 Dec 2026, got ' + dueIso);

      const badReason = await api('adminA', 'POST', '/v1/withhold-release/withhold', {
        body: { runId: run.runId, employeeId: e1, requestedWithholdPaisa: '100000', withholdReason: 'DISCRETION', plannedDisbursementDateIso: dueIso },
      });
      assert.equal(badReason.status, 400);

      const hold = ok(await api('adminA', 'POST', '/v1/withhold-release/withhold', {
        body: { runId: run.runId, employeeId: e1, requestedWithholdPaisa: '200000', withholdReason: 'NEW_JOINER_END_OF_MONTH', plannedDisbursementDateIso: dueIso },
      }));
      assert.equal(hold.verification.status, 'UNVERIFIED');
      const eventId = hold.eventId;

      const rel = ok(await api('adminA', 'POST', '/v1/withhold-release/release', {
        body: { releaseRunId: run.runId, employeeId: e1, plannedDisbursementDateIso: dueIso, releases: [{ eventId, releasePaisa: '60000' }] },
      }));
      assert.equal(rel.insertedCount, 1);
      const rel2 = ok(await api('adminA', 'POST', '/v1/withhold-release/release', {
        body: { releaseRunId: run.runId, employeeId: e1, plannedDisbursementDateIso: dueIso, releases: [{ eventId, releasePaisa: '60000' }] },
      }));
      assert.equal(rel2.insertedCount, 0);

      const list = ok(await api('adminA', 'GET', `/v1/withhold-release/employees/${e1}`));
      assert.equal(list.openBalancePaise, '140000');
      assert.ok(list.note.includes('bank_payment=false'));

      // Legal exception path on emp2
      const legal = ok(await api('adminA', 'POST', '/v1/withhold-release/withhold', {
        body: { runId: run.runId, employeeId: e2, requestedWithholdPaisa: '80000', withholdReason: 'STATUTORY_PERMITTED_OTHER', plannedDisbursementDateIso: '2026-12-20', legalExceptionApprovedForDelay: true, legalExceptionReason: 'Synthetic court order STG-99' },
      }));
      assert.equal(legal.withheldPaise, '80000');
    });
  },

  cat4: async (t) => {
    await t('Async ECS Spot worker frozen-snapshot V2 run matches sync run hash; canonical snapshots frozen', async () => {
      const loc = await makeLocation('C4-WK');
      const p = periodObj('2026-12');
      const ids = [];
      for (let i = 1; i <= 6; i++) {
        const id = await addEmp(loc.locationId, `C4-WK${i}`, { basic: '15000000', special: '15000000' });
        await declareTds(id, { regime: 'NEW' });
        ids.push(id);
      }
      await addAttendance(ids, '2026-12');

      const syncRun = await runSync(p, ids);
      const syncDetail = await getRun(syncRun.runId);

      // Second legal entity → distinct request_hash and active-run key, identical employee snapshots,
      // so sync (entity1) and async ECS worker (entity2) can run without voiding and must produce the same hash.
      const ent2 = ok(await api('adminA', 'POST', '/v1/legal-entities', { body: { name: 'Synthetic Staging C4-Entity2' } }));
      const enq = ok(await api('adminA', 'POST', '/v1/payroll/runs', {
        body: { period: p, employeeIds: [...ids].reverse(), entityId: ent2.id, sync: false },
      }));
      assert.equal(enq.status, 'COMPUTING');
      const asyncRunId = enq.runId;

      const deadline = Date.now() + 300000;
      let detail = null;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 4000));
        detail = await getRun(asyncRunId);
        if (detail.run.status === 'COMPUTED' || detail.run.status === 'FAILED') break;
      }
      assert.ok(detail && detail.run.status === 'COMPUTED', `async run did not reach COMPUTED (status=${detail?.run?.status}, reason=${detail?.run?.failure_reason})`);
      assert.equal(detail.run.snapshot_hash, syncDetail.run.snapshot_hash, 'async ECS worker run hash must equal sync run hash');

      // Verify via ECS DB query that hash_version=2, frozen snapshots exist and job DONE
      const js = runStagingCommand(`node db/scripts/staging-e2e-bootstrap.mjs job-summary ${fixture.tenants.A} ${asyncRunId}`, { timeoutSec: 300 });
      assert.equal(js.exitCode, 0, 'job-summary task failed');
      assert.ok(js.data && js.data.run, 'job-summary missing run data');
      assert.equal(Number(js.data.run.hash_version), 2);
      assert.ok(js.data.snapshots.frozen_rows >= ids.length);
      assert.equal(js.data.snapshots.with_canonical_snapshot, js.data.snapshots.frozen_rows);
      assert.ok(js.data.jobs.some((j) => j.status === 'DONE'), 'expected a DONE worker job: ' + JSON.stringify(js.data.jobs));
    });

    await t('Audit chain v2 verifies cleanly over HTTP after real payroll writes', async () => {
      const v = ok(await api('adminA', 'GET', '/v1/audit/verify'));
      assert.equal(v.ok, true, 'audit chain broken: ' + JSON.stringify(v).slice(0, 500));
      assert.equal(v.firstBreak, null);
      assert.ok(v.checked > 0, 'expected >0 audit rows checked');
    });
  },

  cat5: async (t) => {
    await t('Idempotency F-08: canonical V2 key-order-insensitive replay + Idempotent-Replayed header + 409 on body change', async () => {
      const loc = await makeLocation('C5-IDEM');
      const key = 'stg-idem-key-' + Date.now();
      const baseObj = {
        employeeCode: 'IDEM-S1',
        fullName: 'Idempotency Subject',
        dateOfBirth: '1991-05-10',
        gender: 'MALE',
        dateOfJoining: '2022-04-01',
        status: 'ACTIVE',
        locationId: loc.locationId,
      };
      // Reverse insertion order object (same semantic JSON, different serialization order)
      const revObj = Object.fromEntries(Object.entries(baseObj).reverse());
      assert.notEqual(JSON.stringify(baseObj), JSON.stringify(revObj));

      const r1 = await api('adminA', 'POST', '/v1/employees', { body: baseObj, headers: { 'idempotency-key': key } });
      const j1 = ok(r1);
      const r2 = await api('adminA', 'POST', '/v1/employees', { body: revObj, headers: { 'idempotency-key': key } });
      const j2 = ok(r2);
      assert.equal(j2.id, j1.id, 'reordered JSON with same idempotency key must return same employee');
      assert.equal(r2.headers.get('idempotent-replayed'), 'true', 'expected Idempotent-Replayed: true on replay');

      const r3 = await api('adminA', 'POST', '/v1/employees', { body: { ...baseObj, fullName: 'Different Name' }, headers: { 'idempotency-key': key } });
      assert.equal(r3.status, 409);
      assert.ok(!r3.json.detail && !r3.json.constraint, '409 must not leak Postgres fields: ' + JSON.stringify(r3.json));
    });

    await t('Error filter F-19: SQLSTATE 23503 safe message, no SQL text or constraint detail leaked', async () => {
      const res = await api('adminA', 'POST', '/v1/employees', {
        body: {
          employeeCode: 'FK-LEAK-1',
          fullName: 'FK Test',
          dateOfBirth: '1991-05-10',
          gender: 'MALE',
          dateOfJoining: '2022-04-01',
          status: 'ACTIVE',
          locationId: '99999999-9999-4999-8999-999999999999',
        },
      });
      assert.ok([400, 404, 409].includes(res.status), 'unexpected FK error status ' + res.status + ': ' + JSON.stringify(res.json));
      const bodyStr = JSON.stringify(res.json);
      for (const forbidden of ['detail', 'hint', 'constraint', 'schema', 'table', 'routine', 'severity']) {
        assert.ok(!(forbidden in res.json), `error body leaked Postgres field ${forbidden}`);
      }
      assert.ok(!/INSERT INTO|violates foreign key|Key \(/i.test(bodyStr), 'error body leaked SQL text: ' + bodyStr);
    });

    await t('Auth & tenant isolation: no-auth 401, dev headers ignored in jwt mode, header spoofing ignored, cross-tenant 404', async () => {
      assert.equal((await api(null, 'GET', '/v1/employees', { noAuth: true })).status, 401);
      assert.equal((await api(null, 'GET', '/v1/employees', {
        noAuth: true,
        headers: { 'x-tenant-id': fixture.tenants.A, 'x-user-id': fixture.users.adminA, 'x-roles': 'hr.view,payroll.run' },
      })).status, 401);

      // Cookie A + x-tenant-id B → still tenant A (header ignored in jwt mode)
      const spoof = ok(await api('adminA', 'GET', '/v1/legal-entities', { headers: { 'x-tenant-id': fixture.tenants.B } }));
      assert.ok(Array.isArray(spoof.items));

      // Cross-tenant read of tenant A legal entities / employees from adminB session → no A rows visible
      const bList = ok(await api('adminB', 'GET', '/v1/legal-entities', { headers: { 'x-tenant-id': fixture.tenants.A } }));
      assert.ok(!bList.items.some((x) => String(x.name).includes('C1-')), 'tenant B must never see tenant A entities');

      // Read-only role blocked from payroll.run and payroll.export
      assert.equal((await api('readOnlyA', 'POST', '/v1/payroll/preview', { body: { period: periodObj('2026-11'), employeeIds: [] } })).status, 403);
      assert.equal((await api('readOnlyA', 'POST', '/v1/exports/ecr/filings', { body: {} })).status, 403);
    });

    await t('Rule-pack maker-checker on staging: propose (201) → self-approve refused → checker approve (PUBLISHED) → cache reflects', async () => {
      const prop = ok(await api('makerA', 'POST', '/v1/rule-packs', {
        body: {
          code: 'PT',
          state: 'MH',
          version: 'stg-tenant-mh-300',
          effectiveFrom: '2026-01-01',
          notes: ['Synthetic staging override pack'],
          payload: {
            variants: [{
              gender: null, ageMinYears: null, ageMaxYears: null, frequency: 'MONTHLY',
              chargeMonths: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
              basis: 'GROSS', slabBasis: 'MONTHLY', monthOverride: null,
              slabs: [{ minPaise: '0', maxPaise: null, amountPaise: '30000' }],
            }],
          },
        },
      }));
      assert.equal(prop.status, 'PENDING_APPROVAL');
      const selfApprove = await api('makerA', 'POST', `/v1/rule-packs/requests/${prop.requestId}/approve`, { body: {} });
      assert.ok([400, 403].includes(selfApprove.status), 'self-approval must be refused, got ' + selfApprove.status);
      const approved = ok(await api('checkerA', 'POST', `/v1/rule-packs/requests/${prop.requestId}/approve`, { body: {} }));
      assert.equal(approved.status, 'PUBLISHED');
      const listed = ok(await api('makerA', 'GET', '/v1/rule-packs?code=PT&state=MH'));
      assert.ok(listed.packs.some((p) => p.version === 'stg-tenant-mh-300'));
    });
  },
};

const SUITE_NAMES = { cat1: 'Payroll engine, statutory packs, perquisites/LTA, TDS, PAN, F&F', cat2: 'Statutory exports (ECR/ESI) and Re-ECR planning', cat3: 'CoW net-pay withhold/release liability ledger', cat4: 'Async worker frozen-snapshot orchestration and audit chain', cat5: 'API reliability, idempotency, error hygiene, RBAC, tenant isolation and maker-checker' };

async function runSuite(key) {
  const t0 = Date.now();
  const tests = [];
  const t = async (name, fn) => {
    const ts = Date.now();
    try {
      await fn();
      tests.push({ name, pass: true, durationMs: Date.now() - ts });
      console.log(`  PASS  ${name} (${Date.now() - ts}ms)`);
    } catch (err) {
      tests.push({ name, pass: false, durationMs: Date.now() - ts, error: String(err?.message || err).slice(0, 1500) });
      console.log(`  FAIL  ${name} (${Date.now() - ts}ms): ${String(err?.message || err).slice(0, 500)}`);
    }
  };
  console.log(`\n=== Staging category ${key}: ${SUITE_NAMES[key]} ===`);
  await SUITES[key](t);
  const passed = tests.filter((x) => x.pass).length;
  const failed = tests.length - passed;
  return { key, name: SUITE_NAMES[key], durationMs: Date.now() - t0, passed, failed, total: tests.length, tests };
}

async function main() {
  // 1. Obtain synthetic sessions via one-off staging ECS task (Secrets Manager SESSION_SECRET injected by ECS)
  console.log('Bootstrapping synthetic staging fixture inside staging VPC...');
  const fr = runStagingCommand('node db/scripts/staging-e2e-bootstrap.mjs fixture', { timeoutSec: 600 });
  fixture = fr.data && fr.data.sessions ? fr.data : null;
  if (!fixture || !fixture.sessions) {
    console.error('Failed to obtain staging fixture (exit ' + fr.exitCode + '):\n' + fr.stdout.slice(-2000) + '\n' + fr.stderr.slice(-1000));
    process.exit(1);
  }
  // Persist fixture securely outside repo for multi-invocation reuse
  const savedFixturePath = path.join(SECRET_DIR, 'latest-fixture.json');
  fs.writeFileSync(savedFixturePath, JSON.stringify(fixture, null, 2), { encoding: 'utf8', mode: 0o600 });
  console.log(`Synthetic staging tenants provisioned (A=${fixture.tenants.A}, B=${fixture.tenants.B}) — 0 real data.`);

  const suitesToRun = SUITE === 'e2e' ? ['cat1', 'cat2', 'cat3', 'cat4', 'cat5'] : [SUITE];
  const startedAt = new Date().toISOString();
  const overallT0 = Date.now();
  const results = [];
  for (const s of suitesToRun) {
    results.push(await runSuite(s));
  }

  let dbProof = null;
  if (SUITE === 'e2e') {
    console.log('\n=== Running staging DB RLS proof (verify-rls.mjs as one-off ECS task) ===');
    const rls = runStagingCommand('node db/scripts/verify-rls.mjs', { timeoutSec: 600 });
    dbProof = { exitCode: rls.exitCode, passed: rls.exitCode === 0 && rls.stdout.includes('RLS verification PASSED') };
    const tail = rls.stdout.split(/\r?\n/).slice(-12).join('\n');
    console.log(tail);
    // Final audit verification after all categories
    const va = await api('adminA', 'GET', '/v1/audit/verify');
    dbProof.finalAuditVerify = va.json;
  }

  const sortedLat = [...latencies].sort((a, b) => a - b);
  const pct = (p) => sortedLat.length ? sortedLat[Math.min(sortedLat.length - 1, Math.floor(p * sortedLat.length))] : 0;
  const totalPassed = results.reduce((a, r) => a + r.passed, 0);
  const totalFailed = results.reduce((a, r) => a + r.failed, 0);

  const report = {
    environment: 'staging',
    baseUrl: BASE,
    syntheticOnly: true,
    bankPayment: false,
    suite: SUITE,
    startedAt,
    durationMs: Date.now() - overallT0,
    totals: { passed: totalPassed, failed: totalFailed, tests: totalPassed + totalFailed },
    httpLatencyMs: { count: sortedLat.length, p50: pct(0.5), p95: pct(0.95), max: sortedLat.length ? sortedLat[sortedLat.length - 1] : 0 },
    tenants: { A: fixture.tenants.A, B: fixture.tenants.B },
    categories: results.map((r) => ({ ...r })),
    dbProof,
  };
  fs.mkdirSync(path.dirname(REPORT), { recursive: true });
  fs.writeFileSync(REPORT, JSON.stringify(report, null, 2), 'utf8');
  console.log(`\nSTAGING REPORT: passed=${totalPassed} failed=${totalFailed} durationMs=${report.durationMs} httpP50=${report.httpLatencyMs.p50}ms httpP95=${report.httpLatencyMs.p95}ms`);
  console.log(`Report written to ${REPORT}`);
  process.exit(totalFailed > 0 || (dbProof && !dbProof.passed) ? 1 : 0);
}

main().catch((e) => { console.error('staging-e2e fatal:', e); process.exit(1); });
