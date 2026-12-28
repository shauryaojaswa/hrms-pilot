// Real-money payroll integrity suite (new test categories not previously covered):
//  A. Independent statutory oracle (PF/EPS/EPF/EDLI/admin, ESI, PT-KA, TDS NEW/OLD) on April 2026
//  B. Maker-checker approval & lock lifecycle with a SECOND temporary operator user
//  C. Bank disbursement saga: generate/guards/feature-flag/maker-checker send/partial+full confirm/return
//  D. Multi-month YTD TDS continuity (April -> May) with salary revision + one-time bonus/deduction
//  E. Concurrency races: parallel approve, parallel lock, parallel bank-file generate, parallel one-time entries
//  F. Effective-dated statutory rule change: PF ceiling 15k (Apr) -> 25k (Dec 17 Sep 2026 revision) + KA LWF in Dec
//  G. Ground-truth DB checks: payment_obligations, tds_ledger, audit_log
// All inside a brand-new temp company + temp approver, purged in finally.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { chromium } = require('/tmp/qa-deps/node_modules/playwright');

const BASE = 'https://hrlance.in';
const OUT = process.env.QA_OUT_DIR || path.join(__dirname, 'out');
const WORK = process.env.QA_WORKDIR || path.join(__dirname, 'work');
fs.mkdirSync(OUT, { recursive: true });
fs.mkdirSync(WORK, { recursive: true });
const USER = 'amit@hrlance.in';
const PASS = process.env.QA_LOGIN_PASS;
const SUFFIX = String(Date.now()).slice(-6);
const TENANT_NAME = `QA Money Oracle ${SUFFIX}`;
const APPROVER_EMAIL = `qa-money-approver-${SUFFIX}@example.com`;
const APPROVER_NAME = 'QA Money Oracle Approver (Temporary)';

const state = { tenantId: null, tenantName: TENANT_NAME, approverEmail: APPROVER_EMAIL, approverSub: null, poolId: null };
const stateFile = path.join(OUT, 'state.json');
function saveState() { try { fs.writeFileSync(stateFile, JSON.stringify(state, null, 2), { mode: 0o600 }); } catch {} }
const report = { environment: 'LIVE https://hrlance.in money-integrity oracle suite', startedAt: new Date().toISOString(), checks: [], notes: {} };
function sanitize(v) {
  return JSON.parse(JSON.stringify(v ?? null, (_k, val) => typeof val === 'string' ? val.replace(/\b\d{12}\b/g, '<12D>').replace(/\b[A-Z]{5}\d{4}[A-Z]\b/g, '<PAN>') : val));
}
function check(name, pass, detail = {}) {
  report.checks.push({ name, pass: !!pass, detail: sanitize(detail) });
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}`, JSON.stringify(sanitize(detail)).slice(0, 460));
  try { fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2)); } catch {}
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// â”€â”€ AWS + db-tools helper â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
function awsJson(args, obj) {
  const regionArgs = [...args, '--region', 'ap-south-1', '--output', 'json'];
  if (obj !== undefined) {
    const f = path.join(WORK, `aws-in-${Date.now()}-${Math.floor(Math.random() * 1e6)}.json`);
    fs.writeFileSync(f, JSON.stringify(obj), { mode: 0o600 });
    try {
      const out = execFileSync('aws', [...regionArgs, '--cli-input-json', `file://${f}`], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 120000 });
      return out.trim() ? JSON.parse(out) : null;
    } finally { try { fs.unlinkSync(f); } catch {} }
  }
  const out = execFileSync('aws', regionArgs, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 120000 });
  return out.trim() ? JSON.parse(out) : null;
}
let _dbInfra = null;
function loadDbInfra() {
  if (_dbInfra) return _dbInfra;
  const buckets = (awsJson(['s3api', 'list-buckets']).Buckets || []).map((b) => b.Name).filter((n) => n.includes('tfstate'));
  for (const b of buckets) {
    const keys = (awsJson(['s3api', 'list-objects-v2', '--bucket', b]).Contents || []).map((o) => o.Key).filter((k) => k.endsWith('.tfstate'));
    for (const k of keys) {
      try {
        const f = path.join(WORK, 'st.json');
        execFileSync('aws', ['s3api', 'get-object', '--bucket', b, '--key', k, f, '--region', 'ap-south-1'], { stdio: 'ignore' });
        const st = JSON.parse(fs.readFileSync(f, 'utf8'));
        fs.unlinkSync(f);
        const o = st.outputs || {};
        if (o.ecs_cluster_name?.value === 'hrms-prod-cluster') {
          _dbInfra = { dbSg: o.pgbouncer_security_group_id?.value, subnets: o.private_subnet_ids?.value, dbTdArn: o.db_tools_task_definition_arn?.value, logGroup: o.api_log_group_name?.value };
          return _dbInfra;
        }
      } catch {}
    }
  }
  throw new Error('prod tfstate outputs not found');
}
let _apiTd = null;
function getApiTaskDef() {
  if (_apiTd) return _apiTd;
  const apiSvc = awsJson(['ecs', 'describe-services', '--cluster', 'hrms-prod-cluster', '--services', 'api']).services[0];
  _apiTd = awsJson(['ecs', 'describe-task-definition', '--task-definition', apiSvc.taskDefinition]).taskDefinition;
  return _apiTd;
}
async function runDbScript(label, scriptBody, envPairs) {
  const infra = loadDbInfra();
  const apiTd = getApiTaskDef();
  const dbTd = awsJson(['ecs', 'describe-task-definition', '--task-definition', infra.dbTdArn]).taskDefinition;
  const dbCont = dbTd.containerDefinitions.find((c) => c.name === 'db-tools');
  const streamPrefix = dbCont?.logConfiguration?.options?.['awslogs-stream-prefix'] || 'db-tools';
  const logGroup = dbCont?.logConfiguration?.options?.['awslogs-group'] || infra.logGroup;
  const wrapped = `
    (async () => {
      const { createRequire } = require('node:module');
      let pg = null;
      const candidates = [process.cwd(), process.cwd() + '/db', '/app', '/app/db', '/usr/src/app', '/usr/src/app/db'];
      for (const base of candidates) { try { pg = createRequire(base + '/package.json')('pg'); break; } catch {} }
      if (!pg) { try { pg = require('pg'); } catch {} }
      if (!pg) throw new Error('pg not found');
      const PgMod = pg.Client ? pg : (pg.default || pg);
      const client = new PgMod.Client({ connectionString: process.env.DIRECT_DATABASE_URL || process.env.DATABASE_URL });
      await client.connect();
      try { ${scriptBody} } finally { await client.end(); }
    })().catch((e) => { console.error('DB_SCRIPT_ERR ' + String(e && e.message || e).slice(0, 400)); process.exit(1); });
  `;
  const liveApiImage = apiTd.containerDefinitions.find((c) => c.name === 'api').image;
  const allowedKeys = ['family', 'taskRoleArn', 'executionRoleArn', 'networkMode', 'containerDefinitions', 'volumes', 'placementConstraints', 'requiresCompatibilities', 'cpu', 'memory', 'pidMode', 'ipcMode', 'proxyConfiguration', 'inferenceAccelerators', 'ephemeralStorage', 'runtimePlatform'];
  const tdPayload = {};
  for (const k of allowedKeys) if (dbTd[k] !== undefined && dbTd[k] !== null) tdPayload[k] = structuredClone(dbTd[k]);
  const mc = tdPayload.containerDefinitions.find((c) => c.name === 'db-tools');
  mc.image = liveApiImage;
  const apiCont = apiTd.containerDefinitions.find((c) => c.name === 'api');
  for (const s of (apiCont.secrets || [])) {
    if (s.name === 'DIRECT_DATABASE_URL' && !(mc.secrets || []).some((x) => x.name === 'DIRECT_DATABASE_URL')) mc.secrets = [...(mc.secrets || []), s];
  }
  for (const e of (apiCont.environment || [])) {
    if (e.name === 'DIRECT_DATABASE_URL' && !(mc.environment || []).some((x) => x.name === 'DIRECT_DATABASE_URL')) mc.environment = [...(mc.environment || []), e];
  }
  const reg = awsJson(['ecs', 'register-task-definition'], tdPayload);
  const tempTdArn = reg.taskDefinition.taskDefinitionArn;
  try {
    const started = awsJson(['ecs', 'run-task'], {
      cluster: 'hrms-prod-cluster', launchType: 'FARGATE', taskDefinition: tempTdArn, startedBy: 'qa-money-oracle', count: 1,
      networkConfiguration: { awsvpcConfiguration: { subnets: infra.subnets, securityGroups: [infra.dbSg], assignPublicIp: 'DISABLED' } },
      overrides: { containerOverrides: [{ name: 'db-tools', command: ['node', '-e', wrapped], environment: Object.entries(envPairs || {}).map(([name, value]) => ({ name, value: String(value) })) }] },
    });
    if (!started.tasks?.length) throw new Error(`${label} run-task failed: ` + JSON.stringify(started.failures || {}).slice(0, 200));
    const taskArn = started.tasks[0].taskArn;
    const taskId = taskArn.split('/').pop();
    const deadline = Date.now() + 8 * 60 * 1000;
    while (Date.now() < deadline) {
      await sleep(8000);
      const d = awsJson(['ecs', 'describe-tasks', '--cluster', 'hrms-prod-cluster', '--tasks', taskArn]);
      const t = d.tasks?.[0];
      if (t && t.lastStatus === 'STOPPED') {
        const c = (t.containers || []).find((x) => x.name === 'db-tools') || {};
        let logs = '';
        for (let tries = 0; tries < 15; tries++) {
          await sleep(tries === 0 ? 3000 : 4000);
          try {
            const res = awsJson(['logs', 'filter-log-events', '--log-group-name', logGroup, '--log-stream-names', `${streamPrefix}/db-tools/${taskId}`, '--start-from-head', '--limit', '500']);
            logs = (res.events || []).map((e) => e.message).join('\n');
            if (logs.includes('__QA_DB_DONE__') || logs.includes('DB_SCRIPT_ERR')) break;
          } catch {}
        }
        if (c.exitCode !== 0) throw new Error(`${label} db task exitCode=${c.exitCode}: ${logs.slice(-400)}`);
        return logs;
      }
    }
    throw new Error(label + ' db task timed out');
  } finally {
    try { awsJson(['ecs', 'deregister-task-definition'], { taskDefinition: tempTdArn }); } catch {}
  }
}
function parseMarker(logs, marker) {
  const m = logs.match(new RegExp(marker + ' (\\{[^\\n]*\\})'));
  return m ? JSON.parse(m[1]) : null;
}

