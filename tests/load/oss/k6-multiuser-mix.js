// k6 (goja, NOT Node) realistic multi-user mixed-traffic sustainability test.
//
// Runs against loopback API processes in an isolated, disposable environment
// (AUTH_MODE=dev; x-tenant-id / x-user-id / x-roles headers authenticate).
// Never point this at production.
//
// Required env:
//   TENANTS_JSON   JSON array of { tenantId, userIds[], employeeIds[], locationIds[] }
// Optional env:
//   API_BASES      comma-separated base URLs (default http://127.0.0.1:3000)
//   PROFILE        'ramp' (default) | 'spike'
//   STAGE_SEC      hold seconds for the 'ramp' profile (default 12)
//   MAX_VUS        peak VUs (default 800 for ramp, 600 for spike)
//   THINK_MS       think time per iteration in ms (default 400, jittered 0.6-1.4x)
//   PERIOD_JSON    payroll period object (default Nov 2026 / FY 2026-27)
//   ROLE_HEADER    x-roles header value
//   REQUEST_TIMEOUT k6 request timeout (default '30s')
//   SUMMARY_JSON   path for the JSON summary (default /tmp/k6-summary.json)
//
// No k6 thresholds are configured: the run never aborts with exit 99; the lead
// reads the JSON summary and applies sustainability gates externally.

import http from 'k6/http';
import { sleep } from 'k6';
import { Counter, Rate } from 'k6/metrics';
import exec from 'k6/execution';

// ── config from __ENV (pure JS only: no process, require, Buffer, fs) ─────────

var DEFAULT_ROLE_HEADER =
  'hr.view,hr.write,payroll.view,payroll.run,payroll.approve,payroll.export,payroll.bank';
var DEFAULT_PERIOD = { periodStart: '2026-11-01', periodEnd: '2026-11-30', financialYear: '2026-27' };

function envString(name, fallback) {
  var v = __ENV[name];
  if (v === undefined || v === null || String(v).length === 0) return fallback;
  return String(v);
}

function envNumber(name, fallback, minValue) {
  var raw = __ENV[name];
  if (raw === undefined || raw === null || String(raw).length === 0) return fallback;
  var n = Number(raw);
  if (!isFinite(n)) return fallback;
  if (minValue !== undefined && n < minValue) return minValue;
  return n;
}

function trim(s) {
  return String(s).replace(/^\s+|\s+$/g, '');
}

function parseJsonEnv(name, fallback) {
  var raw = __ENV[name];
  if (raw === undefined || raw === null || String(raw).length === 0) return fallback;
  try {
    return JSON.parse(String(raw));
  } catch (e) {
    throw new Error('k6-multiuser-mix: ' + name + ' is not valid JSON: ' + String(e));
  }
}

function parseBases(raw) {
  var parts = String(raw).split(',');
  var out = [];
  for (var i = 0; i < parts.length; i++) {
    var s = trim(parts[i]);
    while (s.length > 0 && s.charAt(s.length - 1) === '/') s = s.slice(0, -1);
    if (s.length > 0) out.push(s);
  }
  return out;
}

function parseTenants(raw) {
  var parsed;
  try {
    parsed = JSON.parse(String(raw));
  } catch (e) {
    throw new Error('k6-multiuser-mix: TENANTS_JSON is not valid JSON: ' + String(e));
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error('k6-multiuser-mix: TENANTS_JSON must be a non-empty JSON array');
  }
  var out = [];
  for (var i = 0; i < parsed.length; i++) {
    var t = parsed[i];
    if (!t || typeof t !== 'object') {
      throw new Error('k6-multiuser-mix: TENANTS_JSON[' + i + '] is not an object');
    }
    if (typeof t.tenantId !== 'string' || t.tenantId.length === 0) {
      throw new Error('k6-multiuser-mix: TENANTS_JSON[' + i + '].tenantId is missing');
    }
    if (!Array.isArray(t.userIds) || t.userIds.length === 0) {
      throw new Error('k6-multiuser-mix: TENANTS_JSON[' + i + '].userIds must be a non-empty array');
    }
    if (!Array.isArray(t.employeeIds) || t.employeeIds.length === 0) {
      throw new Error('k6-multiuser-mix: TENANTS_JSON[' + i + '].employeeIds must be a non-empty array');
    }
    out.push({
      tenantId: t.tenantId,
      userIds: t.userIds,
      employeeIds: t.employeeIds,
      locationIds: Array.isArray(t.locationIds) ? t.locationIds : [],
    });
  }
  return out;
}

