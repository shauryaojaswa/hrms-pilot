#!/usr/bin/env node
// autocannon-burst.mjs — Node >=22 ESM burst driver for the hrms API.
//
// Runs one autocannon instance per base URL in parallel, spreading distinct
// dev-mode identities (x-tenant-id + x-user-id pairs) across request templates
// so per-user rate limits are not immediately tripped. Intended for isolated
// loopback API processes (AUTH_MODE=dev); never point at production.
//
// Env:
//   API_BASES       comma-separated base URLs (default http://127.0.0.1:3000)
//   TENANTS_JSON    JSON array of { tenantId, userIds[], employeeIds[], locationIds[] } (required)
//   PERIOD_JSON     payroll period object (default Nov 2026 / FY 2026-27)
//   ROLE_HEADER     x-roles header value
//   AUTOCANNON_DIR  directory containing node_modules/autocannon
//                   (default /tmp/traffic/node_modules)
//   DURATION_SEC    autocannon duration per instance in seconds (default 20)
//   CONNECTIONS     total connections, split evenly across base URLs (default 200)
//   MODE            'read' | 'preview' | 'mixed' (default 'mixed')
//   MAX_USER_COMBOS cap on distinct (tenant, user) combos (default 1000)
//   REQUEST_TIMEOUT_SEC autocannon request timeout in seconds (default 30)
//
// Output:
//   Human-readable per-instance lines, then one compact line:
//     AUTOCANNON_RESULT=<single-line JSON>
//   On configuration/launch failure: exit code 2, plus
//     AUTOCANNON_RESULT={"ok":false,"error":"..."}
//   If an autocannon instance rejects: exit code 1, AUTOCANNON_RESULT has
//   ok:false and the instances/failures that did complete.

import { createRequire } from 'node:module';
import path from 'node:path';

const DEFAULT_ROLE_HEADER =
  'hr.view,hr.write,payroll.view,payroll.run,payroll.approve,payroll.export,payroll.bank';
const DEFAULT_PERIOD = { periodStart: '2026-11-01', periodEnd: '2026-11-30', financialYear: '2026-27' };
const DEFAULT_AUTOCANNON_DIR = '/tmp/traffic/node_modules';
const VALID_MODES = new Set(['read', 'preview', 'mixed']);

function fail(message, code = 2) {
  console.error('autocannon-burst: ' + message);
  console.log('AUTOCANNON_RESULT=' + JSON.stringify({ ok: false, error: message }));
  process.exit(code);
}

function envString(name, fallback) {
  const v = process.env[name];
  return v === undefined || String(v).length === 0 ? fallback : String(v);
}

function envNumber(name, fallback, { integer = true, min = 0 } = {}) {
  const raw = process.env[name];
  if (raw === undefined || String(raw).trim().length === 0) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= min) {
    fail(`${name} must be a number greater than ${min} (got "${raw}")`);
  }
  return integer ? Math.floor(n) : n;
}

function parseBases(raw) {
  const out = [];
  for (const part of String(raw).split(',')) {
    let s = part.trim();
    while (s.endsWith('/')) s = s.slice(0, -1);
    if (s.length > 0) out.push(s);
  }
  return out;
}

function parseTenants(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    fail(`TENANTS_JSON is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    fail('TENANTS_JSON must be a non-empty JSON array');
  }
  return parsed.map((t, i) => {
    if (!t || typeof t !== 'object') fail(`TENANTS_JSON[${i}] is not an object`);
    if (typeof t.tenantId !== 'string' || t.tenantId.length === 0) {
      fail(`TENANTS_JSON[${i}].tenantId is missing`);
    }
    if (!Array.isArray(t.userIds) || t.userIds.length === 0) {
      fail(`TENANTS_JSON[${i}].userIds must be a non-empty array`);
    }
    if (!Array.isArray(t.employeeIds) || t.employeeIds.length === 0) {
      fail(`TENANTS_JSON[${i}].employeeIds must be a non-empty array`);
    }
    return {
      tenantId: t.tenantId,
      userIds: t.userIds,
      employeeIds: t.employeeIds,
    };
  });
}

// ── config ──────────────────────────────────────────────────────────────────

const BASES = parseBases(envString('API_BASES', 'http://127.0.0.1:3000'));
if (BASES.length === 0) fail('API_BASES did not contain any usable base URL');
for (const base of BASES) {
  if (!base.startsWith('http://') && !base.startsWith('https://')) {
    fail(`API_BASES entry must start with http:// or https:// (got ${base})`);
  }
}

