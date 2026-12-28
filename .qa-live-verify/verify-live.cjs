// Live post-rollout verification on https://hrlance.in:
//  1. C4's real 95-employee Jan 2027 run: Download all salary slips (ZIP) via Web UI button (was 504).
//  2. Temp company with 2 high previous-employer-income TDS employees (negative net trigger): full Web UI
//     create -> import -> bulk activate -> salary import -> TDS CSV -> Jan payroll via UI wizard on live ECS worker.
//     Must finalize COMPUTED with NEGATIVE_NET blockers, zero negative payment_obligations, approve refused (400).
//  Temp company purged via purge_tenant in finally (and again in workflow `if: always()` cleanup step).
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { chromium } = require('/tmp/qa-deps/node_modules/playwright');
const fflate = require('/tmp/qa-deps/node_modules/fflate');
const writeXlsxMod = require('/tmp/qa-deps/node_modules/write-excel-file/node');
const writeXlsxFile = writeXlsxMod.default || writeXlsxMod;

const BASE = 'https://hrlance.in';
const OUT = process.env.QA_OUT_DIR || path.join(__dirname, 'out');
const WORK = process.env.QA_WORKDIR || path.join(__dirname, 'work');
const SHOTS = path.join(OUT, 'shots');
fs.mkdirSync(SHOTS, { recursive: true });
fs.mkdirSync(WORK, { recursive: true });
fs.writeFileSync(path.join(OUT, 'temp-tenant.txt'), '');

const USER = 'amit@hrlance.in';
const PASS = process.env.QA_LOGIN_PASS;
const C4_TID = '510b7739-d876-420e-ad5b-57668a0a7c70';
const C4_JAN_RUN = 'fcc973ea-638a-4ee0-92d5-0c855c9e62b2';
const TEMP_NAME = `QA NegNet Temp AutoPurge ${String(Date.now()).slice(-6)}`;

const report = { environment: 'LIVE https://hrlance.in post-fix verification', startedAt: new Date().toISOString(), checks: [], notes: {} };
function sanitize(v) {
  return JSON.parse(JSON.stringify(v ?? null, (_k, val) => typeof val === 'string' ? val.replace(/\b\d{12}\b/g, '<12D>').replace(/\b[A-Z]{5}\d{4}[A-Z]\b/g, '<PAN>') : val));
}
function check(name, pass, detail = {}) {
  report.checks.push({ name, pass: !!pass, detail: sanitize(detail) });
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}`, JSON.stringify(sanitize(detail)).slice(0, 450));
  try { fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2)); } catch {}
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// DB helper via one-off ECS Fargate task using live api image (OIDC creds on runner)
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
function loadDbInfra() {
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
          return { dbSg: o.pgbouncer_security_group_id?.value, subnets: o.private_subnet_ids?.value, dbTdArn: o.db_tools_task_definition_arn?.value, logGroup: o.api_log_group_name?.value };
        }
      } catch {}
    }
  }
  throw new Error('prod tfstate outputs not found');
}
async function runDbScript(label, scriptBody, envPairs) {
  const infra = loadDbInfra();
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
      const url = process.env.DIRECT_DATABASE_URL || process.env.DATABASE_URL;
      const client = new PgMod.Client({ connectionString: url });
      await client.connect();
      try { ${scriptBody} } finally { await client.end(); }
    })().catch((e) => { console.error('DB_SCRIPT_ERR ' + String(e && e.message || e).slice(0, 300)); process.exit(1); });
  `;
  const apiSvc = awsJson(['ecs', 'describe-services', '--cluster', 'hrms-prod-cluster', '--services', 'api']).services[0];
  const apiTd = awsJson(['ecs', 'describe-task-definition', '--task-definition', apiSvc.taskDefinition]).taskDefinition;
  const liveApiImage = apiTd.containerDefinitions.find((c) => c.name === 'api').image;
  const allowedKeys = ['family', 'taskRoleArn', 'executionRoleArn', 'networkMode', 'containerDefinitions', 'volumes', 'placementConstraints', 'requiresCompatibilities', 'cpu', 'memory', 'pidMode', 'ipcMode', 'proxyConfiguration', 'inferenceAccelerators', 'ephemeralStorage', 'runtimePlatform'];
  const tdPayload = {};
  for (const k of allowedKeys) if (dbTd[k] !== undefined && dbTd[k] !== null) tdPayload[k] = structuredClone(dbTd[k]);
  const mc = tdPayload.containerDefinitions.find((c) => c.name === 'db-tools');
  mc.image = liveApiImage;
  // Ensure DIRECT_DATABASE_URL from api task def is available for owner connection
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
      cluster: 'hrms-prod-cluster',
      launchType: 'FARGATE',
      taskDefinition: tempTdArn,
      startedBy: 'qa-live-verify',
      count: 1,
      networkConfiguration: { awsvpcConfiguration: { subnets: infra.subnets, securityGroups: [infra.dbSg], assignPublicIp: 'DISABLED' } },
      overrides: {
        containerOverrides: [{
          name: 'db-tools',
          command: ['node', '-e', wrapped],
          environment: Object.entries(envPairs || {}).map(([name, value]) => ({ name, value: String(value) })),
        }],
      },
    });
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
        if (c.exitCode !== 0) throw new Error(`${label} db task exitCode=${c.exitCode}: ${logs.slice(-300)}`);
        return logs;
      }
    }
    throw new Error(label + ' db task timed out');
  } finally {
    try { awsJson(['ecs', 'deregister-task-definition'], { taskDefinition: tempTdArn }); } catch {}
  }
}

