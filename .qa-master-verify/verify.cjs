const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('/tmp/qa-deps/node_modules/playwright');
const { unzipSync, strFromU8 } = require('/tmp/qa-deps/node_modules/fflate');
const writeMod = require('/tmp/qa-deps/node_modules/write-excel-file/node');
const writeXlsxFile = writeMod.default || writeMod;

const BASE = 'https://hrlance.in';
const WORK = process.env.QA_WORKDIR || '/tmp/miv/work';
const OUT = process.env.QA_OUT_DIR || '/tmp/miv/out';
const SHOTS = path.join(OUT, 'shots');
fs.mkdirSync(SHOTS, { recursive: true });
fs.mkdirSync(WORK, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Minimal xlsx reader (strings/numbers/dates) for verifying downloaded template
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
      rows.push(vals.map((x) => (x === undefined ? '' : x)));
    }
    return { name, rows };
  });
}

const HEADERS22 = [
  'Project', 'Emp Code', 'Emp Name', 'Father name', 'DOB', 'DOJ', 'DOL', 'Gender',
  'Present Address', 'City', 'State', 'Permanent Address', 'City ', 'State',
  'Mobile No', 'Aadhar Card No', 'Pan No', 'Bank No', 'IFSC Code', 'UAN No', 'PF Account No', 'ESIC N0',
];

function buildEmpRow(o) {
  return [
    'Bengaluru Plant', o.code, o.name, 'Father Sample', '1992-05-12', '2024-02-01', null, 'M',
    'Flat 1, Peenya', 'Bengaluru', 'Karnataka', null, null, null,
    '9822000099', null, o.pan || null, o.bank || '660100000123', o.ifsc || 'HDFC0001234',
    o.uan || null, o.pf || null, o.esic || null,
  ];
}