const TENANTS_RAW = process.env.TENANTS_JSON;
if (TENANTS_RAW === undefined || String(TENANTS_RAW).length === 0) {
  fail('TENANTS_JSON env var is required');
}
const TENANTS = parseTenants(String(TENANTS_RAW));

const MODE = envString('MODE', 'mixed').toLowerCase();
if (!VALID_MODES.has(MODE)) {
  fail(`MODE must be one of read | preview | mixed (got "${MODE}")`);
}

const DURATION_SEC = envNumber('DURATION_SEC', 20, { integer: false, min: 0 });
const CONNECTIONS = envNumber('CONNECTIONS', 200, { integer: true, min: 0 });
const REQUEST_TIMEOUT_SEC = envNumber('REQUEST_TIMEOUT_SEC', 30, { integer: false, min: 0 });
const MAX_USER_COMBOS = envNumber('MAX_USER_COMBOS', 1000, { integer: true, min: 0 });
const ROLE_HEADER = envString('ROLE_HEADER', DEFAULT_ROLE_HEADER);
const PERIOD = (() => {
  const raw = process.env.PERIOD_JSON;
  if (raw === undefined || String(raw).length === 0) return DEFAULT_PERIOD;
  let parsed;
  try {
    parsed = JSON.parse(String(raw));
  } catch (err) {
    fail(`PERIOD_JSON is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!parsed || typeof parsed !== 'object' || !parsed.periodStart || !parsed.periodEnd) {
    fail('PERIOD_JSON must be an object with periodStart and periodEnd');
  }
  return parsed;
})();

// ── resolve autocannon ──────────────────────────────────────────────────────

const AUTO_DIR = envString('AUTOCANNON_DIR', DEFAULT_AUTOCANNON_DIR);
let autocannon;
try {
  const requireFromDir = createRequire(path.join(path.resolve(AUTO_DIR), 'package.json'));
  const mod = requireFromDir('autocannon');
  autocannon = typeof mod === 'function' ? mod : mod && mod.default;
} catch (err) {
  fail(
    `could not load autocannon from AUTOCANNON_DIR=${AUTO_DIR}: ${
      err instanceof Error ? err.message : String(err)
    }`,
  );
}
if (typeof autocannon !== 'function') {
  fail(`autocannon resolved from AUTOCANNON_DIR=${AUTO_DIR} is not a function`);
}

// ── identity pool + request templates ───────────────────────────────────────

// Distinct (tenant, user) combinations, each tenant using its own userIds.
const combos = [];
const maxUserLen = Math.max(...TENANTS.map((t) => t.userIds.length));
for (let u = 0; u < maxUserLen && combos.length < MAX_USER_COMBOS; u++) {
  for (const t of TENANTS) {
    if (u < t.userIds.length) {
      combos.push({
        tenantId: t.tenantId,
        userId: t.userIds[u],
        employeeId: t.employeeIds[u % t.employeeIds.length],
      });
      if (combos.length >= MAX_USER_COMBOS) break;
    }
  }
}

function identityHeaders(combo) {
  return {
    'x-tenant-id': combo.tenantId,
    'x-user-id': combo.userId,
    'x-roles': ROLE_HEADER,
    accept: 'application/json',
  };
}

const requests = [];
for (const combo of combos) {
  const headers = identityHeaders(combo);
  if (MODE === 'read' || MODE === 'mixed') {
    // employees.controller.ts list uses page / pageSize (not limit).
    requests.push({ method: 'GET', path: '/v1/employees?page=1&pageSize=20', headers: { ...headers } });
    requests.push({
      method: 'GET',
      path: `/v1/employees/${encodeURIComponent(combo.employeeId)}`,
      headers: { ...headers },
    });
    requests.push({ method: 'GET', path: '/v1/payroll/policy', headers: { ...headers } });
  }
  if (MODE === 'preview' || MODE === 'mixed') {
    requests.push({
      method: 'POST',
      path: '/v1/payroll/preview',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ period: PERIOD, employeeIds: [combo.employeeId] }),
    });
  }
}

// ── run instances (one per base URL, in parallel) ───────────────────────────

const PER_BASE_CONNECTIONS = Math.max(1, Math.ceil(CONNECTIONS / BASES.length));

// Works whether autocannon returns a Promise (no callback) or an EventEmitter.
function runInstance(opts) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (err, result) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(result);
    };
    try {
      const ret = autocannon(opts, done);
      if (ret && typeof ret.then === 'function') {
        ret.then((result) => done(null, result), (err) => done(err));
      } else if (ret && typeof ret.on === 'function') {
        ret.on('done', (result) => done(null, result));
        ret.on('error', (err) => done(err));
      }
    } catch (err) {
      done(err);
    }
  });
}

function numberOrNull(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

// autocannon versions differ: some expose res['2xx']/res.non2xx, newer ones
// expose statusCodeStats ({ "200": { count } }) or numeric status keys.
// Prefer the documented aggregate, then statusCodeStats, then numeric keys.
function sumStatusClass(res, classDigit) {
  if (!res || typeof res !== 'object') return null;
  const aggregate = res[`${classDigit}xx`];
  if (typeof aggregate === 'number' && Number.isFinite(aggregate)) return aggregate;

  const stats = res.statusCodeStats;
  if (stats && typeof stats === 'object') {
    let sum = 0;
    let found = false;
    for (const key of Object.keys(stats)) {
      if (!new RegExp(`^${classDigit}\\d\\d$`).test(key)) continue;
      const entry = stats[key];
      let count = null;
      if (typeof entry === 'number') count = entry;
      else if (entry && typeof entry.count === 'number') count = entry.count;
      else if (entry && typeof entry.total === 'number') count = entry.total;
      if (count !== null && Number.isFinite(count)) {
        sum += count;
        found = true;
      }
    }
    if (found) return sum;
  }

  let sum = 0;
  let found = false;
  for (const key of Object.keys(res)) {
    if (!new RegExp(`^${classDigit}\\d\\d$`).test(key)) continue;
    const v = res[key];
    if (typeof v === 'number' && Number.isFinite(v)) {
      sum += v;
      found = true;
    }
  }
  return found ? sum : null;
}

function sumNullable(values) {
  let total = null;
  for (const v of values) {
    if (typeof v === 'number' && Number.isFinite(v)) total = (total ?? 0) + v;
  }
  return total;
}

function maxNullable(values) {
  let best = null;
  for (const v of values) {
    if (typeof v === 'number' && Number.isFinite(v)) best = best === null ? v : Math.max(best, v);
  }
  return best;
}

function weightedMean(pairs) {
  let sum = 0;
  let weight = 0;
  for (const [value, w] of pairs) {
    if (typeof value === 'number' && Number.isFinite(value) && typeof w === 'number' && w > 0) {
      sum += value * w;
      weight += w;
    }
  }
  return weight > 0 ? sum / weight : null;
}

const startedAt = Date.now();
const settled = await Promise.allSettled(
  BASES.map((base) =>
    runInstance({
      url: base,
      connections: PER_BASE_CONNECTIONS,
      duration: DURATION_SEC,
      pipelining: 1,
      timeout: REQUEST_TIMEOUT_SEC,
      requests,
    }),
  ),
);

const instances = [];
const failures = [];

for (let i = 0; i < settled.length; i++) {
  const base = BASES[i];
  const outcome = settled[i];
  if (outcome.status === 'rejected') {
    const message =
      outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
    failures.push({ base, error: message });
    continue;
  }
  const r = outcome.value ?? {};
  const totalRequests = numberOrNull(r.requests?.total) ?? numberOrNull(r.requests?.sent);
  instances.push({
    base,
    connections: PER_BASE_CONNECTIONS,
    duration: numberOrNull(r.duration),
    requestsTotal: numberOrNull(totalRequests),
    requestsSent: numberOrNull(r.requests?.sent),
    requestsMean: numberOrNull(r.requests?.mean),
    throughputMean: numberOrNull(r.throughput?.mean),
    latency: {
      mean: numberOrNull(r.latency?.mean) ?? numberOrNull(r.latency?.average),
      p50: numberOrNull(r.latency?.p50),
      p95: numberOrNull(r.latency?.p95),
      p99: numberOrNull(r.latency?.p99),
      max: numberOrNull(r.latency?.max),
    },
    twoXx: sumStatusClass(r, 2),
    non2xx: numberOrNull(r.non2xx),
    fourXx: sumStatusClass(r, 4),
    fiveXx: sumStatusClass(r, 5),
    errors: numberOrNull(r.errors),
    timeouts: numberOrNull(r.timeouts),
  });
}

const totals = {
  requestsTotal: sumNullable(instances.map((x) => x.requestsTotal)),
  requestsSent: sumNullable(instances.map((x) => x.requestsSent)),
  requestsMean: sumNullable(instances.map((x) => x.requestsMean)),
  twoXx: sumNullable(instances.map((x) => x.twoXx)),
  non2xx: sumNullable(instances.map((x) => x.non2xx)),
  fourXx: sumNullable(instances.map((x) => x.fourXx)),
  fiveXx: sumNullable(instances.map((x) => x.fiveXx)),
  errors: sumNullable(instances.map((x) => x.errors)),
  timeouts: sumNullable(instances.map((x) => x.timeouts)),
  // Percentiles cannot be merged exactly across instances: report the worst
  // instance p95/p99 and a request-weighted mean of per-instance p50.
  latencyP50WeightedMean: weightedMean(
    instances.map((x) => [x.latency.p50, x.requestsTotal ?? x.requestsMean]),
  ),
  latencyP95Max: maxNullable(instances.map((x) => x.latency.p95)),
  latencyP99Max: maxNullable(instances.map((x) => x.latency.p99)),
};

const out = {
  ok: failures.length === 0,
  mode: MODE,
  durationSec: DURATION_SEC,
  connections: CONNECTIONS,
  connectionsPerBase: PER_BASE_CONNECTIONS,
  bases: BASES.length,
  requestTemplates: requests.length,
  userCombinations: combos.length,
  period: PERIOD,
  elapsedMs: Date.now() - startedAt,
  totals,
  instances,
  failures,
};

for (const inst of instances) {
  console.log(
    `[autocannon] ${inst.base} conns=${inst.connections} req/s=${inst.requestsMean ?? 'n/a'} ` +
      `p50=${inst.latency.p50 ?? 'n/a'}ms p95=${inst.latency.p95 ?? 'n/a'}ms p99=${inst.latency.p99 ?? 'n/a'}ms ` +
      `2xx=${inst.twoXx ?? 'n/a'} non2xx=${inst.non2xx ?? 'n/a'} 5xx=${inst.fiveXx ?? 'n/a'} ` +
      `errors=${inst.errors ?? 'n/a'} timeouts=${inst.timeouts ?? 'n/a'}`,
  );
}
for (const f of failures) {
  console.error(`[autocannon] FAILED ${f.base}: ${f.error}`);
}
console.log('AUTOCANNON_RESULT=' + JSON.stringify(out));
process.exitCode = out.ok ? 0 : 1;
