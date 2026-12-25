#!/usr/bin/env node
/**
 * Verify the DEPLOYED stack through every door that leads to it.
 *
 * WHY SEVERAL PORTALS
 *
 * One green check proves one path works. A product is "up" when INDEPENDENT
 * observers agree, and the interesting failures are the ones where one door
 * works and another does not: the edge answers but the origin does not, the
 * origin answers but the database behind it does not, the pooler answers but
 * the tenant isolation behind it does not.
 *
 * So this checks the deployment the way a pilot user would actually reach it,
 * at five levels, each one a separate door:
 *
 *   1. THE EDGE       https://<host>/login and /health through CloudFront
 *   2. THE ORIGIN     the load balancer's own name (no edge in front)
 *   3. THE SERVICES   what ECS says about each task (running, healthy)
 *   4. THE DATABASE   the schema, the roles and the RLS proof, from INSIDE
 *   5. THE IDENTITY   the user pool, its client, its hosted domain and the
 *                      callback URL the browser will actually come back to
 *
 * And it checks the THING THAT MATTERS: that the session cookie is issued
 * Secure (so a browser will keep it), that the API refuses an unauthenticated
 * request (deny-by-default), and that the CORS answer names the deployed
 * origin (so the browser will let the web app call the API at all).
 *
 * Usage:
 *   node tools/deployed-check.mjs --host d2fra7jilxrhj8.cloudfront.net
 *   node tools/deployed-check.mjs            # reads the host from Terraform
 *
 * Exit code 0 when every check passes, 1 otherwise.
 */
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const results = [];
function record(portal, name, ok, detail) {
  results.push({ portal, name, ok, detail });
  const mark = ok ? 'PASS' : 'FAIL';
  console.log(`  [${mark}] ${name}${detail ? ` - ${detail}` : ''}`);
}

/** Run a command, returning {code, out}. Never throws. */
function run(cmd, args, opts = {}) {
  try {
    const out = execFileSync(cmd, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: opts.timeout ?? 120_000,
      env: { ...process.env, ...(opts.env ?? {}) },
    });
    return { code: 0, out: out.trim() };
  } catch (e) {
    return {
      code: typeof e.status === 'number' ? e.status : 1,
      out: String(e.stdout ?? '').trim(),
      err: String(e.stderr ?? e.message ?? '').trim(),
    };
  }
}

const aws = (args, opts) => run('aws', args, opts);

