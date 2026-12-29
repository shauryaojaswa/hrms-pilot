const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('/tmp/qa-deps/node_modules/playwright');
const writeMod = require('/tmp/qa-deps/node_modules/write-excel-file/node');
const writeXlsxFile = writeMod.default || writeMod;

const BASE = 'https://hrlance.in';
const WORK = process.env.QA_WORKDIR || '/tmp/sv/work';
const OUT = process.env.QA_OUT_DIR || '/tmp/sv/out';
const SHOTS = path.join(OUT, 'shots');
fs.mkdirSync(SHOTS, { recursive: true });
fs.mkdirSync(WORK, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const HEADERS = [
  'Project', 'Emp Code', 'Emp Name', 'Father name', 'DOB', 'DOJ', 'DOL', 'Gender',
  'Present Address', 'City', 'State', 'Permanent Address', 'City ', 'State',
  'Mobile No', 'Aadhar Card No', 'Pan No', 'Bank No', 'IFSC Code', 'UAN No', 'PF Account No', 'ESIC N0',
];
const pan = (n) => ['QZK', 'M' + String.fromCharCode(65 + n), '61' + String(10 + n), 'R'].join('');

function empRow(code, name, p) {
  return ['Unit A', code, name, 'Father Name', '1991-06-12', '2024-04-01', null, 'MALE', '45 Peenya', 'Bengaluru', 'KA', null, null, null, '9822110001', null, p || null, '66010000999', 'HDFC0001234', null, null, null];
}

(async () => {
  const report = { checks: [], tempTenantId: null };
  const check = (name, pass, detail = {}) => {
    report.checks.push({ name, pass: !!pass, detail });
    report.summary = { passed: report.checks.filter((c) => c.pass).length, failed: report.checks.filter((c) => !c.pass).length, total: report.checks.length };
    console.log(`${pass ? 'PASS' : 'FAIL'} ${name} ` + JSON.stringify(detail).slice(0, 550));
    fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
  };
  const browser = await chromium.launch({ headless: true, args: ['--disable-dev-shm-usage'] });
  try {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 1100 }, acceptDownloads: true });
    ctx.setDefaultTimeout(45000);
    const page = await ctx.newPage();
    page.on('dialog', (d) => d.accept().catch(() => undefined)); // auto-confirm undo confirm dialog
    let lastImport = null;
    page.on('response', (r) => {
      if (r.request().method() === 'POST' && r.url().includes('/v1/employee-imports/master-xlsx?')) {
        r.json().then((j) => { lastImport = { status: r.status(), body: j }; }).catch(() => undefined);
      }
    });
    async function api(method, p, body) {
      const h = method === 'GET' ? {} : { origin: BASE, referer: BASE + '/', 'content-type': 'application/json' };
      const r = await ctx.request.fetch(BASE + p, { method, headers: h, data: body !== undefined ? JSON.stringify(body) : undefined, failOnStatusCode: false });
      const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch {}
      return { status: r.status(), json: j };
    }

    const navs = [];
    page.on('framenavigated', (fr) => {
      if (fr === page.mainFrame()) { try { const u = new URL(fr.url()); navs.push(u.origin + u.pathname); if (navs.length > 40) navs.shift(); } catch {} }
    });
    let loggedIn = false;
    let lastLoginErr = null;
    for (let attempt = 1; attempt <= 3 && !loggedIn; attempt++) {
      let okCog = false;
      for (let a = 1; a <= 3 && !okCog; a++) {
        await page.goto(BASE + '/login', { waitUntil: 'networkidle', timeout: 45000 }).catch(() => undefined);
        await sleep(1200);
        await page.getByText('Continue with your work account').first().click({ timeout: 10000 }).catch(() => undefined);
        try { await page.waitForURL((u) => u.hostname.includes('amazoncognito.com'), { timeout: 15000 }); okCog = true; } catch {}
      }
      if (!okCog) { lastLoginErr = 'Cognito page not reached'; continue; }
      await page.locator('input[name="username"]:visible').first().fill('amit@hrlance.in');
      await page.locator('input[name="password"]:visible').first().fill(process.env.QA_LOGIN_PASS);
      await page.locator('input[name="signInSubmitButton"]:visible, input[type="submit"]:visible, button[type="submit"]:visible').first().click();
      await page.waitForURL((u) => u.hostname === 'hrlance.in' && !u.pathname.startsWith('/v1/auth/callback'), { timeout: 40000, waitUntil: 'domcontentloaded' }).catch((e) => { lastLoginErr = String(e.message || e).slice(0, 200); });
      await sleep(2500);
      const meR = await ctx.request.get(BASE + '/v1/auth/me').catch(() => null);
      const ptR = await ctx.request.get(BASE + '/v1/platform/tenants').catch(() => null);
      const meSt = meR ? meR.status() : 0;
      const ptSt = ptR ? ptR.status() : 0;
      if (meSt === 200 || ptSt === 200) loggedIn = true;
      else {
        const u = new URL(page.url());
        const bodySnippet = (await page.locator('body').innerText().catch(() => '')).slice(0, 400);
        report.loginDebug = { attempt, lastLoginErr, urlOriginPath: u.origin + u.pathname, bodySnippet, meSt, ptSt, navs: [...navs] };
        console.log('LOGIN_DEBUG ' + JSON.stringify(report.loginDebug));
      }
    }
    if (!loggedIn) throw new Error('login session not established: ' + JSON.stringify(report.loginDebug || { lastLoginErr }).slice(0, 500));
    check('1.loginOk', true);

    const tmpName = 'Status Verify Tmp ' + String(Date.now()).slice(-6);
    const cr = await api('POST', '/v1/platform/tenants', { name: tmpName, legalEntityName: tmpName + ' Pvt Ltd', states: ['KA'], payrollStartDate: '2026-04-01' });
    const tenants = (await api('GET', '/v1/platform/tenants')).json?.items || [];
    report.tempTenantId = tenants.find((t) => t.tenantName === tmpName)?.tenantId || null;
    fs.writeFileSync(path.join(WORK, 'temp-tenant-id.txt'), report.tempTenantId || '');
    if (!report.tempTenantId) throw new Error('temp company not created ' + cr.status);
    await api('POST', '/v1/auth/switch-tenant', { tenantId: report.tempTenantId });
    check('2.tempCompanyReady', true, { tenantId: report.tempTenantId });

    await page.goto(BASE + '/employees/import', { waitUntil: 'domcontentloaded', timeout: 45000 });
    const statusBox = page.locator('div[role="status"][aria-live="polite"]').first();
    await statusBox.waitFor({ state: 'visible', timeout: 30000 });
    await sleep(1000);
    const initialStatus = await statusBox.innerText();
    const hasButtons = (await page.getByRole('button', { name: 'Delete selected file', exact: true }).count()) === 1
      && (await page.getByRole('button', { name: 'Clear status', exact: true }).count()) === 1;
    check('3.initialStatusNotUploadedAndButtonsPresent', initialStatus.includes('NOT UPLOADED YET') && hasButtons, { initialStatus: initialStatus.slice(0, 120), hasButtons });

    // Build a small 3-row workbook (2 have PAN, 1 blank PAN)
    const wbPath = path.join(WORK, 'demo3.xlsx');
    await writeXlsxFile([{ sheet: 'Employee Master', data: [HEADERS, empRow('ST001', 'Status One', pan(1)), empRow('ST002', 'Status Two', pan(2)), empRow('ST003', 'Status Three', null)] }]).toFile(wbPath);

    // Select file -> status says SELECTED NOT UPLOADED YET -> Delete selected file -> back to NOT UPLOADED YET
    await page.locator('input[type="file"]').first().setInputFiles(wbPath);
    await sleep(800);
    const selStatus = await statusBox.innerText();
    await page.getByRole('button', { name: 'Delete selected file', exact: true }).click();
    await sleep(500);
    const afterDelFileStatus = await statusBox.innerText();
    check('4.selectThenDeleteSelectedFileResetsStatus', selStatus.includes('FILE SELECTED') && selStatus.includes('NOT UPLOADED YET') && afterDelFileStatus.includes('NOT UPLOADED YET') && !afterDelFileStatus.includes('demo3.xlsx'), { selStatus: selStatus.slice(0, 120), afterDelFileStatus: afterDelFileStatus.slice(0, 120) });

    // Upload with Pan No required -> partial import: 2 created, 1 rejected
    await page.getByLabel('Required setting for Pan No').selectOption('required');
    lastImport = null;
    await page.locator('input[type="file"]').first().setInputFiles(wbPath);
    await sleep(500);
    await page.getByRole('button', { name: 'Import file', exact: true }).click();
    const t0 = Date.now();
    while (Date.now() - t0 < 60000 && !lastImport) await sleep(1000);
    await sleep(1200);
    const sAfterPart = await statusBox.innerText();
    const bodyHasFieldCheck = (await page.getByText('Field check — why fields passed or were rejected', { exact: true }).count()) === 1;
    const bodyHasRowVerify = (await page.getByText('Row-by-row verification', { exact: true }).count()) === 1;
    check('5.partialImportStatusFieldCheckAndRowVerifyTables', sAfterPart.includes('PARTIALLY IMPORTED') && lastImport?.body?.imported?.employees === 2 && lastImport?.body?.results?.length === 3 && bodyHasFieldCheck && bodyHasRowVerify, { status: sAfterPart.slice(0, 200), imported: lastImport?.body?.imported, resultsCount: lastImport?.body?.results?.length, bodyHasFieldCheck, bodyHasRowVerify });
    await page.getByText('Field check — why fields passed or were rejected', { exact: true }).scrollIntoViewIfNeeded().catch(() => undefined);
    await page.screenshot({ path: path.join(SHOTS, '15-upload-status-and-field-check.png'), fullPage: true });

    // Delete uploaded batch (undo) -> 2 permanently deleted, DB employee list loses them
    const [undoResp] = await Promise.all([
      page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes('/v1/employee-imports/master-xlsx/undo'), { timeout: 60000 }),
      page.getByRole('button', { name: /Delete uploaded employees \(/ }).click(),
    ]);
    const undoBody = await undoResp.json();
    await sleep(1000);
    const empsAfterUndo = (await api('GET', '/v1/employees?pageSize=50')).json?.items || [];
    const remainingCodes = empsAfterUndo.map((e) => e.employeeCode);
    const undoText = (await page.locator('body').innerText()).includes('2 permanently deleted');
    check('6.deleteUploadedBatchUndoRemovesCreatedEmployees', undoBody.deleted === 2 && undoBody.markedExited === 0 && !remainingCodes.includes('ST001') && !remainingCodes.includes('ST002') && undoText, { undoBody, remainingCodes });

    // Switch Pan No optional and import full 3 -> success banner, then Clear status resets status banner while employees stay saved
    await page.getByLabel('Required setting for Pan No').selectOption('optional');
    lastImport = null;
    await page.locator('input[type="file"]').first().setInputFiles(wbPath);
    await sleep(500);
    await page.getByRole('button', { name: 'Import file', exact: true }).click();
    const t1 = Date.now();
    while (Date.now() - t1 < 60000 && !lastImport) await sleep(1000);
    await sleep(1200);
    const successStatus = await statusBox.innerText();
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: path.join(SHOTS, '16-imported-success-banner.png'), fullPage: false });

    await page.getByRole('button', { name: 'Clear status', exact: true }).click();
    await sleep(500);
    const clearedStatus = await statusBox.innerText();
    const empsAfterClear = (await api('GET', '/v1/employees?pageSize=50')).json?.items || [];
    check('7.successBannerThenClearStatusKeepsSavedEmployees', successStatus.includes('UPLOADED & IMPORTED SUCCESSFULLY') && clearedStatus.includes('NOT UPLOADED YET') && empsAfterClear.filter((e) => e.employeeCode.startsWith('ST00')).length === 3, { successStatus: successStatus.slice(0, 160), clearedStatus: clearedStatus.slice(0, 100), savedStCount: empsAfterClear.filter((e) => e.employeeCode.startsWith('ST00')).length });
  } catch (e) {
    report.fatal = String(e && e.stack ? e.stack : e).slice(0, 700);
    console.error('VERIFY_FATAL ' + report.fatal);
  } finally {
    report.summary = { passed: report.checks.filter((c) => c.pass).length, failed: report.checks.filter((c) => !c.pass).length, total: report.checks.length };
    fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
    try { await browser.close(); } catch {}
  }
  process.exit(0);
})();