// â”€â”€ Oracle math (in paise, integer) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
function rateRoundRupee(wagePaise, num, den) {
  // round(wage * num/den) to nearest rupee HALF_UP. wage in paise.
  return Math.floor((wagePaise * num + den * 50) / (den * 100)) * 100;
}
function rateCeilRupee(wagePaise, num, den) {
  return Math.ceil((wagePaise * num) / (den * 100)) * 100;
}
function pfOracle(basicPaise, ceilingPaise, epsEligible) {
  const cw = Math.min(basicPaise, ceilingPaise);
  const emp = rateRoundRupee(cw, 12, 100);
  const eps = epsEligible ? Math.min(rateRoundRupee(Math.min(basicPaise, ceilingPaise), 833, 10000), emp) : 0;
  const edli = rateRoundRupee(cw, 5, 1000);
  const admin = rateRoundRupee(cw, 5, 1000);
  return { employee: emp, erTotal: emp, eps, epfShare: emp - eps, edli, admin };
}
function esiOracle(wagePaise, applicable) {
  if (!applicable) return { ee: 0, er: 0 };
  return { ee: rateCeilRupee(wagePaise, 75, 10000), er: rateCeilRupee(wagePaise, 325, 10000) };
}

function expectedLinesFor(emp, opts) {
  // opts: { ceiling, esiApplicable, pt, lwfEmp, lwfEr, tds }
  const basicPaise = emp.basicPaise ?? emp.basic;
  const pf = pfOracle(basicPaise, opts.ceiling, emp.pfEps);
  const esi = esiOracle(basicPaise, opts.esiApplicable);
  // Employer provisions on monthly runs (policy defaults 4.81% gratuity; 8.33% bonus on wages <= 21,000 capped at 7,000)
  const gratuityProvision = Math.floor((basicPaise * 481 + 5000) / 10000);
  const bonusProvision = basicPaise <= 2100000 ? Math.floor((Math.min(basicPaise, 700000) * 833 + 5000) / 10000) : 0;
  const out = {
    PF_EMPLOYEE: pf.employee, PF_EMPLOYER_EPS: pf.eps, PF_EMPLOYER_EPF: pf.epfShare, EDLI: pf.edli, PF_ADMIN: pf.admin,
    ESI_EMPLOYEE: esi.ee, ESI_EMPLOYER: esi.er, PT: opts.pt, LWF_EMPLOYEE: opts.lwfEmp, LWF_EMPLOYER: opts.lwfEr, TDS: opts.tds,
    GRATUITY_PROVISION: gratuityProvision, BONUS_PROVISION: bonusProvision,
  };
  return { lines: out, pf, esi };
}

// â”€â”€ Playwright login â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
async function loginContext(browser, username, password) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  ctx.setDefaultTimeout(35000);
  const page = await ctx.newPage();
  page.on('dialog', (d) => d.accept().catch(() => undefined));
  let okCog = false;
  for (let a = 1; a <= 4 && !okCog; a++) {
    await page.goto(BASE + '/login', { waitUntil: 'networkidle', timeout: 45000 }).catch(() => undefined);
    await sleep(1400);
    await page.getByText('Continue with your work account').first().click({ timeout: 10000 }).catch(() => undefined);
    try { await page.waitForURL((u) => u.hostname.includes('amazoncognito.com'), { timeout: 15000 }); okCog = true; } catch {}
  }
  if (!okCog) throw new Error('Cognito login page not reached for ' + username);
  await page.locator('input[name="username"]:visible').first().fill(username);
  await page.locator('input[name="password"]:visible').first().fill(password);
  await page.locator('input[name="signInSubmitButton"]:visible, input[type="submit"]:visible').first().click();
  await page.waitForURL((u) => u.hostname === 'hrlance.in' && u.pathname !== '/login' && !u.pathname.startsWith('/v1/auth/callback'), { timeout: 60000 });
  return { ctx, page };
}
function mkApi(ctx) {
  return async function api(method, p, body, opts = {}) {
    const headers = {};
    if (method !== 'GET') { headers.origin = BASE; headers.referer = BASE + '/'; headers['content-type'] = 'application/json'; }
    const r = await ctx.request.fetch(BASE + p, { method, headers, data: body !== undefined ? JSON.stringify(body) : undefined, failOnStatusCode: false, timeout: opts.timeout || 120000 });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    return { status: r.status(), json, text, headers: r.headers() };
  };
}
const msg = (r) => (r.json && (r.json.message || r.json.error)) || String(r.text || '').slice(0, 200);