var TENANTS_RAW = __ENV.TENANTS_JSON;
if (TENANTS_RAW === undefined || TENANTS_RAW === null || String(TENANTS_RAW).length === 0) {
  throw new Error(
    'k6-multiuser-mix: TENANTS_JSON env var is required (array of {tenantId,userIds[],employeeIds[],locationIds[]})',
  );
}
var TENANTS = parseTenants(TENANTS_RAW);

var BASES = parseBases(envString('API_BASES', 'http://127.0.0.1:3000'));
if (BASES.length === 0) {
  throw new Error('k6-multiuser-mix: API_BASES did not contain any usable base URL');
}
for (var b = 0; b < BASES.length; b++) {
  if (BASES[b].indexOf('http://') !== 0 && BASES[b].indexOf('https://') !== 0) {
    throw new Error('k6-multiuser-mix: API_BASES entry must start with http:// or https:// (got ' + BASES[b] + ')');
  }
}

var PROFILE = envString('PROFILE', 'ramp').toLowerCase();
if (PROFILE !== 'ramp' && PROFILE !== 'spike') {
  throw new Error("k6-multiuser-mix: PROFILE must be 'ramp' or 'spike' (got '" + PROFILE + "')");
}

var DEFAULT_PEAK = PROFILE === 'spike' ? 600 : 800;
var MAX_VUS = Math.max(1, Math.floor(envNumber('MAX_VUS', DEFAULT_PEAK)));
var STAGE_SEC = Math.max(1, Math.floor(envNumber('STAGE_SEC', 12)));
var THINK_MS = Math.max(0, envNumber('THINK_MS', 400));
var ROLE_HEADER = envString('ROLE_HEADER', DEFAULT_ROLE_HEADER);
var REQUEST_TIMEOUT = envString('REQUEST_TIMEOUT', '30s');
var SUMMARY_JSON = envString('SUMMARY_JSON', '/tmp/k6-summary.json');

var PERIOD = parseJsonEnv('PERIOD_JSON', DEFAULT_PERIOD);
if (!PERIOD || typeof PERIOD !== 'object' || !PERIOD.periodStart || !PERIOD.periodEnd) {
  throw new Error('k6-multiuser-mix: PERIOD_JSON must be an object with periodStart and periodEnd');
}

// ── scenarios ────────────────────────────────────────────────────────────────

// 'ramp': 0 -> 25 -> 100 -> 250 -> 500 -> 800 -> cool-down to 50, scaled to
// MAX_VUS. At MAX_VUS=800 and STAGE_SEC=12 this is exactly:
//   ramp 0->25 (5s), hold 25 (12s), ramp->100 (8s), hold 100 (12s),
//   ramp->250 (10s), hold 250 (12s), ramp->500 (12s), hold 500 (12s),
//   ramp->800 (15s), hold 800 (12s), ramp->50 (15s), hold 50 (10s).
// Ramp/cool-down durations scale with STAGE_SEC too so small profiles stay
// proportionally short.
function buildRampStages(peak, holdSec) {
  var baseTargets = [25, 100, 250, 500, 800];
  var baseRamps = [5, 8, 10, 12, 15];
  var scale = holdSec / 12;
  var stages = [];
  var last = 0;
  for (var i = 0; i < baseTargets.length; i++) {
    var target = Math.round((baseTargets[i] / 800) * peak);
    if (target < 1) target = 1;
    if (target > peak) target = peak;
    if (target <= last) continue; // keep ramp targets strictly increasing
    var rampSec = Math.max(1, Math.round(baseRamps[i] * scale));
    stages.push({ duration: rampSec + 's', target: target });
    stages.push({ duration: holdSec + 's', target: target });
    last = target;
  }
  if (last < peak) {
    stages.push({ duration: Math.max(1, Math.round(15 * scale)) + 's', target: peak });
    stages.push({ duration: holdSec + 's', target: peak });
  }
  var coolTarget = Math.min(50, peak);
  stages.push({ duration: Math.max(1, Math.round(15 * scale)) + 's', target: coolTarget });
  stages.push({ duration: Math.max(1, Math.round(10 * scale)) + 's', target: coolTarget });
  return stages;
}

// 'spike': 3 cycles of baseline 40 -> MAX_VUS (10s) -> hold 15s -> cool to 40
// (12s) -> hold 10s.
function buildSpikeStages(peak) {
  var baseline = Math.min(40, peak);
  var stages = [];
  for (var c = 0; c < 3; c++) {
    stages.push({ duration: '8s', target: baseline });
    stages.push({ duration: '10s', target: peak });
    stages.push({ duration: '15s', target: peak });
    stages.push({ duration: '12s', target: baseline });
    stages.push({ duration: '10s', target: baseline });
  }
  return stages;
}

var START_VUS = PROFILE === 'spike' ? Math.min(40, MAX_VUS) : 0;
var STAGES = PROFILE === 'spike' ? buildSpikeStages(MAX_VUS) : buildRampStages(MAX_VUS, STAGE_SEC);