(async () => {
  let browser = null;
  let tempTenantId = null;
  try {
    browser = await chromium.launch({ headless: true, args: ['--disable-dev-shm-usage'] });
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true });
    context.setDefaultTimeout(35000);
    const page = await context.newPage();
    page.on('dialog', (d) => d.accept().catch(() => undefined));

    async function api(method, p, body, timeoutMs = 180000) {
      const h = {};
      if (method !== 'GET') { h.origin = BASE; h.referer = BASE + '/'; h['content-type'] = 'application/json'; }
      const r = await context.request.fetch(BASE + p, { method, headers: h, data: body !== undefined ? JSON.stringify(body) : undefined, failOnStatusCode: false, timeout: timeoutMs });
      const text = await r.text();
      let json = null; try { json = JSON.parse(text); } catch {}
      return { status: r.status(), json, text: json ? '' : text.slice(0, 200) };
    }
    async function ensureBound(tid) {
      const me = await api('GET', '/v1/auth/me');
      if (me.json?.tenantId !== tid) await api('POST', '/v1/auth/switch-tenant', { tenantId: tid });
    }

    // Login via Web UI
    let okCog = false;
    for (let a = 1; a <= 4 && !okCog; a++) {
      await page.goto(BASE + '/login', { waitUntil: 'networkidle', timeout: 45000 }).catch(() => undefined);
      await page.waitForTimeout(1500);
      await page.getByText('Continue with your work account').first().click({ timeout: 10000 }).catch(() => undefined);
      try { await page.waitForURL((u) => u.hostname.includes('amazoncognito.com'), { timeout: 15000 }); okCog = true; } catch {}
    }
    if (!okCog) throw new Error('Could not reach Cognito hosted UI');
    await page.locator('input[name="username"]:visible').first().fill(USER);
    await page.locator('input[name="password"]:visible').first().fill(PASS);
    await page.locator('input[name="signInSubmitButton"]:visible, input[type="submit"]:visible').first().click();
    await page.waitForURL((u) => u.hostname === 'hrlance.in' && u.pathname !== '/login' && !u.pathname.startsWith('/v1/auth/callback'), { timeout: 60000 });
    check('login.amitWebUiLoginOk', true);

    // CHECK 1: C4 95-payslip bulk ZIP via real Web UI button
    try {
      await ensureBound(C4_TID);
      await page.goto(`${BASE}/payroll/runs/${C4_JAN_RUN}`, { waitUntil: 'networkidle' }).catch(() => undefined);
      await page.waitForTimeout(3500);
      const bodyBefore = await page.locator('body').innerText();
      const uiShowsComputed = /Computed/.test(bodyBefore) && /January 2027/.test(bodyBefore);
      const zipBtn = page.getByRole('button', { name: 'Download all salary slips (ZIP)' }).first();
      await zipBtn.waitFor({ timeout: 20000 });
      const tZip = Date.now();
      let zipInfo = { downloaded: false };
      try {
        const [dl] = await Promise.all([
          page.waitForEvent('download', { timeout: 55000 }),
          zipBtn.click(),
        ]);
        const ms = Date.now() - tZip;
        const fp = path.join(WORK, 'c4-bulk-payslips.zip');
        await dl.saveAs(fp);
        const buf = fs.readFileSync(fp);
        const files = fflate.unzipSync(new Uint8Array(buf));
        const names = Object.keys(files);
        const pdfNames = names.filter((n) => n.toLowerCase().endsWith('.pdf'));
        const draftPdfs = names.filter((n) => n.endsWith('-DRAFT.pdf'));
        const sampleOk = pdfNames.slice(0, 5).every((n) => Buffer.from(files[n].subarray(0, 5)).toString('latin1') === '%PDF-');
        zipInfo = { downloaded: true, ms, filename: dl.suggestedFilename(), totalEntries: names.length, pdfCount: pdfNames.length, draftPdfCount: draftPdfs.length, samplePdfMagicOk: sampleOk, bytes: buf.length };
      } catch (ze) {
        zipInfo = { downloaded: false, ms: Date.now() - tZip, error: String(ze.message).slice(0, 160), bodyErrSnippet: (await page.locator('body').innerText()).match(/.{0,40}(timeout|failed|error|504).{0,60}/i)?.[0] || null };
      }
      await page.screenshot({ path: path.join(SHOTS, 'c4-jan-run-payslips-ui.png') });
      report.notes.c4BulkZip = zipInfo;
      check('payslipZip.c4_95EmployeeZipDownloadsViaWebUiButtonUnderCloudFrontTimeout', uiShowsComputed && zipInfo.downloaded && zipInfo.pdfCount === 95 && zipInfo.draftPdfCount === 95 && zipInfo.samplePdfMagicOk && zipInfo.ms < 55000, { uiShowsComputed, ...zipInfo });
    } catch (e) {
      check('payslipZip.c4_95EmployeeZipDownloadsViaWebUiButtonUnderCloudFrontTimeout', false, { fatal: String(e.message).slice(0, 200) });
    }

    // CHECK 2: Temp company negative-net end-to-end via Web UI wizard on live ECS worker
    try {
      await page.goto(BASE + '/companies', { waitUntil: 'domcontentloaded' });
      await page.getByText('Add a company').first().waitFor({ timeout: 30000 });
      await page.waitForTimeout(1200);
      const nameInp = (await page.getByLabel('Company name').count()) ? page.getByLabel('Company name') : page.locator('input[placeholder="Acme Industries Pvt Ltd"]').first();
      await nameInp.fill(TEMP_NAME);
      const leInp = (await page.getByLabel('Legal entity name').count()) ? page.getByLabel('Legal entity name') : page.locator('input[placeholder="Acme Industries Private Limited"]').first();
      await leInp.fill(TEMP_NAME + ' Pvt Ltd');
      const sf = page.getByLabel('Filter states by name or code');
      await sf.fill('MH');
      await page.waitForTimeout(400);
      await page.locator('#companies-states-group button span').filter({ hasText: /^MH$/ }).first().locator('xpath=..').click();
      await page.waitForTimeout(200);
      await sf.fill('');
      const dtInp = page.getByLabel('Payroll start date');
      if (await dtInp.count()) await dtInp.fill('2026-04-01');
      else await page.locator('form input[type="date"]').first().fill('2026-04-01');
      await page.getByRole('button', { name: /^Create company$/ }).first().click();
      await page.getByText('was created.', { exact: false }).first().waitFor({ timeout: 60000 });
      tempTenantId = ((await api('GET', '/v1/platform/tenants')).json?.items || []).find((x) => x.tenantName === TEMP_NAME)?.tenantId || null;
      if (!tempTenantId) throw new Error('temp company tenantId not found after UI create');
      fs.writeFileSync(path.join(OUT, 'temp-tenant.txt'), tempTenantId);
      const enterBtn = page.getByRole('button', { name: 'Enter company' }).first();
      if (await enterBtn.count()) await enterBtn.click().catch(() => undefined);
      await sleep(2500);
      await ensureBound(tempTenantId);
      check('negNet.tempCompanyCreatedViaWebUi', !!tempTenantId, { tempCompanyName: TEMP_NAME });

      const locs = (await api('GET', '/v1/work-locations')).json?.items || [];
      const locationId = (locs.find((l) => l.stateCode === 'MH') || locs[0]).id;

      // Import 6 employees via UI
      const hEmp = ['First Name', 'Last Name', 'Full name', 'Emp Code', 'Gender', 'Date of Birth', 'Date of Joining', 'Company', 'Department', 'Employment Type', 'Designation', 'Email', 'PAN', 'UAN'];
      const rows = [hEmp];
      for (let i = 1; i <= 6; i++) {
        rows.push(['Test', `Person${i}`, `Test Person${i}`, `NNV-00${i}`, i % 2 ? 'Female' : 'Male', `199${i}-05-10`, '2024-04-01', TEMP_NAME, 'Operations', 'Full-time', 'Analyst', `nnv.${i}@synthetic.invalid`, `QWERT91${String(i).padStart(2, '0')}A`, `91889900${String(1000 + i)}`]);
      }
      const empFile = path.join(WORK, 'nnv-emp.xlsx');
      fs.writeFileSync(empFile, await writeXlsxFile([{ sheet: 'Employees', data: rows }]).toBuffer());
      await page.goto(BASE + '/employees/import-v2', { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(1800);
      await page.locator('input[type="file"]').first().setInputFiles(empFile);
      await page.getByLabel('Work location').selectOption(locationId);
      await page.getByRole('button', { name: /Preview workbook/i }).first().click();
      await page.getByText('2 · Preview').first().waitFor({ timeout: 120000 });
      await page.waitForTimeout(2000);
      await page.getByRole('button', { name: /^Commit import$/i }).first().click();
      await page.getByText('3 · Result').first().waitFor({ timeout: 120000 });
      await page.waitForTimeout(2000);

      // Bulk activate via UI
      await page.goto(BASE + '/employees', { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(2500);
      const actBtn = page.getByRole('button', { name: /Activate DRAFT/i }).first();
      if (await actBtn.count() && await actBtn.isEnabled().catch(() => false)) {
        await actBtn.click();
        await page.getByText(/Activated \d+ employee/i).first().waitFor({ timeout: 90000 }).catch(() => undefined);
        await page.waitForTimeout(2000);
      }

      // Salary import via UI
      const hSal = ['Emp Code', 'Basic + DA', 'HRA', 'Mobile', 'TA', 'Washing Allowance', 'Statutory_ Bonus'];
      const srows = [hSal];
      for (let i = 1; i <= 6; i++) srows.push([`NNV-00${i}`, 15000, 6000, 400, 600, 100, 0]);
      const salFile = path.join(WORK, 'nnv-sal.xlsx');
      fs.writeFileSync(salFile, await writeXlsxFile([{ sheet: 'Salary', data: srows }]).toBuffer());
      await page.goto(BASE + '/employees/import-salary', { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(1500);
      await page.locator('input[type="file"]').first().setInputFiles(salFile);
      await page.getByLabel('Effective from').fill('2026-04-01');
      await page.getByRole('button', { name: /Preview salary import/i }).first().click();
      await page.getByText('2. Review preview and commit').first().waitFor({ timeout: 120000 });
      await page.waitForTimeout(1500);
      await page.getByRole('button', { name: /Commit salary import/i }).first().click();
      await page.getByText(/Committed:|Already committed:/).first().waitFor({ timeout: 120000 });
      await page.waitForTimeout(1500);

      const emps = (await api('GET', '/v1/employees?pageSize=50')).json?.items || [];
      const activeEmps = emps.filter((e) => e.status === 'ACTIVE');
      check('negNet.tempEmployeesImportedActivatedAndSalaryCommittedViaUi', activeEmps.length === 6, { activeCount: activeEmps.length });

      // TDS declarations: NNV-001 and NNV-004 have large Previous Employer Income (exact C1/C2/C3 crash trigger)
      const tHead = 'Employee Code,Regime,Financial Year,Previous Employer Income,Section 80C';
      const tLines = [tHead];
      for (let i = 1; i <= 6; i++) {
        const prev = (i === 1 || i === 4) ? 3000000 : 0;
        tLines.push(`NNV-00${i},NEW,2026-27,${prev},0`);
      }
      const tdsRes = await api('POST', '/v1/importers/excel', { csv: tLines.join('\n') }, 120000);
      check('negNet.tdsDeclarationsWithLargePrevIncomeImported', (tdsRes.status === 200 || tdsRes.status === 201) && (tdsRes.json?.errors?.length || 0) === 0, { status: tdsRes.status, errors: tdsRes.json?.errors?.length });

      // Attendance for Jan 2027 (all PRESENT, 31 days)
      const days = [];
      for (const e of activeEmps) {
        for (let d = 1; d <= 31; d++) days.push({ employeeId: e.id, date: `2027-01-${String(d).padStart(2, '0')}`, status: 'PRESENT', workedMinutes: 480, otMinutes: 0 });
      }
      const attRes = await api('POST', '/v1/attendance/days', { days }, 120000);
      check('negNet.janAttendanceRecorded', attRes.status === 200 || attRes.status === 201, { status: attRes.status });

      // Payroll via Web UI New run wizard (async ECS worker)
      await ensureBound(tempTenantId);
      await page.goto(BASE + '/payroll', { waitUntil: 'networkidle' }).catch(() => undefined);
      await page.waitForTimeout(2000);
      let modalOpen = false;
      for (let t = 1; t <= 4 && !modalOpen; t++) {
        await page.getByRole('button', { name: 'New run' }).first().click({ timeout: 10000 }).catch(() => undefined);
        try { await page.getByText('New payroll run').first().waitFor({ timeout: 8000 }); modalOpen = true; } catch {}
      }
      check('negNet.payrollNewRunModalOpenedViaUi', modalOpen);
      if (modalOpen) {
        await page.getByRole('button', { name: 'Continue', exact: true }).first().click();
        await page.waitForTimeout(500);
        await page.getByLabel('Period start', { exact: true }).last().fill('2027-01-01');
        await page.getByLabel('Period end', { exact: true }).last().fill('2027-01-31');
        await page.getByLabel('Financial year', { exact: true }).last().fill('2026-27');
        await page.getByRole('button', { name: 'Create', exact: true }).first().click();
        await page.waitForURL((u) => /\/payroll\/runs\/[0-9a-f-]{36}/i.test(u.pathname), { timeout: 90000 });
        const runId = page.url().split('/payroll/runs/')[1].split(/[?#]/)[0];
        let det = null, st = '';
        const t0 = Date.now();
        while (Date.now() - t0 < 180000) {
          await sleep(4000);
          const r = await api('GET', `/v1/payroll/runs/${runId}`);
          st = r.json?.run?.status || r.json?.status || '';
          if (st && st !== 'COMPUTING' && st !== 'PENDING' && st !== 'QUEUED' && st !== 'DRAFT') { det = r.json; break; }
        }
        await page.reload({ waitUntil: 'networkidle' }).catch(() => undefined);
        await page.waitForTimeout(4000);
        const bodyTxt = await page.locator('body').innerText();
        await page.screenshot({ path: path.join(SHOTS, 'temp-negnet-run-ui-blockers.png') });

        const results = det?.results || [];
        const negResults = results.filter((r) => BigInt(String(r.netPaise || '0')) < 0n);
        const blockers = det?.run?.blockers || det?.blockers || [];
        const negBlockers = blockers.filter((b) => b.code === 'NEGATIVE_NET');

        // Verify payment_obligations count on DB directly (zero for negative-net employees)
        let dbOblInfo = {};
        try {
          const logs = await runDbScript('check-obligations', `
            const r = await client.query('SELECT count(*)::int AS total, count(*) FILTER (WHERE amount_paisa < 0)::int AS neg FROM payment_obligations WHERE run_id = $1', ['${runId}']);
            const s = await client.query('SELECT count(*)::int AS stmts, count(*) FILTER (WHERE net_paisa < 0)::int AS negStmts FROM payroll_statements WHERE run_id = $1', ['${runId}']);
            console.log('OBL_CHECK_JSON ' + JSON.stringify({ obligations: r.rows[0], statements: s.rows[0] }));
            console.log('__QA_DB_DONE__');
          `, {});
          const m = logs.match(/OBL_CHECK_JSON (\{.*\})/);
          if (m) dbOblInfo = JSON.parse(m[1]);
        } catch (de) { dbOblInfo = { queryError: String(de.message).slice(0, 120) }; }
        report.notes.negNetDbCheck = dbOblInfo;

        check('negNet.liveWorkerRunFinalizesComputedWithNegNetBlockersNoSqlCrash', st === 'COMPUTED' && results.length === 6 && negResults.length >= 1 && negBlockers.length >= 1 && /Computed/.test(bodyTxt) && /blocker|negative net/i.test(bodyTxt), {
          runStatus: st, failureReason: det?.run?.failureReason || null, statementsCount: results.length, negativeNetStatements: negResults.length, negNetBlockersReported: negBlockers.length, uiShowsComputed: /Computed/.test(bodyTxt), uiSurfacesBlockers: /blocker|negative net/i.test(bodyTxt), dbObligations: dbOblInfo?.obligations || null, dbStatements: dbOblInfo?.statements || null,
          dbObligationsMatchNonNegativeCount: dbOblInfo?.obligations ? Number(dbOblInfo.obligations.total) === Number(dbOblInfo.statements.stmts) - Number(dbOblInfo.statements.negStmts) && Number(dbOblInfo.obligations.neg) === 0 : false,
        });

        const approveRes = await api('POST', `/v1/payroll/runs/${runId}/approve`, {});
        check('negNet.blockerRunApprovalRefused400', approveRes.status === 400, { approveStatus: approveRes.status });
      }
    } catch (e) {
      check('negNet.tempCompanyFlowNoFatalError', false, { error: String(e.message).slice(0, 250), tempTenantId });
    }

    // Safety check on pre-existing & kept demo companies
    const baseList = (await api('GET', '/v1/platform/tenants')).json?.items || [];
    const demoNames = ['Sahyadri Precision Works (Demo)', 'Kaveri Components Systems (Demo)', 'Nalanda Fabrics and Trade (Demo)', 'Yamuna Digital Services (Demo)'];
    const baseAfter = { demoCompaniesPresent: demoNames.every((n) => baseList.some((x) => x.tenantName === n)) };
    for (const nm of ['Demo Company', 'hone']) {
      const t = baseList.find((x) => x.tenantName === nm);
      if (t) { await api('POST', '/v1/auth/switch-tenant', { tenantId: t.tenantId }); const er = await api('GET', '/v1/employees?pageSize=1'); baseAfter[nm] = er.json?.total ?? (er.json?.items || []).length; }
    }
    const s500 = baseList.find((x) => String(x.tenantName || '').startsWith('QA Autonomous Sandbox 500'));
    if (s500) { await api('POST', '/v1/auth/switch-tenant', { tenantId: s500.tenantId }); const er = await api('GET', '/v1/employees?pageSize=1'); baseAfter[s500.tenantName] = er.json?.total ?? (er.json?.items || []).length; }
    // Restore operator session to a clean kept demo company (C2 Kaveri) for user login
    const kaveri = baseList.find((x) => x.tenantName === 'Kaveri Components Systems (Demo)');
    if (kaveri) await api('POST', '/v1/auth/switch-tenant', { tenantId: kaveri.tenantId });
    check('safety.preExistingAndFourDemoCompaniesIntact', baseAfter['Demo Company'] === 4 && baseAfter.hone === 0 && baseAfter['QA Autonomous Sandbox 500 060335'] === 500 && baseAfter.demoCompaniesPresent, baseAfter);
  } catch (e) {
    report.notes.fatal = String(e.message || e).slice(0, 300);
    console.error('VERIFY_FATAL', report.notes.fatal);
  } finally {
    if (browser) await browser.close().catch(() => undefined);
    // Purge temp company (only if its name matches our exact AutoPurge prefix)
    const tid = tempTenantId || (fs.existsSync(path.join(OUT, 'temp-tenant.txt')) ? fs.readFileSync(path.join(OUT, 'temp-tenant.txt'), 'utf8').trim() : '');
    if (/^[0-9a-f-]{36}$/i.test(tid)) {
      try {
        const logs = await runDbScript('purge-temp-company', `
          const t = await client.query('SELECT id, name FROM tenants WHERE id = $1', ['${tid}']);
          if (t.rows.length === 0) { console.log('TEMP_ALREADY_ABSENT'); console.log('__QA_DB_DONE__'); }
          else {
            if (!String(t.rows[0].name || '').startsWith('QA NegNet Temp AutoPurge ')) throw new Error('refusing purge: unexpected tenant name ' + t.rows[0].name);
            await client.query('UPDATE platform_operators SET last_tenant_id = NULL WHERE last_tenant_id = $1', ['${tid}']);
            await client.query('SELECT purge_tenant($1::uuid, true)', ['${tid}']);
            const c = await client.query('SELECT count(*)::int AS n FROM tenants WHERE id = $1', ['${tid}']);
            console.log('TEMP_PURGED_REMAINING_ROWS=' + c.rows[0].n);
            console.log('__QA_DB_DONE__');
          }
        `, {});
        check('cleanup.tempNegativeNetCompanyPurgedFromProd', logs.includes('TEMP_ALREADY_ABSENT') || logs.includes('TEMP_PURGED_REMAINING_ROWS=0'), { purgedOk: true });
      } catch (pe) {
        check('cleanup.tempNegativeNetCompanyPurgedFromProd', false, { purgeError: String(pe.message).slice(0, 200) });
      }
    }
    report.summary = { totalChecks: report.checks.length, passed: report.checks.filter((c) => c.pass).length, failed: report.checks.length - report.checks.filter((c) => c.pass).length };
    fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
    console.log('LIVE_VERIFY_SUMMARY ' + JSON.stringify(report.summary));
    process.exitCode = report.summary.failed === 0 ? 0 : 1;
  }
})();
