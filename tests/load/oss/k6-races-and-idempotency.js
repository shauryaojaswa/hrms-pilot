// k6 (goja, NOT Node) concurrent race & idempotency probes.
//
// Each VU fires ONE request; k6 shared-iterations starts all VUs of a scenario
// together, so they act as a start barrier. k6 VUs cannot share JS arrays, so
// this script only counts status classes and emits one structured log line per
// VU (including the returned id) for diagnosis. Exact id-set verification is
// done by a separate single-batch Node race script.
//
// Scenarios (selected by RACE_MODE):
//   idempotency (default) : all VUs POST /v1/payroll/one-time-entries with the
//                           SAME tenant, SAME employee/period body and SAME
//                           Idempotency-Key. Expected: one 2xx create, the rest
//                           2xx replays or 4xx (409 in-progress / duplicate).
//   new-period            : all VUs POST /v1/payroll/runs?sync=true for the
//                           SAME tenant and SAME brand-new period, each with a
//                           DISTINCT userId. Deadlock / unique-constraint crash
//                           detector: race_5xx_count must stay 0.
//   both                  : raceIdem at 0s, raceNewPeriod at startTime 25s.
//
// Required env:
//   TENANTS_JSON       JSON array of { tenantId, userIds[], employeeIds[], locationIds[] }
//   PERIOD_ID          existing payroll period uuid (idempotency mode)
// Optional env:
//   RACE_MODE          'idempotency' (default) | 'new-period' | 'both'
//   RACE_VUS           VUs per scenario (default 40)
//   BATCH_KEY          idempotency-key suffix (key = 'k6-idem-' + BATCH_KEY, default 'b1')
//                      Pass a fresh value per batch so a rerun races a new key.
//   IDEMPOTENCY_KEY    full override of the Idempotency-Key header value
//   EMPLOYEE_ID        override employee uuid (default: tenant's first / rotated employeeId)
//   RACE_TENANT_INDEX  which TENANTS_JSON entry to race in (default 0)
//   NEW_PERIOD_JSON    period object for the new-period race; defaults to May 2027.
//                      Pass a FRESH unused month for every run against the same DB.
//   API_BASES          comma-separated base URLs (default http://127.0.0.1:3000)
//   ROLE_HEADER        x-roles header value
//   REQUEST_TIMEOUT    k6 request timeout (default '120s')
//   RACE_SUMMARY_JSON  JSON summary path (default /tmp/k6-race-summary.json)
//
// No k6 thresholds: exit code stays 0 even when 5xx are observed; the lead
// reads race_5xx_count from the summary JSON.

import http from 'k6/http';
import { Counter } from 'k6/metrics';
import exec from 'k6/execution';

// ── config from __ENV (pure JS only: no process, require, Buffer, fs) ─────────

var DEFAULT_ROLE_HEADER =
  'hr.view,hr.write,payroll.view,payroll.run,payroll.approve,payroll.export,payroll.bank';
