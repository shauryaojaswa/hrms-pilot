#!/usr/bin/env node
/**
 * Load drill: noisy neighbour.
 *
 * Two tenants on one API. The noisy tenant floods with payroll previews (CPU-
 * bound); the quiet tenant keeps browsing. Latency is measured SEPARATELY for
 * each tenant and reported side by side. Pass condition: the quiet tenant's
 * read p95 does not degrade materially while the noisy tenant saturates.
 *
 * Usage: node tests/load/noisy-neighbour.mjs
 * Env: DATABASE_URL (owner), E2E_API_BASE
 * Writes: tests/load/artifacts/noisy-neighbour.json
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const HERE = dirname(fileURLToPath(import.meta.url));
const OWNER_URL = process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const API = process.env.E2E_API_BASE ?? 'http://localhost:3000';
const EMPLOYEES = Number(process.env.NN_EMPLOYEES ?? 30);
const QUIET_VUS = Number(process.env.NN_QUIET_VUS ?? 30);
const NOISY_VUS = Number(process.env.NN_NOISY_VUS ?? 120);
const DURATION_MS = Number(process.env.NN_DURATION ?? 60) * 1000;
const USER_1 = '11111111-1111-4111-8111-111111111111';
const ROLES = 'hr.view,hr.write,payroll.view,payroll.run,payroll.approve,payroll.export';

const owner = new pg.Client({ connectionString: OWNER_URL });
await owner.connect();

async function provisionTenant(label) {
  const tenantName = `${label}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const { rows } = await owner.query(`SELECT provision_tenant($1) AS id`, [tenantName]);
  const tenantId = rows[0].id;
  // The NOISY tenant is allowed to flood.
  //
  // The limiter counts the payroll preview at 30 a minute for one identity,
  // so a flood from one user is REFUSED almost immediately - and then the
  // drill would be measuring the limiter, not the scheduler: 26,922 of
  // 26,982 requests came back 429, and the flood never reached the engine.
  // A tenant's own limit can be overridden in its feature flags, so the drill
  // does exactly that, and the flood really is served. The quiet tenant keeps
  // the default limits, because the quiet tenant is the one being measured.
  if (label === 'noisy') {
    await owner.query(
      `UPDATE tenants
          SET feature_flags = jsonb_set(feature_flags, '{rate_limits}', '{"payroll_preview":600000,"read":600000,"write":600000}'::jsonb)
        WHERE id = $1`,
      [tenantId],
    );
  }
  const entity = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, $2) RETURNING id`, [tenantId, `${label} Ltd`])).rows[0].id;
  const location = (await owner.query(`INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1, $2, $3, 'MH') RETURNING id`, [tenantId, entity, `${label} MH`])).rows[0].id;
  const csvLines = ['employee_code,name,date_of_joining,date_of_birth,gender,state_code,ctc,date,status,worked_minutes,ot_minutes'];
  const days = [];
  for (let d = new Date('2026-11-01T00:00:00Z'); d <= new Date('2026-11-30T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 1)) days.push(d.toISOString().slice(0, 10));
  for (let i = 0; i < EMPLOYEES; i++) {
    for (const [idx, day] of days.entries()) {
      const present = idx % 7 !== 6 && idx < 22;
      csvLines.push(`NN-${i + 1},NN Emp ${i + 1},2024-01-01,1990-01-01,MALE,MH,240000,${day},${present ? 'PRESENT' : 'WEEKLY_OFF'},${present ? 480 : 0},0`);
    }
  }
  const h = { 'content-type': 'text/csv', 'x-tenant-id': tenantId, 'x-user-id': USER_1, 'x-roles': ROLES };
  const imp = await fetch(`${API}/v1/importers/excel`, { method: 'POST', headers: h, body: csvLines.join('\n') });
  if (!imp.ok) throw new Error(`import failed for ${label}: ${imp.status} ${await imp.text()}`);
  // get an employee id for preview
  const er = await owner.query(`SELECT id FROM employees WHERE tenant_id = $1 LIMIT 1`, [tenantId]);
  const employeeId = er.rows[0].id;
  const state = { tenantId, employeeId, periodStart: '2026-11-01', periodEnd: '2026-11-30', financialYear: '2026-27' };
  return state;
}

const quietState = await provisionTenant('quiet');
const noisyState = await provisionTenant('noisy');

function headersFor(state) {
  return { 'content-type': 'application/json', 'x-tenant-id': state.tenantId, 'x-user-id': USER_1, 'x-roles': ROLES };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const quietSamples = [];
const noisySamples = [];

async function quietVu(id, deadline) {
  const delay = (id * 5000) / QUIET_VUS;
  if (delay > 0) await sleep(delay);
  while (Date.now() < deadline) {
    const t0 = performance.now();
    try {
      const res = await fetch(`${API}/v1/employees`, { headers: headersFor(quietState), signal: AbortSignal.timeout(10000) });
      await res.arrayBuffer();
      quietSamples.push({ ms: performance.now() - t0, status: res.status });
    } catch (e) {
      quietSamples.push({ ms: performance.now() - t0, status: 0, err: e?.name === 'TimeoutError' ? 'timeout' : 'net' });
    }
    await sleep(1000 + Math.random() * 1000);
  }
}

async function noisyVu(id, deadline) {
  const delay = (id * 5000) / NOISY_VUS;
  if (delay > 0) await sleep(delay);
  while (Date.now() < deadline) {
    const t0 = performance.now();
    try {
      const res = await fetch(`${API}/v1/payroll/preview`, {
        method: 'POST',
        headers: headersFor(noisyState),
        body: JSON.stringify({ period: { periodStart: noisyState.periodStart, periodEnd: noisyState.periodEnd, financialYear: noisyState.financialYear }, employeeIds: [noisyState.employeeId] }),
        signal: AbortSignal.timeout(15000),
      });
      await res.arrayBuffer();
      noisySamples.push({ ms: performance.now() - t0, status: res.status });
    } catch (e) {
      noisySamples.push({ ms: performance.now() - t0, status: 0, err: e?.name === 'TimeoutError' ? 'timeout' : 'net' });
    }
    // no think time: flood
  }
}

const startedAt = Date.now();
const deadline = startedAt + DURATION_MS;
await Promise.allSettled([
  ...Array.from({ length: QUIET_VUS }, (_, i) => quietVu(i, deadline)),
  ...Array.from({ length: NOISY_VUS }, (_, i) => noisyVu(i, deadline)),
]);

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[index];
}

function summarize(samples) {
  const durations = samples.map((s) => s.ms).sort((a, b) => a - b);
  const errors = samples.filter((s) => s.err || s.status >= 500).length;
  const timeouts = samples.filter((s) => s.err === 'timeout').length;
  // REFUSED is not an error, but it is not service either. A drill that only
  // counted 5xx would call a flood of 429s a clean pass - and the rate limiter
  // (30 previews a minute for one identity) is exactly what would turn the
  // noisy tenant's flood into 429s. Then the drill would be measuring the
  // limiter and calling it fairness.
  const refused = samples.filter((s) => s.status >= 400 && s.status < 500).length;
  const served = samples.filter((s) => s.status >= 200 && s.status < 300).length;
  return {
    count: samples.length,
    p50: Math.round(percentile(durations, 50)),
    p95: Math.round(percentile(durations, 95)),
    p99: Math.round(percentile(durations, 99)),
    max: Math.round(durations.length ? durations[durations.length - 1] : 0),
    errors,
    timeouts,
    refused,
    served,
    errorRate: samples.length ? errors / samples.length : 0,
    refusedRate: samples.length ? refused / samples.length : 0,
  };
}

const quiet = summarize(quietSamples);
const noisy = summarize(noisySamples);

const report = {
  generatedAt: new Date().toISOString(),
  quietVus: QUIET_VUS,
  noisyVus: NOISY_VUS,
  durationMs: DURATION_MS,
  quiet,
  noisy,
  checks: {
    quietNoTimeouts: quiet.timeouts === 0,
    quietP95Under2s: quiet.p95 < 2000,
    quietWasServed: quiet.served > 0 && quiet.refusedRate < 0.05,
    // The flood must have REACHED the engine, or the drill proves nothing about
    // fairness: it would be measuring the rate limiter.
    noisyWasServed: noisy.served > 0 && noisy.refusedRate < 0.05,
  },
};

const artifacts = join(HERE, 'artifacts');
mkdirSync(artifacts, { recursive: true });
writeFileSync(join(artifacts, 'noisy-neighbour.json'), JSON.stringify(report, null, 2));

console.log('\nnoisy neighbour');
console.log(`  quiet tenant: n=${quiet.count} p50=${quiet.p50}ms p95=${quiet.p95}ms p99=${quiet.p99}ms timeouts=${quiet.timeouts} refused=${quiet.refused}`);
console.log(`  noisy tenant: n=${noisy.count} p50=${noisy.p50}ms p95=${noisy.p95}ms p99=${noisy.p99}ms timeouts=${noisy.timeouts} refused=${noisy.refused}`);
for (const [name, ok] of Object.entries(report.checks)) console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}`);
if (Object.values(report.checks).some((ok) => !ok)) process.exitCode = 1;

await owner.end();