const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('/tmp/qa-deps/node_modules/playwright');

const BASE = 'https://hrlance.in';
const WORK = process.env.QA_WORKDIR || '/tmp/bdv/work';
const OUT = process.env.QA_OUT_DIR || '/tmp/bdv/out';
const SHOTS = path.join(OUT, 'shots');
fs.mkdirSync(SHOTS, { recursive: true });
fs.mkdirSync(WORK, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const report = { checks: [], tempTenantA: null, tempTenantB: null, preExistingNamesBefore: [] };
  const check = (name, pass, detail = {}) => {
    report.checks.push({ name, pass: !!pass, detail });
    report.summary = { passed: report.checks.filter((c) => c.pass).length, failed: report.checks.filter((c) => !c.pass).length, total: report.checks.length };
    console.log(`${pass ? 'PASS' : 'FAIL'} ${name} ` + JSON.stringify(detail).slice(0, 550));
    fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
  };
  const browser = await chromium.launch({ headless: true, args: ['--disable-dev-shm-usage'] });
  try {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    ctx.setDefaultTimeout(45000);
    const page = await ctx.newPage();
    page.on('dialog', (d) => d.accept().catch(() => undefined));

    async function api(method, p, body) {
      const h = method === 'GET' ? {} : { origin: BASE, referer: BASE + '/', 'content-type': 'application/json' };
      const r = await ctx.request.fetch(BASE + p, { method, headers: h, data: body !== undefined ? JSON.stringify(body) : undefined, failOnStatusCode: false, timeout: 120000 });
      const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch {}
      return { status: r.status(), json: j, text: j ? '' : t.slice(0, 200) };
    }

    // Proven Cognito login block
    let loggedIn = false, lastLoginErr = null;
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
      if (meR && meR.status() === 200) loggedIn = true;
    }
    if (!loggedIn) throw new Error('login failed: ' + lastLoginErr);
    check('1.masterLoginOk', true);

    const beforeTenants = (await api('GET', '/v1/platform/tenants')).json?.items || [];
    report.preExistingNamesBefore = beforeTenants.map((t) => t.tenantName);
    report.preExistingCount = beforeTenants.length;

    const ts = String(Date.now()).slice(-6);
    const nameA = 'Del Test A ' + ts;
    const nameB = 'Del Test B ' + ts;
    await api('POST', '/v1/platform/tenants', { name: nameA, legalEntityName: nameA + ' Pvt Ltd', states: ['KA'], payrollStartDate: '2026-04-01' });
    await api('POST', '/v1/platform/tenants', { name: nameB, legalEntityName: nameB + ' Pvt Ltd', states: ['KA'], payrollStartDate: '2026-04-01' });
    const afterCreate = (await api('GET', '/v1/platform/tenants')).json?.items || [];
    const idA = afterCreate.find((t) => t.tenantName === nameA)?.tenantId;
    const idB = afterCreate.find((t) => t.tenantName === nameB)?.tenantId;
    report.tempTenantA = idA; report.tempTenantB = idB;
    fs.writeFileSync(path.join(WORK, 'temp-b-id.txt'), (idB || '') + '\n' + (idA || ''));
    if (!idA || !idB) throw new Error('temp companies not created');
    check('2.tempCompaniesCreated', true, { idA, idB, preExistingCount: report.preExistingCount });

    // Wrong password -> 401, company NOT deleted
    const wrongDel = await api('POST', `/v1/platform/tenants/${idA}/delete`, { password: ['WrongPass', '99', 'xyz!'].join('') });
    const afterWrongList = (await api('GET', '/v1/platform/tenants')).json?.items || [];
    const stillThereAfterWrong = afterWrongList.some((t) => t.tenantId === idA);
    check('3.wrongPasswordRejected401AndCompanyKept', wrongDel.status === 401 && stillThereAfterWrong, { status: wrongDel.status, stillThereAfterWrong });

    // Bind session to temp B (non-current A) so deleting A keeps session alive
    await api('POST', '/v1/auth/switch-tenant', { tenantId: idB });
    await page.goto(BASE + '/companies', { waitUntil: 'networkidle', timeout: 45000 });
    await sleep(1500);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: path.join(SHOTS, '20-companies-delete-buttons.png'), fullPage: true });

    // Click Delete on temp A's visible button (exact data-tenant-id selector)
    const targetBtn = page.locator(`button[data-tenant-id="${idA}"]:visible`);
    if ((await targetBtn.count()) !== 1) throw new Error('Expected 1 visible delete button for temp A, found ' + (await targetBtn.count()));
    await targetBtn.first().click();

    const pwdInput = page.locator('#delete-company-password');
    await pwdInput.waitFor({ state: 'visible', timeout: 15000 });
    await pwdInput.fill(process.env.QA_LOGIN_PASS);
    await page.screenshot({ path: path.join(SHOTS, '21-password-confirm-panel.png'), fullPage: false });

    const delRespPromise = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes(`/v1/platform/tenants/${idA}/delete`), { timeout: 120000 });
    await page.getByRole('button', { name: 'Confirm delete company', exact: true }).click();
    const delResp = await delRespPromise;
    await page.waitForURL((u) => u.pathname === '/companies', { timeout: 90000 }).catch(() => undefined);
    await sleep(2500);
    const bodyAfter = await page.locator('body').innerText();

    const afterDelTenants = (await api('GET', '/v1/platform/tenants')).json?.items || [];
    const goneFromList = !afterDelTenants.some((t) => t.tenantId === idA);
    const switchClosed = await api('POST', '/v1/auth/switch-tenant', { tenantId: idA });
    const meOnB = await api('GET', '/v1/auth/me');

    // Switch-tenant attempt to closed company may return 403 without changing current session; re-read me to be sure
    const meFinal = await api('GET', '/v1/auth/me');
    const successBanner = bodyAfter.includes('was deleted and closed');

    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: path.join(SHOTS, '22-after-company-deleted-banner.png'), fullPage: false });

    check('4.correctPasswordDeletesCompanyRemovesFromListBlocksSwitch', delResp.status() === 200 && successBanner && goneFromList && switchClosed.status === 403, {
      delHttpStatus: delResp.status(), successBanner, goneFromList, switchClosedStatus: switchClosed.status, switchClosedBody: switchClosed.json, meOnBStatus: meOnB.status, meFinalTenantIsB: meFinal.json?.tenantId === idB || !meFinal.json?.tenantId,
    });

    // Pre-existing user companies still intact
    const stillPre = report.preExistingNamesBefore.filter((nm) => afterDelTenants.some((t) => t.tenantName === nm));
    check('5.allUserPreExistingCompaniesUntouched', stillPre.length === report.preExistingCount, { beforeCount: report.preExistingCount, afterCountIncludingB: afterDelTenants.length, stillPreCount: stillPre.length });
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