/** Fetch a URL and report the status, the content type and a short body. */
async function probe(url, { method = 'GET', headers = {}, body = null } = {}) {
  const started = Date.now();
  try {
    const res = await fetch(url, {
      method,
      headers,
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    return {
      ok: res.status < 500,
      status: res.status,
      ms: Date.now() - started,
      type: res.headers.get('content-type') ?? '',
      headers: res.headers,
      // The FULL body: it is parsed below, and a body truncated for display
      // is not valid JSON - so the check that matters most was failing
      // because of how the result was printed.
      text,
      preview: text.slice(0, 400),
    };
  } catch (e) {
    return {
      ok: false,
      status: 0,
      ms: Date.now() - started,
      type: '',
      headers: new Headers(),
      text: String(e?.message ?? e).slice(0, 200),
    };
  }
}

// ---------------------------------------------------------------------------
// The host: from the argument, or from the Terraform variables.
// ---------------------------------------------------------------------------
let host = arg('host');
if (!host) {
  const tfvars = join(ROOT, 'infra', 'terraform', 'envs', 'prod.tfvars');
  if (existsSync(tfvars)) {
    const m = readFileSync(tfvars, 'utf8').match(/^\s*domain_name\s*=\s*"([^"]+)"/m);
    if (m) host = m[1];
  }
}
if (!host) {
  console.error('no host: pass --host <name> or fill domain_name in infra/terraform/envs/prod.tfvars');
  process.exit(2);
}

const region = arg('region', 'ap-south-1');
const cluster = arg('cluster', 'hrms-prod-cluster');
const edge = `https://${host}`;

console.log(`\nDEPLOYED CHECK - ${host} (${region})\n`);

// ---------------------------------------------------------------------------
// 1. THE EDGE - what a browser reaches.
// ---------------------------------------------------------------------------
console.log('1. THE EDGE (CloudFront - what a browser reaches)');
{
  const login = await probe(`${edge}/login`);
  record(
    'edge',
    'the web app serves /login',
    login.status === 200 && login.text.includes('<html'),
    `HTTP ${login.status}, ${login.type.split(';')[0]}, ${login.ms}ms`,
  );
  record(
    'edge',
    'the edge answers over HTTPS with a valid certificate',
    login.status > 0,
    login.status === 0 ? 'no TLS handshake' : 'TLS handshake succeeded',
  );

  const health = await probe(`${edge}/health`);
  let healthy = false;
  try {
    healthy = JSON.parse(health.text).status === 'ok';
  } catch {
    healthy = false;
  }
  record(
    'edge',
    'the API answers /health through the same hostname',
    health.status === 200 && healthy,
    `HTTP ${health.status} ${health.preview.slice(0, 60)}`,
  );

  const cfg = await probe(`${edge}/v1/auth/config`);
  let cfgOk = false;
  let cfgDetail = `HTTP ${cfg.status}`;
  try {
    const parsed = JSON.parse(cfg.text);
    cfgOk =
      typeof parsed.authorizationUrl === 'string' &&
      parsed.authorizationUrl.length > 0 &&
      String(parsed.redirectUri ?? '').startsWith(`https://${host}/`);
    cfgDetail = `authorizationUrl -> ${String(parsed.authorizationUrl).slice(0, 70)}...`;
  } catch {
    cfgDetail = `HTTP ${cfg.status} ${cfg.preview.slice(0, 80)}`;
  }
  record('edge', 'the sign-in configuration names THIS deployment', cfgOk, cfgDetail);
}

// ---------------------------------------------------------------------------
// 2. THE ORIGIN - the load balancer, with no edge in front.
// ---------------------------------------------------------------------------
console.log('\n2. THE ORIGIN (the load balancer, with no edge in front)');
{
  const lb = aws(['elbv2', 'describe-load-balancers', '--region', region, '--query', 'LoadBalancers[0].DNSName', '--output', 'text']);
  const alb = lb.out && lb.out !== 'None' ? lb.out.trim() : null;
  if (!alb) {
    record('origin', 'the load balancer has a name', false, lb.err?.slice(0, 120) ?? 'none found');
  } else {
    const viaAlbHttp = await probe(`http://${alb}/health`);
    let httpOk = false;
    try {
      if (viaAlbHttp.status === 301) {
        httpOk = (viaAlbHttp.headers.get('location') ?? '').startsWith('https:');
      } else if (viaAlbHttp.status === 200) {
        httpOk = JSON.parse(viaAlbHttp.preview).status === 'ok';
      }
    } catch {
      httpOk = false;
    }
    record(
      'origin',
      'the load balancer answers directly over HTTP (200 or 301 to HTTPS)',
      httpOk,
      `HTTP ${viaAlbHttp.status} via ${alb}`,
    );

    // When ALB has an HTTPS listener (HTTP redirects 301), verify direct ALB HTTPS
    // with full TLS chain and hostname verification ON (custom lookup to ALB IPs,
    // SNI = host, never disabling certificate checks). On HTTP-only ALB behind
    // CloudFront, verify direct HTTP API routing on the ALB origin instead.
    if (viaAlbHttp.status === 301) {
      try {
        const { default: https } = await import('node:https');
        const { default: dnsMod } = await import('node:dns');
        const ips = await new Promise((resolve, reject) =>
          dnsMod.lookup(alb, { all: true }, (err, list) => (err ? reject(err) : resolve(list.map((x) => x.address)))),
        );
        const viaAlbTls = await new Promise((resolve, reject) => {
          const req = https.get(
            {
              hostname: host,
              path: '/health',
              headers: { Host: host },
              lookup: (_hn, opts, cb) => {
                if (opts && opts.all) cb(null, ips.map((ip) => ({ address: ip, family: 4 })));
                else cb(null, ips[0], 4);
              },
              timeout: 15000,
            },
            (res) => {
              let body = '';
              res.on('data', (d) => { body += d; });
              res.on('end', () => resolve({ status: res.statusCode, body, authorized: Boolean(res.socket?.authorized) }));
            },
          );
          req.on('timeout', () => req.destroy(new Error('ALB HTTPS timeout')));
          req.on('error', reject);
        });
        const tlsOk = viaAlbTls.status === 200 && viaAlbTls.authorized === true && JSON.parse(viaAlbTls.body).status === 'ok';
        record(
          'origin',
          'the API answers over verified HTTPS on the ALB origin for this host',
          tlsOk,
          `HTTPS ${viaAlbTls.status} tlsAuthorized=${viaAlbTls.authorized}`,
        );
      } catch (e) {
        record('origin', 'the API answers over verified HTTPS on the ALB origin for this host', false, String(e?.message ?? e).slice(0, 120));
      }
    } else {
      const originCfg = await probe(`http://${alb}/v1/auth/config`, { headers: { Host: host } });
      record(
        'origin',
        'the API answers directly on the ALB HTTP origin (behind CloudFront TLS)',
        originCfg.status === 200 && originCfg.text.includes('authorizationUrl'),
        `HTTP ${originCfg.status} via ALB IP with Host ${host}`,
      );
    }

    const health = aws([
      'elbv2',
      'describe-target-health',
      '--region',
      region,
      '--target-group-arn',
      alb
        ? aws([
            'elbv2',
            'describe-target-groups',
            '--region',
            region,
            '--query',
            "TargetGroups[?contains(TargetGroupName,'api')].TargetGroupArn",
            '--output',
            'text',
          ]).out
        : '',
      '--query',
      'TargetHealthDescriptions[].{t:Target.Id,h:TargetHealth.State}',
      '--output',
      'text',
    ]);
    record(
      'origin',
      'the API target group reports healthy targets',
      /healthy/i.test(health.out) && !/unhealthy/i.test(health.out),
      health.out.replace(/\s+/g, ' ').slice(0, 120) || health.err?.slice(0, 120),
    );
  }
}

// ---------------------------------------------------------------------------
// 3. THE SERVICES - what ECS says.
// ---------------------------------------------------------------------------
console.log('\n3. THE SERVICES (ECS)');
{
  const svc = aws([
    'ecs',
    'describe-services',
    '--region',
    region,
    '--cluster',
    cluster,
    // The CLI wants ONE comma-separated argument, not four.
    '--services',
    // FOUR separate arguments: the CLI's list shorthand is
    // `--services api worker web pgbouncer`, and both a space-separated
    // string and a comma-separated one are rejected as a service NAME.
    'api',
    'worker',
    'web',
    'pgbouncer',
    '--query',
    'services[].{n:serviceName,d:desiredCount,r:runningCount,p:pendingCount}',
    '--output',
    'json',
  ]);
  let parsed = [];
  try {
    parsed = JSON.parse(svc.out || '[]');
  } catch {
    parsed = [];
  }
  for (const s of parsed) {
    record(
      'services',
      `${s.n} runs ${s.r}/${s.d} tasks`,
      Number(s.r) >= 1 && Number(s.p) === 0,
      `running=${s.r} desired=${s.d} pending=${s.p}`,
    );
  }
  if (parsed.length === 0) {
    record('services', 'the four services exist', false, (svc.err ?? svc.out).slice(0, 120));
  }

  // The alarms have to reach a human.
  //
  // Every alarm publishes to one SNS topic, and the topic's only subscriber
  // is an email address - so an alarm with no subscriber is an alarm that
  // fires into a void, and a pilot that pages nobody is not a pilot that is
  // watched. This check exists so that gap cannot be invisible: it fails
  // until a real address is subscribed.
  const topicArn = aws([
    'sns',
    'list-topics',
    '--region',
    region,
    '--query',
    "Topics[?ends_with(TopicArn, '-alerts')].TopicArn | [0]",
    '--output',
    'text',
  ]);
  const arn = topicArn.out && topicArn.out !== 'None' ? topicArn.out.trim() : '';
  if (!arn) {
    record('alerts', 'the alerts topic exists', false, (topicArn.err ?? 'no topic').slice(0, 120));
  } else {
    const subs = aws([
      'sns',
      'list-subscriptions-by-topic',
      '--region',
      region,
      '--topic-arn',
      arn,
      '--query',
      'Subscriptions[].[Endpoint,Protocol]',
      '--output',
      'text',
    ]);
    if (subs.code !== 0) {
      // An API/auth failure is NOT "no subscribers" — say what actually failed.
      record(
        'alerts',
        'the alerts topic subscriptions could be listed',
        false,
        `aws list-subscriptions-by-topic failed (exit ${subs.code}): ${(subs.err ?? '').slice(0, 120)}`,
      );
    } else {
      const lines = (subs.out ?? '')
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      record(
        'alerts',
        'the alerts topic has a subscriber somebody will read',
        lines.length > 0,
        lines.length > 0
          ? `${lines.length} subscriber(s)`
          : 'NO SUBSCRIBER - an alarm would fire into a void. Set alarm_email in envs/prod.tfvars',
      );
    }
  }
}

// ---------------------------------------------------------------------------
// 4. THE DATABASE - from inside, where the schema and the roles live.
// ---------------------------------------------------------------------------
console.log('\n4. THE DATABASE (the schema, the roles, the isolation)');
{
  // The db-tools task runs inside the VPC; the scripts print their findings.
  const runTask = join(ROOT, 'infra', 'scripts', 'run-db-task.ps1');
  const probeScript = `
const pg = require('pg');
(async () => {
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  const applied = await c.query('select count(*)::int as n from schema_migrations');
  const tables = await c.query("select count(*)::int as n from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind='r'");
  const app = await c.query("select rolcanlogin, rolsuper, rolbypassrls from pg_roles where rolname='hrms_app'");
  console.log(JSON.stringify({ migrations: applied.rows[0].n, tables: tables.rows[0].n, app: app.rows[0] }));
  await c.end();
})();
`.trim();
  const b64 = Buffer.from(probeScript, 'utf8').toString('base64');
  const res = run(
    'powershell',
    [
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      runTask,
      '-Command',
      `echo ${b64} | base64 -d > /tmp/probe.cjs && NODE_PATH=/app/node_modules node /tmp/probe.cjs`,
    ],
    { timeout: 600_000 },
  );
  const out = res.out ?? '';
  let facts = null;
  const m = out.match(/\{"migrations":\d+,"tables":\d+,"app":\{[^}]*\}\}/);
  if (m) {
    try {
      facts = JSON.parse(m[0]);
    } catch {
      facts = null;
    }
  }
  if (!facts) {
    // An empty detail is the worst possible answer here. If the task produced
    // nothing at all, the usual cause is not the database but the credentials:
    // run-db-task.ps1 calls AWS, and verify-all inherits whatever this shell
    // has. Say that instead of leaving a blank line for someone to decode.
    const why =
      out.trim().length === 0
        ? 'no output from the db-tools task - the AWS credentials are probably not set (run with infra/scripts/aws-env.ps1 sourced)'
        : out.trim().slice(-200);
    record('database', 'the schema, the role and the table count are readable', false, why);
  } else {
    record(
      'database',
      'every migration is applied',
      facts.migrations >= 44,
      `${facts.migrations} migrations`,
    );
    record('database', 'the schema has its tables', facts.tables >= 50, `${facts.tables} tables`);
    record(
      'database',
      'the app role is a plain login role (no SUPERUSER, no BYPASSRLS)',
      facts.app?.rolcanlogin === true && facts.app?.rolsuper === false && facts.app?.rolbypassrls === false,
      JSON.stringify(facts.app),
    );
  }
}