(async () => {
  let browser = null;
  try {
    browser = await chromium.launch({ headless: true, args: ['--disable-dev-shm-usage'] });

    // â”€â”€ Phase 0: AWS setup â€“ pool ID, temp approver user â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
    const apiTd = getApiTaskDef();
    const apiEnv = apiTd.containerDefinitions.find((c) => c.name === 'api').environment || [];
    const poolId = apiEnv.find((e) => e.name === 'COGNITO_USER_POOL_ID')?.value;
    if (!poolId) throw new Error('COGNITO_USER_POOL_ID missing');
    state.poolId = poolId;
    saveState();
    const approverPw = 'Qa!' + crypto.randomBytes(9).toString('base64url') + '9Z';
    try {
      awsJson(['cognito-idp', 'admin-create-user'], {
        UserPoolId: poolId, Username: APPROVER_EMAIL, TemporaryPassword: 'Tmp!' + crypto.randomBytes(8).toString('base64url') + '8a', MessageAction: 'SUPPRESS',
        UserAttributes: [{ Name: 'email', Value: APPROVER_EMAIL }, { Name: 'email_verified', Value: 'true' }, { Name: 'name', Value: 'QA Money Oracle Approver' }],
      });
      awsJson(['cognito-idp', 'admin-set-user-password'], { UserPoolId: poolId, Username: APPROVER_EMAIL, Password: approverPw, Permanent: true });
      const u = awsJson(['cognito-idp', 'admin-get-user'], { UserPoolId: poolId, Username: APPROVER_EMAIL });
      const attrs = Object.fromEntries((u.UserAttributes || []).map((a) => [a.Name, a.Value]));
      state.approverSub = attrs.sub || null;
      saveState();
      check('setup.approverCognitoUserCreatedConfirmed', u.UserStatus === 'CONFIRMED' && u.Enabled === true && !!state.approverSub, { userStatus: u.UserStatus, enabled: u.Enabled });
    } catch (e) {
      check('setup.approverCognitoUserCreatedConfirmed', false, { error: String(e.message).slice(0, 200) });
      throw e;
    }

    // â”€â”€ Phase 1: login as amit, create temp company via platform API â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
    const { ctx: ctxAmit } = await loginContext(browser, USER, PASS);
    const apiAmit = mkApi(ctxAmit);
    const me0 = await apiAmit('GET', '/v1/auth/me');
    check('login.amitLoginAndOperatorSessionOk', me0.status === 200 && !!me0.json?.tenantId, { status: me0.status });

    const created = await apiAmit('POST', '/v1/platform/tenants', {
      name: TENANT_NAME, legalEntityName: TENANT_NAME + ' Pvt Ltd', states: ['KA'], payrollStartDate: '2026-04-01',
    });
    state.tenantId = created.json?.tenantId || null;
    saveState();
    if (!state.tenantId) throw new Error('tenant create failed: ' + created.status + ' ' + msg(created));
    const sw = await apiAmit('POST', '/v1/auth/switch-tenant', { tenantId: state.tenantId });
    const me1 = await apiAmit('GET', '/v1/auth/me');
    check('setup.tempCompanyCreatedInKAAndEntered', sw.status < 400 && me1.json?.tenantId === state.tenantId, { tenantId: state.tenantId, switchStatus: sw.status, entered: me1.json?.tenantId === state.tenantId });

    const locs = await apiAmit('GET', '/v1/work-locations');
    const locsArr = Array.isArray(locs.json) ? locs.json : (locs.json?.items || []);
    const locKa = locsArr.find((l) => l.stateCode === 'KA') || locsArr[0];
    if (!locKa) throw new Error('no work location returned: ' + locs.status + ' ' + locs.text.slice(0, 120));
    const locationId = locKa.id;

    const gen = await apiAmit('POST', '/v1/payroll/cycles/periods/generate', { from: '2026-04-01', to: '2026-12-31' });
    check('setup.payrollPeriodsGeneratedAprToDec', gen.status < 400 && (gen.json?.storedCount ?? 0) >= 9, { status: gen.status, storedCount: gen.json?.storedCount, skippedCount: gen.json?.skippedCount });

    // â”€â”€ Phase 2: DB â€“ bind approver operator to temp company; verify login â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
    const bindLogs = await runDbScript('insert-approver-operator', `
      const roles = ['hr.view','hr.write','payroll.view','payroll.run','payroll.approve','payroll.rules.publish','payroll.export','payroll.bank'];
      const op = await client.query("INSERT INTO platform_operators (cognito_sub, email, display_name, status) VALUES ($1,$2,$3,'ACTIVE') ON CONFLICT (cognito_sub) DO UPDATE SET email=EXCLUDED.email, display_name=EXCLUDED.display_name, status='ACTIVE' RETURNING id", [process.env.APPROVER_SUB, process.env.APPROVER_EMAIL, 'QA Money Oracle Approver (Temporary)']);
      await client.query('SELECT app_operator_bind_tenant($1, $2, $3, $4)', [op.rows[0].id, process.env.TENANT_ID, roles, null]);
      console.log('APPROVER_OPERATOR_ID=' + op.rows[0].id);
      console.log('__QA_DB_DONE__');
    `, { APPROVER_SUB: state.approverSub, APPROVER_EMAIL, TENANT_ID: state.tenantId });
    const operatorId = (bindLogs.match(/APPROVER_OPERATOR_ID=([0-9a-f-]{36})/) || [])[1] || null;

    const { ctx: ctxAppr } = await loginContext(browser, APPROVER_EMAIL, approverPw);
    const apiAppr = mkApi(ctxAppr);
    let apprMe = await apiAppr('GET', '/v1/auth/me');
    if (apprMe.json?.tenantId !== state.tenantId) {
      await apiAppr('POST', '/v1/auth/switch-tenant', { tenantId: state.tenantId });
      apprMe = await apiAppr('GET', '/v1/auth/me');
    }
    check('setup.approverOperatorBoundAndLoggedInSecondUser', !!operatorId && apprMe.status === 200 && apprMe.json?.tenantId === state.tenantId && apprMe.json?.userId !== me1.json?.userId, { operatorId, approverTenant: apprMe.json?.tenantId === state.tenantId, differentUserFromPreparer: apprMe.json?.userId !== me1.json?.userId });

    // â”€â”€ Phase 3: employees, salary versions, TDS declarations, attendance â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
    const EMPS = [
      { code: 'MO-01', name: 'Oracle Person 01', basic: 2000000, esi: true, pfEps: true, regime: 'NEW', dob: '1990-01-15', gender: 'FEMALE' },
      { code: 'MO-02', name: 'Oracle Person 02', basic: 3000000, esi: false, pfEps: true, regime: 'NEW', dob: '1988-02-20', gender: 'MALE' },
      { code: 'MO-03', name: 'Oracle Person 03', basic: 15000000, esi: false, pfEps: true, regime: 'NEW', dob: '1985-03-10', gender: 'MALE' },
      { code: 'MO-04', name: 'Oracle Person 04', basic: 8000000, esi: false, pfEps: true, regime: 'OLD', dob: '1982-04-05', gender: 'MALE' },
      { code: 'MO-05', name: 'Oracle Person 05', basic: 1500000, esi: true, pfEps: true, regime: 'NEW', dob: '1995-05-12', gender: 'FEMALE' },
      { code: 'MO-06', name: 'Oracle Person 06', basic: 2500000, esi: false, pfEps: true, regime: 'NEW', dob: '1991-06-18', gender: 'MALE' },
      { code: 'MO-07', name: 'Oracle Person 07', basic: 4000000, esi: false, pfEps: true, regime: 'NEW', dob: '1960-07-01', gender: 'MALE' },
    ];
    const empIds = {};
    let empCreateOk = 0;
    for (let i = 0; i < EMPS.length; i++) {
      const e = EMPS[i];
      const pan = 'AAAPZ' + String(1001 + i) + 'A';
      const uan = '99000000' + String(10 + i).padStart(4, '0');
      const r = await apiAmit('POST', '/v1/employees', {
        employeeCode: e.code, fullName: e.name, email: `${e.code.toLowerCase()}@money-oracle.invalid`, dateOfBirth: e.dob, gender: e.gender,
        dateOfJoining: '2020-01-01', status: 'ACTIVE', locationId, pan, uan,
        statutoryFlags: { pf: true, pfEps: e.pfEps, esi: e.esi, gratuityEligible: true, bonusDaysWorkedInYear: 240 },
      });
      if (r.status === 201 && r.json?.id) { empIds[e.code] = r.json.id; empCreateOk++; }
      else report.notes[`empCreate_${e.code}`] = { status: r.status, msg: msg(r).slice(0, 200) };
    }
    check('setup.sevenSyntheticEmployeesCreatedActive', empCreateOk === 7, { created: empCreateOk, ids: Object.fromEntries(Object.entries(empIds).map(([k, v]) => [k, v.slice(0, 8) + 'â€¦'])) });
    if (empCreateOk !== 7) throw new Error('employee creation incomplete: ' + JSON.stringify(report.notes).slice(0, 300));

    let svOk = 0;
    for (const e of EMPS) {
      const r = await apiAmit('POST', `/v1/employees/${empIds[e.code]}/salary-versions`, {
        ctcPaise: String(e.basic * 12), validFrom: '2026-04-01',
        components: {
          components: [{ code: 'BASIC', name: 'Basic', kind: 'EARNING', source: 'FIXED', rounding: 'PAISE_HALF_UP', prorate: true, balancing: false, character: 'BASIC', exemptUnder: 'NONE' }],
          monthly: { BASIC: String(e.basic) },
        },
      });
      if (r.status === 201 || r.status === 200) svOk++;
      else report.notes[`sv_${e.code}`] = { status: r.status, msg: msg(r).slice(0, 200) };
    }
    check('setup.salaryVersionsCreatedBasicOnly', svOk === 7, { created: svOk });

    let tdsDeclOk = 0; const tdsDeclErr = [];
    for (const e of EMPS) {
      const r = await apiAmit('POST', `/v1/employees/${empIds[e.code]}/tds-declaration`, {
        regime: e.regime, financialYear: '2026-27', validFrom: '2026-04-01', childrenCount: 0,
        section80CPaise: e.code === 'MO-04' ? '15000000' : '0',
      });
      if (r.status === 201 || r.status === 200) tdsDeclOk++; else tdsDeclErr.push({ emp: e.code, status: r.status, msg: msg(r).slice(0, 140) });
    }
    check('setup.tdsDeclarationsRecordedBackdated20260401OldRegime80CAndNewRegime', tdsDeclOk === 7, { created: tdsDeclOk, errors: tdsDeclErr.slice(0, 3) });

    // Attendance: Apr 2026 (30), May 2026 (31), Dec 2026 (31) â€” all PRESENT
    const attDays = [];
    for (const e of EMPS) {
      const id = empIds[e.code];
      for (const [ym, days] of [['2026-04', 30], ['2026-05', 31], ['2026-12', 31]]) {
        for (let d = 1; d <= days; d++) attDays.push({ employeeId: id, date: `${ym}-${String(d).padStart(2, '0')}`, status: 'PRESENT', workedMinutes: 480, otMinutes: 0 });
      }
    }
    const attRes = await apiAmit('POST', '/v1/attendance/days', { days: attDays }, { timeout: 120000 });
    check('setup.attendanceRecordedAprMayDecForAll7', attRes.status === 200 || attRes.status === 201, { status: attRes.status, rows: attDays.length, msg: attRes.status >= 400 ? msg(attRes).slice(0, 160) : undefined });

    // Bank accounts: valid directory IFSCs; invalid IFSC rejected; self-approval refused
    const bankAccIds = {};
    let baCreated = 0;
    for (let i = 0; i < EMPS.length; i++) {
      const e = EMPS[i];
      const r = await apiAmit('POST', `/v1/employees/${empIds[e.code]}/bank-accounts`, {
        accountHolder: e.name, accountNumber: '5001000000' + (i + 1), ifsc: 'HDFC000000' + (i + 1), bankName: 'HDFC Bank', isPrimary: true,
      });
      if ((r.status === 201 || r.status === 200) && r.json?.id) { bankAccIds[e.code] = r.json.id; baCreated++; }
      else report.notes[`bankAcc_${e.code}`] = { status: r.status, msg: msg(r).slice(0, 160) };
    }
    check('bank.syntheticAccountsCreatedPendingApprovalWithRealIfsc', baCreated === 7, { created: baCreated });

    const badIfsc = await apiAmit('POST', `/v1/employees/${empIds['MO-01']}/bank-accounts`, {
      accountHolder: 'Oracle Person 01', accountNumber: '5001999999', ifsc: 'HDFC0009999', bankName: 'HDFC Bank', isPrimary: false,
    });
    check('bank.invalidIfscRejectedBeforeAnyPaymentFile', badIfsc.status === 400, { status: badIfsc.status, msg: msg(badIfsc).slice(0, 160) });

    const extraAcc = await apiAmit('POST', `/v1/employees/${empIds['MO-01']}/bank-accounts`, {
      accountHolder: 'Oracle Person 01', accountNumber: '5001888888', ifsc: 'HDFC0000008', bankName: 'HDFC Bank', isPrimary: false,
    });
    const selfApproveAcc = await apiAmit('POST', `/v1/employees/${empIds['MO-01']}/bank-accounts/${extraAcc.json?.id}/approve`, {});
    check('bank.accountMakerCheckerRefusesSelfApproval', selfApproveAcc.status === 400 && /different user/i.test(msg(selfApproveAcc)), { status: selfApproveAcc.status, msg: msg(selfApproveAcc).slice(0, 160) });

    let baApproved = 0;
    for (const e of EMPS) {
      const r = await apiAppr('POST', `/v1/employees/${empIds[e.code]}/bank-accounts/${bankAccIds[e.code]}/approve`, {});
      if (r.status < 400) baApproved++;
      else report.notes[`bankAppr_${e.code}`] = { status: r.status, msg: msg(r).slice(0, 160) };
    }
    check('bank.approverActivatesAllSevenAccounts', baApproved === 7, { approved: baApproved });

    // â”€â”€ Phase 4: April 2026 run + independent statutory oracle â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
    const aprRun = await apiAmit('POST', '/v1/payroll/runs?sync=true', {
      period: { periodStart: '2026-04-01', periodEnd: '2026-04-30', financialYear: '2026-27' }, employeeIds: EMPS.map((e) => empIds[e.code]),
    }, { timeout: 180000 });
    const aprRunId = aprRun.json?.runId || aprRun.json?.id || null;
    if (!aprRunId || (aprRun.status !== 200 && aprRun.status !== 201)) {
      check('april.runComputed', false, { status: aprRun.status, msg: msg(aprRun).slice(0, 200) });
      throw new Error('April run did not compute: ' + aprRun.status + ' ' + msg(aprRun).slice(0, 200));
    }
    const aprDetRes = await apiAmit('GET', `/v1/payroll/runs/${aprRunId}`);
    const aprDet = aprDetRes.json;
    const aprResults = aprDet?.results || [];
    const aprLines = aprDet?.lines || [];

    // Cross-foot all results & sum to totals
    let aprCf = 0; let aprSumNet = 0n; let aprSumGross = 0n; let aprSumDed = 0n; let aprSumEr = 0n;
    for (const r of aprResults) {
      const g = BigInt(String(r.grossPaise || '0')); const d = BigInt(String(r.employeeDeductionsPaise || '0')); const n = BigInt(String(r.netPaise || '0'));
      if (g - d === n) aprCf++;
      aprSumNet += n; aprSumGross += g; aprSumDed += d; aprSumEr += BigInt(String(r.employerContributionsPaise || '0'));
    }
    const aprRunSummary = aprDet?.run || {};
    check('april.runComputedAll7CrossFootSumsMatch', aprRunSummary.status === 'COMPUTED' && aprResults.length === 7 && aprCf === 7 && String(aprSumNet) === String(aprRunSummary.totalNetPaise) && String(aprSumGross) === String(aprRunSummary.totalGrossPaise) && String(aprSumDed) === String(aprRunSummary.totalDeductionsPaise), {
      runId: aprRunId, status: aprRunSummary.status, results: aprResults.length, crossFootOk: aprCf, totalGrossPaise: aprRunSummary.totalGrossPaise, totalDeductionsPaise: aprRunSummary.totalDeductionsPaise, totalNetPaise: aprRunSummary.totalNetPaise,
    });

    // Build per-employee line map from DB rows
    const lineMapFor = (lines) => {
      const m = new Map();
      for (const l of lines) {
        const key = l.employee_id;
        if (!m.has(key)) m.set(key, {});
        const code = l.component_code;
        m.get(key)[code] = (m.get(key)[code] || 0n) + BigInt(String(l.amount_paisa || '0'));
      }
      return m;
    };
    const sumLine = (empMap, code) => empMap[code] ?? 0n;
    // April expectations (PF ceiling 15,000 valid until 16 Sep 2026; KA PT: 200 if gross>=25000 & age<60; LWF only December; TDS as hand-computed from FY2026-27 slabs)
    const APR_CEIL = 1500000;
    const APR_PT = { 'MO-01': 0, 'MO-02': 20000, 'MO-03': 20000, 'MO-04': 20000, 'MO-05': 0, 'MO-06': 20000, 'MO-07': 0 };
    const APR_TDS = { 'MO-01': 0, 'MO-02': 0, 'MO-03': 1256700, 'MO-04': 558700, 'MO-05': 0, 'MO-06': 0, 'MO-07': 0 };
    const aprExp = {};
    let aprOracleMismatches = [];
    for (const e of EMPS) {
      const exp = expectedLinesFor(e, { ceiling: APR_CEIL, esiApplicable: e.esi, pt: APR_PT[e.code], lwfEmp: 0, lwfEr: 0, tds: APR_TDS[e.code] });
      aprExp[e.code] = exp.lines;
    }
    const aprLineMaps = lineMapFor(aprLines);
    const aprCheck = (phaseName) => {
      const mism = [];
      for (const e of EMPS) {
        const id = empIds[e.code];
        const got = aprLineMaps.get(id) || {};
        for (const [code, want] of Object.entries(aprExp[e.code])) {
          if (want === 0) continue; // zero-amount lines may be omitted
          const g = sumLine(got, code);
          if (g !== BigInt(want)) mism.push({ emp: e.code, code, want: String(want), got: String(g) });
        }
        // Absence checks: no LWF in April, ESI must be absent/zero for non-ESI employees, TDS absent/0 for zero-TDS emps
        if (sumLine(got, 'LWF_EMPLOYEE') !== 0n) mism.push({ emp: e.code, code: 'LWF_EMPLOYEE', want: '0', got: String(sumLine(got, 'LWF_EMPLOYEE')) });
        if (sumLine(got, 'LWF_EMPLOYER') !== 0n) mism.push({ emp: e.code, code: 'LWF_EMPLOYER', want: '0', got: String(sumLine(got, 'LWF_EMPLOYER')) });
        if (APR_TDS[e.code] === 0 && sumLine(got, 'TDS') !== 0n) mism.push({ emp: e.code, code: 'TDS', want: '0', got: String(sumLine(got, 'TDS')) });
        if (!e.esi && sumLine(got, 'ESI_EMPLOYEE') !== 0n) mism.push({ emp: e.code, code: 'ESI_EMPLOYEE', want: '0', got: String(sumLine(got, 'ESI_EMPLOYEE')) });
        // Net identity: gross - (PF_EMPLOYEE + ESI_EMPLOYEE + PT + LWF_EMPLOYEE + TDS) must equal stored net (BASIC-only structure)
        const r = aprResults.find((x) => x.employeeId === id);
        if (r) {
          const deductions = sumLine(got, 'PF_EMPLOYEE') + sumLine(got, 'ESI_EMPLOYEE') + sumLine(got, 'PT') + sumLine(got, 'LWF_EMPLOYEE') + sumLine(got, 'TDS');
          if (BigInt(String(r.grossPaise)) - deductions !== BigInt(String(r.netPaise))) mism.push({ emp: e.code, code: 'NET_IDENTITY', want: String(BigInt(String(r.grossPaise)) - deductions), got: String(r.netPaise) });
        }
      }
      return mism;
    };
    aprOracleMismatches = aprCheck('april');
    check('april.statutoryOracleExact_PF_EPS_EPF_EDLI_ADMIN_ESI_PT_TDS_NoLWF', aprOracleMismatches.length === 0, {
      mismatches: aprOracleMismatches.slice(0, 12), expected: Object.fromEntries(EMPS.map((e) => [e.code, aprExp[e.code]])),
      actualSampleMO03: Object.fromEntries(Object.entries(aprLineMaps.get(empIds['MO-03']) || {}).map(([k, v]) => [k, String(v)])),
      actualSampleMO04: Object.fromEntries(Object.entries(aprLineMaps.get(empIds['MO-04']) || {}).map(([k, v]) => [k, String(v)])),
    });

    // Employer total + PF admin minimum top-up (7 x admin 75 = 525 >= 500 -> no top-up)
    let expEmployerSum = 0n;
    for (const e of EMPS) {
      const x = aprExp[e.code];
      expEmployerSum += BigInt(x.PF_EMPLOYER_EPS) + BigInt(x.PF_EMPLOYER_EPF) + BigInt(x.EDLI) + BigInt(x.PF_ADMIN) + BigInt(x.ESI_EMPLOYER) + BigInt(x.LWF_EMPLOYER) + BigInt(x.GRATUITY_PROVISION) + BigInt(x.BONUS_PROVISION);
    }
    check('april.employerCostMatchesOracleAndNoAdminTopUp', String(expEmployerSum) === String(aprRunSummary.totalEmployerPaise) && BigInt(String(aprRunSummary.pfAdminTopUpPaise || '0')) === 0n, {
      oracleEmployerPaisa: String(expEmployerSum), totalEmployerPaise: aprRunSummary.totalEmployerPaise, pfAdminTopUpPaise: aprRunSummary.pfAdminTopUpPaise,
    });

    // â”€â”€ Phase 5: maker-checker approve & lock lifecycle â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
    const selfAppr = await apiAmit('POST', `/v1/payroll/runs/${aprRunId}/approve`, {});
    check('lifecycle.preparerCannotApproveOwnRun', selfAppr.status === 400 && /different user/i.test(msg(selfAppr)), { status: selfAppr.status, msg: msg(selfAppr).slice(0, 150) });

    const aprWarnCodes = [...new Set((aprRunSummary.warnings || []).map((w) => w.code))];
    const noAck = await apiAppr('POST', `/v1/payroll/runs/${aprRunId}/approve`, {});
    let aprApproved = noAck;
    let ackRequiredObserved = false;
    if (aprWarnCodes.length > 0 && noAck.status === 400 && /acknowledge/i.test(msg(noAck))) {
      ackRequiredObserved = true;
      aprApproved = await apiAppr('POST', `/v1/payroll/runs/${aprRunId}/approve`, { acknowledgedWarnings: aprWarnCodes });
    }
    const aprAfterApprove = await apiAmit('GET', `/v1/payroll/runs/${aprRunId}`);
    check('lifecycle.approverApprovesWithWarningAcknowledgement', aprApproved.status < 400 && aprAfterApprove.json?.run?.status === 'APPROVED' && (aprWarnCodes.length === 0 || ackRequiredObserved), {
      warningCodes: aprWarnCodes, noAckStatus: noAck.status, ackRequiredObserved, approveStatus: aprApproved.status, statusAfter: aprAfterApprove.json?.run?.status,
    });

    const aprLock = await apiAppr('POST', `/v1/payroll/runs/${aprRunId}/lock`, {});
    const aprAfterLock = await apiAmit('GET', `/v1/payroll/runs/${aprRunId}`);
    check('lifecycle.approverLocksRunStatusLocked', aprLock.status < 400 && aprAfterLock.json?.run?.status === 'LOCKED', { lockStatus: aprLock.status, statusAfter: aprAfterLock.json?.run?.status, msg: aprLock.status >= 400 ? msg(aprLock).slice(0, 150) : undefined });

    const lockAgain = await apiAppr('POST', `/v1/payroll/runs/${aprRunId}/lock`, {});
    const approveAgain = await apiAppr('POST', `/v1/payroll/runs/${aprRunId}/approve`, {});
    const dupRun = await apiAmit('POST', '/v1/payroll/runs?sync=true', {
      period: { periodStart: '2026-04-01', periodEnd: '2026-04-30', financialYear: '2026-27' }, employeeIds: [empIds['MO-01']],
    });
    check('lifecycle.lockedRunImmutabilityGuards', lockAgain.status === 400 && approveAgain.status === 400 && (dupRun.status === 400 || dupRun.status === 409), {
      lockAgainStatus: lockAgain.status, approveAgainStatus: approveAgain.status, duplicateRunStatus: dupRun.status, duplicateRunMsg: msg(dupRun).slice(0, 160),
      duplicateRunReturnedSameId: dupRun.json?.runId === aprRunId || undefined,
    });

    // Locked-run exports: no -DRAFT and x-hrms-run-locked: true
    const regFetch = await ctxAmit.request.fetch(BASE + `/v1/payroll/runs/${aprRunId}/register.csv`, { failOnStatusCode: false });
    const regCd = regFetch.headers()['content-disposition'] || '';
    const regLockedHdr = regFetch.headers()['x-hrms-run-locked'] || '';
    const regText = await regFetch.text();
    const regEmpRows = regText.split(/\r?\n/).filter((ln) => /MO-0\d/.test(ln)).length;
    const arcFetch = await ctxAmit.request.fetch(BASE + `/v1/payroll/payslips/archive?runId=${aprRunId}`, { failOnStatusCode: false, timeout: 60000 });
    const arcCd = arcFetch.headers()['content-disposition'] || '';
    check('lifecycle.lockedRunExportsFinalNoDraft', regFetch.status() === 200 && !/draft/i.test(regCd) && regLockedHdr === 'true' && arcFetch.status() === 200 && !/draft/i.test(arcCd) && regEmpRows === 7, {
      registerStatus: regFetch.status(), registerDisposition: regCd.slice(0, 80), xHrmsRunLocked: regLockedHdr, registerEmployeeRows: regEmpRows, payslipArchiveStatus: arcFetch.status(), payslipDisposition: arcCd.slice(0, 80),
    });

    // â”€â”€ Phase 6: bank disbursement saga (April CONFIRMED) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
    const bfGen = await apiAmit('POST', '/v1/bank-files', { runId: aprRunId, format: 'HDFC' });
    const bf = bfGen.json || {};
    const bfLines = bf.lines || [];
    const bfBatch = bf.batch || {};
    const bfNetSum = aprResults.reduce((t, r) => t + BigInt(String(r.netPaise)), 0n);
    const bfLinesSum = bfLines.reduce((t, l) => t + BigInt(String(l.amountPaisa)), 0n);
    const bfLineAmountsMatch = EMPS.every((e) => {
      const r = aprResults.find((x) => x.employeeId === empIds[e.code]);
      const l = bfLines.find((x) => x.employeeId === empIds[e.code]);
      return r && l && String(l.amountPaisa) === String(r.netPaise);
    });
    const bfAccountMasked = bfLines.every((l) => String(l.accountNumberMasked || '').includes('*') || String(l.accountNumberMasked || '').includes('X')) && !JSON.stringify(bfLines).includes('5001000000');
    const bfContent = String(bf.fileContent || '');
    const bfContentLines = bfContent.split('\n').filter((x) => x.length > 0);
    const bfDetailCount = bfContentLines.filter((l) => l.startsWith('D')).length;
    const bfTrailer = bfContentLines.find((l) => l.startsWith('T')) || '';
    const bfHashOk = crypto.createHash('sha256').update(bfContent, 'utf8').digest('hex') === String(bfBatch.fileHash || '');
    check('bank.aprilBankFileGeneratedCorrectControlTotalLinesMaskedHash', (bfGen.status === 200 || bfGen.status === 201) && bfBatch.status === 'GENERATED' && bfLines.length === 7 && bfLinesSum === bfNetSum && String(bfBatch.controlTotalPaise) === String(bfNetSum) && bfLineAmountsMatch && bfAccountMasked && bfDetailCount === 7 && bfTrailer.substring(1, 7) === '000007' && bfHashOk, {
      status: bfGen.status, batchStatus: bfBatch.status, lineCount: bfLines.length, controlTotalPaise: bfBatch.controlTotalPaise, sumNets: String(bfNetSum), bfLinesSum: String(bfLinesSum), bfLineAmountsMatch, bfAccountMasked, hdfcDetailLines: bfDetailCount, hdfcTrailerCount: bfTrailer.substring(1, 7), fileHashSha256MatchesContent: bfHashOk,
    });
    const batchId = bfBatch.id;
    report.notes.aprilBatchId = batchId;

    const dupBf = await apiAmit('POST', '/v1/bank-files', { runId: aprRunId, format: 'HDFC' });
    const altFormatBf = await apiAmit('POST', '/v1/bank-files', { runId: aprRunId, format: 'CSV' });
    check('bank.duplicateSameBankAndSecondFormatForSameRunBothRefused', dupBf.status === 400 && /already exists/i.test(msg(dupBf)) && altFormatBf.status === 400, {
      duplicateStatus: dupBf.status, duplicateMsg: msg(dupBf).slice(0, 140), altFormatStatus: altFormatBf.status, altFormatMsg: msg(altFormatBf).slice(0, 160),
    });

    const sendBeforeFlag = await apiAppr('POST', `/v1/bank-files/${batchId}/send`, {});
    check('bank.sendBlockedWithoutBankPaymentFeatureFlag', sendBeforeFlag.status === 403 && /switched off|bank_payment|feature/i.test(msg(sendBeforeFlag)), { status: sendBeforeFlag.status, msg: msg(sendBeforeFlag).slice(0, 160) });

    // Enable bank_payment for temp tenant only
    await runDbScript('enable-bank-payment', `
      await client.query("UPDATE tenants SET feature_flags = jsonb_set(coalesce(feature_flags,'{}'::jsonb), '{bank_payment}', 'true'::jsonb, true) WHERE id = $1", [process.env.TENANT_ID]);
      console.log('__QA_DB_DONE__');
    `, { TENANT_ID: state.tenantId });

    const sendSelf = await apiAmit('POST', `/v1/bank-files/${batchId}/send`, {});
    check('bank.sendMakerCheckerRefusesGeneratorSendingOwnFile', sendSelf.status === 400 && /different user/i.test(msg(sendSelf)), { status: sendSelf.status, msg: msg(sendSelf).slice(0, 160) });

    const sendOk = await apiAppr('POST', `/v1/bank-files/${batchId}/send`, {});
    check('bank.approverSendsFileStatusSent', sendOk.status < 400 && sendOk.json?.batch?.status === 'SENT', { status: sendOk.status, batchStatus: sendOk.json?.batch?.status });

    const lineIdsApr = bfLines.map((l) => l.id);
    const confirmPartial = await apiAppr('POST', `/v1/bank-files/${batchId}/confirm`, { bankReferences: [{ lineId: lineIdsApr[0], reference: 'UTR-APR-0001' }] });
    check('bank.partialConfirmationKeepsBatchSentWithOneCredited', confirmPartial.status < 400 && confirmPartial.json?.batch?.status === 'SENT' && (confirmPartial.json?.lines || []).filter((l) => l.status === 'CREDITED').length === 1, {
      status: confirmPartial.status, batchStatus: confirmPartial.json?.batch?.status, credited: (confirmPartial.json?.lines || []).filter((l) => l.status === 'CREDITED').length,
    });
    const confirmRest = await apiAppr('POST', `/v1/bank-files/${batchId}/confirm`, { bankReferences: lineIdsApr.slice(1).map((id, i) => ({ lineId: id, reference: `UTR-APR-${String(i + 2).padStart(4, '0')}` })) });
    const confirmAgain = await apiAppr('POST', `/v1/bank-files/${batchId}/confirm`, { bankReferences: [{ lineId: lineIdsApr[0], reference: 'UTR-APR-DUP' }] });
    const bfAfter = await apiAmit('GET', `/v1/bank-files/${batchId}`);
    check('bank.fullConfirmationAllLinesCreditedThenConfirmAgainRefused', confirmRest.status < 400 && confirmRest.json?.batch?.status === 'CONFIRMED' && bfAfter.json?.batch?.status === 'CONFIRMED' && (bfAfter.json?.lines || []).every((l) => l.status === 'CREDITED' && l.bankReference) && confirmAgain.status === 400, {
      confirmRestStatus: confirmRest.status, batchStatusAfter: bfAfter.json?.batch?.status, allCreditedWithRefs: (bfAfter.json?.lines || []).every((l) => l.status === 'CREDITED' && l.bankReference), confirmAgainStatus: confirmAgain.status, confirmAgainMsg: msg(confirmAgain).slice(0, 140),
    });

    // â”€â”€ Phase 7: May 2026 â€“ revision + one-time entries + YTD TDS continuity + races â”€â”€
    const e2New = 3500000;
    const rev = await apiAmit('POST', `/v1/employees/${empIds['MO-02']}/salary-versions`, {
      ctcPaise: String(e2New * 12), validFrom: '2026-05-01',
      components: { components: [{ code: 'BASIC', name: 'Basic', kind: 'EARNING', source: 'FIXED', rounding: 'PAISE_HALF_UP', prorate: true, balancing: false, character: 'BASIC', exemptUnder: 'NONE' }], monthly: { BASIC: String(e2New) } },
    });
    check('resume.maySalaryRevisionForMO02Effective20260501', rev.status === 200 || rev.status === 201, { status: rev.status, msg: rev.status >= 400 ? msg(rev).slice(0, 160) : undefined });

    const mayPeriod = { periodStart: '2026-05-01', periodEnd: '2026-05-31' };
    const oteBonus = await apiAmit('POST', '/v1/payroll/one-time-entries', { employeeId: empIds['MO-05'], period: mayPeriod, code: 'BONUS', label: 'Festival bonus', kind: 'EARNING', amountPaisa: '400000', wageCharacter: 'VARIABLE_PAY', note: 'oracle suite' });
    const oteDed = await apiAmit('POST', '/v1/payroll/one-time-entries', { employeeId: empIds['MO-05'], period: mayPeriod, code: 'SALARY_ADVANCE', label: 'Advance recovery', kind: 'DEDUCTION', amountPaisa: '50000' });
    const oteDup = await apiAmit('POST', '/v1/payroll/one-time-entries', { employeeId: empIds['MO-05'], period: mayPeriod, code: 'BONUS', label: 'Festival bonus', kind: 'EARNING', amountPaisa: '400000', wageCharacter: 'VARIABLE_PAY', note: 'oracle suite' });
    check('may.oneTimeBonusAndDeductionCreatedAndDuplicateRefused', (oteBonus.status === 201 || oteBonus.status === 200) && (oteDed.status === 201 || oteDed.status === 200) && (oteDup.status === 409 || oteDup.status === 400), {
      bonusStatus: oteBonus.status, deductionStatus: oteDed.status, duplicateStatus: oteDup.status, duplicateMsg: msg(oteDup).slice(0, 140),
    });

    // Before May run: prove bank file refused on non-approved (use a temporary pre-run? instead create bank file on June? Simpler: try generate for an April computed state was impossible; use employee run for a period with COMPUTED? we'll create a probe: create June run later.)
    const mayRun = await apiAmit('POST', '/v1/payroll/runs?sync=true', {
      period: { periodStart: '2026-05-01', periodEnd: '2026-05-31', financialYear: '2026-27' }, employeeIds: EMPS.map((e) => empIds[e.code]),
    }, { timeout: 180000 });
    const mayRunId = mayRun.json?.runId || mayRun.json?.id || null;
    if (!mayRunId) throw new Error('May run did not compute: ' + mayRun.status + ' ' + msg(mayRun).slice(0, 200));
    const mayDet = (await apiAmit('GET', `/v1/payroll/runs/${mayRunId}`)).json;
    const mayResults = mayDet?.results || [];
    const mayLines = mayDet?.lines || [];
    const mayRunSummary = mayDet?.run || {};
    const mayLineMaps = lineMapFor(mayLines);
    let mayCf = 0; for (const r of mayResults) { if (BigInt(String(r.grossPaise)) - BigInt(String(r.employeeDeductionsPaise)) === BigInt(String(r.netPaise))) mayCf++; }
    check('may.runComputedCrossFootAll7', mayRunSummary.status === 'COMPUTED' && mayResults.length === 7 && mayCf === 7, { runId: mayRunId, status: mayRunSummary.status, results: mayResults.length, crossFootOk: mayCf });

    // May oracle: MO-02 basic 35,000; MO-05 15,000 + bonus 4,000 VARIABLE_PAY (OUTSIDE wages) - deduction 500; TDS continuity values
    const MAY_TDS = { 'MO-01': 0, 'MO-02': 0, 'MO-03': 1256700, 'MO-04': 558300, 'MO-05': 0, 'MO-06': 0, 'MO-07': 0 };
    const mayBase = { ...Object.fromEntries(EMPS.map((e) => [e.code, e.basic])) };
    mayBase['MO-02'] = e2New;
    const mayMism = [];
    for (const e of EMPS) {
      const id = empIds[e.code];
      const got = mayLineMaps.get(id) || {};
      const basic = mayBase[e.code];
      const exp = expectedLinesFor({ ...e, basicPaise: basic }, { ceiling: APR_CEIL, esiApplicable: e.esi, pt: APR_PT[e.code], lwfEmp: 0, lwfEr: 0, tds: MAY_TDS[e.code] });
      for (const [code, want] of Object.entries(exp.lines)) {
        if (want === 0) continue;
        const g = sumLine(got, code);
        if (g !== BigInt(want)) mayMism.push({ emp: e.code, code, want: String(want), got: String(g) });
      }
      const r = mayResults.find((x) => x.employeeId === id);
      if (!r) { mayMism.push({ emp: e.code, code: 'RESULT_MISSING' }); continue; }
      let expGross = BigInt(basic);
      let expDed = BigInt(exp.lines.PF_EMPLOYEE) + BigInt(exp.lines.ESI_EMPLOYEE) + BigInt(exp.lines.PT) + BigInt(exp.lines.TDS);
      if (e.code === 'MO-05') { expGross += 400000n; expDed += 50000n; }
      if (BigInt(String(r.grossPaise)) !== expGross) mayMism.push({ emp: e.code, code: 'GROSS', want: String(expGross), got: String(r.grossPaise) });
      if (BigInt(String(r.employeeDeductionsPaise)) !== expDed) mayMism.push({ emp: e.code, code: 'DEDUCTIONS', want: String(expDed), got: String(r.employeeDeductionsPaise) });
      if (expGross - expDed !== BigInt(String(r.netPaise))) mayMism.push({ emp: e.code, code: 'NET', want: String(expGross - expDed), got: String(r.netPaise) });
    }
    check('may.statutoryOracleWithRevisionAndOneTimeEntriesAndYtdTdsContinuity', mayMism.length === 0, {
      mismatches: mayMism.slice(0, 12),
      tdsExpected: MAY_TDS,
      tdsActual: Object.fromEntries(EMPS.map((e) => [e.code, String(sumLine(mayLineMaps.get(empIds[e.code]) || {}, 'TDS'))])),
    });

    // â”€â”€ Phase 8: concurrency races on May run â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
    // bank-file generate on non-approved (COMPUTED) run must be refused
    const bfOnComputed = await apiAmit('POST', '/v1/bank-files', { runId: mayRunId, format: 'HDFC' });
    check('bank.generateRefusedForComputedNotApprovedRun', bfOnComputed.status === 400 && /APPROVED or LOCKED/i.test(msg(bfOnComputed)), { status: bfOnComputed.status, msg: msg(bfOnComputed).slice(0, 160) });

    const mayWarnCodes = [...new Set((mayRunSummary.warnings || []).map((w) => w.code))];
    const raceApprove = await Promise.all(Array.from({ length: 5 }, () => apiAppr('POST', `/v1/payroll/runs/${mayRunId}/approve`, { acknowledgedWarnings: mayWarnCodes })));
    const raceApproveWins = raceApprove.filter((r) => r.status < 400).length;
    const mayAfterApprove = await apiAmit('GET', `/v1/payroll/runs/${mayRunId}`);
    check('race.parallelApproveExactlyOneWins', raceApproveWins === 1 && mayAfterApprove.json?.run?.status === 'APPROVED', { wins: raceApproveWins, statuses: raceApprove.map((r) => r.status), statusAfter: mayAfterApprove.json?.run?.status });

    const raceLock = await Promise.all(Array.from({ length: 5 }, () => apiAppr('POST', `/v1/payroll/runs/${mayRunId}/lock`, {})));
    const raceLockWins = raceLock.filter((r) => r.status < 400).length;
    const mayAfterLock = await apiAmit('GET', `/v1/payroll/runs/${mayRunId}`);
    check('race.parallelLockExactlyOneWins', raceLockWins === 1 && mayAfterLock.json?.run?.status === 'LOCKED', { wins: raceLockWins, statuses: raceLock.map((r) => r.status), statusAfter: mayAfterLock.json?.run?.status });
    report.notes.mayRunId = mayRunId;

    // race parallel bank file generate for May (LOCKED)
    const raceGen = await Promise.all(Array.from({ length: 5 }, () => apiAmit('POST', '/v1/bank-files', { runId: mayRunId, format: 'HDFC' })));
    const raceGenWins = raceGen.filter((r) => r.status === 200 || r.status === 201);
    const mayBatchRes = raceGenWins[0]?.json || {};
    const mayBatchId = mayBatchRes.batch?.id || null;
    report.notes.mayBatchId = mayBatchId;
    check('race.parallelBankFileGenerateExactlyOneWins', raceGenWins.length === 1 && !!mayBatchId && (mayBatchRes.lines || []).length === 7, { wins: raceGenWins.length, statuses: raceGen.map((r) => r.status), batchId: mayBatchId });

    // Confirm on GENERATED (not sent) must refuse
    const mayLineIds = (mayBatchRes.lines || []).map((l) => l.id);
    const confirmUnsent = await apiAppr('POST', `/v1/bank-files/${mayBatchId}/confirm`, { bankReferences: [{ lineId: mayLineIds[0], reference: 'UTR-MAY-X' }] });
    check('bank.confirmRefusedBeforeFileSent', confirmUnsent.status === 400, { status: confirmUnsent.status, msg: msg(confirmUnsent).slice(0, 140) });

    const maySend = await apiAppr('POST', `/v1/bank-files/${mayBatchId}/send`, {});
    // Return line 0 while 6 lines remain PENDING: batch must stay SENT (money still in flight for the rest).
    const returnLine = await apiAppr('POST', `/v1/bank-files/${mayBatchId}/return`, { lineId: mayLineIds[0], reason: 'Account closed - beneficiary bank returned credit' });
    const afterFirstReturn = await apiAmit('GET', `/v1/bank-files/${mayBatchId}`);
    // Settle remaining 6 lines: confirm 5, return 1 -> all lines decided (5 CREDITED + 2 RETURNED) -> batch RECONCILED.
    const confirmFive = await apiAppr('POST', `/v1/bank-files/${mayBatchId}/confirm`, { bankReferences: mayLineIds.slice(1, 6).map((id, i) => ({ lineId: id, reference: `UTR-MAY-${String(i + 1).padStart(4, '0')}` })) });
    const returnLast = await apiAppr('POST', `/v1/bank-files/${mayBatchId}/return`, { lineId: mayLineIds[6], reason: 'Wrong IFSC - beneficiary bank returned credit' });
    const mayBatchAfterReturn = await apiAmit('GET', `/v1/bank-files/${mayBatchId}`);
    const returnedLine = (mayBatchAfterReturn.json?.lines || []).find((l) => l.id === mayLineIds[0]);
    const returnBlankReason = await apiAppr('POST', `/v1/bank-files/${mayBatchId}/return`, { lineId: mayLineIds[1], reason: '' });
    const confirmReturnedLine = await apiAppr('POST', `/v1/bank-files/${mayBatchId}/confirm`, { bankReferences: [{ lineId: mayLineIds[0], reference: 'UTR-MAY-RET' }] });
    const mayLineStatusCount = { CREDITED: 0, RETURNED: 0, PENDING: 0 };
    for (const l of (mayBatchAfterReturn.json?.lines || [])) mayLineStatusCount[l.status] = (mayLineStatusCount[l.status] || 0) + 1;
    check('bank.returnFlowPartialStaysSentThenReconciledAllDecidedAndReturnedLineLocked', maySend.status < 400 && maySend.json?.batch?.status === 'SENT' && returnLine.status < 400 && afterFirstReturn.json?.batch?.status === 'SENT' && confirmFive.status < 400 && confirmFive.json?.batch?.status === 'SENT' && returnLast.status < 400 && returnLast.json?.batch?.status === 'RECONCILED' && mayBatchAfterReturn.json?.batch?.status === 'RECONCILED' && returnedLine?.status === 'RETURNED' && /Account closed/.test(returnedLine?.returnedReason || '') && mayLineStatusCount.CREDITED === 5 && mayLineStatusCount.RETURNED === 2 && mayLineStatusCount.PENDING === 0 && returnBlankReason.status === 400 && confirmReturnedLine.status === 400, {
      sendStatus: maySend.status, batchAfterSend: maySend.json?.batch?.status, firstReturnStatus: returnLine.status, batchAfterOneReturnOfSeven: afterFirstReturn.json?.batch?.status, confirmFiveStatus: confirmFive.status, batchAfterConfirmFive: confirmFive.json?.batch?.status, secondReturnStatus: returnLast.status, batchAfterAllDecided: mayBatchAfterReturn.json?.batch?.status, finalLineStatusCounts: mayLineStatusCount, returnedLineStatus: returnedLine?.status, returnedReasonRecorded: /Account closed/.test(returnedLine?.returnedReason || ''), blankReasonRejected: returnBlankReason.status === 400, confirmAfterReconcileRejected: confirmReturnedLine.status === 400,
    });

    // race one-time entries identical on June 2026 period (calendar month must exist from generated list)
    const raceOte = await Promise.all(Array.from({ length: 5 }, () => apiAmit('POST', '/v1/payroll/one-time-entries', { employeeId: empIds['MO-03'], period: { periodStart: '2026-06-01', periodEnd: '2026-06-30' }, code: 'ANNUAL_BONUS', label: 'Annual bonus', kind: 'EARNING', amountPaisa: '750000', wageCharacter: 'VARIABLE_PAY' })));
    const raceOteWins = raceOte.filter((r) => r.status === 200 || r.status === 201).length;
    check('race.parallelIdenticalOneTimeEntriesOnlyOneCreated', raceOteWins === 1 && raceOte.filter((r) => r.status === 409 || r.status === 400).length === 4, { wins: raceOteWins, statuses: raceOte.map((r) => r.status) });

    // â”€â”€ Phase 9: December 2026 â€“ effective-dated PF ceiling â‚¹25k & KA LWF â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
    const decRun = await apiAmit('POST', '/v1/payroll/runs?sync=true', {
      period: { periodStart: '2026-12-01', periodEnd: '2026-12-31', financialYear: '2026-27' }, employeeIds: EMPS.map((e) => empIds[e.code]),
    }, { timeout: 180000 });
    const decRunId = decRun.json?.runId || decRun.json?.id || null;
    if (!decRunId) throw new Error('Dec run failed: ' + decRun.status + ' ' + msg(decRun).slice(0, 200));
    const decDet = (await apiAmit('GET', `/v1/payroll/runs/${decRunId}`)).json;
    const decLines = decDet?.lines || [];
    const decResults = decDet?.results || [];
    const decLineMaps = lineMapFor(decLines);
    const DEC_CEIL = 2500000; // â‚¹25,000 w.e.f. 17 Sep 2026 (S.O. 5109(E))
    const decBasic = { ...Object.fromEntries(EMPS.map((e) => [e.code, e.basic])), 'MO-02': e2New };
    const decMism = [];
    for (const e of EMPS) {
      const got = decLineMaps.get(empIds[e.code]) || {};
      const exp = expectedLinesFor({ ...e, basicPaise: decBasic[e.code] }, { ceiling: DEC_CEIL, esiApplicable: e.esi, pt: APR_PT[e.code], lwfEmp: 5000, lwfEr: 10000, tds: 0 });
      for (const [code, want] of Object.entries(exp.lines)) {
        if (want === 0) continue;
        const g = sumLine(got, code);
        if (g !== BigInt(want)) decMism.push({ emp: e.code, code, want: String(want), got: String(g) });
      }
    }
    // month-over-month change proof: same employee/same salary MO-01 PF jumps 1,800 -> 2,400; MO-06 1,800 -> 3,000
    const aprMo1Pf = sumLine(aprLineMaps.get(empIds['MO-01']) || {}, 'PF_EMPLOYEE');
    const decMo1Pf = sumLine(decLineMaps.get(empIds['MO-01']) || {}, 'PF_EMPLOYEE');
    const aprMo6Pf = sumLine(aprLineMaps.get(empIds['MO-06']) || {}, 'PF_EMPLOYEE');
    const decMo6Pf = sumLine(decLineMaps.get(empIds['MO-06']) || {}, 'PF_EMPLOYEE');
    check('december.statutoryOraclePfCeiling25kFromSep17_Lwf50And100_NoTdsByYtdProjection', decMism.length === 0 && aprMo1Pf === 180000n && decMo1Pf === 240000n && aprMo6Pf === 180000n && decMo6Pf === 300000n, {
      mismatches: decMism.slice(0, 12), MO01_PF_Apr: String(aprMo1Pf), MO01_PF_Dec: String(decMo1Pf), MO06_PF_Apr: String(aprMo6Pf), MO06_PF_Dec: String(decMo6Pf),
      sampleMO06Dec: Object.fromEntries(Object.entries(decLineMaps.get(empIds['MO-06']) || {}).map(([k, v]) => [k, String(v)])),
      sampleMO07TdsDec: String(sumLine(decLineMaps.get(empIds['MO-07']) || {}, 'TDS')),
    });
    check('december.runComputedCrossFootAll7', (decDet?.run?.status === 'COMPUTED') && decResults.length === 7 && decResults.every((r) => BigInt(String(r.grossPaise)) - BigInt(String(r.employeeDeductionsPaise)) === BigInt(String(r.netPaise))), { runId: decRunId, status: decDet?.run?.status, results: decResults.length });
    report.notes.decRunId = decRunId;

    // â”€â”€ Phase 10: DB ground truth â€” obligations, tds ledger, audit trail â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
    const dbLogs = await runDbScript('final-ground-truth', `
      const out = {};
      out.aprObligations = (await client.query("SELECT status, count(*)::int AS n, coalesce(sum(amount_paisa),0)::text AS total FROM payment_obligations WHERE tenant_id=$1 AND run_id=$2 GROUP BY status", [process.env.TENANT_ID, process.env.APR_RUN_ID])).rows;
      out.mayObligations = (await client.query("SELECT status, count(*)::int AS n FROM payment_obligations WHERE tenant_id=$1 AND run_id=$2 GROUP BY status", [process.env.TENANT_ID, process.env.MAY_RUN_ID])).rows;
      out.mayLines = (await client.query("SELECT status, count(*)::int AS n FROM disbursement_lines WHERE tenant_id=$1 AND batch_id=$2 GROUP BY status", [process.env.TENANT_ID, process.env.MAY_BATCH_ID])).rows;
      out.tdsLedger = (await client.query("SELECT run_id, employee_id, period_id, fy, tax_paisa::text AS tax_paisa, coalesce(detail->>'monthlyTaxablePaise','0') AS monthly_taxable FROM tds_ledger WHERE tenant_id=$1 AND run_id = ANY($2::uuid[]) ORDER BY run_id, employee_id", [process.env.TENANT_ID, [process.env.APR_RUN_ID, process.env.MAY_RUN_ID]])).rows;
      out.audit = (await client.query("SELECT action, count(*)::int AS n FROM audit_log WHERE tenant_id=$1 GROUP BY action ORDER BY action", [process.env.TENANT_ID])).rows;
      console.log('GROUND_TRUTH_JSON ' + JSON.stringify(out));
      console.log('__QA_DB_DONE__');
    `, { TENANT_ID: state.tenantId, APR_RUN_ID: aprRunId, MAY_RUN_ID: mayRunId, MAY_BATCH_ID: mayBatchId || '' });
    const gt = parseMarker(dbLogs, 'GROUND_TRUTH_JSON') || {};

    const aprObStatuses = Object.fromEntries((gt.aprObligations || []).map((r) => [r.status, r.n]));
    const mayObStatuses = Object.fromEntries((gt.mayObligations || []).map((r) => [r.status, r.n]));
    const mayLineStatuses = Object.fromEntries((gt.mayLines || []).map((r) => [r.status, r.n]));
    check('db.aprilObligationsPersistedForAll7WithSumEqualToRunNet', aprObStatuses.OPEN === 7 && String((gt.aprObligations || []).find((r) => r.status === 'OPEN')?.total || '') === String(aprRunSummary.totalNetPaise), { aprilObligationStatuses: aprObStatuses, obligationTotal: (gt.aprObligations || []).find((r) => r.status === 'OPEN')?.total, runNet: aprRunSummary.totalNetPaise });
    check('db.mayDisbursementLinesTwoReturnedFiveCreditedNoPending', mayLineStatuses.RETURNED === 2 && mayLineStatuses.CREDITED === 5 && !mayLineStatuses.PENDING, { mayDisbursementLineStatuses: mayLineStatuses, mayObligationStatuses: mayObStatuses });

    const tl = gt.tdsLedger || [];
    const tdsFor = (runId, empId) => tl.find((r) => r.run_id === runId && r.employee_id === empId);
    const ledgerOk = ['MO-03', 'MO-04', 'MO-07'].every((code) => {
      const id = empIds[code];
      const a = tdsFor(aprRunId, id); const m = tdsFor(mayRunId, id);
      return a && m && String(a.tax_paisa) === String(APR_TDS[code]) && String(m.tax_paisa) === String(MAY_TDS[code]) && String(a.monthly_taxable) === String(EMPS.find((e) => e.code === code).basic) && String(m.monthly_taxable) === String(EMPS.find((e) => e.code === code).basic);
    });
    check('db.tdsLedgerAprilAndMayRowsMatchStatementTdsAndTaxable', ledgerOk, {
      MO03: { apr: tdsFor(aprRunId, empIds['MO-03']) && { tax: tdsFor(aprRunId, empIds['MO-03']).tax_paisa, taxable: tdsFor(aprRunId, empIds['MO-03']).monthly_taxable }, may: tdsFor(mayRunId, empIds['MO-03']) && { tax: tdsFor(mayRunId, empIds['MO-03']).tax_paisa, taxable: tdsFor(mayRunId, empIds['MO-03']).monthly_taxable } },
      MO04: { apr: tdsFor(aprRunId, empIds['MO-04']) && { tax: tdsFor(aprRunId, empIds['MO-04']).tax_paisa }, may: tdsFor(mayRunId, empIds['MO-04']) && { tax: tdsFor(mayRunId, empIds['MO-04']).tax_paisa } },
      MO07: { apr: tdsFor(aprRunId, empIds['MO-07']) && { tax: tdsFor(aprRunId, empIds['MO-07']).tax_paisa }, may: tdsFor(mayRunId, empIds['MO-07']) && { tax: tdsFor(mayRunId, empIds['MO-07']).tax_paisa } },
    });

    const auditBy = Object.fromEntries((gt.audit || []).map((r) => [r.action, r.n]));
    const expectedAudit = ['bank.file.generated', 'bank.batch.sent', 'bank.batch.confirmed', 'bank.line.returned', 'bank_account.created', 'bank_account.approved', 'one_time_entry.created', 'payroll.run.approved', 'payroll.run.locked'];
    const missingAudit = expectedAudit.filter((a) => !auditBy[a]);
    check('db.auditTrailCoversEveryMoneyMutation', missingAudit.length === 0, { missingAuditActions: missingAudit, counts: Object.fromEntries(expectedAudit.map((a) => [a, auditBy[a] || 0])) });

    // â”€â”€ Phase 11: cleanup (tenant purge + approver operator + Cognito user) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
    const purgeLogs = await runDbScript('purge-money-oracle-tenant', `
      const t = await client.query('SELECT id, name FROM tenants WHERE id = $1', [process.env.TENANT_ID]);
      if (t.rows.length === 0) console.log('TEMP_ALREADY_ABSENT');
      else {
        if (!String(t.rows[0].name || '').startsWith('QA Money Oracle ')) throw new Error('refusing purge: unexpected tenant name');
        await client.query('UPDATE platform_operators SET last_tenant_id = NULL WHERE last_tenant_id = $1', [process.env.TENANT_ID]);
        await client.query('DELETE FROM operator_tenant_access WHERE operator_id IN (SELECT id FROM platform_operators WHERE cognito_sub = $1)', [process.env.APPROVER_SUB]);
        await client.query("DELETE FROM platform_operators WHERE cognito_sub = $1 AND display_name = 'QA Money Oracle Approver (Temporary)'", [process.env.APPROVER_SUB]);
        await client.query('SELECT purge_tenant($1::uuid, true)', [process.env.TENANT_ID]);
        console.log('TEMP_PURGED_REMAINING_TENANT_ROWS=' + (await client.query('SELECT count(*)::int AS n FROM tenants WHERE id = $1', [process.env.TENANT_ID])).rows[0].n);
        console.log('APPROVER_OPERATOR_ROWS_LEFT=' + (await client.query('SELECT count(*)::int AS n FROM platform_operators WHERE cognito_sub = $1', [process.env.APPROVER_SUB])).rows[0].n);
      }
      console.log('__QA_DB_DONE__');
    `, { TENANT_ID: state.tenantId, APPROVER_SUB: state.approverSub });
    let cognitoDeleted = false;
    try {
      awsJson(['cognito-idp', 'admin-delete-user'], { UserPoolId: poolId, Username: APPROVER_EMAIL });
      try { awsJson(['cognito-idp', 'admin-get-user'], { UserPoolId: poolId, Username: APPROVER_EMAIL }); cognitoDeleted = false; }
      catch (ge) { cognitoDeleted = /UserNotFoundException/.test(String(ge.message || '') + String(ge.stderr || JSON.stringify(ge || {}))); }
    } catch (de) {
      try { awsJson(['cognito-idp', 'admin-get-user'], { UserPoolId: poolId, Username: APPROVER_EMAIL }); cognitoDeleted = false; } catch { cognitoDeleted = true; }
    }
    check('cleanup.tempCompanyApproverOperatorAndCognitoUserRemoved', purgeLogs.includes('TEMP_PURGED_REMAINING_TENANT_ROWS=0') && purgeLogs.includes('APPROVER_OPERATOR_ROWS_LEFT=0') && cognitoDeleted, {
      purgeRemainingTenantRows: (purgeLogs.match(/TEMP_PURGED_REMAINING_TENANT_ROWS=(\d+)/) || [])[1], approverOperatorRowsLeft: (purgeLogs.match(/APPROVER_OPERATOR_ROWS_LEFT=(\d+)/) || [])[1], cognitoDeleted,
    });

    report.summary = { totalChecks: report.checks.length, passed: report.checks.filter((c) => c.pass).length, failed: report.checks.length - report.checks.filter((c) => c.pass).length };
    fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
    console.log('MONEY_SUITE_SUMMARY ' + JSON.stringify(report.summary));
    process.exitCode = report.summary.failed === 0 ? 0 : 1;
  } catch (e) {
    report.summary = { totalChecks: report.checks.length, passed: report.checks.filter((c) => c.pass).length, failed: report.checks.length - report.checks.filter((c) => c.pass).length, fatal: String(e.message || e).slice(0, 300) };
    fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
    console.error('MONEY_SUITE_FATAL', String(e.message || e).slice(0, 300));
    process.exitCode = 1;
  } finally {
    await browser?.close().catch(() => undefined);
  }
})();
