#!/usr/bin/env node
/**
 * Load harness: 300 virtual users (concurrent sessions) against the hrms API.
 *
 * Tool choice: a plain Node script with a concurrency pool, because the repo has
 * no k6 binary and no autocannon dependency, and adding one would mean touching
 * the root package.json (out of scope). Node 22+ has global fetch, so the
 * harness is zero-dependency and runs anywhere the API runs.
 *
 * The virtual-user model is a SESSION, not a request rate:
 *   - each VU performs a short navigation burst (1–3 API calls, like one page
 *     load in the web app), then thinks for ~think ms (default 2.5 s, jittered)
 *   - VUs ramp in linearly over --ramp seconds and then hold for --duration
 *   - with 300 VUs that is a few hundred requests per second, not a fixed rps
 *
 * Usage:
 *   node tests/load/load.mjs --scenario read --vus 300 --duration 180
 *   node tests/load/load.mjs --scenario payroll --vus 300 --duration 180
 *   node tests/load/load.mjs --scenario mixed --vus 300 --duration 180
 *
 * Run `node tests/load/seed.mjs` first. Results go to
 * tests/load/artifacts/<scenario>-<timestamp>.json (override with --json).
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

// ── CLI ──────────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
function arg(name, fallback) {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
}
function flag(name) {
  return argv.includes(`--${name}`);
}

const scenario = String(arg('scenario', 'read'));
if (!['read', 'payroll', 'mixed'].includes(scenario)) {
  console.error(`unknown scenario "${scenario}" (expected read | payroll | mixed)`);
  process.exit(2);
}
const VUS = Number(arg('vus', 300));
const HOLD_MS = Number(arg('duration', 180)) * 1000;
const RAMP_MS = Number(arg('ramp', 30)) * 1000;
const THINK_MS = Number(arg('think', 2500));
const WARMUP_MS = Number(arg('warmup', 10)) * 1000;
const TIMEOUT_MS = Number(arg('timeout', 30)) * 1000;
const BASE_URL = String(arg('base-url', process.env.LOAD_BASE_URL ?? 'http://127.0.0.1:3000')).replace(/\/$/, '');
const STATE_PATH = resolve(String(arg('state', join(HERE, '.load-state.json'))));
const NOTE = String(arg('note', ''));
const ENFORCE = flag('enforce');

if (!Number.isFinite(VUS) || VUS < 1) { console.error('--vus must be a positive integer'); process.exit(2); }

const state = JSON.parse(readFileSync(STATE_PATH, 'utf8'));
const employeeIds = state.employeeIds ?? [];
if (employeeIds.length === 0) { console.error('state file has no employeeIds — run tests/load/seed.mjs first'); process.exit(2); }

const HEADERS = {
  'x-tenant-id': state.tenantId,
  'x-user-id': state.userId,
  'x-roles': 'hr.view,hr.write,payroll.view,payroll.run,payroll.approve,payroll.export,payroll.bank',
  'content-type': 'application/json',
};

// ── operations ───────────────────────────────────────────────────────
const pick = (list) => list[Math.floor(Math.random() * list.length)];

const OPS = {
  health: () => ({ name: 'GET /health', method: 'GET', path: '/health' }),
  ready: () => ({ name: 'GET /health/ready', method: 'GET', path: '/health/ready' }),
  list: () => ({ name: 'GET /v1/employees', method: 'GET', path: `/v1/employees?page=${1 + Math.floor(Math.random() * 3)}&pageSize=50` }),
  detail: () => ({ name: 'GET /v1/employees/:id', method: 'GET', path: `/v1/employees/${pick(employeeIds)}` }),
  sheet: () => ({
    name: 'GET /v1/attendance/sheet',
    method: 'GET',
    path: `/v1/attendance/sheet?employeeId=${pick(employeeIds)}&periodStart=${state.periodStart}&periodEnd=${state.periodEnd}`,
  }),
  preview: () => ({
    name: 'POST /v1/payroll/preview',
    method: 'POST',
    path: '/v1/payroll/preview',
    body: JSON.stringify({
      period: { periodStart: state.periodStart, periodEnd: state.periodEnd, financialYear: state.financialYear },
      employeeIds: [pick(employeeIds)],
    }),
  }),
};

// weights of a single request inside a read navigation
const READ_MIX = [
  [0.05, OPS.health],
  [0.05, OPS.ready],
  [0.30, OPS.list],
  [0.30, OPS.detail],
  [0.30, OPS.sheet],
];

function pickWeighted(entries) {
  const total = entries.reduce((sum, [w]) => sum + w, 0);
  let r = Math.random() * total;
  for (const [w, fn] of entries) { r -= w; if (r <= 0) return fn(); }
  return entries[entries.length - 1][1]();
}

function navigation() {
  if (scenario === 'payroll') return [OPS.preview()];
  if (scenario === 'read') return Array.from({ length: 1 + Math.floor(Math.random() * 3) }, () => pickWeighted(READ_MIX));
  // mixed: 15% of navigations are payroll previews, the rest are reads
  if (Math.random() < 0.15) return [OPS.preview()];
  return Array.from({ length: 1 + Math.floor(Math.random() * 3) }, () => pickWeighted(READ_MIX));
}

// ── measurement ──────────────────────────────────────────────────────
const startedAt = Date.now();
const samples = []; // { op, ms, status, err, at }
let inFlight = 0;
let peakInFlight = 0;
let stopping = false;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function vu(id, deadline) {
  // linear ramp: VU #id starts at id * ramp / vus
  const delay = (id * RAMP_MS) / VUS;
  if (delay > 0) await sleep(delay);
  while (!stopping && Date.now() < deadline) {
    const requests = navigation();
    for (const op of requests) {
      if (stopping || Date.now() >= deadline) break;
      const t0 = performance.now();
      const at = Date.now() - startedAt;
      let status = 0;
      let err = null;
      inFlight += 1;
      if (inFlight > peakInFlight) peakInFlight = inFlight;
      try {
        const res = await fetch(BASE_URL + op.path, {
          method: op.method,
          headers: HEADERS,
          body: op.body,
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        status = res.status;
        await res.arrayBuffer(); // consume the body: latency includes the response
      } catch (error) {
        err = error?.name === 'TimeoutError' ? 'timeout' : (error?.cause?.code ?? error?.message ?? 'network');
      } finally {
        inFlight -= 1;
      }
      samples.push({ op: op.name, ms: performance.now() - t0, status, err, at });
    }
    const think = THINK_MS * (0.6 + Math.random() * 0.8);
    await sleep(think);
  }
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[index];
}

function statsFor(list) {
  const durations = list.map((s) => s.ms).sort((a, b) => a - b);
  const sum = durations.reduce((a, b) => a + b, 0);
  const errors = list.filter((s) => s.err !== null || s.status >= 500).length;
  const clientErrors = list.filter((s) => !s.err && s.status >= 400 && s.status < 500).length;
  const timeouts = list.filter((s) => s.err === 'timeout').length;
  // What actually failed, so an artifact is diagnosable without the server log.
  const outcomes = {};
  for (const s of list) {
    const key = s.err ? `network:${s.err}` : `http:${s.status}`;
    outcomes[key] = (outcomes[key] ?? 0) + 1;
  }
  return {
    outcomes,
    count: list.length,
    mean: list.length ? sum / list.length : 0,
    p50: percentile(durations, 50),
    p95: percentile(durations, 95),
    p99: percentile(durations, 99),
    max: durations.length ? durations[durations.length - 1] : 0,
    errors,
    clientErrors,
    timeouts,
  };
}

function buildReport() {
  const windowStart = WARMUP_MS;
  const windowEnd = RAMP_MS + HOLD_MS;
  const measured = samples.filter((s) => s.at >= windowStart && s.at <= windowEnd);
  const windowSeconds = Math.max(1, (windowEnd - windowStart) / 1000);

  const byOp = new Map();
  for (const s of measured) {
    const list = byOp.get(s.op) ?? [];
    list.push(s);
    byOp.set(s.op, list);
  }
  const endpoints = [...byOp.entries()]
    .map(([op, list]) => ({ op, ...statsFor(list), rps: list.length / windowSeconds }))
    .sort((a, b) => b.p95 - a.p95);

  const overall = statsFor(measured);
  const errorRate = measured.length ? (overall.errors / measured.length) : 0;

  // 10-second buckets: shows where latency climbed or errors appeared
  const buckets = new Map();
  for (const s of measured) {
    const key = Math.floor(s.at / 10_000) * 10_000; // 10 s bucket, key in ms
    const list = buckets.get(key) ?? [];
    list.push(s);
    buckets.set(key, list);
  }
  const timeline = [...buckets.entries()].sort((a, b) => a[0] - b[0]).map(([t, list]) => {
    const st = statsFor(list);
    return { tSec: t / 1000, requests: st.count, rps: st.count / 10, errors: st.errors, p50: st.p50, p95: st.p95, p99: st.p99 };
  });

  const reads = endpoints.filter((e) => e.op.startsWith('GET'));
  const preview = endpoints.find((e) => e.op === 'POST /v1/payroll/preview');
  const targets = [];
  if (reads.length > 0) {
    const worstRead = Math.max(...reads.map((e) => e.p95));
    targets.push({ name: 'reads p95 < 300 ms', value: worstRead, unit: 'ms', limit: 300, pass: worstRead < 300 });
  }
  if (preview) targets.push({ name: 'payroll preview p95 < 2 s', value: preview.p95, unit: 'ms', limit: 2000, pass: preview.p95 < 2000 });
  targets.push({ name: 'error rate < 0.1%', value: errorRate * 100, unit: '%', limit: 0.1, pass: errorRate < 0.001 });

  return {
    meta: {
      scenario, vus: VUS, rampSeconds: RAMP_MS / 1000, holdSeconds: HOLD_MS / 1000,
      thinkMs: THINK_MS, warmupSeconds: WARMUP_MS / 1000, baseUrl: BASE_URL,
      tenantId: state.tenantId, employees: employeeIds.length, note: NOTE,
      startedAt: new Date(startedAt).toISOString(), peakInFlight,
    },
    windowSeconds,
    totals: { ...overall, rps: measured.length / windowSeconds, errorRate },
    endpoints,
    targets,
    timeline,
  };
}

function fmt(n, digits = 0) {
  return Number(n).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}
function pad(value, width, right = false) {
  const s = String(value);
  return right ? s.padStart(width) : s.padEnd(width);
}

function printReport(report) {
  const { meta, totals, endpoints, targets, timeline } = report;
  const line = '─'.repeat(96);
  console.log(`\n${line}`);
  console.log(`scenario=${meta.scenario}  vus=${meta.vus}  ramp=${meta.rampSeconds}s  hold=${meta.holdSeconds}s  think=${meta.thinkMs}ms  warmup=${meta.warmupSeconds}s`);
  console.log(`target=${meta.baseUrl}  tenant=${meta.tenantId}  peak in-flight=${meta.peakInFlight}${meta.note ? `  note=${meta.note}` : ''}`);
  console.log(line);
  console.log(`${fmt(totals.count)} requests in ${fmt(report.windowSeconds, 1)}s  →  ${fmt(totals.rps, 1)} req/s`);
  console.log(`error rate ${fmt(totals.errorRate * 100, 3)}%  (5xx+network: ${totals.errors}, timeouts: ${totals.timeouts}, 4xx: ${totals.clientErrors})`);
  console.log(line);
  console.log(`${pad('endpoint', 32)} ${pad('reqs', 8, true)} ${pad('rps', 7, true)} ${pad('err', 5, true)} ${pad('p50', 8, true)} ${pad('p95', 8, true)} ${pad('p99', 8, true)} ${pad('max', 8, true)}`);
  for (const e of endpoints) {
    console.log(
      `${pad(e.op, 32)} ${pad(fmt(e.count), 8, true)} ${pad(fmt(e.rps, 1), 7, true)} ${pad(fmt((e.errors / Math.max(1, e.count)) * 100, 2), 5, true)} ` +
      `${pad(fmt(e.p50), 8, true)} ${pad(fmt(e.p95), 8, true)} ${pad(fmt(e.p99), 8, true)} ${pad(fmt(e.max), 8, true)}`,
    );
  }
  for (const e of endpoints) {
    if (e.errors > 0) {
      const failures = Object.entries(e.outcomes ?? {})
        .filter(([key]) => key.startsWith('network:') || !/^http:2/.test(key))
        .map(([key, count]) => `${key} × ${count}`)
        .join(', ');
      console.log(`  ${e.op} failures: ${failures}`);
    }
  }
  console.log(line);
  console.log(`OVERALL                          ${pad(fmt(totals.count), 8, true)} ${pad(fmt(totals.rps, 1), 7, true)} ${pad(fmt(totals.errorRate * 100, 2), 5, true)} ` +
    `${pad(fmt(totals.p50), 8, true)} ${pad(fmt(totals.p95), 8, true)} ${pad(fmt(totals.p99), 8, true)} ${pad(fmt(totals.max), 8, true)}`);
  console.log(line);
  for (const t of targets) {
    console.log(`${t.pass ? 'PASS' : 'FAIL'}  ${t.name}  (measured ${fmt(t.value, t.unit === '%' ? 3 : 0)} ${t.unit})`);
  }
  if (timeline.length > 0) {
    console.log(line);
    console.log('timeline (10 s buckets, p95 ms):');
    for (const b of timeline) {
      const bar = '█'.repeat(Math.min(40, Math.round(b.p95 / 25)));
      console.log(`${pad(fmt(b.tSec), 5, true)}s  ${pad(fmt(b.rps, 1), 6, true)} rps  ${pad(fmt(b.p95), 6, true)} ms  err ${b.errors}  ${bar}`);
    }
  }
  console.log(line);
}

// ── run ──────────────────────────────────────────────────────────────
const deadline = startedAt + RAMP_MS + HOLD_MS;
process.on('SIGINT', () => { stopping = true; console.log('\nstopping early (SIGINT) ...'); });

console.log(`starting ${VUS} VUs against ${BASE_URL} (scenario=${scenario}, ramp=${RAMP_MS / 1000}s, hold=${HOLD_MS / 1000}s)`);
await Promise.allSettled(Array.from({ length: VUS }, (_, i) => vu(i, deadline)));
const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
console.log(`run finished in ${elapsed}s (${samples.length} requests recorded)`);

const report = buildReport();
printReport(report);

const outPath = resolve(String(arg('json', join(HERE, 'artifacts', `${scenario}-${new Date(startedAt).toISOString().replace(/[:.]/g, '-')}.json`))));
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, JSON.stringify(report, null, 2));
console.log(`result JSON: ${outPath}`);

if (ENFORCE && report.targets.some((t) => !t.pass)) process.exit(2);