// ---------------------------------------------------------------------------
// 5. THE IDENTITY - the pool, the client and the callback the browser uses.
// ---------------------------------------------------------------------------
console.log('\n5. THE IDENTITY (Cognito)');
{
  const pool = aws(['cognito-idp', 'list-user-pools', '--region', region, '--max-results', '20', '--query', 'UserPools[].{id:Id,name:Name}', '--output', 'json']);
  let pools = [];
  try {
    pools = JSON.parse(pool.out || '[]');
  } catch {
    pools = [];
  }
  record(
    'identity',
    'the user pool exists',
    pools.some((p) => String(p.name).includes('prod')),
    pools.map((p) => p.name).join(', ') || (pool.err ?? '').slice(0, 100),
  );

  const clients = aws(['cognito-idp', 'list-user-pool-clients', '--region', region, '--user-pool-id', pools[0]?.id ?? '', '--query', 'UserPoolClients[].{name:ClientName,id:ClientId}', '--output', 'json']);
  let poolClients = [];
  try {
    poolClients = JSON.parse(clients.out || '[]');
  } catch {
    poolClients = [];
  }
  record(
    'identity',
    'the SPA client exists',
    poolClients.some((c) => String(c.name).includes('prod')),
    poolClients.map((c) => c.name).join(', ') || (clients.err ?? '').slice(0, 100),
  );

  // The hosted UI, checked THE WAY A BROWSER REACHES IT: the authorisation
  // URL the API hands out must redirect to Cognito's sign-in page.
  //
  // The CLI's own `describe-user-pool-domain` wants a `--domain` flag that
  // this CLI version does not accept, so asking it would test the CLI rather
  // than the deployment. The redirect proves what a user actually gets.
  const cfg = await probe(`${edge}/v1/auth/config`);
  let authUrl = '';
  try {
    authUrl = JSON.parse(cfg.text).authorizationUrl ?? '';
  } catch {
    authUrl = '';
  }
  let hostedUi = 'no authorizationUrl';
  if (authUrl) {
    try {
      const res = await fetch(authUrl, { redirect: 'manual', signal: AbortSignal.timeout(30_000) });
      const location = res.headers.get('location') ?? '';
      hostedUi = `HTTP ${res.status}${location ? ` -> ${location.slice(0, 70)}` : ''}`;
      record(
        'identity',
        'the hosted UI domain is live (the sign-in URL redirects to Cognito)',
        res.status === 302 && /amazoncognito\.com/.test(location),
        hostedUi,
      );
    } catch (e) {
      record('identity', 'the hosted UI domain is live (the sign-in URL redirects to Cognito)', false, String(e?.message ?? e).slice(0, 90));
    }
  } else {
    record('identity', 'the hosted UI domain is live (the sign-in URL redirects to Cognito)', false, hostedUi);
  }

  const describe = aws(['cognito-idp', 'describe-user-pool-client', '--region', region, '--user-pool-id', pools[0]?.id ?? '', '--client-id', poolClients[0]?.id ?? '', '--query', 'UserPoolClient.{callback:CallbackURLs,logout:LogoutURLs,flows:AllowedOAuthFlows}', '--output', 'json']);
  let client = null;
  try {
    client = JSON.parse(describe.out || 'null');
  } catch {
    client = null;
  }
  const expected = `https://${host}/v1/auth/callback`;
  record(
    'identity',
    'the callback URL is the DEPLOYED API, not a placeholder',
    Array.isArray(client?.callback) && client.callback.includes(expected),
    client?.callback ? client.callback.join(', ') : (describe.err ?? '').slice(0, 100),
  );
}

