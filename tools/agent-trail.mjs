#!/usr/bin/env node
/**
 * The agent decision trail, on ZizkaDB.
 *
 * WHAT THIS IS
 *
 * Our product's audit trail (audit_log) records what a HUMAN did to payroll:
 * who, what, when, hash-chained per tenant. It is the payroll's own record and
 * it stays the only one: money is bigint paise in Postgres 17 with row-level
 * security, and nothing in an agent's decision store may become a second
 * source of truth for it.
 *
 * ZizkaDB (AGPL-3.0, https://github.com/ZIZKA-AI-SL/ZizkaDB) is a
 * compliance database for AI AGENTS: every decision an agent takes is an event
 * linked to the event that caused it (parent_id), checksummed with SHA-256 and
 * hash-chained per agent, so `verify_chain` proves nothing was edited, removed
 * or reordered. That is the property our own agentic development wants - and
 * the property a future in-product assistant (Phase E: an assistant over our
 * own trace data only) will need.
 *
 * WHY IT IS A SEPARATE SERVICE AND NOT A DEPENDENCY
 *
 *   - LICENCE: the ZizkaDB core and the SDKs are AGPL-3.0. Linking an AGPL
 *     library into a product we distribute would put our own code under
 *     AGPL. So we do NOT install their SDK here: this tool speaks their REST
 *     API over HTTP, which is a network boundary, not a link. Their MCP
 *     server is MIT and runs as a tool, outside the repository.
 *   - RESIDENCY: our client's payroll data stays in India (ap-south-1,
 *     Mumbai). ZizkaDB's hosted cloud is in the EU, so the hosted service is
 *     NOT an option: self-host it, in our own account, or do not use it.
 *   - ONE SOURCE OF TRUTH: the payroll audit trail stays ours. This trail
 *     records the DECISIONS of the agents who build and operate the payroll,
 *     not the payroll's money.
 *
 * HOW TO USE IT
 *
 *   ZIZKADB_HOST=http://localhost:8000 node tools/agent-trail.mjs log \
 *       --agent build-agent --event tool_call --data '{"tool":"deploy"}'
 *   ZIZKADB_HOST=http://localhost:8000 node tools/agent-trail.mjs verify
 *   ZIZKADB_HOST=http://localhost:8000 node tools/agent-trail.mjs why <event_id>
 *   ZIZKADB_HOST=http://localhost:8000 node tools/agent-trail.mjs list
 *
 * With no ZIZKADB_HOST it REFUSES (exit 1, a clear message). A trail that
 * silently does not exist is worse than no trail.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const HOST = (process.env.ZIZKADB_HOST ?? '').replace(/\/$/, '');
const KEY = process.env.ZIZKADB_API_KEY ?? 'zizkadb_dev_local';
const AGENT = process.env.ZIZKADB_AGENT ?? 'hrms-build-agent';

/**
 * Never write a secret into a trail. The same rule our own audit log follows:
 * an access record keeps the access fact, never the credential.
 */
const SECRET_KEYS = /^(password|pass|secret|token|apikey|api_key|authorization|cookie|credential|otp|pin)$/i;

function redact(value, depth = 0) {
  if (depth > 6 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = SECRET_KEYS.test(key) ? '[redacted]' : redact(item, depth + 1);
  }
  return out;
}

function die(message) {
  console.error(message);
  process.exit(1);
}