var DEFAULT_NEW_PERIOD = { periodStart: '2027-05-01', periodEnd: '2027-05-31', financialYear: '2027-28' };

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
    throw new Error('k6-races-and-idempotency: ' + name + ' is not valid JSON: ' + String(e));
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
    throw new Error('k6-races-and-idempotency: TENANTS_JSON is not valid JSON: ' + String(e));
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error('k6-races-and-idempotency: TENANTS_JSON must be a non-empty JSON array');
  }
  var out = [];
  for (var i = 0; i < parsed.length; i++) {
    var t = parsed[i];
    if (!t || typeof t !== 'object') {
      throw new Error('k6-races-and-idempotency: TENANTS_JSON[' + i + '] is not an object');
    }
    if (typeof t.tenantId !== 'string' || t.tenantId.length === 0) {
      throw new Error('k6-races-and-idempotency: TENANTS_JSON[' + i + '].tenantId is missing');
    }
    if (!Array.isArray(t.userIds) || t.userIds.length === 0) {
      throw new Error('k6-races-and-idempotency: TENANTS_JSON[' + i + '].userIds must be a non-empty array');
    }
    if (!Array.isArray(t.employeeIds) || t.employeeIds.length === 0) {
      throw new Error('k6-races-and-idempotency: TENANTS_JSON[' + i + '].employeeIds must be a non-empty array');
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
  throw new Error('k6-races-and-idempotency: TENANTS_JSON env var is required');
}
var TENANTS = parseTenants(TENANTS_RAW);

var BASES = parseBases(envString('API_BASES', 'http://127.0.0.1:3000'));
if (BASES.length === 0) {
  throw new Error('k6-races-and-idempotency: API_BASES did not contain any usable base URL');
}
for (var b = 0; b < BASES.length; b++) {
  if (BASES[b].indexOf('http://') !== 0 && BASES[b].indexOf('https://') !== 0) {
    throw new Error(
      'k6-races-and-idempotency: API_BASES entry must start with http:// or https:// (got ' + BASES[b] + ')',
    );
  }
}

var RACE_MODE_RAW = envString('RACE_MODE', 'idempotency').toLowerCase();
var MODE = 'idempotency';
if (RACE_MODE_RAW === 'idempotency' || RACE_MODE_RAW === 'idem') {
  MODE = 'idempotency';
} else if (
  RACE_MODE_RAW === 'new-period' ||
  RACE_MODE_RAW === 'newperiod' ||
  RACE_MODE_RAW === 'new_period' ||
  RACE_MODE_RAW === 'period'
) {
  MODE = 'new-period';
} else if (RACE_MODE_RAW === 'both') {
  MODE = 'both';
} else {
  throw new Error(
    "k6-races-and-idempotency: RACE_MODE must be 'idempotency', 'new-period' or 'both' (got '" +
      RACE_MODE_RAW +
      "')",
  );
}

var RACE_VUS = Math.max(1, Math.floor(envNumber('RACE_VUS', 40)));
var ROLE_HEADER = envString('ROLE_HEADER', DEFAULT_ROLE_HEADER);
var REQUEST_TIMEOUT = envString('REQUEST_TIMEOUT', '120s');
var SUMMARY_JSON = envString('RACE_SUMMARY_JSON', '/tmp/k6-race-summary.json');
var RACE_TENANT_INDEX = Math.max(0, Math.floor(envNumber('RACE_TENANT_INDEX', 0)));
var TENANT = TENANTS[RACE_TENANT_INDEX % TENANTS.length];

var RUN_IDEM = MODE === 'idempotency' || MODE === 'both';
var RUN_NEW_PERIOD = MODE === 'new-period' || MODE === 'both';

var PERIOD_ID = envString('PERIOD_ID', '');
var EMPLOYEE_ID_OVERRIDE = envString('EMPLOYEE_ID', '');
if (RUN_IDEM && PERIOD_ID.length === 0) {
  throw new Error(
    "k6-races-and-idempotency: PERIOD_ID env var is required when RACE_MODE includes 'idempotency'",
  );
}

var IDEM_KEY = envString('IDEMPOTENCY_KEY', 'k6-idem-' + envString('BATCH_KEY', 'b1'));

var NEW_PERIOD_RAW = parseJsonEnv('NEW_PERIOD_JSON', DEFAULT_NEW_PERIOD);
var NEW_PERIOD = NEW_PERIOD_RAW;
// Accept either the bare period object or a full body { period: {...} }.
if (
  NEW_PERIOD_RAW &&
  typeof NEW_PERIOD_RAW === 'object' &&
  NEW_PERIOD_RAW.period &&
  typeof NEW_PERIOD_RAW.period === 'object'
) {
  NEW_PERIOD = NEW_PERIOD_RAW.period;
}
// Validated regardless of mode so a typo in NEW_PERIOD_JSON is caught early.
if (!NEW_PERIOD || typeof NEW_PERIOD !== 'object' || !NEW_PERIOD.periodStart || !NEW_PERIOD.periodEnd) {
  throw new Error(
    'k6-races-and-idempotency: NEW_PERIOD_JSON must be an object with periodStart and periodEnd',
  );
}

// ── scenarios ────────────────────────────────────────────────────────────────

var scenarios = {};
if (RUN_IDEM) {
  scenarios.raceIdem = {
    executor: 'shared-iterations',
    exec: 'raceIdempotency',
    vus: RACE_VUS,
    iterations: RACE_VUS,
    maxDuration: envString('RACE_IDEM_MAX_DURATION', '120s'),
    gracefulStop: '10s',
    startTime: '0s',
  };
}
if (RUN_NEW_PERIOD) {
  scenarios.raceNewPeriod = {
    executor: 'shared-iterations',
    exec: 'raceNewPeriod',
    vus: RACE_VUS,
    iterations: RACE_VUS,
    maxDuration: envString('RACE_NEW_PERIOD_MAX_DURATION', '180s'),
    gracefulStop: '10s',
    startTime: MODE === 'both' ? envString('NEW_PERIOD_START_TIME', '25s') : '0s',
  };
}

export const options = {
  scenarios: scenarios,
  // Keep-alive ON.
  noConnectionReuse: false,
  discardResponseBodies: false,
  summaryTrendStats: ['avg', 'min', 'med', 'max', 'p(90)', 'p(95)', 'p(99)'],
};

// ── custom metrics ───────────────────────────────────────────────────────────

var raceFires = new Counter('race_fires_count');
var race2xx = new Counter('race_2xx_count');
var race4xx = new Counter('race_4xx_count');
var race5xx = new Counter('race_5xx_count');
var raceOther = new Counter('race_other_count');
var raceNetworkErrorCount = new Counter('race_network_error_count');
var race409 = new Counter('race_409_count');
var race429 = new Counter('race_429_count');
var race2xxMissingId = new Counter('race_2xx_missing_id');

// ── helpers ──────────────────────────────────────────────────────────────────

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

function isFirstIteration() {
  try {
    if (exec && exec.vu && typeof exec.vu.iterationInInstance === 'number') {
      return exec.vu.iterationInInstance === 0;
    }
  } catch (e) {
    // fall through
  }
  return true;
}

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

function extractId(res) {
  try {
    var j = typeof res.json === 'function' ? res.json() : JSON.parse(String(res.body));
    if (j && typeof j === 'object') {
      if (typeof j.id === 'string' || typeof j.id === 'number') return String(j.id);
      if (j.entry && typeof j.entry === 'object' && j.entry.id !== undefined) return String(j.entry.id);
      if (j.run && typeof j.run === 'object' && j.run.id !== undefined) return String(j.run.id);
      if (j.data && typeof j.data === 'object' && j.data.id !== undefined) return String(j.data.id);
    }
  } catch (e) {
    // non-JSON error body, or no id returned
  }
  return null;
}

function recordRace(res, race, vuIndex) {
  raceFires.add(1);

  if (!res || typeof res.status !== 'number' || res.status === 0) {
    raceNetworkErrorCount.add(1);
    var errText = 'network_or_timeout';
    if (res && res.error) errText = String(res.error);
    else if (res && res.error_code) errText = String(res.error_code);
    console.log(JSON.stringify({ race: race, vu: vuIndex, status: 0, error: errText }));
    return;
  }

  var status = res.status;
  var id = extractId(res);

  if (status >= 200 && status < 300) {
    race2xx.add(1);
    if (!id) race2xxMissingId.add(1);
  } else if (status >= 400 && status < 500) {
    race4xx.add(1);
  } else if (status >= 500) {
    race5xx.add(1);
  } else {
    raceOther.add(1);
  }
  if (status === 409) race409.add(1);
  if (status === 429) race429.add(1);

  var snippet = '';
  try {
    snippet = res.body ? String(res.body).slice(0, 200) : '';
  } catch (e) {
    snippet = '';
  }
  console.log(
    JSON.stringify({
      race: race,
      vu: vuIndex,
      status: status,
      id: id,
      retryAfter: headerValue(res, 'retry-after'),
      body: snippet,
    }),
  );
}

// ── scenario entrypoints ─────────────────────────────────────────────────────

export function raceIdempotency() {
  if (!isFirstIteration()) return;

  var vuIndex = getVuIndex();
  // Same tenant, same employee, same period, same body for every VU.
  var userId = TENANT.userIds[(vuIndex - 1) % TENANT.userIds.length];
  var employeeId = EMPLOYEE_ID_OVERRIDE || TENANT.employeeIds[0];
  var base = BASES[(vuIndex - 1) % BASES.length];

  var payload = {
    employeeId: employeeId,
    periodId: PERIOD_ID,
    code: 'INCENTIVE',
    label: 'Synthetic race incentive',
    kind: 'EARNING',
    amountPaisa: '12500',
    wageCharacter: 'VARIABLE_PAY',
  };

  var params = {
    headers: {
      'x-tenant-id': TENANT.tenantId,
      'x-user-id': userId,
      'x-roles': ROLE_HEADER,
      accept: 'application/json',
      'content-type': 'application/json',
      'idempotency-key': IDEM_KEY,
    },
    tags: { name: 'POST /v1/payroll/one-time-entries', race: 'idem' },
    timeout: REQUEST_TIMEOUT,
  };

  var res = null;
  try {
    res = http.post(base + '/v1/payroll/one-time-entries', JSON.stringify(payload), params);
  } catch (e) {
    res = null;
  }
  recordRace(res, 'idem', vuIndex);
}

export function raceNewPeriod() {
  if (!isFirstIteration()) return;

  var vuIndex = getVuIndex();
  // Same tenant, same brand-new period, DISTINCT user per VU.
  var userId = TENANT.userIds[(vuIndex - 1) % TENANT.userIds.length];
  var employeeId = EMPLOYEE_ID_OVERRIDE || TENANT.employeeIds[(vuIndex - 1) % TENANT.employeeIds.length];
  var base = BASES[(vuIndex - 1) % BASES.length];

  var payload = {
    period: NEW_PERIOD,
    employeeIds: [employeeId],
  };

  var params = {
    headers: {
      'x-tenant-id': TENANT.tenantId,
      'x-user-id': userId,
      'x-roles': ROLE_HEADER,
      accept: 'application/json',
      'content-type': 'application/json',
    },
    tags: { name: 'POST /v1/payroll/runs', race: 'new-period' },
    timeout: REQUEST_TIMEOUT,
  };

  var res = null;
  try {
    res = http.post(base + '/v1/payroll/runs?sync=true', JSON.stringify(payload), params);
  } catch (e) {
    res = null;
  }
  recordRace(res, 'new-period', vuIndex);
}

// Default export kept for compatibility; scenarios use exec on the named
// functions above, and this branches on the scenario name if ever invoked.
export default function () {
  var scenarioName = '';
  try {
    if (exec && exec.scenario && exec.scenario.name) scenarioName = String(exec.scenario.name);
  } catch (e) {
    scenarioName = '';
  }
  if (scenarioName === 'raceNewPeriod') raceNewPeriod();
  else raceIdempotency();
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
  lines.push(
    '=== k6 races-and-idempotency summary (mode=' +
      MODE +
      ' race_vus=' +
      RACE_VUS +
      ' tenant=' +
      TENANT.tenantId +
      (RUN_IDEM ? ' idempotency_key=' + IDEM_KEY : '') +
      ') ===',
  );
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