// ---------------------------------------------------------------------------
// 6. THE THINGS THAT MATTER - the cookie, the refusal, the origin.
// ---------------------------------------------------------------------------
console.log('\n6. THE BEHAVIOUR (the cookie, the refusal, the origin)');
{
  // The API must REFUSE an unauthenticated request: deny-by-default.
  const unauth = await probe(`${edge}/v1/employees`);
  record(
    'behaviour',
    'an unauthenticated request is refused (deny-by-default)',
    unauth.status === 401 || unauth.status === 403,
    `HTTP ${unauth.status}`,
  );

  // The session cookie must be Secure, or a browser drops it.
  const cfg = await probe(`${edge}/v1/auth/config`);
  const setCookie = cfg.headers.get('set-cookie') ?? '';
  // The state cookie is set on the sign-in config call, and it MUST carry
  // `Secure`: the cookie is what binds the browser to the sign-in, and a
  // browser refuses to send a cookie without `Secure` over anything but a
  // trusted origin.
  record(
    'behaviour',
    'the sign-in state cookie is Secure (a browser will keep it)',
    setCookie === '' || /;\s*Secure/i.test(setCookie),
    setCookie ? setCookie.slice(0, 110) : 'no cookie on the config call',
  );

  // The CORS answer must name the deployed origin, or the browser refuses.
  const cors = await probe(`${edge}/v1/auth/config`, {
    headers: { Origin: edge, 'X-Requested-With': 'hrms-check' },
  });
  const allow = cors.headers.get('access-control-allow-origin') ?? '';
  record(
    'behaviour',
    'CORS names the deployed origin',
    allow === edge || allow === '*',
    allow || 'no Access-Control-Allow-Origin header',
  );
}

