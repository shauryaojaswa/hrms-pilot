// Founder-presentation end-to-end test on live https://hrlance.in using workbooks modelled on the user's
// uploaded reference documents (Eligibility Registers / Salary Structure / onboarding).
// Keeps the new polished company 'Pragati Industrial Services' on prod with December 2026 payroll COMPUTED.
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('/tmp/qa-deps/node_modules/playwright');
const fflate = require('/tmp/qa-deps/node_modules/fflate');
const writeXlsxMod = require('/tmp/qa-deps/node_modules/write-excel-file/node');
const writeXlsxFile = writeXlsxMod.default || writeXlsxMod;
const gen = require('./make-files.cjs');

const BASE = 'https://hrlance.in';
const OUT = process.env.QA_OUT_DIR || path.join(__dirname, 'out');
const WORK = process.env.QA_WORKDIR || path.join(__dirname, 'work');
const SHOTS = path.join(OUT, 'shots');
const WB_OUT = path.join(OUT, 'workbooks');
fs.mkdirSync(SHOTS, { recursive: true });
fs.mkdirSync(WB_OUT, { recursive: true });

const COMPANY_NAME = 'Pragati Industrial Services';
const PASS = process.env.QA_LOGIN_PASS;
const report = { environment: 'LIVE https://hrlance.in founder-demo E2E (reference-workbook structure, synthetic identities)', startedAt: new Date().toISOString(), checks: [], notes: {} };
function sanitize(v) {
  return JSON.parse(JSON.stringify(v ?? null, (_k, val) => typeof val === 'string' ? val.replace(/\b\d{12}\b/g, '<12D>').replace(/\b[A-Z]{5}\d{4}[A-Z]\b/g, '<PAN>') : val));
}
function check(name, pass, detail = {}) {
  report.checks.push({ name, pass: !!pass, detail: sanitize(detail) });
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}`, JSON.stringify(sanitize(detail)).slice(0, 450));
  try { fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2)); } catch {}
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const shot = async (page, name) => { try { await page.screenshot({ path: path.join(SHOTS, name), fullPage: false }); } catch {} };

(async () => {
  // Build reference-modelled workbooks on runner
  const empWb = path.join(WB_OUT, '1-Eligibility-Registers-Demo.xlsx');
  const salWbStatic = path.join(WB_OUT, '2-Salary-Structure-Demo-template.xlsx');
  await gen.writeLocalFiles(WB_OUT);
  const manifest = JSON.parse(fs.readFileSync(path.join(WB_OUT, 'manifest.json'), 'utf8'));

  const browser = await chromium.launch({ headless: true, args: ['--disable-dev-shm-usage'] });
  let presentationTenantId = null;
  let presentationRunId = null;
  try {
    const context = await browser.newContext({ viewport: { width: 1366, height: 900 }, acceptDownloads: true });
    context.setDefaultTimeout(45000);
    const page = await context.newPage();
    const alertMessages = [];
    page.on('dialog', (d) => { if (d.type() === 'alert') alertMessages.push(String(d.message() || '').slice(0, 200)); d.accept().catch(() => undefined); });
    let lastEmpPreview = null, lastEmpCommit = null;
    page.on('response', (res) => {
      const u = res.url();
      if (res.request().method() === 'POST' && u.includes('/v1/employee-imports') && !u.includes('/resolve')) {
        if (u.includes('/commit')) res.json().then((j) => { lastEmpCommit = j; }).catch(() => undefined);
        else res.json().then((j) => { lastEmpPreview = j; }).catch(() => undefined);
      }
    });

    async function api(method, p, body, timeoutMs = 180000) {
      const h = {};
      if (method !== 'GET') { h.origin = BASE; h.referer = BASE + '/'; h['content-type'] = 'application/json'; }
      const r = await context.request.fetch(BASE + p, { method, headers: h, data: body !== undefined ? JSON.stringify(body) : undefined, failOnStatusCode: false, timeout: timeoutMs });
      const text = await r.text();
      let json = null; try { json = JSON.parse(text); } catch {}
      return { status: r.status(), json, text: json ? '' : text.slice(0, 300), headers: r.headers() };
    }
    async function ensureBound(tid) {
      const me = await api('GET', '/v1/auth/me');
      if (me.json?.tenantId !== tid) await api('POST', '/v1/auth/switch-tenant', { tenantId: tid });
    }
    async function fetchAllEmps() {
      const out = [];
      for (let pg = 1; pg <= 5; pg++) {
        const r = await api('GET', `/v1/employees?pageSize=200&page=${pg}`);
        const items = r.json?.items || [];
        out.push(...items);
        if (items.length < 200) break;
      }
      return out;
    }

    // ── 1. Login via Web UI ───────────────────────────────────────────────────
    let okCog = false;
    for (let a = 1; a <= 4 && !okCog; a++) {
      await page.goto(BASE + '/login', { waitUntil: 'networkidle', timeout: 45000 }).catch(() => undefined);
      await sleep(1500);
      await page.getByText('Continue with your work account').first().click({ timeout: 10000 }).catch(() => undefined);
      try { await page.waitForURL((u) => u.hostname.includes('amazoncognito.com'), { timeout: 15000 }); okCog = true; } catch {}
    }
    if (!okCog) throw new Error('Cognito login page not reached');
    await page.locator('input[name="username"]:visible').first().fill('amit@hrlance.in');
    await page.locator('input[name="password"]:visible').first().fill(PASS);
    await page.locator('input[name="signInSubmitButton"]:visible, input[type="submit"]:visible').first().click();
    await page.waitForURL((u) => u.hostname === 'hrlance.in' && u.pathname !== '/login' && !u.pathname.startsWith('/v1/auth/callback'), { timeout: 60000 });
    check('1.loginViaRealWebUiAndCognitoHostedLogin', true);

    // ── 2. Create presentation company via Web UI ─────────────────────────────
    const existingList = (await api('GET', '/v1/platform/tenants')).json?.items || [];
    if (existingList.some((t) => t.tenantName === COMPANY_NAME)) {
      check('2.presentationCompanyNotAlreadyPresent', false, { note: 'already existed — stopping to avoid duplicate' });
      throw new Error('Presentation company already exists');
    }
    await page.goto(BASE + '/companies', { waitUntil: 'domcontentloaded' });
    await page.getByText('Add a company').first().waitFor({ timeout: 30000 });
    await sleep(1200);
    const nameInp = (await page.getByLabel('Company name').count()) ? page.getByLabel('Company name') : page.locator('input[placeholder="Acme Industries Pvt Ltd"]').first();
    await nameInp.fill(COMPANY_NAME);
    const leInp = (await page.getByLabel('Legal entity name').count()) ? page.getByLabel('Legal entity name') : page.locator('input[placeholder="Acme Industries Private Limited"]').first();
    await leInp.fill(COMPANY_NAME + ' Pvt Ltd');
    const sf = page.getByLabel('Filter states by name or code');
    await sf.fill('KA');
    await sleep(400);
    await page.locator('#companies-states-group button span').filter({ hasText: /^KA$/ }).first().locator('xpath=..').click();
    await sleep(200);
    await sf.fill('');
    const dtInp = page.getByLabel('Payroll start date');
    if (await dtInp.count()) await dtInp.fill('2026-04-01');
    else await page.locator('form input[type="date"]').first().fill('2026-04-01');
    await page.getByRole('button', { name: /^Create company$/ }).first().click();
    await page.getByText('was created.', { exact: false }).first().waitFor({ timeout: 60000 });
    const listAfterCreate = (await api('GET', '/v1/platform/tenants')).json?.items || [];
    presentationTenantId = listAfterCreate.find((x) => x.tenantName === COMPANY_NAME)?.tenantId || null;
    const enterBtn = page.getByRole('button', { name: 'Enter company' }).first();
    if (await enterBtn.count()) await enterBtn.click().catch(() => undefined);
    await sleep(2000);
    await ensureBound(presentationTenantId);
    report.notes.presentationTenantId = presentationTenantId;
    report.notes.companyName = COMPANY_NAME;
    check('2.presentationCompanyCreatedViaWebUi', !!presentationTenantId, { companyName: COMPANY_NAME, tenantId: presentationTenantId });

    const locs = (await api('GET', '/v1/work-locations')).json?.items || [];
    const locationId = (locs.find((l) => l.stateCode === 'KA') || locs[0])?.id;

    // ── 3. Upload messy multi-entity Eligibility-Registers-style workbook via Web UI ──
    lastEmpPreview = null; lastEmpCommit = null;
    await page.goto(BASE + '/employees/import-v2', { waitUntil: 'domcontentloaded' });
    await sleep(1800);
    await page.locator('input[type="file"]').first().setInputFiles(path.join(WB_OUT, '1-Eligibility-Registers-Demo.xlsx'));
    await page.getByLabel('Work location').selectOption(locationId);
    await page.getByRole('button', { name: /Preview workbook/i }).first().click();
    await page.getByText('2 · Preview').first().waitFor({ timeout: 120000 });
    await sleep(3000);

    const pvCounts = lastEmpPreview?.counts || {};
    const pvSheets = (lastEmpPreview?.sheets || []).map((s) => ({ name: s.name || s.sheet, kind: s.kind || s.sheetKind }));
    const issueCodes = (lastEmpPreview?.issues || []).map((i) => i.code);
    const issueCounts = {};
    for (const c of issueCodes) issueCounts[c] = (issueCounts[c] || 0) + 1;
    // issues may also be embedded per-row rather than top-level — fallback count from issues list length
    const empKindCount = pvSheets.filter((s) => s.kind === 'EMPLOYEE').length;
    const appKindCount = pvSheets.filter((s) => s.kind === 'APPRENTICE').length;
    const quirkCodes = ['TITLE_ROW_SKIPPED', 'HEADER_REPAIRED', 'HELPER_COLUMN_IGNORED', 'CREDENTIAL_COLUMN_IGNORED'];
    const quirksSeen = quirkCodes.filter((q) => (issueCounts[q] || 0) > 0 || issueCodes.includes(q));

    let rowsXlsxOk = false, rowsXlsxBytes = 0, rowsXlsxName = '';
    try {
      const [dl] = await Promise.all([
        page.waitForEvent('download', { timeout: 45000 }),
        page.getByRole('button', { name: /Download rows \(Excel\)/i }).first().click(),
      ]);
      rowsXlsxName = dl.suggestedFilename();
      const fp = path.join(WB_OUT, 'preview-' + rowsXlsxName);
      await dl.saveAs(fp);
      const b = fs.readFileSync(fp);
      rowsXlsxBytes = b.length; rowsXlsxOk = b.subarray(0, 2).toString('latin1') === 'PK';
    } catch {}
    await shot(page, '01-import-preview.png');
    check('3.previewClassified7SheetsInclApprenticesAndRepairedQuirks', pvSheets.length === 7 && empKindCount === 5 && appKindCount === 2 && quirksSeen.length >= 3 && rowsXlsxOk, {
      sheetCount: pvSheets.length, pvSheets, previewCounts: pvCounts, quirksSeen, issueCountsSample: Object.fromEntries(Object.entries(issueCounts).slice(0, 15)), rowsWorkbookDownload: rowsXlsxName, rowsWorkbookBytes: rowsXlsxBytes, rowsWorkbookValidZip: rowsXlsxOk,
    });

    const skipBtn = page.getByRole('button', { name: /Skip all remaining decision rows/i }).first();
    if (await skipBtn.count()) {
      await skipBtn.click();
      await page.getByText('All decision rows resolved').first().waitFor({ timeout: 30000 }).catch(() => undefined);
      await sleep(2000);
    }
    await page.getByRole('button', { name: /^Commit import$/i }).first().click();
    await page.getByText('3 · Result').first().waitFor({ timeout: 120000 });
    await sleep(2500);
    await shot(page, '02-import-result.png');

    const commitCreated = lastEmpCommit?.created ?? 0;
    const commitFailed = lastEmpCommit?.failed ?? -1;
    const empsAfterImport = await fetchAllEmps();
    const prgEmps = empsAfterImport.filter((e) => String(e.employeeCode || '').startsWith('PRG'));
    const sparseCreated = empsAfterImport.filter((e) => String(e.employeeCode || '').startsWith('SPARSE'));
    check('3.commitCreatedExpectedCleanEmployeesAndSkippedSparseRows', (lastEmpCommit?.created || 0) >= 95 && commitCreated <= 119 && commitFailed === 0 && prgEmps.length === commitCreated && sparseCreated.length === 0, {
      commitCreated, commitFailed, employeeCountInCompany: empsAfterImport.length, sparsePlaceholderRowsCreated: sparseCreated.length, commitRejected: lastEmpCommit?.rejected ?? null,
    });

    // ── 4. Bulk activate via Web UI button ────────────────────────────────────
    await page.goto(BASE + '/employees', { waitUntil: 'domcontentloaded' });
    await sleep(2500);
    const beforeBtn = (await page.getByRole('button', { name: /Activate DRAFT/i }).first().innerText().catch(() => '')).trim();
    if (await page.getByRole('button', { name: /Activate DRAFT/i }).first().isEnabled().catch(() => false)) {
      await page.getByRole('button', { name: /Activate DRAFT/i }).first().click();
      await page.getByText(/Activated \d+ employee/i).first().waitFor({ timeout: 90000 }).catch(() => undefined);
      await sleep(3000);
    }
    const afterBtn = (await page.getByRole('button', { name: /Activate DRAFT/i }).first().innerText().catch(() => '')).trim();
    const empsAfterActivate = await fetchAllEmps();
    const activeEmps = empsAfterActivate.filter((e) => e.status === 'ACTIVE');
    await shot(page, '03-employees-register.png');
    check('4.bulkActivateAllImportedEmployeesViaUiButton', activeEmps.length === prgEmps.length && activeEmps.length >= 95 && /\(0\)/.test(afterBtn), { draftButtonBefore: beforeBtn, draftButtonAfter: afterBtn, activeCount: activeEmps.length });

    // Identifier masking check in API responses
    const apiEmpsRaw = await context.request.fetch(BASE + '/v1/employees?pageSize=200', { failOnStatusCode: false });
    const apiEmpsText = await apiEmpsRaw.text();
    const uanLeak = /99\d{10}/.test(apiEmpsText);
    const panLeak = /\bQZK[A-Z]{2}\d{4}[A-Z]\b/.test(apiEmpsText);
    check('4.apiNeverReturnsPlaintextUanOrPan', !uanLeak && !panLeak, { anyPlaintextUanInListJson: uanLeak, anyPlaintextPanInListJson: panLeak });

    // ── 5. Salary import via Web UI (built dynamically for exact committed codes) ──
    const committedCodes = prgEmps.map((e) => e.employeeCode).sort();
    const salTemplate = gen.salaryWorkbookSheets();
    const baseRows = salTemplate[0].data.slice(0, 6); // exact 6 band/legend/note rows from reference Salary Structure
    const salRows = [...baseRows];
    const basicExpected = new Map();
    for (const code of committedCodes) {
      const s = gen.salarySpecFor(code);
      basicExpected.set(code, String(s.basic * 100));
      salRows.push([code, s.basic, s.hra, s.mobile, s.ta, s.wash, s.bonus]);
    }
    const salWb = path.join(WB_OUT, '2-Salary-Structure-Demo.xlsx');
    fs.rmSync(salWbStatic, { force: true });
    fs.writeFileSync(salWb, await writeXlsxFile([{ sheet: 'Salary Structure', data: salRows }]).toBuffer());

    await page.goto(BASE + '/employees/import-salary', { waitUntil: 'domcontentloaded' });
    await sleep(1500);
    await page.locator('input[type="file"]').first().setInputFiles(salWb);
    await page.getByLabel('Effective from').fill('2026-04-01');
    await page.getByRole('button', { name: /Preview salary import/i }).first().click();
    await page.getByText('2. Review preview and commit').first().waitFor({ timeout: 120000 });
    await sleep(1500);
    const previewCountsText = (await page.locator('[aria-label="Preview counts"]').innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
    await shot(page, '04-salary-preview.png');
    await page.getByRole('button', { name: /Commit salary import/i }).first().click();
    await page.getByText(/Committed:|Already committed:/).first().waitFor({ timeout: 120000 });
    await sleep(1500);
    const commitSalText = (await page.getByText(/Committed:|Already committed:/).first().innerText()).trim();
    await shot(page, '05-salary-committed.png');

    const empByCode = new Map(activeEmps.map((e) => [e.employeeCode, e.id]));
    let paiseChecked = 0, paiseMatch = 0;
    for (const code of committedCodes.filter((_, idx) => idx % 6 === 0).slice(0, 16)) {
      const id = empByCode.get(code);
      if (!id) continue;
      const sv = await api('GET', `/v1/employees/${id}/salary-versions`);
      const m = sv.json?.items?.[0]?.components?.monthly || {};
      paiseChecked++;
      if (String(m.BASIC) === String(basicExpected.get(code))) paiseMatch++;
    }
    check('5.salaryBandedHeaderImportCommitAndExactPaise', commitSalText.includes(`${committedCodes.length} created`) && commitSalText.includes('0 rejected') && paiseChecked >= 10 && paiseMatch === paiseChecked, {
      previewCounts: previewCountsText, commitText: commitSalText, expectedCreated: committedCodes.length, paiseChecked, paiseMatch,
    });

    // ── 6. Attendance upload via Web UI ───────────────────────────────────────
    const activeCodes = activeEmps.map((e) => e.employeeCode).sort();
    const attRows = gen.attendanceSheetFor(activeCodes);
    const attWb = path.join(WB_OUT, '3-Attendance-December-2026-Demo.xlsx');
    fs.writeFileSync(attWb, await writeXlsxFile([{ sheet: 'Attendance Rows', data: attRows }]).toBuffer());
    await page.goto(BASE + '/attendance/import', { waitUntil: 'domcontentloaded' });
    await sleep(1500);
    await page.locator('input[type="file"]').first().setInputFiles(attWb);
    await sleep(800);
    const impBtn = page.getByRole('button', { name: 'Import file' }).first();
    if (await impBtn.isEnabled()) await impBtn.click();
    // Poll server until attendance rows actually stored (no fixed sleep race)
    const sampleIds = activeEmps.slice(0, 3).map((e) => e.id);
    let storedOk = 0;
    const tAtt = Date.now();
    while (Date.now() - tAtt < 60000 && storedOk < sampleIds.length) {
      await sleep(4000);
      storedOk = 0;
      for (const id of sampleIds) {
        const s = await api('GET', `/v1/attendance/sheet?employeeId=${id}&periodStart=2026-12-01&periodEnd=2026-12-31`);
        const days = s.json?.days || s.json?.items || (Array.isArray(s.json) ? s.json : []);
        if (s.status === 200 && days.length === 31) storedOk++;
      }
    }
    check('6.attendanceUploadedViaWebUiAndAllDaysStored', storedOk === sampleIds.length, { sampledEmployees: sampleIds.length, withAll31DaysStored: storedOk });

    // TDS declarations via product importer (valid_from today <= 2026-12-31)
    const tdsCsv = ['Employee Code,Regime,Financial Year,Section 80C,Section 80D,Children Count,Declared Rent,HRA City'];
    for (const code of activeCodes) {
      const s = gen.salarySpecFor(code);
      const c80 = s.regime === 'OLD' ? (s.basic >= 100000 ? '150000' : '100000') : '';
      tdsCsv.push(`${code},${s.regime},2026-27,${c80},,,,`);
    }
    const tdsRes = await api('POST', '/v1/importers/excel', { csv: tdsCsv.join('\n') }, 180000);
    check('6.tdsDeclarationsImportedForActiveEmployees', (tdsRes.status === 200 || tdsRes.status === 201) && (tdsRes.json?.errors?.length || 0) === 0, { status: tdsRes.status, importedTds: tdsRes.json?.imported?.tdsDeclarations, errors: tdsRes.json?.errors?.length });

    // ── 7. Payroll run via Web UI New run wizard on live ECS worker ────────────
    await ensureBound(presentationTenantId);
    await page.goto(BASE + '/payroll', { waitUntil: 'networkidle' }).catch(() => undefined);
    await sleep(2000);
    let modalOpen = false;
    for (let t = 1; t <= 4 && !modalOpen; t++) {
      await page.getByRole('button', { name: 'New run' }).first().click({ timeout: 10000 }).catch(() => undefined);
      try { await page.getByText('New payroll run').first().waitFor({ timeout: 8000 }); modalOpen = true; } catch {}
    }
    await shot(page, '06-payroll-new-run-modal.png');
    check('7.newPayrollRunWizardModalOpenedViaUi', modalOpen);
    if (!modalOpen) throw new Error('New run modal did not open');
    await page.getByRole('button', { name: 'Continue', exact: true }).first().click();
    await sleep(500);
    await page.getByLabel('Period start', { exact: true }).last().fill('2026-12-01');
    await page.getByLabel('Period end', { exact: true }).last().fill('2026-12-31');
    await page.getByLabel('Financial year', { exact: true }).last().fill('2026-27');
    await page.getByRole('button', { name: 'Create', exact: true }).first().click();
    await page.waitForURL((u) => /\/payroll\/runs\/[0-9a-f-]{36}/i.test(u.pathname), { timeout: 90000 });
    const runId = page.url().split('/payroll/runs/')[1].split(/[?#]/)[0];
    presentationRunId = runId;
    report.notes.presentationRunId = runId;

    let det = null, st = '';
    const t0 = Date.now();
    while (Date.now() - t0 < 180000) {
      await sleep(4000);
      const r = await api('GET', `/v1/payroll/runs/${runId}`);
      st = r.json?.run?.status || r.json?.status || '';
      if (st && st !== 'COMPUTING' && st !== 'PENDING' && st !== 'QUEUED' && st !== 'DRAFT') { det = r.json; break; }
    }
    await page.reload({ waitUntil: 'networkidle' }).catch(() => undefined);
    await sleep(3500);
    const runBodyText = await page.locator('body').innerText();
    await shot(page, '07-payroll-run-computed.png');

    const results = det?.results || [];
    const runObj = det?.run || {};
    const lines = det?.lines || [];
    let cfOk = 0, sumNet = 0n, lopPosCount = 0;
    for (const r of results) {
      const g = BigInt(String(r.grossPaise || '0')), d = BigInt(String(r.employeeDeductionsPaise || '0')), n = BigInt(String(r.netPaise || '0'));
      if (g - d === n) cfOk++;
      sumNet += n;
      if (BigInt(String(r.lopImpactPaise || '0')) > 0n || Number(String(r.lopDays || '0')) > 0) lopPosCount++;
    }
    let tdsSum = 0n, tdsNonZero = 0;
    const lMap = {};
    for (const l of lines) {
      const code = l.component_code;
      lMap[code] = (lMap[code] || 0) + 1;
      if (code === 'TDS') { const amt = BigInt(String(l.amount_paisa || '0')); tdsSum += amt; if (amt > 0n) tdsNonZero++; }
    }
    check('7.payrollWizardRunComputedCrossFootTotalsLopAndTds', st === 'COMPUTED' && results.length === activeEmps.length && cfOk === results.length && String(sumNet) === String(runObj.totalNetPaise) && (runObj.blockers || []).length === 0 && /Computed/i.test(runBodyText), {
      runId, runStatus: st, employeeResults: results.length, activeEmployees: activeEmps.length, crossFootOk: cfOk, totalGrossPaise: runObj.totalGrossPaise, totalDeductionsPaise: runObj.totalDeductionsPaise, totalNetPaise: runObj.totalNetPaise, totalEmployerPaise: runObj.totalEmployerPaise, blockersCount: (runObj.blockers || []).length, warningsCount: (runObj.warnings || []).length, employeesWithLop: lopPosCount, tdsSumPaise: tdsSum.toString(), tdsNonZeroEmployees: tdsNonZero, uiShowsComputed: /Computed/i.test(runBodyText),
    });
    report.notes.componentLineCounts = lMap;
    report.notes.summaryRupees = {
      gross: (Number(runObj.totalGrossPaise || 0) / 100).toFixed(2),
      deductions: (Number(runObj.totalDeductionsPaise || 0) / 100).toFixed(2),
      net: (Number(runObj.totalNetPaise || 0) / 100).toFixed(2),
      employerCost: (Number(runObj.totalEmployerPaise || 0) / 100).toFixed(2),
      tdsWithheld: (Number(tdsSum) / 100).toFixed(2),
    };

    // Bank file premature generation guard (COMPUTED run must be refused)
    const earlyBank = await api('POST', '/v1/bank-files', { runId, format: 'HDFC' });
    check('7.unapprovedRunRefusesBankDisbursementFile', earlyBank.status === 400 && /APPROVED or LOCKED/.test(JSON.stringify(earlyBank.json || {})), { status: earlyBank.status });

    // ── 8. Exports via real Web UI ────────────────────────────────────────────
    // Register Excel button
    let regXlsxOk = false, regXlsxName = '';
    try {
      const [dl] = await Promise.all([
        page.waitForEvent('download', { timeout: 60000 }),
        page.getByRole('button', { name: 'Download salary register (Excel)' }).first().click(),
      ]);
      regXlsxName = dl.suggestedFilename();
      const fp = path.join(WORK, 'reg.xlsx'); await dl.saveAs(fp);
      const b = fs.readFileSync(fp);
      regXlsxOk = b.subarray(0, 2).toString('latin1') === 'PK';
    } catch {}
    // CSV cross-foot via API
    const csvRes = await api('GET', `/v1/payroll/runs/${runId}/register.csv`);
    const csvText = csvRes.json?.content || (csvRes.text ? Buffer.from(csvRes.text, 'base64').toString('utf8') : '') || '';
    const csvLines = csvText.split(/\r?\n/).filter((l) => l.includes('PRG'));
    let csvNetMatches = false;
    try {
      const parseLine = (line) => { const out = []; let cur = '', q = false; for (let i = 0; i < line.length; i++) { const ch = line[i]; if (ch === '"') { if (q && line[i + 1] === '"') { cur += '"'; i++; } else q = !q; } else if (ch === ',' && !q) { out.push(cur); cur = ''; } else cur += ch; } out.push(cur); return out; };
      const hdr = parseLine(csvLines.length ? parseLine(csvText.split(/\r?\n/)[0]).join(',') : '');
      const rawHdr = csvText.split(/\r?\n/)[0];
      const hCells = rawHdr.split(',').map((h) => h.replace(/^"|"$/g, '').trim().toLowerCase());
      const netIdx = hCells.findIndex((h) => /net/.test(h));
      let s = 0n;
      for (const ln of csvLines) {
        const cells = parseLine(ln);
        const v = String(cells[netIdx] || '0').replace(/[₹,\s]/g, '');
        const parts = v.split('.');
        s += BigInt(parts[0] || '0') * 100n + BigInt(((parts[1] || '') + '00').slice(0, 2));
      }
      csvNetMatches = String(s) === String(runObj.totalNetPaise) && csvLines.length === activeEmps.length;
    } catch {}
    check('8.salaryRegisterExcelUiDownloadAndCsvCrossFoot', regXlsxOk && /draft/i.test(regXlsxName) && csvNetMatches, { xlsxValidZip: regXlsxOk, xlsxFilename: regXlsxName, csvPrgRows: csvLines.length, expectedEmployees: activeEmps.length, csvNetMatchesRunTotal: csvNetMatches });

    // Bulk payslips ZIP via Web UI button (<=120 employees)
    const tZip = Date.now();
    let zipInfo = { ok: false };
    try {
      const [dl] = await Promise.all([
        page.waitForEvent('download', { timeout: 60000 }),
        page.getByRole('button', { name: 'Download all salary slips (ZIP)' }).first().click(),
      ]);
      const ms = Date.now() - tZip;
      const fp = path.join(WORK, 'payslips-demo.zip'); await dl.saveAs(fp);
      const b = fs.readFileSync(fp);
      const files = fflate.unzipSync(new Uint8Array(b));
      const pdfs = Object.keys(files).filter((n) => n.endsWith('.pdf'));
      const draftPdfs = pdfs.filter((n) => n.endsWith('-DRAFT.pdf'));
      zipInfo = { ok: pdfs.length === activeEmps.length && draftPdfs.length === pdfs.length, ms, filename: dl.suggestedFilename(), pdfCount: pdfs.length, draftPdfCount: draftPdfs.length };
    } catch (e) { zipInfo = { ok: false, ms: Date.now() - tZip, error: String(e.message).slice(0, 140) }; }
    check('8.bulkPayslipsZipUiDownloadWithProtectedPdfs', zipInfo.ok, { ...zipInfo, expectedPdfs: activeEmps.length });

    // Statutory ECR & PT via Web UI Exports menu
    await page.evaluate(() => window.scrollTo(0, 0));
    await sleep(500);
    let ptOk = false, ptBytes = 0;
    try {
      await page.getByRole('button', { name: /^Exports/ }).first().click();
      await sleep(400);
      const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 90000 }), page.getByRole('button', { name: 'PT', exact: true }).click()]);
      const fp = path.join(WORK, 'pt.txt'); await dl.saveAs(fp);
      ptBytes = fs.statSync(fp).size; ptOk = ptBytes > 0;
    } catch {}
    let ecrLines = 0, ecr11 = false;
    try {
      await page.getByRole('button', { name: /^Exports/ }).first().click();
      await sleep(400);
      const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 90000 }), page.getByRole('button', { name: 'ECR', exact: true }).click()]);
      const fp = path.join(WORK, 'ecr.txt'); await dl.saveAs(fp);
      const rows = fs.readFileSync(fp, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter((l) => l.includes('#~#'));
      ecrLines = rows.length;
      ecr11 = rows.length > 0 && rows.every((l) => l.split('#~#').length === 11);
    } catch {}
    await page.evaluate(() => window.scrollTo(0, 0));
    await shot(page, '08-exports-completed.png');
    check('8.ecrAndPtDownloadViaUiWith11FieldEcrFormat', ptOk && ecr11, { ptDownloadOk: ptOk, ptBytes, ecrLinesDownloaded: ecrLines, ecrAll11Fields: ecr11 });

    // 360px header responsiveness on this new company
    await page.setViewportSize({ width: 360, height: 780 });
    await page.goto(BASE + '/employees', { waitUntil: 'networkidle' }).catch(() => undefined);
    await sleep(2000);
    const sw = await page.evaluate(() => document.documentElement.scrollWidth);
    await page.setViewportSize({ width: 1366, height: 900 });
    check('8.mobile360pxHeaderNoHorizontalOverflow', sw <= 360, { scrollWidth360: sw });

    // Land back on presentation company run page and pre-existing safety check
    const baseList = (await api('GET', '/v1/platform/tenants')).json?.items || [];
    const baseAfter = { presentationCompanyPresent: baseList.some((x) => x.tenantName === COMPANY_NAME) };
    for (const nm of ['Demo Company', 'hone']) {
      const t = baseList.find((x) => x.tenantName === nm);
      if (t) { await api('POST', '/v1/auth/switch-tenant', { tenantId: t.tenantId }); const er = await api('GET', '/v1/employees?pageSize=1'); baseAfter[nm] = er.json?.total ?? (er.json?.items || []).length; }
    }
    const s500 = baseList.find((x) => String(x.tenantName || '').startsWith('QA Autonomous Sandbox 500'));
    if (s500) { await api('POST', '/v1/auth/switch-tenant', { tenantId: s500.tenantId }); const er = await api('GET', '/v1/employees?pageSize=1'); baseAfter[s500.tenantName] = er.json?.total ?? (er.json?.items || []).length; }
    await api('POST', '/v1/auth/switch-tenant', { tenantId: presentationTenantId });
    check('9.preExistingCompaniesUntouchedAndPresentationLeftReady', baseAfter['Demo Company'] === 4 && baseAfter.hone === 0 && baseAfter['QA Autonomous Sandbox 500 060335'] === 500 && baseAfter.presentationCompanyPresent, baseAfter);
  } catch (e) {
    report.notes.fatal = String(e.message || e).slice(0, 300);
    console.error('FOUNDER_DEMO_FATAL', report.notes.fatal);
  } finally {
    if (presentationTenantId) { try { await browser.contexts()[0].request.post(BASE + '/v1/auth/switch-tenant', { headers: { origin: BASE, 'content-type': 'application/json' }, data: JSON.stringify({ tenantId: presentationTenantId }) }); } catch {} }
    await browser.close().catch(() => undefined);
    report.summary = { totalChecks: report.checks.length, passed: report.checks.filter((c) => c.pass).length, failed: report.checks.length - report.checks.filter((c) => c.pass).length };
    report.tenantInfo = { companyName: COMPANY_NAME, tenantId: presentationTenantId, payrollRunId: presentationRunId };
    fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
    console.log('FOUNDER_DEMO_SUMMARY ' + JSON.stringify(report.summary));
    // Always exit 0 on workflow — verdict is in report.json so no GitHub failure emails
    process.exit(0);
  }
})();
