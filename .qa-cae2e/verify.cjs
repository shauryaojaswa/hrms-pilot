// Live E2E on https://hrlance.in: give a client a login ID (email) + password for ONE company,
// set the company's address (UI + API) and verify client sees ONLY that company's details/address
// and can issue an Offer Letter carrying that address; also test password reset (assign new password),
// cross-company lockouts, and master lockouts.
// Cleanup is handled by cleanup.cjs in an always-run step afterwards. Always exits 0.
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('/tmp/qa-deps/node_modules/playwright');

const BASE = 'https://hrlance.in';
const OUT = process.env.QA_OUT_DIR || '/tmp/cae2e/out';
const WORK = process.env.QA_WORKDIR || '/tmp/cae2e/work';
const SHOTS = path.join(OUT, 'shots');
fs.mkdirSync(SHOTS, { recursive: true });
fs.mkdirSync(WORK, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const report = { checks: [] };
  const check = (name, pass, detail = {}) => {
    report.checks.push({ name, pass: !!pass, detail });
    report.summary = {
      passed: report.checks.filter((c) => c.pass).length,
      failed: report.checks.filter((c) => !c.pass).length,
      total: report.checks.length,
    };
    console.log(`${pass ? 'PASS' : 'FAIL'} ${name} ` + JSON.stringify(detail).slice(0, 800));
    fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
  };

  const browser = await chromium.launch({ headless: true, args: ['--disable-dev-shm-usage'] });
  const state = {};
  const saveState = () => fs.writeFileSync(path.join(WORK, 'temp-cae2e.json'), JSON.stringify(state, null, 2));

  const apiFor = (ctx) => async (method, p, body) => {
    const r = await ctx.request.fetch(BASE + p, {
      method,
      headers: method === 'GET' ? {} : { origin: BASE, referer: BASE + '/', 'content-type': 'application/json' },
      data: body !== undefined ? JSON.stringify(body) : undefined,
      failOnStatusCode: false,
      timeout: 120000,
    });
    const t = await r.text();
    let j = null;
    try { j = JSON.parse(t); } catch {}
    return { status: r.status(), json: j, text: j ? '' : t.slice(0, 250) };
  };

  async function reachCognito(page) {
    for (let a = 1; a <= 3; a++) {
      await page.goto(BASE + '/login', { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => undefined);
      await sleep(1200);
      await page.getByText('Continue with your work account').first().click({ timeout: 10000 }).catch(() => undefined);
      try {
        await page.waitForURL((u) => u.hostname.includes('amazoncognito.com'), { timeout: 15000 });
        return true;
      } catch { await sleep(900); }
    }
    return false;
  }

  async function submitCognitoCreds(page, email, password) {
    await page.locator('input[name="username"]:visible').first().fill(email);
    await page.locator('input[name="password"]:visible').first().fill(password);
    await page.locator('input[name="signInSubmitButton"]:visible, input[type="submit"]:visible, button[type="submit"]:visible').first().click();
  }

  async function clientSignIn(ctx, email, password, expectSuccess = true) {
    const page = await ctx.newPage();
    page.on('dialog', (d) => d.accept().catch(() => undefined));
    const cog = await reachCognito(page);
    if (!cog) return { ok: false, me: null, page, err: 'cognito page not reached' };
    await submitCognitoCreds(page, email, password);
    let err = '';
    if (expectSuccess) {
      await page.waitForURL((u) => u.hostname === 'hrlance.in' && !u.pathname.startsWith('/v1/auth/callback'), { timeout: 45000, waitUntil: 'domcontentloaded' }).catch((e) => { err = String(e.message).slice(0, 200); });
    } else {
      await sleep(6000);
    }
    await sleep(2200);
    const meR = await ctx.request.get(BASE + '/v1/auth/me', { failOnStatusCode: false }).catch(() => null);
    let me = null;
    try { me = meR && meR.status() === 200 ? await meR.json() : null; } catch {}
    return { ok: !!(me && meR && meR.status() === 200), me, status: meR ? meR.status() : 0, page, err, url: page.url() };
  }

  async function masterSignIn(ctx) {
    const page = await ctx.newPage();
    page.on('dialog', (d) => d.accept().catch(() => undefined));
    let ok = false, lastErr = '';
    for (let a = 1; a <= 3 && !ok; a++) {
      const cog = await reachCognito(page);
      if (!cog) { lastErr = 'no cognito'; continue; }
      await submitCognitoCreds(page, 'amit@hrlance.in', process.env.QA_LOGIN_PASS);
      await page.waitForURL((u) => u.hostname === 'hrlance.in' && !u.pathname.startsWith('/v1/auth/callback'), { timeout: 40000, waitUntil: 'domcontentloaded' }).catch((e) => { lastErr = String(e.message).slice(0, 200); });
      await sleep(2500);
      const me = await ctx.request.get(BASE + '/v1/auth/me');
      if (me.status() === 200 || (await ctx.request.get(BASE + '/v1/platform/tenants')).status() === 200) ok = true;
    }
    return { ok, page, lastErr };
  }

  try {
    const masterCtx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    masterCtx.setDefaultTimeout(45000);
    const mSign = await masterSignIn(masterCtx);
    if (!mSign.ok) throw new Error('master login failed ' + mSign.lastErr);
    const masterPage = mSign.page;
    const masterApi = apiFor(masterCtx);

    // Master may have closed A/B from an earlier test run; clean start guarantees 0 non-closed companies.
    const beforeList = ((await masterApi('GET', '/v1/platform/tenants')).json?.items || []);
    check('1.masterLoginAndCleanStartStillZeroCompanies', beforeList.length === 0, { existingCompanies: beforeList.length });
    if (beforeList.length !== 0) throw new Error('expected 0 companies at start of test, found ' + beforeList.length);

    const ts = String(Date.now()).slice(-7);
    const nameA = `Client Alpha Co ${ts}`;
    const legalA = `${nameA} Pvt Ltd`;
    const nameB = `Other Beta Co ${ts}`;
    const legalB = `${nameB} Pvt Ltd`;
    const addrA = ['No 88, Alpha Business Park', 'Koramangala 4th Block, Bengaluru', 'Karnataka 560034'];
    const addrB = ['BETA-ONLY-STREET-9988, Mumbai Tower', 'Mumbai, Maharashtra 400001'];
    const clientEmail = `client.alpha.${ts}@example.com`;
    const clientPass = `AlphaPortal@${ts}M9`;
    const resetPass = `AlphaReset@${ts}K7`;

    Object.assign(state, { tenantNameA: nameA, clientEmail, addrA, addrB });
    saveState();

    await masterApi('POST', '/v1/platform/tenants', { name: nameA, legalEntityName: legalA, states: ['KA'], payrollStartDate: '2026-04-01' });
    await masterApi('POST', '/v1/platform/tenants', { name: nameB, legalEntityName: legalB, states: ['MH'], payrollStartDate: '2026-04-01' });
    await sleep(1200);
    const afterCreate = ((await masterApi('GET', '/v1/platform/tenants')).json?.items || []);
    const idA = afterCreate.find((t) => t.tenantName === nameA)?.tenantId;
    const idB = afterCreate.find((t) => t.tenantName === nameB)?.tenantId;
    Object.assign(state, { tenantAId: idA, tenantBId: idB });
    saveState();
    if (!idA || !idB) throw new Error('temp companies A/B not created');

    // Switch master session into A for A's UI screens
    const swA = await masterApi('POST', '/v1/auth/switch-tenant', { tenantId: idA });
    await sleep(800);
    const meInA = await masterApi('GET', '/v1/auth/me');

    // Master sets A's address via real /setup/entities UI
    await masterPage.goto(BASE + '/setup/entities', { waitUntil: 'networkidle', timeout: 60000 }).catch(() => undefined);
    await sleep(1500);
    const entitiesInA = await masterApi('GET', '/v1/legal-entities');
    const entA = (entitiesInA.json?.items || []).find((e) => e.name === legalA) || (entitiesInA.json?.items || [])[0];
    const entityAIdReal = entA?.id;
    const rowA = masterPage.locator('tr', { hasText: legalA }).first();
    await rowA.getByRole('button', { name: 'Edit', exact: true }).click();
    const addrDialog = masterPage.getByRole('dialog');
    await addrDialog.getByRole('button', { name: 'Save', exact: true }).waitFor({ state: 'visible', timeout: 15000 });
    const addrInput = addrDialog.getByLabel('Address');
    await addrInput.fill(addrA.join('\n'));
    const patchAP = masterPage.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().includes(`/v1/legal-entities/${entityAIdReal}`), { timeout: 60000 });
    await addrDialog.getByRole('button', { name: 'Save', exact: true }).click();
    const patchA = await patchAP;
    const patchAJ = await patchA.json().catch(() => null);
    await sleep(1500);
    await masterPage.screenshot({ path: path.join(SHOTS, '41-master-set-company-address-ui.png'), fullPage: true });
    const listAAfter = await masterApi('GET', '/v1/legal-entities');

    // Set B's address via API after switching master session into B, then switch back to A
    await masterApi('POST', '/v1/auth/switch-tenant', { tenantId: idB });
    await sleep(600);
    const entitiesInB = await masterApi('GET', '/v1/legal-entities');
    const entityBId = ((entitiesInB.json?.items || []).find((e) => e.name === legalB) || (entitiesInB.json?.items || [])[0])?.id;
    const patchB = await masterApi('PATCH', `/v1/legal-entities/${entityBId}`, { addressLines: addrB });
    await masterApi('POST', '/v1/auth/switch-tenant', { tenantId: idA });
    await sleep(600);

    Object.assign(state, { entityAId: entityAIdReal, entityBId });
    saveState();

    check('2.companyAddressSetViaUiForAAndViaApiForB',
      swA.status === 201 && meInA.json?.tenantId === idA && patchA.status() === 200 &&
      JSON.stringify(patchAJ?.addressLines) === JSON.stringify(addrA) &&
      (listAAfter.json?.items || []).find((e) => e.id === entityAIdReal)?.addressLines?.length === 3 &&
      patchB.status === 200 && patchB.json?.addressLines?.[0] === addrB[0],
      { swA: swA.status, masterInA: meInA.json?.tenantId === idA, patchAHttp: patchA.status(), patchAJ, patchBHttp: patchB.status, listAAddr: (listAAfter.json?.items || []).find((e) => e.id === entityAIdReal)?.addressLines });

    // Master assigns client Login ID (email address) + password on company A via /companies UI
    await masterPage.goto(BASE + '/companies', { waitUntil: 'networkidle', timeout: 60000 });
    await sleep(1200);
    await masterPage.locator(`button[aria-label="Client portal login ${nameA}"]:visible`).first().click();
    await masterPage.getByRole('heading', { name: 'Client Portal Logins' }).waitFor({ state: 'visible', timeout: 20000 });
    await masterPage.getByLabel('Login ID (email)').fill(clientEmail);
    await masterPage.getByLabel(/^Password \(you set or generate/).fill(clientPass);
    await masterPage.getByLabel('Permission level').selectOption('COMPANY_OPERATOR');
    const createRespP = masterPage.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith(`/v1/platform/tenants/${idA}/client-logins`), { timeout: 60000 });
    await masterPage.getByRole('button', { name: 'Create client login', exact: true }).click();
    const createResp = await createRespP;
    const created = await createResp.json().catch(() => null);
    if (created?.userId) {
      state.clientSub = created.userId;
      saveState();
    }
    await masterPage.getByText('Credentials to share (copy and send to client)').waitFor({ state: 'visible', timeout: 20000 }).catch(() => undefined);
    await sleep(800);
    await masterPage.screenshot({ path: path.join(SHOTS, '42-master-assigned-email-password-company.png'), fullPage: true });

    const roles = created?.roles || [];
    check('3.clientLoginIdEmailAndPasswordAssignedToCompanyAViaUi',
      createResp.status() === 201 && created?.loginId === clientEmail && !!created?.userId &&
      roles.includes('hr.write') && roles.includes('payroll.view') && roles.includes('payroll.approve') && !roles.includes('payroll.bank'),
      { http: createResp.status(), loginId: created?.loginId, preset: created?.preset, roles });

    // Client real Cognito sign-in -> sees ONLY company A and its address
    const clientCtx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    clientCtx.setDefaultTimeout(45000);
    const cl = await clientSignIn(clientCtx, clientEmail, clientPass, true);
    const clientApi = apiFor(clientCtx);
    const me1 = await clientApi('GET', '/v1/auth/me');
    const tenants1 = await clientApi('GET', '/v1/auth/tenants');
    const entClient = await clientApi('GET', '/v1/legal-entities');
    const entClientStr = JSON.stringify(entClient.json || {});

    await sleep(1200);
    await cl.page.getByText(nameA).first().waitFor({ state: 'visible', timeout: 15000 }).catch(() => undefined);
    const bodyDash = await cl.page.locator('body').innerText().catch(() => '');
    await cl.page.screenshot({ path: path.join(SHOTS, '43-client-dashboard-only-own-company.png'), fullPage: false });

    await cl.page.goto(BASE + '/setup/entities', { waitUntil: 'networkidle', timeout: 60000 }).catch(() => undefined);
    await sleep(1500);
    const bodyEntitiesClient = await cl.page.locator('body').innerText().catch(() => '');
    await cl.page.screenshot({ path: path.join(SHOTS, '44-client-sees-company-details-and-address.png'), fullPage: true });

    const entAClientRow = (entClient.json?.items || []).find((e) => e.id === entityAIdReal);
    check('4.clientLandsInOnlyCompanyAAndSeesItsDetailsAndAddress',
      cl.ok && me1.status === 200 && me1.json?.tenantId === idA &&
      tenants1.status === 200 && tenants1.json?.operator === false && tenants1.json?.tenants?.length === 1 && tenants1.json.tenants[0]?.tenantName === nameA &&
      entClient.status === 200 && JSON.stringify(entAClientRow?.addressLines) === JSON.stringify(addrA) &&
      !entClientStr.includes('BETA-ONLY-STREET-9988') &&
      bodyEntitiesClient.includes('No 88, Alpha Business Park') && !bodyEntitiesClient.includes('BETA-ONLY-STREET-9988') &&
      bodyDash.includes(nameA) && !bodyDash.includes(nameB),
      { loggedIn: cl.ok, meRoles: me1.json?.roles, pathAfterLogin: new URL(cl.page.url()).pathname, meTenantIsA: me1.json?.tenantId === idA, tenantsCount: tenants1.json?.tenants?.length, clientAddressLines: entAClientRow?.addressLines, dashHasA: bodyDash.includes(nameA), dashHasB: bodyDash.includes(nameB), entitiesPageHasAddrA: bodyEntitiesClient.includes('No 88, Alpha Business Park') });

    // Master sets up employee + salary version inside A (proven API payload) so Offer Letter has a salary source.
    const empR = await masterApi('POST', '/v1/employees', {
      employeeCode: 'CA' + ts, fullName: 'Alpha Employee One', email: `alpha.emp.${ts}@example.com`,
      mobile: '9876501234', dateOfBirth: '1995-03-10', gender: 'OTHER', dateOfJoining: '2026-04-01',
    });
    const empId = empR.json?.id;
    const svR = empId ? await masterApi('POST', `/v1/employees/${empId}/salary-versions`, {
      ctcPaise: '6000000',
      validFrom: '2026-04-01',
      components: {
        components: [{ code: 'BASIC', name: 'Basic Salary', kind: 'EARNING', source: 'FIXED', rounding: 'PAISE_HALF_UP', prorate: true, balancing: false, character: 'BASIC', exemptUnder: 'NONE' }],
        monthly: { BASIC: '500000' },
      },
    }) : { status: 0, json: { error: 'no empId from create' }, text: JSON.stringify(empR.json || {}) };
    const empListClient = await clientApi('GET', '/v1/employees');
    check('5a.employeeSalaryReadyAndClientCanListOwnCompanyEmployees',
      !!empId && empR.status === 201 && (svR.status === 200 || svR.status === 201) && empListClient.status === 200,
      { empHttp: empR.status, empBody: empR.json, svHttp: svR.status, svBody: svR.json, clientEmployeesHttp: empListClient.status });
    if (!empId || (svR.status !== 200 && svR.status !== 201)) {
      throw new Error('employee/salary setup failed (details in check 5a)');
    }

    await cl.page.goto(BASE + `/employees/${empId}/offer-letter`, { waitUntil: 'networkidle', timeout: 60000 }).catch(() => undefined);
    await sleep(1500);
    await cl.page.getByRole('button', { name: 'Generate offer letter' }).first().click();
    const genDlg = cl.page.getByRole('dialog');
    await genDlg.getByRole('heading', { name: 'Generate offer letter' }).waitFor({ state: 'visible', timeout: 15000 });
    const genP = cl.page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith(`/v1/employees/${empId}/letters`), { timeout: 120000 });
    await genDlg.getByRole('button', { name: 'Generate & release to employee portal' }).click();
    const genR = await genP;
    const genJ = await genR.json().catch(() => null);
    const genOk = (genR.status() === 201 || genR.status() === 200) && typeof genJ?.letterNumber === 'string' && typeof genJ?.id === 'string';
    check('5b.clientGeneratesOfferLetterApiSuccess', genOk, { genHttp: genR.status(), body: genJ });
    if (!genOk) throw new Error('client offer letter generate failed (see check 5b body)');
    await sleep(2000);

    await cl.page.getByRole('button', { name: `Preview ${genJ.letterNumber}` }).first().click();
    const pvDlg = cl.page.getByRole('dialog');
    await pvDlg.getByRole('heading', { name: 'Offer letter preview' }).waitFor({ state: 'visible', timeout: 20000 });
    await sleep(800);
    const pvText = await pvDlg.innerText();
    await cl.page.screenshot({ path: path.join(SHOTS, '45-client-offer-letter-with-company-address.png'), fullPage: false });

    const fullLetter = await clientApi('GET', `/v1/letters/${genJ.id}`);
    check('5c.offerLetterCarriesCompanyAddressOnPdfContentAndPreview',
      fullLetter.status === 200 &&
      JSON.stringify(fullLetter.json?.content?.company?.addressLines) === JSON.stringify(addrA) &&
      pvText.includes('No 88, Alpha Business Park') && !pvText.includes('BETA-ONLY-STREET-9988'),
      { letterNumber: genJ.letterNumber, letterAddressLines: fullLetter.json?.content?.company?.addressLines, previewHasLine1: pvText.includes('No 88, Alpha Business Park') });

    // Lockouts: cross-company, platform admin, switching companies
    const swB = await clientApi('POST', '/v1/auth/switch-tenant', { tenantId: idB });
    const swA2 = await clientApi('POST', '/v1/auth/switch-tenant', { tenantId: idA });
    const platGet = await clientApi('GET', '/v1/platform/tenants');
    const platPost = await clientApi('POST', '/v1/platform/tenants', { name: 'Client Must Not Create This ' + ts, legalEntityName: 'X', states: ['KA'] });
    const clientLoginAdmin = await clientApi('GET', `/v1/platform/tenants/${idA}/client-logins`);
    const crossPatchB = await clientApi('PATCH', `/v1/legal-entities/${entityBId}`, { addressLines: ['HACKED ADDRESS'] });

    // Master confirms B's address was NOT modified by client's cross-tenant PATCH
    await masterApi('POST', '/v1/auth/switch-tenant', { tenantId: idB });
    const bEntAfter = await masterApi('GET', '/v1/legal-entities');
    const bEntRow = (bEntAfter.json?.items || []).find((e) => e.id === entityBId);
    await masterApi('POST', '/v1/auth/switch-tenant', { tenantId: idA });

    await cl.page.goto(BASE + '/companies', { waitUntil: 'networkidle', timeout: 45000 }).catch(() => undefined);
    await sleep(1500);
    const companiesBody = await cl.page.locator('body').innerText().catch(() => '');
    const meEnd = await clientApi('GET', '/v1/auth/me');
    await cl.page.screenshot({ path: path.join(SHOTS, '46-client-companies-page-blocked.png'), fullPage: true });

    check('6.clientCannotSwitchToBOrBReachMasterOrEditBAddress',
      swB.status === 403 && swA2.status === 403 && platGet.status === 403 && platPost.status === 403 &&
      clientLoginAdmin.status === 403 && crossPatchB.status === 404 &&
      bEntRow?.addressLines?.[0] === addrB[0] &&
      companiesBody.includes('Company administration is for platform operators') &&
      (await cl.page.getByRole('button', { name: 'Create company', exact: true }).count()) === 0 &&
      (await cl.page.getByRole('button', { name: /Client portal login / }).count()) === 0 &&
      meEnd.status === 200 && meEnd.json?.tenantId === idA,
      { swB: swB.status, swAOwn: swA2.status, platGet: platGet.status, platPost: platPost.status, clientLoginsAdmin: clientLoginAdmin.status, crossPatchB: crossPatchB.status, bAddressUnchanged: bEntRow?.addressLines?.[0] === addrB[0], meStillA: meEnd.json?.tenantId === idA });

    // Master assigns NEW password via UI reset -> old session revoked, new password works, old password fails
    await masterPage.goto(BASE + '/companies', { waitUntil: 'networkidle', timeout: 60000 });
    await sleep(1000);
    await masterPage.locator(`button[aria-label="Client portal login ${nameA}"]:visible`).first().click();
    await masterPage.getByRole('button', { name: `Reset password for ${clientEmail}`, exact: true }).waitFor({ state: 'visible', timeout: 20000 });
    await masterPage.getByRole('button', { name: `Reset password for ${clientEmail}`, exact: true }).click();
    await masterPage.getByLabel(`New password for ${clientEmail}`).fill(resetPass);
    const resetP = masterPage.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith(`/v1/platform/tenants/${idA}/client-logins/password`), { timeout: 60000 });
    await masterPage.getByRole('button', { name: 'Save new password', exact: true }).click();
    const resetR = await resetP;
    await sleep(1500);
    const oldSessionMe = await clientApi('GET', '/v1/auth/me');

    const newPwCtx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const clNew = await clientSignIn(newPwCtx, clientEmail, resetPass, true);
    const meNew = await apiFor(newPwCtx)('GET', '/v1/auth/me');

    const oldPwCtx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const clOld = await clientSignIn(oldPwCtx, clientEmail, clientPass, false);
    const meOld = await apiFor(oldPwCtx)('GET', '/v1/auth/me');

    await masterPage.getByText('share securely').first().waitFor({ state: 'visible', timeout: 15000 }).catch(() => undefined);
    await sleep(500);
    await masterPage.screenshot({ path: path.join(SHOTS, '47-master-reassigned-new-password.png'), fullPage: true });

    check('7.masterReassignsPasswordOldSessionAndOldPasswordRejectedNewPasswordWorks',
      resetR.status() === 201 && oldSessionMe.status === 401 &&
      clNew.ok && meNew.status === 200 && meNew.json?.tenantId === idA &&
      !clOld.ok && meOld.status === 401,
      { resetHttp: resetR.status(), oldSessionMe: oldSessionMe.status, newPasswordWorks: clNew.ok, newTenantIsA: meNew.json?.tenantId === idA, oldPasswordRejected: !clOld.ok && meOld.status === 401 });
  } catch (e) {
    report.fatal = String(e && e.stack ? e.stack : e).slice(0, 1500);
    console.error('CA_E2E_FATAL ' + report.fatal);
  } finally {
    report.summary = {
      passed: report.checks.filter((c) => c.pass).length,
      failed: report.checks.filter((c) => !c.pass).length,
      total: report.checks.length,
    };
    fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
    try { fs.copyFileSync(path.join(WORK, 'temp-cae2e.json'), path.join(OUT, 'temp-cae2e.json')); } catch {}
    try { await browser.close(); } catch {}
  }
  process.exit(0);
})();