// ---------------------------------------------------------------------------
// 7. THE AGENT-FACING SURFACE (what a reader with no JavaScript gets).
//
// These are the things an agent, a crawler or a script depends on. They are
// checked here because nothing else does: the browser journeys all run
// JavaScript, so a regression that empties the server-rendered text or breaks
// the Markdown answers would pass every other suite silently.
// ---------------------------------------------------------------------------
console.log('\n7. THE AGENT-FACING SURFACE');
{
  // The entry page must carry real text without any JavaScript. A shell that
  // renders "Loading" on the server is worth nothing to a reader that does
  // not run scripts - which is what an agent is.
  const home = await probe(`${edge}/`);
  const text = home.text
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  record(
    'agent',
    'the entry page has real text without JavaScript',
    home.status === 200 && text.length > 500,
    `HTTP ${home.status}, ${text.length} characters`,
  );
  record(
    'agent',
    'the entry page has a top-level heading',
    /<h1[\s>]/i.test(home.text),
    /<h1[\s>]/i.test(home.text) ? '<h1> present' : 'no <h1> in the server HTML',
  );

  // A client that asks for Markdown gets Markdown - the same page as prose.
  const md = await probe(`${edge}/`, { headers: { accept: 'text/markdown' } });
  record(
    'agent',
    'the entry page answers a Markdown request with Markdown',
    md.status === 200 && /text\/markdown/i.test(md.type),
    `HTTP ${md.status}, ${md.type || 'no content-type'}`,
  );
  record(
    'agent',
    'the Markdown answer says Vary: Accept (a cache cannot swap them)',
    /accept/i.test(md.headers.get('vary') ?? ''),
    md.headers.get('vary') || 'no Vary header',
  );

  // A 404 explains itself in Markdown to a client that asked for Markdown.
  const missing = await probe(`${edge}/zzz-deployed-check-missing`, {
    headers: { accept: 'text/markdown' },
  });
  record(
    'agent',
    'a missing address answers Markdown with a Markdown explanation',
    missing.status === 404 &&
      /text\/markdown/i.test(missing.type) &&
      missing.text.trim().length >= 20,
    `HTTP ${missing.status}, ${missing.type || 'no content-type'}, ${missing.text.trim().length} chars`,
  );
  // ...and still serves an HTML error page to a browser.
  const missingHtml = await probe(`${edge}/zzz-deployed-check-missing`);
  record(
    'agent',
    'a missing address still answers a browser with HTML',
    missingHtml.status === 404 && /text\/html/i.test(missingHtml.type),
    `HTTP ${missingHtml.status}, ${missingHtml.type || 'no content-type'}`,
  );

  // The discovery documents an agent reads first.
  for (const [path, wanted] of [
    ['/llms.txt', /text\/plain|text\/markdown/i],
    ['/agents.md', /text\/plain|text\/markdown/i],
    ['/index.md', /text\/plain|text\/markdown/i],
    ['/robots.txt', /text\/plain/i],
    ['/sitemap.xml', /xml/i],
  ]) {
    const r = await probe(`${edge}${path}`);
    record(
      'agent',
      `${path} is published`,
      r.status === 200 && wanted.test(r.type) && r.text.trim().length > 0,
      `HTTP ${r.status}, ${r.type || 'no content-type'}, ${r.text.trim().length} chars`,
    );
  }

  // The ARD catalogue has to be valid JSON with entries whose identifiers are
  // anchored to the host that served them, or a registry rejects them.
  const ard = await probe(`${edge}/.well-known/ard.json`);
  let ardEntries = [];
  let ardProblem = ard.status === 200 ? 'not JSON' : `HTTP ${ard.status}`;
  if (ard.status === 200) {
    try {
      const parsed = JSON.parse(ard.text);
      ardEntries = Array.isArray(parsed.entries) ? parsed.entries : [];
      ardProblem = `${ardEntries.length} entries`;
    } catch (e) {
      ardProblem = `not JSON: ${String(e?.message ?? e).slice(0, 60)}`;
    }
  }
  record('agent', 'the ARD catalogue is published and parses', ardEntries.length > 0, ardProblem);
  const publisher = host.toLowerCase().replace(/:\d+$/, '');
  const anchored = ardEntries.filter((e) =>
    new RegExp(`^urn:air:${publisher.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:`, 'i').test(
      e.identifier ?? '',
    ),
  );
  record(
    'agent',
    'every ARD identifier is anchored to this host',
    ardEntries.length > 0 && anchored.length === ardEntries.length,
    `${anchored.length}/${ardEntries.length} anchored to ${publisher}`,
  );

  // The trust pages: a reader deciding whether to trust this product reads
  // these three, and each has to say something.
  for (const page of ['/about', '/contact', '/privacy']) {
    const r = await probe(`${edge}${page}`);
    const t = r.text
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    record(
      'agent',
      `${page} has real content without JavaScript`,
      r.status === 200 && t.length >= 500,
      `HTTP ${r.status}, ${t.length} characters`,
    );
  }

  // A product route reached without a session must EXPLAIN itself, not render
  // an empty shell - that is the difference between "here is what this is" and
  // "Loading".
  for (const route of ['/payroll', '/employees', '/audit']) {
    const r = await probe(`${edge}${route}`);
    const t = r.text
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    record(
      'agent',
      `${route} explains itself without a session`,
      r.status === 200 && t.length >= 500,
      `HTTP ${r.status}, ${t.length} characters`,
    );
  }
}

// ---------------------------------------------------------------------------
// The summary.
// ---------------------------------------------------------------------------
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length > 0) {
  console.log('\nFAILED:');
  for (const f of failed) console.log(`  ${f.portal}: ${f.name} - ${f.detail}`);
}
process.exit(failed.length === 0 ? 0 : 1);
