// Live verification of Company Client Portal Logins + closed-company login block.
// Runs inside the temporary GitHub workflow with the master operator password in QA_LOGIN_PASS.
// Always exits 0; the verdict is in report.json / summary lines.
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('/tmp/qa-deps/node_modules/playwright');

const BASE = 'https://hrlance.in';
const WORK = process.env.QA_WORKDIR || '/tmp/cpv/work';
const OUT = process.env.QA_OUT_DIR || '/tmp/cpv/out';
const SHOTS = path.join(OUT, 'shots');
fs.mkdirSync(SHOTS, { recursive: true });
fs.mkdirSync(WORK, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const report = { checks: [], preExistingNamesBefore: [] };
  const check = (name, pass, detail = {}) => {
    report.checks.push({ name, pass: !!pass, detail });
    report.summary = {
      passed: report.checks.filter((c) => c.pass).length,
      failed: report.checks.filter((c) => !c.pass).length,
      total: report.checks.length,
    };
    console.log(`${pass ? 'PASS' : 'FAIL'} ${name} ` + JSON.stringify(detail).slice(0, 700));
    fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
  };
  const save = () => fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
  const browser = await chromium.launch({ headless: true, args: ['--disable-dev-shm-usage'] });
  let temp = null;

  const apiFor = (ctx) => async (method, p, body) => {
    const h =
      method === 'GET'
        ? {}
        : { origin: BASE, referer: BASE + '/', 'content-type': 'application/json' };
    const r = await ctx.request.fetch(BASE + p, {
      method,
      headers: h,
      data: body !== undefined ? JSON.stringify(body) : undefined,
      failOnStatusCode: false,
      timeout: 120000,
    });
    const t = await r.text();
    let j = null;
    try {
      j = JSON.parse(t);
    } catch {}
    return { status: r.status(), json: j, text: j ? '' : t.slice(0, 300) };
  };

  async function reachCognito(page) {
    for (let a = 1; a <= 3; a++) {
      await page.goto(BASE + '/login', { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => undefined);
      await sleep(1200);
      await page.getByText('Continue with your work account').first().click({ timeout: 10000 }).catch(() => undefined);
      try {
        await page.waitForURL((u) => u.hostname.includes('amazoncognito.com'), { timeout: 15000 });
        return true;
      } catch {
        await sleep(900);
      }
    }
    return false;
  }

  // Sign a fresh browser context in through the real Cognito Hosted UI.
  async function clientLogin(ctx, email, password, opts = {}) {
    const page = opts.page || (await ctx.newPage());
    page.on('dialog', (d) => d.accept().catch(() => undefined));
    let errText = '';
    try {
      const cog = await reachCognito(page);
      if (!cog) throw new Error('Cognito page not reached');
      await page.locator('input[name="username"]:visible').first().fill(email);
      await page.locator('input[name="password"]:visible').first().fill(password);
      await page
        .locator('input[name="signInSubmitButton"]:visible, input[type="submit"]:visible, button[type="submit"]:visible')
        .first()
        .click();
      if (opts.expectSuccess === false) {
        await sleep(6500);
      } else {
        await page
          .waitForURL(
            (u) => u.hostname === 'hrlance.in' && !u.pathname.startsWith('/v1/auth/callback'),
            { timeout: 45000, waitUntil: 'domcontentloaded' },
          )
          .catch((e) => {
            errText = String(e.message || e).slice(0, 200);
          });
        if (opts.landingPath) {
          await page
            .waitForURL((u) => u.hostname === 'hrlance.in' && u.pathname === opts.landingPath, { timeout: 30000 })
            .catch(() => undefined);
        }
        await sleep(2200);
      }
      const meR = await ctx.request.get(BASE + '/v1/auth/me', { failOnStatusCode: false }).catch(() => null);
      let me = null;
      try {
        me = meR && meR.status() === 200 ? await meR.json() : null;
      } catch {}
      return {
        page,
        ok: !!(me && meR && meR.status() === 200),
        me,
        status: meR ? meR.status() : 0,
        url: page.url(),
        errText,
        bodyText: (await page.locator('body').innerText().catch(() => '')).slice(0, 3000),
      };
    } catch (e) {
      return { page, ok: false, me: null, status: 0, url: page.url(), errText: String(e.message || e), bodyText: '' };
    }
  }

  try {
    // ------------------------------------------------------------------ master login
    const masterCtx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    masterCtx.setDefaultTimeout(45000);
    const masterPage = await masterCtx.newPage();
    masterPage.on('dialog', (d) => d.accept().catch(() => undefined));
    let loggedIn = false;
    let lastLoginErr = null;
    for (let attempt = 1; attempt <= 3 && !loggedIn; attempt++) {
      const cog = await reachCognito(masterPage);
      if (!cog) {
        lastLoginErr = 'Cognito page not reached';
        continue;
      }
      await masterPage.locator('input[name="username"]:visible').first().fill('amit@hrlance.in');
      await masterPage.locator('input[name="password"]:visible').first().fill(process.env.QA_LOGIN_PASS);
      await masterPage
        .locator('input[name="signInSubmitButton"]:visible, input[type="submit"]:visible, button[type="submit"]:visible')
        .first()
        .click();
      await masterPage
        .waitForURL((u) => u.hostname === 'hrlance.in' && !u.pathname.startsWith('/v1/auth/callback'), {
          timeout: 40000,
          waitUntil: 'domcontentloaded',
        })
        .catch((e) => {
          lastLoginErr = String(e.message || e).slice(0, 200);
        });
      await sleep(2500);
      const meR = await masterCtx.request.get(BASE + '/v1/auth/me').catch(() => null);
      if (meR && meR.status() === 200) loggedIn = true;
    }
    if (!loggedIn) throw new Error('master login failed: ' + lastLoginErr);
    check('1.masterLoginOk', true);
    const masterApi = apiFor(masterCtx);

    const before = (await masterApi('GET', '/v1/platform/tenants')).json?.items || [];
    report.preExistingNamesBefore = before.map((t) => t.tenantName);
    report.preExistingCount = before.length;

    // ------------------------------------------------------------------ temp company
    const ts = String(Date.now()).slice(-7);
    const companyName = 'CP Test ' + ts;
    const clientEmail = `client.hr.${ts}@example.com`;
    const clientPass = `ClientHr@${ts}Az9`;
    const resetPass = `ClientHrNew@${ts}Bq7`;
    const createCompanyR = await masterApi('POST', '/v1/platform/tenants', {
      name: companyName,
      legalEntityName: companyName + ' Pvt Ltd',
      states: ['KA'],
      payrollStartDate: '2026-04-01',
    });
    await sleep(1000);
    const afterCreate = (await masterApi('GET', '/v1/platform/tenants')).json?.items || [];
    const tenant = afterCreate.find((t) => t.tenantName === companyName);
    const id = tenant?.tenantId;
    if (!id) throw new Error('temp company not created: ' + JSON.stringify(createCompanyR).slice(0, 300));
    temp = { tenantId: id, tenantName: companyName, clientEmail, clientPass, clientSub: null, resetPass };
    fs.writeFileSync(path.join(WORK, 'temp-cp.json'), JSON.stringify(temp, null, 2));
    fs.writeFileSync(path.join(OUT, 'temp-cp.json'), JSON.stringify(temp, null, 2));
    check('2.tempCompanyCreated', true, { id, companyName, createStatus: createCompanyR.status, preExistingCount: report.preExistingCount });

    // ------------------------------------------------------------------ master opens Client Portal Logins and creates an HR_EDITOR login via UI
    await masterPage.goto(BASE + '/companies', { waitUntil: 'networkidle', timeout: 60000 });
    await sleep(1800);
    const portalBtn = masterPage.locator(`button[aria-label="Client portal login ${companyName}"]:visible`).first();
    await portalBtn.waitFor({ state: 'visible', timeout: 20000 });
    await portalBtn.click();
    await masterPage.getByRole('heading', { name: 'Client Portal Logins' }).waitFor({ state: 'visible', timeout: 20000 });
    await masterPage
      .getByText(new RegExp(`They will only see ${companyName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
      .first()
      .waitFor({ state: 'visible', timeout: 15000 })
      .catch(() => undefined);
    await sleep(800);
    await masterPage.screenshot({ path: path.join(SHOTS, '23-client-portal-panel.png'), fullPage: true });

    await masterPage.getByLabel('Login ID (email)').fill(clientEmail);
    await masterPage.getByLabel(/^Password \(you set or generate/).fill(clientPass);
    await masterPage.getByLabel('Permission level').selectOption('HR_EDITOR');
    const createRespP = masterPage.waitForResponse(
      (r) =>
        r.request().method() === 'POST' &&
        r.url().endsWith(`/v1/platform/tenants/${id}/client-logins`),
      { timeout: 60000 },
    );
    await masterPage.getByRole('button', { name: 'Create client login', exact: true }).click();
    const createResp = await createRespP;
    let created = null;
    try {
      created = await createResp.json();
    } catch {}
    await masterPage.getByText('Credentials to share (copy and send to client)').waitFor({ state: 'visible', timeout: 20000 }).catch(() => undefined);
    await sleep(1500);
    await masterPage.screenshot({ path: path.join(SHOTS, '24-client-login-created.png'), fullPage: true });
    temp.clientSub = created && created.userId ? String(created.userId) : null;
    fs.writeFileSync(path.join(WORK, 'temp-cp.json'), JSON.stringify(temp, null, 2));
    fs.writeFileSync(path.join(OUT, 'temp-cp.json'), JSON.stringify(temp, null, 2));

    const listAfterCreate = await masterApi('GET', `/v1/platform/tenants/${id}/client-logins`);
    const listed = (listAfterCreate.json?.items || []).find((x) => x.email === clientEmail);
    const rolesOk =
      Array.isArray(created?.roles) &&
      created.roles.includes('hr.view') &&
      created.roles.includes('hr.write') &&
      !created.roles.some((r) => String(r).startsWith('payroll.'));
    const createOk =
      createResp.status() === 201 &&
      !!created &&
      created.loginId === clientEmail &&
      typeof created.userId === 'string' &&
      rolesOk &&
      listed &&
      listed.status === 'ACTIVE' &&
      Array.isArray(listed.roles) &&
      listed.roles.length === 2;
    check('3.clientLoginCreatedViaUiWithHrEditorPreset', createOk, {
      httpStatus: createResp.status(),
      userId: created?.userId,
      roles: created?.roles,
      preset: created?.preset,
      listedStatus: listed?.status,
      listedRoles: listed?.roles,
      listStatus: listAfterCreate.status,
    });
    if (!created || !created.userId) throw new Error('client login not created');

    // ------------------------------------------------------------------ client logs in through real Cognito Hosted UI
    const clientCtx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    clientCtx.setDefaultTimeout(45000);
    const cl1 = await clientLogin(clientCtx, clientEmail, clientPass, { landingPath: '/employees' });
    const clientApi = apiFor(clientCtx);
    const me1 = await clientApi('GET', '/v1/auth/me');
    const tenants1 = await clientApi('GET', '/v1/auth/tenants');
    const employees1 = await clientApi('GET', '/v1/employees');
    await sleep(1800);
    let clUrl = cl1.page.url();
    let clPath = '';
    try {
      clPath = new URL(clUrl).pathname;
    } catch {}
    const clBody = await cl1.page.locator('body').innerText().catch(() => '');
    await cl1.page.screenshot({ path: path.join(SHOTS, '25-client-portal-employees.png'), fullPage: true });
    const clientOk =
      cl1.ok &&
      me1.status === 200 &&
      me1.json?.tenantId === id &&
      me1.json?.userId === created.userId &&
      clPath === '/employees' &&
      !clBody.includes('Could not be read') &&
      masterCtx !== clientCtx;
    check('4.clientLoginLandsInOwnCompanyOnly', clientOk, {
      loggedIn: cl1.ok,
      meStatus: me1.status,
      meTenantMatches: me1.json?.tenantId === id,
      meUserIdMatches: me1.json?.userId === created.userId,
      meRoles: me1.json?.roles,
      path: clPath,
      tenantsStatus: tenants1.status,
      tenantsOperator: tenants1.json?.operator,
      tenantsCount: tenants1.json?.tenants?.length,
      tenantsSingleMatches: tenants1.json?.tenants?.length === 1 && tenants1.json?.tenants?.[0]?.tenantId === id,
      employeesStatus: employees1.status,
      errText: cl1.errText,
    });

    // ------------------------------------------------------------------ permission + platform lockout
    const otherId =
      (before.find((t) => t.tenantId !== id) || {}).tenantId || '00000000-0000-4000-8000-000000000001';
    const payrollCycles = await clientApi('GET', '/v1/payroll/cycles');
    const platformList = await clientApi('GET', '/v1/platform/tenants');
    const platformLogins = await clientApi('GET', `/v1/platform/tenants/${id}/client-logins`);
    const platformCreate = await clientApi('POST', `/v1/platform/tenants/${id}/client-logins`, {
      email: `should.fail.${ts}@example.com`,
      password: clientPass,
      rolePreset: 'HR_EDITOR',
    });
    const switchOther = await clientApi('POST', '/v1/auth/switch-tenant', { tenantId: otherId });
    const switchOwn = await clientApi('POST', '/v1/auth/switch-tenant', { tenantId: id });
    const meAfterSwitch = await clientApi('GET', '/v1/auth/me');
    await cl1.page.goto(BASE + '/companies', { waitUntil: 'networkidle', timeout: 45000 }).catch(() => undefined);
    await sleep(1600);
    const companiesBody = await cl1.page.locator('body').innerText().catch(() => '');
    await cl1.page.screenshot({ path: path.join(SHOTS, '26-client-portal-companies-blocked.png'), fullPage: true });
    const lockoutOk =
      payrollCycles.status === 403 &&
      platformList.status === 403 &&
      platformLogins.status === 403 &&
      platformCreate.status === 403 &&
      switchOther.status === 403 &&
      switchOwn.status === 403 &&
      meAfterSwitch.status === 200 &&
      meAfterSwitch.json?.tenantId === id &&
      companiesBody.includes('Company administration is for platform operators') &&
      !companiesBody.includes('Client portal login') &&
      !companiesBody.includes('Delete company');
    check('5.permissionsAndPlatformLockoutEnforcedServerSide', lockoutOk, {
      payrollCyclesStatus: payrollCycles.status,
      platformListStatus: platformList.status,
      platformLoginsStatus: platformLogins.status,
      platformCreateStatus: platformCreate.status,
      switchOtherStatus: switchOther.status,
      switchOwnStatus: switchOwn.status,
      meAfterSwitchStatus: meAfterSwitch.status,
      meAfterSwitchTenantStillOwn: meAfterSwitch.json?.tenantId === id,
      companiesNoticeShown: companiesBody.includes('Company administration is for platform operators'),
      companiesHasPortalOrDelete: /Client portal login|Delete company/.test(companiesBody),
    });

    // ------------------------------------------------------------------ master resets password -> old session revoked, new password works
    await masterPage.getByRole('button', { name: `Reset password for ${clientEmail}`, exact: true }).first().click();
    const newPassInput = masterPage.getByLabel(`New password for ${clientEmail}`);
    await newPassInput.waitFor({ state: 'visible', timeout: 15000 });
    await newPassInput.fill(resetPass);
    const resetRespP = masterPage.waitForResponse(
      (r) =>
        r.request().method() === 'POST' &&
        r.url().endsWith(`/v1/platform/tenants/${id}/client-logins/password`),
      { timeout: 60000 },
    );
    await masterPage.getByRole('button', { name: 'Save new password', exact: true }).click();
    const resetResp = await resetRespP;
    let resetJson = null;
    try {
      resetJson = await resetResp.json();
    } catch {}
    await sleep(1500);
    const oldSessionAfterReset = await clientApi('GET', '/v1/auth/me');
    const clientCtx2 = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    clientCtx2.setDefaultTimeout(45000);
    const cl2 = await clientLogin(clientCtx2, clientEmail, resetPass, { landingPath: '/employees' });
    const clientApi2 = apiFor(clientCtx2);
    const me2 = await clientApi2('GET', '/v1/auth/me');
    check('6.passwordResetRevokesOldSessionAndNewPasswordWorks', resetResp.status() === 201 && resetJson?.reset === true && oldSessionAfterReset.status === 401 && cl2.ok && me2.status === 200 && me2.json?.tenantId === id, {
      resetHttp: resetResp.status(),
      resetFlag: resetJson?.reset,
      oldSessionMeStatus: oldSessionAfterReset.status,
      newLoginOk: cl2.ok,
      newSessionMeStatus: me2.status,
      newSessionTenantOwn: me2.json?.tenantId === id,
      errText: cl2.errText,
    });

    // ------------------------------------------------------------------ master disables login -> session revoked + Cognito login blocked; enable restores
    const disableRespP = masterPage.waitForResponse(
      (r) =>
        r.request().method() === 'POST' &&
        r.url().endsWith(`/v1/platform/tenants/${id}/client-logins/status`) &&
        (r.request().postDataJSON() || {}).enabled === false,
      { timeout: 60000 },
    );
    await masterPage.getByRole('button', { name: `Disable login ${clientEmail}`, exact: true }).first().click();
    const disableResp = await disableRespP;
    await masterPage
      .getByRole('button', { name: `Enable login ${clientEmail}`, exact: true })
      .first()
      .waitFor({ state: 'visible', timeout: 20000 });
    await sleep(1000);
    const listAfterDisable = await masterApi('GET', `/v1/platform/tenants/${id}/client-logins`);
    const disabledRow = (listAfterDisable.json?.items || []).find((x) => x.email === clientEmail);
    const sessionAfterDisable = await clientApi2('GET', '/v1/auth/me');

    const disabledCtx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    disabledCtx.setDefaultTimeout(45000);
    const blocked = await clientLogin(disabledCtx, clientEmail, resetPass, { expectSuccess: false });
    const blockedPath = (() => {
      try {
        return new URL(blocked.url).pathname;
      } catch {
        return '';
      }
    })();
    const blockedMe = await apiFor(disabledCtx)('GET', '/v1/auth/me');
    await blocked.page.screenshot({ path: path.join(SHOTS, '27-client-portal-disabled-login-attempt.png'), fullPage: true });
    const disableOk =
      disableResp.status() === 201 &&
      disabledRow?.status === 'DISABLED' &&
      sessionAfterDisable.status === 401 &&
      !blocked.ok &&
      blockedMe.status === 401 &&
      !blocked.url.startsWith(BASE);
    check('7.disableRevokesAndBlocksCognitoLogin', disableOk, {
      disableHttp: disableResp.status(),
      dbStatusAfterDisable: disabledRow?.status,
      existingSessionMeStatus: sessionAfterDisable.status,
      freshLoginGotSession: blocked.ok,
      freshLoginMeStatus: blockedMe.status,
      freshLoginFinalUrlHost: (() => {
        try {
          return new URL(blocked.url).hostname;
        } catch {
          return blocked.url;
        }
      })(),
      freshLoginPath: blockedPath,
    });

    const enableRespP = masterPage.waitForResponse(
      (r) =>
        r.request().method() === 'POST' &&
        r.url().endsWith(`/v1/platform/tenants/${id}/client-logins/status`) &&
        (r.request().postDataJSON() || {}).enabled === true,
      { timeout: 60000 },
    );
    await masterPage.getByRole('button', { name: `Enable login ${clientEmail}`, exact: true }).first().click();
    const enableResp = await enableRespP;
    await masterPage
      .getByRole('button', { name: `Disable login ${clientEmail}`, exact: true })
      .first()
      .waitFor({ state: 'visible', timeout: 20000 });
    await sleep(1200);
    const clientCtx3 = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    clientCtx3.setDefaultTimeout(45000);
    const cl3 = await clientLogin(clientCtx3, clientEmail, resetPass, { landingPath: '/employees' });
    const clientApi3 = apiFor(clientCtx3);
    const me3 = await clientApi3('GET', '/v1/auth/me');
    check('8.enableRestoresClientLogin', enableResp.status() === 201 && cl3.ok && me3.status === 200 && me3.json?.tenantId === id, {
      enableHttp: enableResp.status(),
      reloginOk: cl3.ok,
      reloginMeStatus: me3.status,
      reloginTenantOwn: me3.json?.tenantId === id,
      errText: cl3.errText,
    });

    // ------------------------------------------------------------------ master deletes (closes) temp company -> client session + fresh login blocked
    const survivor = before.find((t) => t.tenantId);
    if (survivor) {
      const sw = await masterApi('POST', '/v1/auth/switch-tenant', { tenantId: survivor.tenantId });
      report.masterSwitchToSurvivorStatus = sw.status;
    }
    const delR = await masterApi('POST', `/v1/platform/tenants/${id}/delete`, {
      password: process.env.QA_LOGIN_PASS,
    });
    await sleep(1500);
    const listAfterDel = (await masterApi('GET', '/v1/platform/tenants')).json?.items || [];
    const goneFromList = !listAfterDel.some((t) => t.tenantId === id);
    const activeSessionAfterClose = await clientApi3('GET', '/v1/auth/me');

    const closedCtx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    closedCtx.setDefaultTimeout(45000);
    const clClosed = await clientLogin(closedCtx, clientEmail, resetPass, {});
    await sleep(1800);
    const closedPage = clClosed.page;
    const closedUrl = closedPage.url();
    const closedBody = await closedPage.locator('body').innerText().catch(() => '');
    const closedMe = await apiFor(closedCtx)('GET', '/v1/auth/me');
    await closedPage.screenshot({ path: path.join(SHOTS, '28-company-closed-client-blocked.png'), fullPage: true });
    const closedOk =
      (delR.status === 200 || delR.status === 201) &&
      delR.json?.closed === true &&
      goneFromList &&
      activeSessionAfterClose.status === 401 &&
      !clClosed.ok &&
      closedMe.status === 401 &&
      closedUrl.includes('/auth/callback') &&
      closedUrl.includes('error=company_closed') &&
      closedBody.includes('This company has been closed');
    check('9.closedCompanyRevokesClientAndBlocksFreshLogin', closedOk, {
      deleteHttp: delR.status(),
      deleteClosedFlag: delR.json?.closed,
      goneFromList,
      activeSessionMeAfterClose: activeSessionAfterClose.status,
      freshLoginGotSession: clClosed.ok,
      freshLoginMeStatus: closedMe.status,
      freshLoginUrlPath: (() => {
        try {
          const u = new URL(closedUrl);
          return u.pathname + u.search;
        } catch {
          return closedUrl;
        }
      })(),
      closedMessageShown: closedBody.includes('This company has been closed'),
      errText: clClosed.errText,
    });

    // ------------------------------------------------------------------ pre-existing companies untouched
    const stillPre = report.preExistingNamesBefore.filter((nm) => listAfterDel.some((t) => t.tenantName === nm));
    check('10.allPreExistingCompaniesUntouched', stillPre.length === report.preExistingCount, {
      beforeCount: report.preExistingCount,
      afterCount: listAfterDel.length,
      stillPreCount: stillPre.length,
      tempGone: goneFromList,
    });
    report.tempClosed = delR.status === 200;
  } catch (e) {
    report.fatal = String(e && e.stack ? e.stack : e).slice(0, 1000);
    console.error('CP_VERIFY_FATAL ' + report.fatal);
  } finally {
    report.summary = {
      passed: report.checks.filter((c) => c.pass).length,
      failed: report.checks.filter((c) => !c.pass).length,
      total: report.checks.length,
    };
    save();
    try {
      await browser.close();
    } catch {}
  }
  process.exit(0);
})();
