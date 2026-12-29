const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('/tmp/qa-deps/node_modules/playwright');
const { unzipSync, strFromU8 } = require('/tmp/qa-deps/node_modules/fflate');
const writeMod = require('/tmp/qa-deps/node_modules/write-excel-file/node');
const writeXlsxFile = writeMod.default || writeMod;

const BASE = 'https://hrlance.in';
const XLSX_CT = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const WORK = process.env.QA_WORKDIR || '/tmp/clv/work';
const OUT = process.env.QA_OUT_DIR || '/tmp/clv/out';
const SHOTS = path.join(OUT, 'shots');
fs.mkdirSync(SHOTS, { recursive: true });
fs.mkdirSync(WORK, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const HEADERS22 = [
  'Project', 'Emp Code', 'Emp Name', 'Father name', 'DOB', 'DOJ', 'DOL', 'Gender',
  'Present Address', 'City', 'State', 'Permanent Address', 'City ', 'State',
  'Mobile No', 'Aadhar Card No', 'Pan No', 'Bank No', 'IFSC Code', 'UAN No', 'PF Account No', 'ESIC N0',
];

// Attribute-order-independent minimal xlsx reader (handles sharedStrings + inlineStr + <v>)
function readXlsxSimple(filePath) {
  const unesc = (s) => String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
  const attr = (tag, name) => { const m = tag.match(new RegExp('(?:^|\\s)' + name.replace(':', '\\:') + '="([^"]*)"')); return m ? unesc(m[1]) : ''; };
  const files = unzipSync(new Uint8Array(fs.readFileSync(filePath)));
  const wb = strFromU8(files['xl/workbook.xml']);
  const rels = strFromU8(files['xl/_rels/workbook.xml.rels']);
  const shared = [];
  if (files['xl/sharedStrings.xml']) {
    const s = strFromU8(files['xl/sharedStrings.xml']);
    for (const m of s.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) shared.push([...m[1].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((x) => unesc(x[1])).join(''));
  }
  const relMap = {};
  for (const m of rels.matchAll(/<Relationship\b[^>]*>/g)) relMap[attr(m[0], 'Id')] = attr(m[0], 'Target');
  const colIdx = (letters) => { let n = 0; for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64); return n - 1; };
  return [...wb.matchAll(/<sheet\b[^>]*>/g)].map((sm) => {
    const name = attr(sm[0], 'name');
    let t = relMap[attr(sm[0], 'r:id')];
    if (!t.startsWith('xl/')) t = 'xl/' + t.replace(/^\//, '');
    t = t.replace(/\\/g, '/').replace('xl/xl/', 'xl/');
    const xml = strFromU8(files[t] || new Uint8Array());
    const rows = [];
    for (const rm of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const vals = [];
      for (const cm of rm[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const ref = attr(cm[1], 'r').replace(/\d+$/, '') || 'A';
        const ty = attr(cm[1], 't');
        const body = cm[2] || '';
        let v = '';
        if (ty === 's') { const m = body.match(/<v>(\d+)<\/v>/); v = m ? (shared[Number(m[1])] ?? '') : ''; }
        else if (ty === 'inlineStr') v = [...body.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((x) => unesc(x[1])).join('');
        else { const m = body.match(/<v>([\s\S]*?)<\/v>/); v = m ? unesc(m[1]) : ''; }
        vals[colIdx(ref)] = v;
      }
      const dense = [];
      for (let i = 0; i < vals.length; i++) dense.push(vals[i] === undefined ? '' : vals[i]);
      rows.push(dense);
    }
    return { name, rows };
  });
}

function empRow(code, name) {
  return [
    'Bengaluru Plant', code, name, 'Father Sample', '1992-05-12', '2024-02-01', null, 'MALE',
    'Flat 1, Peenya', 'Bengaluru', 'Karnataka', null, null, null,
    '9822000099', null, null, '660100000123', 'HDFC0001234', null, null, null,
  ];
}

async function buildXlsx(list) {
  const data = [HEADERS22];
  for (const [code, name] of list) data.push(empRow(code, name));
  return await writeXlsxFile([{ sheet: 'Employee Master', data }]).toBuffer();
}

(async () => {
  const report = { checks: [], tempTenantId: null };
  const check = (name, pass, detail = {}) => {
    report.checks.push({ name, pass: !!pass, detail });
    report.summary = { passed: report.checks.filter((c) => c.pass).length, failed: report.checks.filter((c) => !c.pass).length, total: report.checks.length };
    console.log(`${pass ? 'PASS' : 'FAIL'} ${name} ` + JSON.stringify(detail).slice(0, 700));
    fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
  };
  const browser = await chromium.launch({ headless: true, args: ['--disable-dev-shm-usage'] });
  try {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 1050 }, acceptDownloads: true });
    ctx.setDefaultTimeout(60000);
    const page = await ctx.newPage();

    async function api(method, p, body, rawBuf, ct) {
      const h = method === 'GET' ? {} : { origin: BASE, referer: BASE + '/' };
      let data;
      if (rawBuf) { h['content-type'] = ct; data = rawBuf; }
      else if (body !== undefined) { h['content-type'] = 'application/json'; data = JSON.stringify(body); }
      const r = await ctx.request.fetch(BASE + p, { method, headers: h, data, failOnStatusCode: false, timeout: 120000 });
      const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch {}
      return { status: r.status(), json: j };
    }
    async function uploadList(list) {
      const buf = await buildXlsx(list);
      const q = encodeURIComponent(JSON.stringify(['employeeCode', 'fullName', 'dateOfJoining']));
      return api('POST', `/v1/employee-imports/master-xlsx?requiredFields=${q}`, undefined, buf, XLSX_CT);
    }
    async function nonExitedEmps() {
      const r = await api('GET', '/v1/employees?pageSize=200');
      const items = (r.json && r.json.items) || [];
      return { status: r.status, total: r.json?.total, nonExited: items.filter((e) => e.status !== 'EXITED'), all: items };
    }
    const subtitleLoc = () => page.locator('h1').filter({ hasText: /^Employees$/ }).first().locator('..').locator('p').first();

    // 1. Login + temporary verification company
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
    report.loginOk = true;

    const tmpName = 'Clear List Verify ' + Date.now();
    const cr = await api('POST', '/v1/platform/tenants', { name: tmpName, legalEntityName: tmpName + ' Pvt Ltd', states: ['KA'], payrollStartDate: '2026-04-01' });
    const tenants = (await api('GET', '/v1/platform/tenants')).json?.items || [];
    report.tempTenantId = tenants.find((t) => t.tenantName === tmpName)?.tenantId || cr.json?.tenantId || cr.json?.tenant?.id || null;
    fs.writeFileSync(path.join(WORK, 'temp-tenant-id.txt'), report.tempTenantId || '');
    if (!report.tempTenantId) throw new Error('temp company not created: HTTP ' + cr.status + ' ' + JSON.stringify(cr.json).slice(0, 300));
    const sw = await api('POST', '/v1/auth/switch-tenant', { tenantId: report.tempTenantId });
    await sleep(1000);
    check('1.loginOkAndTempCompanySwitched', loggedIn && (sw.status === 200 || sw.status === 201), { loginOk: loggedIn, tempCompanyName: tmpName, tempTenantId: report.tempTenantId, switchStatus: sw.status });

    // 2. Blank Download template (header-only Employee Master + Column Guide reflecting Pan No required)
    await page.goto(BASE + '/employees/import', { waitUntil: 'networkidle', timeout: 60000 });
    await sleep(1500); // ensure React hydration finished after networkidle
    const panSelect = page.getByLabel('Required setting for Pan No');
    await panSelect.waitFor({ state: 'visible', timeout: 30000 });
    await page.getByRole('button', { name: 'Download template', exact: true }).waitFor({ state: 'visible', timeout: 30000 });
    let panReactApplied = false;
    for (let a = 1; a <= 4 && !panReactApplied; a++) {
      await panSelect.selectOption('required');
      await sleep(1000);
      const bodyNow = await page.locator('body').innerText();
      panReactApplied = (await panSelect.inputValue()) === 'required' && /Now required:[^\n]*Pan No/.test(bodyNow);
    }
    const panSelVal = await panSelect.inputValue();
    const nowRequiredText = (await page.locator('body').innerText()).match(/Now required:[^\n]*/)?.[0] || '';
    const [dl] = await Promise.all([
      page.waitForEvent('download', { timeout: 60000 }),
      page.getByRole('button', { name: 'Download template', exact: true }).click(),
    ]);
    const tmplPath = path.join(WORK, 'downloaded-template.xlsx');
    await dl.saveAs(tmplPath);
    const sh = readXlsxSimple(tmplPath);
    const mainSheet = sh.find((s) => s.name === 'Employee Master');
    const guideSheet = sh.find((s) => s.name === 'Column Guide');
    const mainRowCount = mainSheet ? mainSheet.rows.length : -1;
    const hdrMatches = mainRowCount === 1 && JSON.stringify(mainSheet.rows[0]) === JSON.stringify(HEADERS22) && mainSheet.rows[0][12] === 'City ';
    const panGuideRow = guideSheet?.rows.find((r) => String(r[0]).startsWith('Q:')) || null;
    const dobGuideRow = guideSheet?.rows.find((r) => String(r[0]).startsWith('E:')) || null;
    const pageTextImport = await page.locator('body').innerText();
    const footerOk = pageTextImport.includes('blank template (header row only, no pre-filled employee rows)') && !pageTextImport.includes('2 example rows');
    await page.getByText('2 · Expected columns').first().scrollIntoViewIfNeeded().catch(() => undefined);
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await sleep(300);
    await page.screenshot({ path: path.join(SHOTS, '16-blank-template-footer.png'), fullPage: false });
    check('2.downloadTemplateHeaderOnlyAndColumnGuideReflectsPanRequired', mainRowCount === 1 && hdrMatches && panReactApplied && panSelVal === 'required' && !!panGuideRow && panGuideRow[2] === 'required' && !!dobGuideRow && dobGuideRow[2] === 'optional' && footerOk, {
      sheetNames: sh.map((s) => s.name),
      employeeMasterRowCount: mainRowCount,
      dataRowCount: Math.max(0, mainRowCount - 1),
      exact22HeadersMatch: hdrMatches,
      cityTrailingSpaceCell: mainSheet?.rows[0]?.[12],
      panDropdownSetting: panSelVal,
      panReactApplied,
      nowRequiredText,
      panGuideSetting: panGuideRow ? panGuideRow[2] : null,
      dobGuideSetting: dobGuideRow ? dobGuideRow[2] : null,
      footerUpdated: footerOk,
      suggestedFilename: dl.suggestedFilename(),
    });

    // 3. /employees shows Clear current list button + Delete current employees list card
    await page.goto(BASE + '/employees', { waitUntil: 'domcontentloaded', timeout: 45000 });
    const topClearBtn = page.getByRole('button', { name: 'Clear current list', exact: true });
    await topClearBtn.waitFor({ state: 'visible', timeout: 45000 });
    const card = page.locator('#delete-current-employees-card');
    await card.waitFor({ state: 'visible', timeout: 30000 });
    const cardBtn = card.getByRole('button', { name: 'Delete all current employees', exact: true });
    await cardBtn.waitFor({ state: 'visible', timeout: 15000 });
    const cardText = await card.innerText();
    await page.evaluate(() => window.scrollTo(0, 0));
    await sleep(500);
    await page.screenshot({ path: path.join(SHOTS, '17-clear-current-employees-card.png'), fullPage: false });
    check('3.newClearButtonsAndCardVisibleOnEmployeesPage', (await topClearBtn.count()) === 1 && cardText.includes('Delete current employees list') && cardText.includes('Uploaded the wrong client list by mistake?'), {
      topClearBtnCount: await topClearBtn.count(),
      cardHeadingPresent: cardText.includes('Delete current employees list'),
      cardButtonVisible: await cardBtn.isVisible(),
      screenshot: '17-clear-current-employees-card.png',
    });

    // 4. Import wrong client list (5 employees WRONG001..WRONG005)
    const wrongList = [1, 2, 3, 4, 5].map((i) => [`WRONG00${i}`, `Wrong Client Person ${i}`]);
    const impWrong = await uploadList(wrongList);
    const afterWrongApi = await nonExitedEmps();
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByText('5 employees', { exact: true }).first().waitFor({ state: 'visible', timeout: 30000 });
    const subAfterWrong = await subtitleLoc().innerText();
    check('4.wrongClientList5ImportedAndShownOnUi', impWrong.status === 201 && impWrong.json?.imported?.employees === 5 && afterWrongApi.nonExited.length === 5 && subAfterWrong.trim() === '5 employees', {
      importHttpStatus: impWrong.status,
      importedEmployees: impWrong.json?.imported?.employees,
      apiNonExitedCount: afterWrongApi.nonExited.length,
      uiSubtitle: subAfterWrong,
    });

    // 5. Click Delete all current employees -> confirm + prompt(DELETE) -> list refreshes to 0
    const dialogsSeen = [];
    const dialogHandler = (d) => {
      dialogsSeen.push(d.type());
      if (d.type() === 'prompt') d.accept('DELETE').catch(() => undefined);
      else d.accept().catch(() => undefined);
    };
    page.on('dialog', dialogHandler);
    const [clearResp] = await Promise.all([
      page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes('/v1/employee-imports/master-xlsx/clear-list'), { timeout: 180000 }),
      card.getByRole('button', { name: 'Delete all current employees', exact: true }).click(),
    ]);
    const clearBody = await clearResp.json();
    page.off('dialog', dialogHandler);
    await page.getByText('0 employees', { exact: true }).first().waitFor({ state: 'visible', timeout: 45000 });
    await page.getByText(/Cleared current employee list:/).first().waitFor({ state: 'visible', timeout: 15000 }).catch(() => undefined);
    const subAfterClear = await subtitleLoc().innerText();
    const afterClearApi = await nonExitedEmps();
    const statusNote = await page.locator('p[role="status"], p[role="alert"]').first().innerText().catch(() => '');
    await page.evaluate(() => window.scrollTo(0, 0));
    await sleep(400);
    await page.screenshot({ path: path.join(SHOTS, '18-after-delete-current-list-empty.png'), fullPage: false });
    check('5.deleteCurrentListButtonClearsAll5AndUiRefreshesTo0', clearResp.status() === 201 && clearBody.deleted === 5 && clearBody.remainingNonExited === 0 && subAfterClear.trim() === '0 employees' && afterClearApi.nonExited.length === 0, {
      clearHttpStatus: clearResp.status(),
      clearBody,
      dialogsSeen,
      uiSubtitleAfterClear: subAfterClear.trim(),
      apiNonExitedAfterClear: afterClearApi.nonExited.length,
      statusNote: statusNote.slice(0, 220),
      screenshot: '18-after-delete-current-list-empty.png',
    });

    // 6. Immediately upload right client list (3 employees RIGHT001..RIGHT003)
    const rightList = [1, 2, 3].map((i) => [`RIGHT00${i}`, `Right Client Person ${i}`]);
    const impRight = await uploadList(rightList);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByText('3 employees', { exact: true }).first().waitFor({ state: 'visible', timeout: 30000 });
    await sleep(1000);
    const subAfterRight = await subtitleLoc().innerText();
    const bodyAfterRight = await page.locator('body').innerText();
    const afterRightApi = await nonExitedEmps();
    const codesInApi = afterRightApi.nonExited.map((e) => e.employeeCode).sort();
    const allRightVisibleInUi = ['RIGHT001', 'RIGHT002', 'RIGHT003'].every((c) => bodyAfterRight.includes(c));
    const noWrongInApi = ![1, 2, 3, 4, 5].some((i) => codesInApi.includes(`WRONG00${i}`));
    const noWrongInUi = ![1, 2, 3, 4, 5].some((i) => bodyAfterRight.includes(`WRONG00${i}`));
    await page.evaluate(() => window.scrollTo(0, 0));
    await sleep(300);
    await page.screenshot({ path: path.join(SHOTS, '19-right-list-imported-after-delete.png'), fullPage: false });
    check('6.immediateReimportRightListShowsOnlyRightEmployees', impRight.status === 201 && impRight.json?.imported?.employees === 3 && subAfterRight.trim() === '3 employees' && allRightVisibleInUi && noWrongInApi && noWrongInUi && codesInApi.length === 3, {
      importRightStatus: impRight.status,
      importedRightEmployees: impRight.json?.imported?.employees,
      uiSubtitleAfterRight: subAfterRight.trim(),
      apiNonExitedCodes: codesInApi,
      allRightVisibleInUi,
      noWrongInApi,
      noWrongInUi,
    });
  } catch (e) {
    report.fatal = String(e && e.stack ? e.stack : e).slice(0, 900);
    console.error('VERIFY_FATAL ' + report.fatal);
    try { await page.screenshot({ path: path.join(SHOTS, 'fatal-debug.png'), fullPage: false }); } catch {}
  } finally {
    report.summary = { passed: report.checks.filter((c) => c.pass).length, failed: report.checks.filter((c) => !c.pass).length, total: report.checks.length };
    fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
    try { await browser.close(); } catch {}
  }
  process.exit(0);
})();
