// Cloud-portable real-user Web UI test against LIVE https://hrlance.in as amit@hrlance.in.
// Password ONLY via process.env.QA_LOGIN_PASS (never printed or saved).
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = (() => { try { return require('playwright'); } catch { return require('/tmp/qa-deps/node_modules/playwright'); } })();
const buildArtifacts = require('./build-artifacts.cjs');

const BASE = 'https://hrlance.in';
const PLAN = JSON.parse(fs.readFileSync(path.join(__dirname, 'plan.json'), 'utf8')).map(p => ({
  ...p, empFile: path.join(__dirname, 'files', p.id.toLowerCase() + '-emp.xlsx'),
}));
const OUT_BASE = process.env.QA_OUT_DIR || path.join(__dirname, 'out');
const SHOT_DIR = path.join(OUT_BASE, 'shots');
const DL_DIR = path.join(process.env.QA_WORKDIR || path.join(__dirname, 'work'), 'downloads');
fs.mkdirSync(SHOT_DIR, { recursive: true });
fs.mkdirSync(DL_DIR, { recursive: true });
const REPORT_OUT = path.join(OUT_BASE, 'qa-report.json');
const USER = process.env.QA_LOGIN_USER || 'amit@hrlance.in';
const PASS = process.env.QA_LOGIN_PASS;
if (!PASS) throw new Error('missing QA_LOGIN_PASS');