export const options = {
  scenarios: {
    multiuser_mix: {
      executor: 'ramping-vus',
      exec: 'multiuserMix',
      startVUs: START_VUS,
      stages: STAGES,
      gracefulRampDown: '15s',
      gracefulStop: '10s',
      tags: { profile: PROFILE },
    },
  },
  // Keep-alive ON.
  noConnectionReuse: false,
  discardResponseBodies: false,
  summaryTrendStats: ['avg', 'min', 'med', 'max', 'p(90)', 'p(95)', 'p(99)'],
};

// ── custom metrics ───────────────────────────────────────────────────────────

var totalRequests = new Counter('total_requests');
var serverErrorRate = new Rate('server_error_rate');
var rateLimitedRate = new Rate('rate_limited_rate');
// Measured ONLY on 429 responses: true when retry-after header is missing.
var retryAfterMissingRate = new Rate('retry_after_missing_rate');
var errors5xx = new Counter('errors_5xx');
var rateLimited429 = new Counter('rate_limited_429');
var rateLimitedMissingRetryAfter = new Counter('rate_limited_missing_retry_after');
var crossTenantLeaks = new Counter('cross_tenant_leaks');
var requestErrors = new Counter('request_errors');
var detailNon2xx = new Counter('detail_non_2xx');
var clientErrors4xx = new Counter('client_errors_4xx');

// ── VU identity (sticky per VU, like a real logged-in session) ──────────────

var state = { identity: null, callSeq: 0 };

function getVuIndex() {
  try {
    if (exec && exec.vu && typeof exec.vu.idInTest === 'number' && exec.vu.idInTest > 0) {
      return exec.vu.idInTest;
    }
  } catch (e) {
    // fall through to __VU
  }
  if (typeof __VU !== 'undefined' && typeof __VU === 'number' && __VU > 0) return __VU;
  return 1;
}

function getIdentity() {
  if (state.identity) return state.identity;
  var vuIndex = getVuIndex();
  var tenantCount = TENANTS.length;
  var tenant = TENANTS[(vuIndex - 1) % tenantCount];
  var slot = Math.floor((vuIndex - 1) / tenantCount);
  var userId = tenant.userIds[slot % tenant.userIds.length];
  var employeeId = tenant.employeeIds[slot % tenant.employeeIds.length];
  var others = [];
  for (var i = 0; i < tenantCount; i++) {
    if (TENANTS[i].tenantId !== tenant.tenantId) others.push(TENANTS[i].tenantId);
  }
  state.identity = {
    vuIndex: vuIndex,
    tenantId: tenant.tenantId,
    userId: userId,
    employeeId: employeeId,
    otherTenantIds: others,
  };
  return state.identity;
}

// ── helpers ──────────────────────────────────────────────────────────────────

function headerValue(res, name) {
  var h = res && res.headers ? res.headers : null;
  if (!h) return '';
  var target = String(name).toLowerCase();
  var keys = Object.keys(h);
  for (var i = 0; i < keys.length; i++) {
    if (String(keys[i]).toLowerCase() === target) {
      var v = h[keys[i]];
      return v === undefined || v === null ? '' : String(v);
    }
  }
  return '';
}

// Workload mix per call: 30% list, 20% detail, 15% runs, 20% preview,
// 10% policy, 5% health.
function pickOp() {
  var r = Math.random() * 100;
  if (r < 30) return 'list';
  if (r < 50) return 'detail';
  if (r < 65) return 'runs';
  if (r < 85) return 'preview';
  if (r < 95) return 'policy';
  return 'health';
}

function baseHeaders(ident) {
  return {
    'x-tenant-id': ident.tenantId,
    'x-user-id': ident.userId,
    'x-roles': ROLE_HEADER,
    accept: 'application/json',
  };
}

function recordResponse(op, res) {
  totalRequests.add(1);
  if (!res || typeof res.status !== 'number' || res.status === 0) {
    // Network exception / timeout (k6 reports status 0 when the request fails).
    requestErrors.add(1);
    serverErrorRate.add(false);
    rateLimitedRate.add(false);
    return;
  }
  var status = res.status;
  var is5xx = status >= 500;
  var is429 = status === 429;

  serverErrorRate.add(is5xx);
  rateLimitedRate.add(is429);
  if (is5xx) errors5xx.add(1);

  if (is429) {
    rateLimited429.add(1);
    var hasRetryAfter = headerValue(res, 'retry-after') !== '';
    retryAfterMissingRate.add(!hasRetryAfter);
    if (!hasRetryAfter) rateLimitedMissingRetryAfter.add(1);
  }
  if (status >= 400 && status < 500 && !is429) clientErrors4xx.add(1);

  if (op === 'detail') {
    if (status >= 200 && status < 300) {
      var body = typeof res.body === 'string' ? res.body : '';
      var ident = getIdentity();
      for (var i = 0; i < ident.otherTenantIds.length; i++) {
        if (body.indexOf(ident.otherTenantIds[i]) !== -1) {
          crossTenantLeaks.add(1);
          console.error(
            'k6-multiuser-mix: CROSS_TENANT_LEAK vu=' +
              ident.vuIndex +
              ' ownTenant=' +
              ident.tenantId +
              ' leakedTenant=' +
              ident.otherTenantIds[i],
          );
          break;
        }
      }
    } else {
      detailNon2xx.add(1);
    }
  }
}