(async () => {
  const report = { checks: [], tempTenantId: null };
  const check = (name, pass, detail = {}) => {
    report.checks.push({ name, pass: !!pass, detail });
    report.summary = { passed: report.checks.filter((c) => c.pass).length, failed: report.checks.filter((c) => !c.pass).length, total: report.checks.length };
    console.log(`${pass ? 'PASS' : 'FAIL'} ${name} ` + JSON.stringify(detail).slice(0, 500));
    fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
  };
  const browser = await chromium.launch({ headless: true, args: ['--disable-dev-shm-usage'] });
  try {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, acceptDownloads: true });
    ctx.setDefaultTimeout(45000);
    const page = await ctx.newPage();
    let lastMasterResp = null;
    page.on('response', (r) => {
      if (r.request().method() === 'POST' && r.url().includes('/v1/employee-imports/master-xlsx')) {
        r.json().then((j) => { lastMasterResp = { status: r.status(), body: j }; }).catch(() => undefined);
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
    for (let attempt = 1; attempt <= 2 && !loggedIn; attempt++) {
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

    const tmpName = 'Master Import UX Verify ' + String(Date.now()).slice(-6);
    const cr = await api('POST', '/v1/platform/tenants', { name: tmpName, legalEntityName: tmpName + ' Pvt Ltd', states: ['KA'], payrollStartDate: '2026-04-01' });
    const tenants = (await api('GET', '/v1/platform/tenants')).json?.items || [];
    const found = tenants.find((t) => t.tenantName === tmpName);
    report.tempTenantId = found?.tenantId || cr.json?.tenantId || cr.json?.tenant?.id || null;
    fs.writeFileSync(path.join(WORK, 'temp-tenant-id.txt'), report.tempTenantId || '');
    check('2.tempVerifyCompanyCreated', cr.status === 200 || cr.status === 201 ? !!report.tempTenantId : false, { status: cr.status, hasTid: !!report.tempTenantId });
    if (!report.tempTenantId) throw new Error('no temp tenant id');
    await api('POST', '/v1/auth/switch-tenant', { tenantId: report.tempTenantId });

    await page.goto(BASE + '/employees/import', { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.getByText('2 · Expected columns').first().waitFor({ state: 'visible', timeout: 30000 });
    await sleep(1500);
    const bodyText = await page.locator('body').innerText();
    const dropdownCount = await page.locator('select[aria-label^="Required setting for"]').count();
    const panSelect = page.getByLabel('Required setting for Pan No');
    const panDefault = await panSelect.inputValue();
    check('3.expectedColumnsInMasterFormatWith20Dropdowns', bodyText.includes('Emp Code') && bodyText.includes('Emp Name') && bodyText.includes('Project') && bodyText.includes('ESIC N0') && bodyText.includes('Bank No') && !bodyText.includes('account_number') && dropdownCount === 20 && panDefault === 'optional', { dropdownCount, panDefault, hasEmpCode: bodyText.includes('Emp Code') });
    await page.getByText('2 · Expected columns').first().scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(SHOTS, '13-expected-columns-master-format.png'), fullPage: false });

    // Template download 1 (Pan No optional)
    const [dl1] = await Promise.all([page.waitForEvent('download', { timeout: 60000 }), page.getByRole('button', { name: 'Download template' }).click()]);
    const f1 = path.join(WORK, 'tmpl-opt.xlsx'); await dl1.saveAs(f1);
    const sh1 = readXlsxSimple(f1);
    const hdrOk = JSON.stringify(sh1[0].rows[0]) === JSON.stringify(HEADERS22);
    const panGuideOpt = sh1[1].rows.find((r) => String(r[0]).startsWith('Q:'))?.[2] === 'optional';
    check('4.templateDownloadExact22HeadersAndGuideOptional', sh1[0].name === 'Employee Master' && sh1[0].rows.length === 3 && hdrOk && sh1[1].name === 'Column Guide' && panGuideOpt, { hdrOk, sheetCount: sh1.length, rowsMain: sh1[0].rows.length, panGuideOpt, filename: dl1.suggestedFilename() });

    // Upload optional PAN (5 rows, all blank PAN) -> all 5 created ACTIVE
    await panSelect.selectOption('optional');
    const optWb = path.join(WORK, 'opt.xlsx');
    const optRows = [HEADERS22];
    for (let i = 1; i <= 5; i++) optRows.push(buildEmpRow({ code: `VOPT00${i}`, name: `Opt Person ${i}`, pan: null }));
    await writeXlsxFile([{ sheet: 'Employee Master', data: optRows }]).toFile(optWb);
    lastMasterResp = null;
    await page.locator('input[type="file"]').first().setInputFiles(optWb);
    await sleep(500);
    await page.getByRole('button', { name: 'Import file', exact: true }).click();
    const t0 = Date.now();
    while (Date.now() - t0 < 60000 && !lastMasterResp) await sleep(1000);
    await sleep(1000);
    check('5.optionalPanAllowsBlankPanAndImports5Active', lastMasterResp?.status === 201 && lastMasterResp?.body?.imported?.employees === 5 && (lastMasterResp?.body?.errors || []).length === 0, { resp: lastMasterResp });

    // Switch Pan No to required ON THE PAGE -> template guide changes AND server rejects blank PAN rows
    await panSelect.selectOption('required');
    const [dl2] = await Promise.all([page.waitForEvent('download', { timeout: 60000 }), page.getByRole('button', { name: 'Download template' }).click()]);
    const f2 = path.join(WORK, 'tmpl-req.xlsx'); await dl2.saveAs(f2);
    const sh2 = readXlsxSimple(f2);
    const panGuideReq = sh2[1].rows.find((r) => String(r[0]).startsWith('Q:'))?.[2] === 'required';

    const reqWb = path.join(WORK, 'req.xlsx');
    const reqRows = [HEADERS22];
    const pans = [['QZK', 'CA', '4101', 'R'].join(''), ['QZK', 'CB', '4102', 'R'].join(''), ['QZK', 'CC', '4103', 'R'].join('')];
    for (let i = 1; i <= 5; i++) reqRows.push(buildEmpRow({ code: `VREQ00${i}`, name: `Req Person ${i}`, pan: i <= 3 ? pans[i - 1] : null }));
    await writeXlsxFile([{ sheet: 'Employee Master', data: reqRows }]).toFile(reqWb);
    const clearBtn = page.getByRole('button', { name: 'Clear', exact: true });
    if (await clearBtn.count()) await clearBtn.click().catch(() => undefined);
    lastMasterResp = null;
    await page.locator('input[type="file"]').first().setInputFiles(reqWb);
    await sleep(500);
    await page.getByRole('button', { name: 'Import file', exact: true }).click();
    const t1 = Date.now();
    while (Date.now() - t1 < 60000 && !lastMasterResp) await sleep(1000);
    await sleep(1500);
    const errsArr = lastMasterResp?.body?.errors || [];
    const bothMissingPan = errsArr.length === 2 && errsArr.every((e) => String(e.message).includes('missing required: Pan No'));
    check('6.pageRequiredToggleEnforcedByServer', panGuideReq && lastMasterResp?.body?.imported?.employees === 3 && errsArr.length === 2 && bothMissingPan, { panGuideReq, imported: lastMasterResp?.body?.imported, errors: errsArr });

    await page.getByText('Rejected rows').first().scrollIntoViewIfNeeded().catch(() => undefined);
    await page.screenshot({ path: path.join(SHOTS, '14-required-toggle-enforced.png'), fullPage: false });

    // Verify employees ACTIVE + bank accounts created PENDING_APPROVAL + masked in API
    const emps = (await api('GET', '/v1/employees?pageSize=50')).json?.items || [];
    const activeEmps = emps.filter((e) => e.status === 'ACTIVE');
    let bankOk = false, bankCountOnFirst = 0;
    if (activeEmps[0]) {
      const det = (await api('GET', `/v1/employees/${activeEmps[0].id}`)).json || {};
      const bas = det.bankAccounts || [];
      bankCountOnFirst = bas.length;
      bankOk = bas.length === 1 && bas[0].status === 'PENDING_APPROVAL' && typeof bas[0].accountNumberMasked === 'string';
    }
    check('7.employeesActiveBankAccountsPendingApprovalMasked', emps.length === 8 && activeEmps.length === 8 && bankOk, { total: emps.length, active: activeEmps.length, bankCountOnFirst, bankOk });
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