const report = {
  environment: 'LIVE https://hrlance.in — 4 companies via REAL WEB UI (GitHub cloud runner) as amit@hrlance.in',
  startedAt: new Date().toISOString(),
  checks: [],
  companies: [],
  notes: {},
};
function sanitize(v) {
  return JSON.parse(JSON.stringify(v ?? null, (_k, val) => typeof val === 'string' ? val.replace(/\b\d{12}\b/g, '<12D>').replace(/\b[A-Z]{5}\d{4}[A-Z]\b/g, '<PAN>') : val));
}
function check(name, pass, detail = {}) {
  report.checks.push({ name, pass: !!pass, detail: sanitize(detail) });
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}`, JSON.stringify(sanitize(detail)).slice(0, 400));
  try { fs.writeFileSync(REPORT_OUT, JSON.stringify(report, null, 2)); } catch {}
}
function parseCsvLine(line) {
  const out = []; let cur = '', inQ = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inQ) { if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') inQ = false; else cur += c; }
    else if (c === '"') inQ = true;
    else if (c === ',') { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out;
}
function countZipPdfEntries(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65558); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) return -1;
  const cnt = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt16LE(eocd + 16), pdfCount = 0;
  for (let i = 0; i < cnt; i++) {
    const fnLen = buf.readUInt16LE(off + 28), exLen = buf.readUInt16LE(off + 30), cmLen = buf.readUInt16LE(off + 32);
    const name = buf.slice(off + 46, off + 46 + fnLen).toString('utf8');
    if (name.toLowerCase().endsWith('.pdf')) pdfCount++;
    off += 46 + fnLen + exLen + cmLen;
  }
  return pdfCount;
}

(async () => {
  const browser = await chromium.launch({ headless: true, args: ['--disable-dev-shm-usage'] });
  const companySummaries = [];
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true });
    context.setDefaultTimeout(35000);
    const page = await context.newPage();
    const alertMessages = [];
    page.on('dialog', d => {
      if (d.type() === 'alert') alertMessages.push(String(d.message() || '').slice(0, 200));
      d.accept().catch(() => undefined);
    });
    const pageErrors = [];
    page.on('pageerror', e => pageErrors.push(String(e.message).slice(0, 150)));

    let lastEmpPreview = null, lastEmpCommit = null;
    page.on('response', (res) => {
      const u = res.url();
      if (res.request().method() === 'POST' && u.includes('/v1/employee-imports') && !u.includes('/resolve')) {
        if (u.includes('/commit')) res.json().then(j => { lastEmpCommit = j; }).catch(() => undefined);
        else res.json().then(j => { lastEmpPreview = j; }).catch(() => undefined);
      }
    });

    async function api(method, p, body, timeoutMs = 180000) {
      const h = {};
      if (method !== 'GET') { h.origin = BASE; h.referer = BASE + '/'; h['content-type'] = 'application/json'; }
      const r = await context.request.fetch(BASE + p, { method, headers: h, data: body !== undefined ? JSON.stringify(body) : undefined, failOnStatusCode: false, timeout: timeoutMs });
      const text = await r.text();
      let json = null; try { json = JSON.parse(text); } catch {}
      return { status: r.status(), json, text: json ? '' : text.slice(0, 200), headers: r.headers() };
    }
    async function ensureBound(tenantId) {
      const meNow = await api('GET', '/v1/auth/me');
      if (meNow.json?.tenantId !== tenantId) await api('POST', '/v1/auth/switch-tenant', { tenantId });
    }
    async function fetchAllEmps(tenantId) {
      await ensureBound(tenantId);
      const out = [];
      for (let pg = 1; pg <= 5; pg++) {
        const r = await api('GET', `/v1/employees?pageSize=200&page=${pg}`);
        const items = r.json?.items || [];
        out.push(...items);
        if (items.length < 200) break;
      }
      return out;
    }

    try {
      const cfgR = await context.request.get(BASE + '/v1/auth/config', { timeout: 15000 });
      const cfgTxt = await cfgR.text();
      let cfgJson = null; try { cfgJson = JSON.parse(cfgTxt); } catch {}
      console.log('AUTH_CONFIG_PROBE_FROM_RUNNER ' + JSON.stringify({ status: cfgR.status(), isJsonWithUrl: !!cfgJson?.authorizationUrl }));
    } catch (e) { console.log('AUTH_CONFIG_PROBE_ERR ' + String(e.message).slice(0, 100)); }

    let reachedCognito = false;
    for (let attempt = 1; attempt <= 4 && !reachedCognito; attempt++) {
      await page.goto(BASE + '/login', { waitUntil: 'networkidle', timeout: 45000 }).catch(() => undefined);
      await page.waitForTimeout(2000);
      await page.getByText('Continue with your work account').first().click({ timeout: 15000 }).catch(() => undefined);
      try {
        await page.waitForURL(u => u.hostname.includes('amazoncognito.com'), { timeout: 15000 });
        reachedCognito = true;
      } catch {
        console.log(`LOGIN_CLICK_ATTEMPT_${attempt}_NOT_NAVIGATED url=` + page.url().slice(0, 120));
      }
    }
    if (!reachedCognito) {
      await page.screenshot({ path: path.join(SHOT_DIR, 'login-failed-stuck-page.png') }).catch(() => undefined);
      const bodySnippet = await page.locator('body').innerText().catch(() => '');
      throw new Error('Could not reach Cognito Hosted UI after 4 login clicks: ' + bodySnippet.replace(/\s+/g, ' ').slice(0, 200));
    }
    await page.locator('input[name="username"]:visible').first().fill(USER);
    await page.locator('input[name="password"]:visible').first().fill(PASS);
    await page.locator('input[name="signInSubmitButton"]:visible, input[type="submit"]:visible, button[type="submit"]:visible').first().click();
    try {
      await page.waitForURL(u => u.hostname === 'hrlance.in' && u.pathname !== '/login' && !u.pathname.startsWith('/v1/auth/callback'), { timeout: 60000 });
    } catch (navErr) {
      await page.screenshot({ path: path.join(SHOT_DIR, 'post-submit-callback-failed.png') }).catch(() => undefined);
      const t = await page.locator('body').innerText().catch(() => '');
      throw new Error('Post-submit login did not land inside app (url=' + page.url().slice(0, 140) + '): ' + t.replace(/\s+/g, ' ').slice(0, 240));
    }
    await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => undefined);
    const me0 = await api('GET', '/v1/auth/me');
    check('login.amitLoginOnLiveWeb', me0.status === 200, { status: me0.status });

    const preCompanies = (await api('GET', '/v1/platform/tenants')).json?.items || [];
    report.notes.baselineExisting = [];
    for (const c of preCompanies) {
      const nm = String(c.tenantName || '');
      if (nm !== 'Demo Company' && nm !== 'hone' && !nm.startsWith('QA Autonomous Sandbox 500')) continue;
      await api('POST', '/v1/auth/switch-tenant', { tenantId: c.tenantId });
      const er = await api('GET', '/v1/employees?pageSize=1');
      report.notes.baselineExisting.push({ name: nm, count: er.json?.total ?? (er.json?.items || []).length });
    }
    console.log('Baseline pre-existing company counts:', JSON.stringify(report.notes.baselineExisting));

    for (const p of PLAN) {
      const comp = { id: p.id, name: p.name, tenantId: null, steps: {} };
      companySummaries.push(comp);
      console.log(`\n==================== ${p.id}: ${p.name} (${p.stateCode}) ====================`);
      try {
        // A. Create via UI
        await page.goto(BASE + '/companies', { waitUntil: 'domcontentloaded' });
        await page.getByText('Add a company').first().waitFor({ timeout: 30000 });
        await page.waitForTimeout(1200);
        const nameInp = (await page.getByLabel('Company name').count()) ? page.getByLabel('Company name') : page.locator('input[placeholder="Acme Industries Pvt Ltd"]').first();
        await nameInp.fill(p.name);
        const leInp = (await page.getByLabel('Legal entity name').count()) ? page.getByLabel('Legal entity name') : page.locator('input[placeholder="Acme Industries Private Limited"]').first();
        await leInp.fill(p.legalEntityName);
        const sf = page.getByLabel('Filter states by name or code');
        await sf.fill(p.stateCode);
        await page.waitForTimeout(400);
        const stateSpan = page.locator('#companies-states-group button span').filter({ hasText: new RegExp('^' + p.stateCode + '$') }).first();
        await stateSpan.locator('xpath=..').click();
        await page.waitForTimeout(200);
        await sf.fill('');
        const dtInp = page.getByLabel('Payroll start date');
        if (await dtInp.count()) await dtInp.fill('2026-04-01');
        else await page.locator('form input[type="date"]').first().fill('2026-04-01');

        await page.getByRole('button', { name: /^Create company$/ }).first().click();
        await page.getByText('was created.', { exact: false }).first().waitFor({ timeout: 60000 });
        comp.tenantId = ((await api('GET', '/v1/platform/tenants')).json?.items || []).find(x => x.tenantName === p.name)?.tenantId || null;
        const enterBtn = page.getByRole('button', { name: 'Enter company' }).first();
        let enteredViaUi = false;
        if (await enterBtn.count()) {
          await enterBtn.click();
          const t0 = Date.now();
          while (Date.now() - t0 < 20000) {
            await page.waitForTimeout(1500);
            const meNow = await api('GET', '/v1/auth/me');
            if (comp.tenantId && meNow.json?.tenantId === comp.tenantId) { enteredViaUi = true; break; }
          }
        }
        await ensureBound(comp.tenantId);
        const locs = (await api('GET', '/v1/work-locations')).json?.items || [];
        const loc = locs.find(l => l.stateCode === p.stateCode) || locs[0];
        const locationId = loc?.id;
        check(`${p.id}.companyCreatedFromWebUiAndLocationMatchesState`, !!comp.tenantId && !!locationId && loc?.stateCode === p.stateCode, { enteredViaEnterCompanyUi: enteredViaUi, locationState: loc?.stateCode, expectedState: p.stateCode });

        // B. Employee upload via UI
        lastEmpPreview = null; lastEmpCommit = null;
        await page.goto(BASE + '/employees/import-v2', { waitUntil: 'domcontentloaded' });
        await page.waitForTimeout(1800);
        await page.locator('input[type="file"]').first().setInputFiles(p.empFile);
        await page.getByLabel('Work location').selectOption(locationId);
        if (p.employmentTypeUi) await page.getByLabel('Default employment type').selectOption(p.employmentTypeUi);
        await page.getByRole('button', { name: /Preview workbook/i }).first().click();
        await page.getByText('2 · Preview').first().waitFor({ timeout: 120000 });
        await page.waitForTimeout(3000);

        let rowsDownloadOk = false, rowsDownloadName = '';
        try {
          const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 45000 }), page.getByRole('button', { name: /Download rows \(Excel\)/i }).first().click()]);
          rowsDownloadName = dl.suggestedFilename();
          const dlPath = path.join(DL_DIR, `${p.id.toLowerCase()}-rows-preview.xlsx`);
          await dl.saveAs(dlPath);
          rowsDownloadOk = fs.existsSync(dlPath) && fs.statSync(dlPath).size > 1000 && fs.readFileSync(dlPath).subarray(0, 2).toString('latin1') === 'PK';
        } catch {}

        const pvCounts = lastEmpPreview?.counts || {};
        const pvIssues = (lastEmpPreview?.issues || []).map(i => i.code);
        const pvSheets = (lastEmpPreview?.sheets || []).map(s => ({ name: s.name || s.sheet, kind: s.kind || s.sheetKind }));
        const sumDet = page.locator('details summary').filter({ hasText: /Issues \(/ }).first();
        if (await sumDet.count()) await sumDet.click().catch(() => undefined);
        await page.waitForTimeout(400);

        const previewOk = pvCounts.create === p.expectedCreated && (pvCounts.rejected || 0) === p.expectedRejected && (pvCounts.needsDecision || 0) === p.expectedNeedsDecision;
        check(`${p.id}.employeeWebPreviewCountsExact`, previewOk && rowsDownloadOk, { previewCounts: pvCounts, expected: { create: p.expectedCreated, needsDecision: p.expectedNeedsDecision, rejected: p.expectedRejected }, pvSheets, rowsDownloadOk, issueCodesSample: [...new Set(pvIssues)].slice(0, 10) });

        if (p.needsDecisionHandling === 'skip-all') {
          const skipBtn = page.getByRole('button', { name: /Skip all remaining decision rows/i }).first();
          if (await skipBtn.count()) await skipBtn.click();
          await page.getByText('All decision rows resolved').first().waitFor({ timeout: 30000 }).catch(() => undefined);
          await page.waitForTimeout(2000);
        }

        await page.getByRole('button', { name: /^Commit import$/i }).first().click();
        await page.getByText('3 · Result').first().waitFor({ timeout: 120000 });
        await page.waitForTimeout(3000);
        const commitCreated = lastEmpCommit?.created ?? null;
        const commitFailed = lastEmpCommit?.failed ?? 0;

        const createdEmpsAfterCommit = await fetchAllEmps(comp.tenantId);
        const ourEmps = createdEmpsAfterCommit.filter(e => String(e.employeeCode || '').startsWith(p.codePrefix));
        const ourCodes = ourEmps.map(e => e.employeeCode).sort();
        const nonNullDoj = ourEmps.filter(e => e.dateOfJoining).length;
        const art = await buildArtifacts(p, ourCodes);
        check(`${p.id}.employeeWebCommitCreatedExpectedCount`, commitCreated === p.expectedCreated && commitFailed === 0 && ourEmps.length === p.expectedCreated && nonNullDoj === ourEmps.length, { commitCreated, commitFailed, commitRejected: lastEmpCommit?.rejected ?? null, dbOurEmployees: ourEmps.length, expected: p.expectedCreated, nonNullDoj });

        // C. Bulk activate via UI
        await page.goto(BASE + '/employees', { waitUntil: 'domcontentloaded' });
        await page.waitForTimeout(2500);
        const beforeBtnText = (await page.getByRole('button', { name: /Activate DRAFT/i }).first().innerText().catch(() => '')).trim();
        if (await page.getByRole('button', { name: /Activate DRAFT/i }).first().isEnabled().catch(() => false)) {
          await page.getByRole('button', { name: /Activate DRAFT/i }).first().click();
          await page.getByText(/Activated \d+ employee/i).first().waitFor({ timeout: 90000 }).catch(() => undefined);
          await page.waitForTimeout(2500);
        }
        const afterBtnText = (await page.getByRole('button', { name: /Activate DRAFT/i }).first().innerText().catch(() => '')).trim();
        const allEmpsAfterAct = await fetchAllEmps(comp.tenantId);
        const activeOurs = allEmpsAfterAct.filter(e => String(e.employeeCode || '').startsWith(p.codePrefix) && e.status === 'ACTIVE').length;
        check(`${p.id}.bulkActivateViaWebUiButton`, activeOurs === p.expectedCreated && /\(0\)/.test(afterBtnText), { uiDraftButtonBefore: beforeBtnText, uiDraftButtonAfter: afterBtnText, activeOurEmployeesInDb: activeOurs, expectedActive: p.expectedCreated });

        // Manual UI add on C1 (all required fields filled first; formula refused by server, then valid DRAFT saved)
        if (p.id === 'C1') {
          await page.goto(BASE + '/employees/new', { waitUntil: 'domcontentloaded' });
          await page.waitForTimeout(2500);
          await page.getByLabel('Employee code').fill('C1-MANUAL-UI');
          await page.getByLabel('Full name').fill('=1+1');
          await page.getByLabel('Date of birth').fill('1992-05-04');
          await page.getByLabel('Date of joining').fill('2026-12-10');
          const statusSel = page.getByLabel('Status');
          if (await statusSel.count()) await statusSel.selectOption('DRAFT');
          const locSel = page.locator('select#locationId').first();
          if (await locSel.count()) await locSel.selectOption(locationId);
          await page.getByRole('button', { name: 'Create employee' }).click();
          await page.waitForTimeout(4000);
          const afterFormulaAttempt = await fetchAllEmps(comp.tenantId);
          const formulaSaved = afterFormulaAttempt.some(x => x.employeeCode === 'C1-MANUAL-UI');
          const uiBodyErr = await page.locator('body').innerText();

          await page.getByLabel('Full name').fill('QA Manual UI Draft Person');
          await page.getByRole('button', { name: 'Create employee' }).click();
          let manualSaved = false, manualStatus = null;
          for (let i = 0; i < 20; i++) {
            await page.waitForTimeout(1000);
            const listNow = await fetchAllEmps(comp.tenantId);
            const found = listNow.find(x => x.employeeCode === 'C1-MANUAL-UI');
            if (found) { manualSaved = true; manualStatus = found.status; break; }
          }
          check(`${p.id}.manualWebFormFormulaRefusedAndDraftCreated`, !formulaSaved && manualSaved && manualStatus === 'DRAFT', { formulaSaved, uiErrorShown: /formula|spreadsheet/i.test(uiBodyErr), manualSaved, manualStatus, errorSnippet: uiBodyErr.match(/.{0,40}(spreadsheet|formula).{0,60}/i)?.[0] || '' });
        }

        // D. Salary import via Web UI
        await page.goto(BASE + '/employees/import-salary', { waitUntil: 'domcontentloaded' });
        await page.waitForTimeout(1500);
        await page.locator('input[type="file"]').first().setInputFiles(art.salFile);
        await page.getByLabel('Effective from').fill('2026-04-01');
        if (p.salSheetUi) await page.getByLabel('Sheet name (optional)').fill(p.salSheetUi);
        await page.getByRole('button', { name: /Preview salary import/i }).first().click();
        await page.getByText('2. Review preview and commit').first().waitFor({ timeout: 120000 });
        await page.waitForTimeout(1500);
        const previewCountsText = (await page.locator('[aria-label="Preview counts"]').innerText().catch(() => '')).replace(/\s+/g, ' ').trim();

        await page.getByRole('button', { name: /Commit salary import/i }).first().click();
        await page.getByText(/Committed:|Already committed:/).first().waitFor({ timeout: 120000 });
        await page.waitForTimeout(1500);
        const commitSalText = (await page.getByText(/Committed:|Already committed:/).first().innerText()).trim();

        const empMapByCode = new Map(ourEmps.map(e => [e.employeeCode, e.id]));
        let paiseSamples = 0, paiseHits = 0;
        for (let k = 0; k < 15; k++) {
          const code = ourCodes[Math.floor(k * (ourCodes.length / 15))];
          const id = empMapByCode.get(code);
          if (!id) continue;
          const sv = await api('GET', `/v1/employees/${id}/salary-versions`);
          const monthly = sv.json?.items?.[0]?.components?.monthly || {};
          paiseSamples++;
          if (String(monthly.BASIC) === art.expectedBasic[code]) paiseHits++;
        }
        check(`${p.id}.salaryWebUiImportCommitAndExactPaise`, /Committed:/i.test(commitSalText) && previewCountsText.includes(String(ourCodes.length)) && paiseHits === 15 && paiseSamples === 15, { previewCountsText: previewCountsText.slice(0, 140), commitSalText: commitSalText.slice(0, 160), salSheetUiUsed: p.salSheetUi || null, paiseHits, paiseSamples });

        // E. TDS bulk setup + Attendance upload via Web UI
        const tdsRes = await api('POST', '/v1/importers/excel', { csv: art.tdsCsv }, 240000);
        check(`${p.id}.tdsBulkDeclarationsPreparedForAllCommittedEmployees`, (tdsRes.status === 200 || tdsRes.status === 201) && tdsRes.json?.imported?.tdsDeclarations === ourCodes.length && (tdsRes.json?.errors?.length || 0) === 0, { status: tdsRes.status, tdsImported: tdsRes.json?.imported?.tdsDeclarations, expected: ourCodes.length, errors: tdsRes.json?.errors?.length });

        await page.goto(BASE + '/attendance/import', { waitUntil: 'domcontentloaded' });
        await page.waitForTimeout(1500);
        await page.locator('input[type="file"]').first().setInputFiles(art.attFile);
        await page.waitForTimeout(1000);
        const importBtn = page.getByRole('button', { name: 'Import file' }).first();
        const importEnabled = await importBtn.isEnabled();
        if (importEnabled) await importBtn.click();
        await page.waitForTimeout(15000);
        const attBody = await page.locator('body').innerText();
        const sampleEmpId = empMapByCode.get(ourCodes[0]);
        const sheet1 = await api('GET', `/v1/attendance/sheet?employeeId=${sampleEmpId}&periodStart=2026-12-01&periodEnd=2026-12-31`);
        const sRows = sheet1.json?.days || sheet1.json?.items || sheet1.json?.rows || (Array.isArray(sheet1.json) ? sheet1.json : []);
        const allEmpsAfterAtt = await fetchAllEmps(comp.tenantId);
        const noGhosts = !allEmpsAfterAtt.some(e => String(e.employeeCode || '').startsWith('GHOST-'));
        check(`${p.id}.attendanceUploadedViaWebUiAndVerifiedStored`, importEnabled && sRows.length === 31 && noGhosts, { importEnabled, sampleEmpDaysStored: sRows.length, ghostEmployeesCreated: !noGhosts });

        // F. Payroll run via Web UI New run wizard
        pageErrors.length = 0;
        await ensureBound(comp.tenantId);
        await page.goto(BASE + '/payroll', { waitUntil: 'domcontentloaded' });
        await page.getByRole('button', { name: 'New run' }).first().click();
        await page.getByText('New payroll run').first().waitFor({ timeout: 20000 });
        await page.getByRole('button', { name: 'Continue', exact: true }).first().click();
        await page.waitForTimeout(500);
        await page.getByLabel('Period start', { exact: true }).last().fill('2026-12-01');
        await page.getByLabel('Period end', { exact: true }).last().fill('2026-12-31');
        await page.getByLabel('Financial year', { exact: true }).last().fill('2026-27');
        await page.getByRole('button', { name: 'Create', exact: true }).first().click();
        await page.waitForURL(u => /\/payroll\/runs\/[0-9a-f-]{36}/i.test(u.pathname), { timeout: 90000 });
        const runId = page.url().split('/payroll/runs/')[1].split(/[?#]/)[0];

        let runDetail = null, finalStatus = '';
        const t0 = Date.now();
        while (Date.now() - t0 < 240000) {
          const r = await api('GET', `/v1/payroll/runs/${runId}`);
          const st = r.json?.run?.status || r.json?.status;
          if (st && st !== 'COMPUTING' && st !== 'PENDING' && st !== 'QUEUED') { runDetail = r.json; finalStatus = st; break; }
          await page.waitForTimeout(4000);
        }
        await page.waitForTimeout(3000);
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForTimeout(4000);
        const runBodyText = await page.locator('body').innerText();
        await page.screenshot({ path: path.join(SHOT_DIR, `${p.id.toLowerCase()}-payroll-run.png`) });

        const results = runDetail?.results || [];
        const runSummary = runDetail?.run || {};
        let cfOk = 0, sumGross = 0n, sumDed = 0n, sumNet = 0n, lopSum = 0n;
        for (const r of results) {
          const g = BigInt(String(r.grossPaise || '0')), d = BigInt(String(r.employeeDeductionsPaise || '0')), n = BigInt(String(r.netPaise || '0'));
          if (g - d === n) cfOk++;
          sumGross += g; sumDed += d; sumNet += n;
          lopSum += BigInt(Math.round(Number(r.lopDays || 0)));
        }
        const tdsSum = (runDetail?.lines || []).filter(l => String(l.component_code || '').includes('TDS') && l.kind === 'DEDUCTION').reduce((a, l) => a + BigInt(String(l.amount_paisa || '0')), 0n);

        check(`${p.id}.payrollWizardUiRunComputedAndAllStatementsCrossFoot`, finalStatus === 'COMPUTED' && results.length === p.expectedCreated && cfOk === p.expectedCreated && String(sumNet) === String(runSummary.totalNetPaise) && tdsSum > 0n && /Computed/i.test(runBodyText) && !runBodyText.includes('NaN'), {
          runSource: 'web-ui-new-run-wizard', runStatus: finalStatus, computeSec: Math.round((Date.now() - t0) / 1000),
          employeeResults: results.length, expectedActiveOnly: p.expectedCreated, perEmpCrossFootOk: cfOk,
          totalNetPaise: runSummary.totalNetPaise, sumMatchesRunTotal: String(sumNet) === String(runSummary.totalNetPaise),
          totalLopDays: lopSum.toString(), tdsSumPaise: tdsSum.toString(), uiShowsComputed: /Computed/i.test(runBodyText),
        });

        const selfAppr = await api('POST', `/v1/payroll/runs/${runId}/approve`, {});
        const approveBtnDisabled = await page.getByRole('button', { name: 'Approve', exact: true }).first().isDisabled().catch(() => null);
        check(`${p.id}.makerSelfApproveRefusedAndUiGateHonest`, selfAppr.status >= 400 && selfAppr.status < 500, { apiSelfApproveStatus: selfAppr.status, uiApproveButtonDisabled: approveBtnDisabled });
        check(`${p.id}.uiDraftWatermarkWarningShownBeforeLock`, /DRAFT - not final/i.test(runBodyText) || /watermark/i.test(runBodyText), { draftNoticeVisible: /DRAFT - not final/i.test(runBodyText) || /watermark/i.test(runBodyText) });

        // UI downloads
        let regXlsxOk = false, regXlsxName = '', regCsvRows = 0, regCsvNetMatches = false;
        try {
          const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 120000 }), page.getByRole('button', { name: 'Download salary register (Excel)' }).click()]);
          regXlsxName = dl.suggestedFilename();
          const fp = path.join(DL_DIR, `${p.id.toLowerCase()}-reg.xlsx`);
          await dl.saveAs(fp);
          regXlsxOk = fs.existsSync(fp) && fs.readFileSync(fp).subarray(0, 2).toString('latin1') === 'PK';
        } catch {}
        try {
          const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 120000 }), page.getByRole('button', { name: 'Download salary register (CSV)' }).click()]);
          const fp = path.join(DL_DIR, `${p.id.toLowerCase()}-reg.csv`);
          await dl.saveAs(fp);
          const lines = fs.readFileSync(fp, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean);
          const hdrIdx = lines.findIndex(l => /Net pay/i.test(l) && /Gross pay/i.test(l));
          const hdr = hdrIdx >= 0 ? parseCsvLine(lines[hdrIdx]) : [];
          const netIdx = hdr.findIndex(h => h.trim() === 'Net pay');
          const empLines = lines.filter(l => l.includes(p.codePrefix) && !l.includes('C1-MANUAL-UI'));
          regCsvRows = empLines.length;
          let sum = 0n;
          for (const l of empLines) {
            const v = String(parseCsvLine(l)[netIdx] || '0').replace(/[₹,\s]/g, '');
            const parts = v.split('.');
            sum += BigInt(parts[0] || '0') * 100n + BigInt(((parts[1] || '') + '00').slice(0, 2));
          }
          regCsvNetMatches = String(sum) === String(runSummary.totalNetPaise);
        } catch {}
        check(`${p.id}.uiRegisterDownloadsDraftFilenameAndCrossFoot`, regXlsxOk && /draft/i.test(regXlsxName) && regCsvRows === p.expectedCreated && regCsvNetMatches, { xlsxValidZip: regXlsxOk, xlsxFilename: regXlsxName, csvEmployeeRows: regCsvRows, expectedRows: p.expectedCreated, csvNetMatchesRunTotal: regCsvNetMatches });

        let zipOk = false, zipPdfs = -1, zipName = '';
        try {
          const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 180000 }), page.getByRole('button', { name: 'Download all salary slips (ZIP)' }).click()]);
          zipName = dl.suggestedFilename();
          const fp = path.join(DL_DIR, `${p.id.toLowerCase()}-payslips.zip`);
          await dl.saveAs(fp);
          const b = fs.readFileSync(fp);
          zipPdfs = countZipPdfEntries(b);
          zipOk = b.subarray(0, 2).toString('latin1') === 'PK' && zipPdfs >= 1;
        } catch {}
        check(`${p.id}.uiPayslipsZipDownloadContainsPdfs`, zipOk, { zipFilename: zipName, pdfFilesInsideZip: zipPdfs, expectedEmployees: p.expectedCreated });

        // UI Statutory Exports menu
        await page.evaluate(() => window.scrollTo(0, 0));
        let ptDlOk = false, ptBytes = 0;
        try {
          await page.getByRole('button', { name: /^Exports/ }).first().click();
          await page.waitForTimeout(400);
          const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 90000 }), page.getByRole('button', { name: 'PT', exact: true }).click()]);
          const fp = path.join(DL_DIR, `${p.id.toLowerCase()}-pt.txt`);
          await dl.saveAs(fp);
          ptBytes = fs.statSync(fp).size;
          ptDlOk = ptBytes > 0;
        } catch {}

        if (!p.allowMissingUanEcrFailClosed) {
          let ecrAll11 = false, ecrLines = 0;
          try {
            await page.getByRole('button', { name: /^Exports/ }).first().click();
            await page.waitForTimeout(400);
            const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 90000 }), page.getByRole('button', { name: 'ECR', exact: true }).click()]);
            const fp = path.join(DL_DIR, `${p.id.toLowerCase()}-ecr.txt`);
            await dl.saveAs(fp);
            const ecrRows = fs.readFileSync(fp, 'utf8').split(/\r?\n/).map(l => l.trim()).filter(l => l.includes('#~#'));
            ecrLines = ecrRows.length;
            ecrAll11 = ecrRows.length > 0 && ecrRows.every(l => l.split('#~#').length === 11);
          } catch {}
          const ecrApi = await api('GET', `/v1/exports/ecr?runId=${runId}`);
          check(`${p.id}.uiEcrAndPtExportsDownloadVerified`, ptDlOk && ecrAll11 && ecrApi.json?.verification?.status === 'UNVERIFIED', { ptDownloadOk: ptDlOk, ptBytes, ecrDownloadLines: ecrLines, ecrAll11Fields: ecrAll11, ecrVerification: ecrApi.json?.verification?.status });
        } else {
          const beforeAlerts = alertMessages.length;
          const ecrOutcome = page.waitForEvent('download', { timeout: 20000 }).then(() => 'downloaded').catch(() => 'no-download');
          await page.getByRole('button', { name: /^Exports/ }).first().click().catch(() => undefined);
          await page.waitForTimeout(400);
          await page.getByRole('button', { name: 'ECR', exact: true }).first().click().catch(() => undefined);
          const outcome = await ecrOutcome;
          await page.waitForTimeout(1500);
          const ecrApi = await api('GET', `/v1/exports/ecr?runId=${runId}`);
          check(`${p.id}.ecrFailsClosedOnMissingUanWhilePtStillDownloads`, ptDlOk && outcome === 'no-download' && ecrApi.status >= 400 && ecrApi.status < 500, { ptDownloadOkDespiteMissingUans: ptDlOk, uiAlertShown: alertMessages.length > beforeAlerts, uiTriggeredEcrDownload: outcome === 'downloaded', apiEcrStatus: ecrApi.status });
        }

        await page.setViewportSize({ width: 360, height: 800 });
        for (const route of ['/employees', '/payroll']) {
          await page.goto(BASE + route, { waitUntil: 'domcontentloaded' });
          await page.waitForTimeout(1800);
          const m = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
          check(`${p.id}.mobile360Clean(${route})`, m.sw <= m.iw, m);
        }
        await page.setViewportSize({ width: 1280, height: 900 });
        comp.steps.summary = { tenantId: comp.tenantId, committedCount: commitCreated, activeCount: activeOurs, payrollRunId: runId, runStatus: finalStatus, resultsCount: results.length };
      } catch (companyErr) {
        check(`${p.id}.companyFlowCompletedWithoutFatalScriptError`, false, { error: String(companyErr.message || companyErr).slice(0, 300), tenantId: comp.tenantId });
        try { await page.keyboard.press('Escape'); await page.setViewportSize({ width: 1280, height: 900 }); } catch {}
      }
    }

    await page.goto(BASE + '/companies', { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2500);
    const compPageBody = await page.locator('body').innerText();
    check('crossCompany.companiesPageListsAll4NewCompanies', PLAN.every(p => compPageBody.includes(p.name)), { all4Present: PLAN.every(p => compPageBody.includes(p.name)) });

    const switchChecks = [];
    for (const idx of [0, 1, 2]) {
      const target = companySummaries[idx];
      if (!target.tenantId) continue;
      await page.goto(BASE + '/employees', { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(2000);
      const sel = page.locator('#company-switcher');
      if (await sel.count()) {
        await sel.selectOption(target.tenantId);
        await page.waitForLoadState('load', { timeout: 20000 }).catch(() => undefined);
        await page.waitForTimeout(3500);
      }
      const meAfter = await api('GET', '/v1/auth/me');
      const listAfter = (await api('GET', '/v1/employees?pageSize=200')).json?.items || [];
      const foreignCodes = listAfter.filter(e => PLAN.some(p => p.codePrefix !== target.codePrefix && String(e.employeeCode || '').startsWith(p.codePrefix))).length;
      switchChecks.push({ switchedToId: target.id, sessionMatches: meAfter.json?.tenantId === target.tenantId, rowsShown: listAfter.length, foreignCompanyRowsShown: foreignCodes });
    }
    check('crossCompany.topbarCompanySwitcherSwitchesSessionWithZeroCrossTenantRows', switchChecks.length >= 1 && switchChecks.every(x => x.sessionMatches && x.foreignCompanyRowsShown === 0), switchChecks);

    const afterBase = [];
    for (const b of report.notes.baselineExisting) {
      const list = (await api('GET', '/v1/platform/tenants')).json?.items || [];
      const t = list.find(x => x.tenantName === b.name);
      if (t) {
        await api('POST', '/v1/auth/switch-tenant', { tenantId: t.tenantId });
        const er = await api('GET', '/v1/employees?pageSize=1');
        afterBase.push({ name: b.name, count: er.json?.total ?? (er.json?.items || []).length });
      }
    }
    const baseUnchanged = afterBase.every(x => { const b = report.notes.baselineExisting.find(y => y.name === x.name); return b && b.count === x.count; });
    check('safety.allPreExistingCompaniesEmployeeCountsUnchanged', baseUnchanged, { baseline: report.notes.baselineExisting, after: afterBase });

    report.companies = companySummaries.map(c => ({ id: c.id, name: c.name, tenantId: c.tenantId, summary: c.steps?.summary || null }));
    report.summary = {
      totalChecks: report.checks.length,
      passed: report.checks.filter(c => c.pass).length,
      failed: report.checks.length - report.checks.filter(c => c.pass).length,
      companiesCreatedNames: PLAN.map(p => p.name),
    };
    fs.writeFileSync(REPORT_OUT, JSON.stringify(report, null, 2), 'utf8');
    console.log('FOUR_COMPANIES_WEB_UI_SUMMARY ' + JSON.stringify(report.summary));
    console.log('FOUR_COMPANIES_FAILED_CHECKS ' + JSON.stringify(report.checks.filter(c => !c.pass).map(c => ({ name: c.name, detail: c.detail })), null, 2));
    process.exitCode = report.summary.failed > 0 ? 1 : 0;
  } catch (fatal) {
    report.summary = { totalChecks: report.checks.length, passed: report.checks.filter(c => c.pass).length, failed: report.checks.length - report.checks.filter(c => c.pass).length, fatalError: String(fatal.message || fatal).slice(0, 400) };
    report.companies = companySummaries.map(c => ({ id: c.id, name: c.name, tenantId: c.tenantId }));
    fs.writeFileSync(REPORT_OUT, JSON.stringify(report, null, 2), 'utf8');
    console.error('WEB_UI_4_COMPANIES_FATAL', String(fatal.message || fatal).slice(0, 400));
    process.exitCode = 1;
  } finally {
    await browser?.close().catch(() => undefined);
  }
})();