function executeOp(op, ident) {
  state.callSeq += 1;
  var base = BASES[(ident.vuIndex + state.callSeq) % BASES.length];

  var method = 'GET';
  var path = '/health';
  var tag = 'GET /health';
  var headers = baseHeaders(ident);
  var body = null;

  if (op === 'list') {
    // employees.controller.ts list uses page / pageSize (not limit).
    path = '/v1/employees?page=1&pageSize=20';
    tag = 'GET /v1/employees';
  } else if (op === 'detail') {
    path = '/v1/employees/' + encodeURIComponent(ident.employeeId);
    tag = 'GET /v1/employees/:id';
  } else if (op === 'runs') {
    path = '/v1/payroll/runs';
    tag = 'GET /v1/payroll/runs';
  } else if (op === 'preview') {
    method = 'POST';
    path = '/v1/payroll/preview';
    tag = 'POST /v1/payroll/preview';
    headers = baseHeaders(ident);
    headers['content-type'] = 'application/json';
    body = JSON.stringify({ period: PERIOD, employeeIds: [ident.employeeId] });
  } else if (op === 'policy') {
    path = '/v1/payroll/policy';
    tag = 'GET /v1/payroll/policy';
  }

  var params = {
    headers: headers,
    tags: { name: tag },
    timeout: REQUEST_TIMEOUT,
  };

  var res = null;
  try {
    res = http.request(method, base + path, body, params);
  } catch (e) {
    res = null;
  }
  recordResponse(op, res);
}

// ── VU entrypoint ────────────────────────────────────────────────────────────

export function multiuserMix() {
  var ident = getIdentity();
  // Navigation burst: 1-3 calls, then think time (like tests/load/README.md).
  var burst = 1 + Math.floor(Math.random() * 3);
  for (var i = 0; i < burst; i++) {
    executeOp(pickOp(), ident);
  }
  var thinkMs = THINK_MS * (0.6 + Math.random() * 0.8);
  if (thinkMs > 0) sleep(thinkMs / 1000);
}

// Default export kept for convenience/compatibility; the scenario uses exec.
export default function () {
  multiuserMix();
}

// ── pure-JS summary (no external jslib download) ────────────────────────────

function padRight(s, n) {
  var out = String(s);
  while (out.length < n) out += ' ';
  return out;
}

function formatNumbers(values) {
  var keys = Object.keys(values).sort();
  var parts = [];
  for (var i = 0; i < keys.length; i++) {
    var v = values[keys[i]];
    if (typeof v === 'number') {
      if (!isFinite(v)) {
        parts.push(keys[i] + '=' + String(v));
      } else {
        parts.push(keys[i] + '=' + String(Math.round(v * 10000) / 10000));
      }
    } else if (v !== undefined && v !== null && typeof v !== 'object') {
      parts.push(keys[i] + '=' + String(v));
    }
  }
  return parts.join(' ');
}

export function handleSummary(data) {
  var lines = [];
  lines.push('=== k6 multiuser-mix summary (profile=' + PROFILE + ' max_vus=' + MAX_VUS + ') ===');
  var metrics = data && data.metrics ? data.metrics : {};
  var names = Object.keys(metrics).sort();
  for (var i = 0; i < names.length; i++) {
    var name = names[i];
    var m = metrics[name] || {};
    var values = m.values || {};
    lines.push(padRight(name, 34) + ' ' + padRight(m.type || '', 8) + ' ' + formatNumbers(values));
  }
  var st = data && data.state ? data.state : {};
  lines.push(
    'state: vus_max=' +
      String(st.vus_max !== undefined ? st.vus_max : '') +
      ' iterations=' +
      String(st.iterations !== undefined ? st.iterations : '') +
      ' duration_ms=' +
      String(st.testRunDurationMs !== undefined ? st.testRunDurationMs : ''),
  );
  var text = lines.join('\n') + '\n';

  var summary = {};
  summary['stdout'] = text;
  summary[SUMMARY_JSON] = JSON.stringify(data);
  return summary;
}