async function call(method, path, body, extraHeaders = {}) {
  const headers = {
    authorization: `Bearer ${KEY}`,
    'content-type': 'application/json',
    ...extraHeaders,
  };
  const res = await fetch(`${HOST}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed = null;
  try {
    parsed = text.length > 0 ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  return { status: res.status, body: parsed };
}

function parseArgs(argv) {
  const args = { _: [], data: null, parent: null, event: null, agent: AGENT, idempotencyKey: null, dataFile: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--data') args.data = argv[++i];
    else if (a === '--data-file') args.dataFile = argv[++i];
    else if (a === '--parent') args.parent = argv[++i];
    else if (a === '--event') args.event = argv[++i];
    else if (a === '--agent') args.agent = argv[++i];
    else if (a === '--idempotency-key') args.idempotencyKey = argv[++i];
    else args._.push(a);
  }
  return args;
}

/**
 * The JSON to record.
 *
 * `--data` inline is fine on a POSIX shell, but Windows PowerShell 5.1
 * rewrites the quotes of a native command's arguments, so a JSON object comes
 * out mangled. A file or stdin carries the JSON through untouched, and the
 * tool reads either.
 */
function readData(args) {
  if (args.dataFile) {
    const raw = readFileSync(args.dataFile, 'utf8');
    try {
      return JSON.parse(raw);
    } catch (e) {
      die(`${args.dataFile} is not valid JSON: ${e.message}`);
    }
  }
  if (args.data === '-') {
    const raw = readFileSync(0, 'utf8');
    try {
      return JSON.parse(raw);
    } catch (e) {
      die(`the JSON on stdin is not valid: ${e.message}`);
    }
  }
  if (!args.data) return {};
  try {
    return JSON.parse(args.data);
  } catch (e) {
    die(`--data must be JSON: ${e.message}`);
  }
}

/** A stable key so a retried call is stored once. */
function defaultIdempotencyKey(agent, event, data) {
  return `hrms-${agent}-${event}-${createHash('sha256').update(JSON.stringify(data)).digest('hex').slice(0, 16)}`;
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command) {
    console.log(
      [
        'The agent decision trail (ZizkaDB).',
        '',
        '  log --event <type> (--data <json> | --data-file <path> | --data -) [--parent <event_id>] [--agent <name>] [--idempotency-key <key>]',
        '  verify',
        '  why <event_id>',
        '  list [--limit <n>]',
        '',
        'Environment: ZIZKADB_HOST (default http://localhost:8000), ZIZKADB_API_KEY, ZIZKADB_AGENT',
        '',
        'Windows PowerShell 5.1 passes single quotes to a native command verbatim,',
        'so --data needs double quotes with the inner ones escaped:',
        '  node tools/agent-trail.mjs log --event decision --data "{\\"why\\":\\"because\\"}"',
      ].join('\n'),
    );
    process.exit(0);
  }
  if (!HOST) {
    die(
      'no ZIZKADB_HOST is set, so there is nowhere to write the trail. Set it (a self-hosted ZizkaDB) - a trail that silently does not exist is worse than no trail.',
    );
  }

  const args = parseArgs(rest);

  if (command === 'log') {
    if (!args.event) die('--event is required (the type of decision, e.g. tool_call, decision, user_message)');
    const data = redact(readData(args));
    const payload = { agent: args.agent, event: args.event, data };
    if (args.parent) payload.parent_id = args.parent;
    const key = args.idempotencyKey ?? defaultIdempotencyKey(args.agent, args.event, data);
    const res = await call('POST', '/v1/events', payload, { 'idempotency-key': key });
    if (res.status >= 400) die(`the event was refused (HTTP ${res.status}): ${JSON.stringify(res.body)}`);
    const id = res.body?.event_id ?? res.body?.id ?? res.body?.eventId;
    console.log(JSON.stringify({ logged: true, event_id: id, agent: args.agent, event: args.event }, null, 2));
    if (id) console.log(`\nWHY ${id}\n  node tools/agent-trail.mjs why ${id}`);
    return;
  }

  if (command === 'verify') {
    const res = await call('GET', `/v1/events/chain?agent=${encodeURIComponent(args.agent)}`);
    if (res.status >= 400) die(`the chain check was refused (HTTP ${res.status}): ${JSON.stringify(res.body)}`);
    console.log(JSON.stringify(res.body, null, 2));
    const intact = res.body?.intact ?? res.body?.ok;
    if (intact === false) {
      die('THE CHAIN IS BROKEN - an event was edited, removed or reordered.');
    }
    return;
  }

  if (command === 'why') {
    const id = args._[0];
    if (!id) die('why needs an event id');
    const res = await call('GET', `/v1/events/${encodeURIComponent(id)}`);
    if (res.status >= 400) die(`the event could not be read (HTTP ${res.status}): ${JSON.stringify(res.body)}`);
    const event = res.body?.event ?? res.body;
    const chain = [];
    let cursor = event;
    while (cursor) {
      chain.push({ id: cursor.event_id ?? cursor.id, event: cursor.event, parent_id: cursor.parent_id ?? null });
      if (!cursor.parent_id) break;
      const parent = await call('GET', `/v1/events/${encodeURIComponent(cursor.parent_id)}`);
      if (parent.status >= 400) break;
      cursor = parent.body?.event ?? parent.body;
    }
    for (const link of chain.reverse()) {
      console.log(`${link.event} · ${link.id}${link.parent_id ? `  <- ${link.parent_id}` : ''}`);
    }
    return;
  }

  if (command === 'list') {
    const limit = args._[0] ?? '20';
    const res = await call('GET', `/v1/events?agent=${encodeURIComponent(args.agent)}&limit=${encodeURIComponent(limit)}`);
    if (res.status >= 400) die(`the events could not be read (HTTP ${res.status}): ${JSON.stringify(res.body)}`);
    const items = res.body?.items ?? res.body?.events ?? res.body ?? [];
    for (const item of Array.isArray(items) ? items : []) {
      console.log(`${item.event ?? '?'} · ${item.event_id ?? item.id ?? '?'}  ${JSON.stringify(item.data ?? {}).slice(0, 120)}`);
    }
    return;
  }

  die(`unknown command "${command}"`);
}

main().catch((error) => {
  console.error(`the trail could not be written: ${error?.message ?? error}`);
  process.exit(1);
});
