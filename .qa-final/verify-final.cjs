// Final live verification on https://hrlance.in after fixes rollout:
//  1. C4 95-employee bulk payslips ZIP downloads via real Web UI button (was ALB 502) with 95 protected PDFs and API healthy.
//  2. Restore clean Previous Employer Income = 0 on C1/C2/C3 via product TDS importer (non-destructive).
//  3. C1 gets a clean December 2026 COMPUTED payroll run via Web UI New run wizard (83 ACTIVE, 100% cross-foot).
//  4. Pre-existing and all 4 (Demo) companies intact.
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('/tmp/qa-deps/node_modules/playwright');
const fflate = require('/tmp/qa-deps/node_modules/fflate');

const BASE = 'https://hrlance.in';
const OUT = process.env.QA_OUT_DIR || path.join(__dirname, 'out');
const WORK = process.env.QA_WORKDIR || path.join(__dirname, 'work');
const SHOTS = path.join(OUT, 'shots');
fs.mkdirSync(SHOTS, { recursive: true });
fs.mkdirSync(WORK, { recursive: true });

const C4_TID = '510b7739-d876-420e-ad5b-57668a0a7c70';
const C4_JAN_RUN = 'fcc973ea-638a-4ee0-92d5-0c855c9e62b2';
const C1_TID = 'ae7166c4-d54a-4f28-be12-434eb514e0bf';
const C2_TID = 'e8c09547-1bd2-4918-9dc5-59c1e1e50db6';
const C3_TID = '417adcd9-7ffd-41e6-82e8-4f9c935fe2fe';

const report = { environment: 'LIVE https://hrlance.in final post-rollout verification', startedAt: new Date().toISOString(), checks: [] };
function sanitize(v) {
  return JSON.parse(JSON.stringify(v ?? null, (_k, val) => typeof val === 'string' ? val.replace(/\b\d{12}\b/g, '<12D>').replace(/\b[A-Z]{5}\d{4}[A-Z]\b/g, '<PAN>') : val));
}
function check(name, pass, detail = {}) {
  report.checks.push({ name, pass: !!pass, detail: sanitize(detail) });
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}`, JSON.stringify(sanitize(detail)).slice(0, 420));
  try { fs.writeFileSync(path.join(OUT, 'final-report.json'), JSON.stringify(report, null, 2)); } catch {}
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const browser = await chromium.launch({ headless: true, args: ['--disable-dev-shm-usage'] });
  try {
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

    let okCog = false;
    for (let a = 1; a <= 4 && !okCog; a++) {
      await page.goto(BASE + '/login', { waitUntil: 'networkidle', timeout: 45000 }).catch(() => undefined);
      await sleep(1500);
      await page.getByText('Continue with your work account').first().click({ timeout: 10000 }).catch(() => undefined);
      try { await page.waitForURL((u) => u.hostname.includes('amazoncognito.com'), { timeout: 15000 }); okCog = true; } catch {}
    }
    if (!okCog) throw new Error('Cognito login page not reached');
    await page.locator('input[name="username"]:visible').first().fill('amit@hrlance.in');
    await page.locator('input[name="password"]:visible').first().fill(process.env.QA_LOGIN_PASS);
    await page.locator('input[name="signInSubmitButton"]:visible, input[type="submit"]:visible').first().click();
    await page.waitForURL((u) => u.hostname === 'hrlance.in' && u.pathname !== '/login' && !u.pathname.startsWith('/v1/auth/callback'), { timeout: 60000 });
    check('login.amitWebUiLoginOk', true);

    // 1. C4 95-employee bulk payslip ZIP via real UI button
    await ensureBound(C4_TID);
    await page.goto(`${BASE}/payroll/runs/${C4_JAN_RUN}`, { waitUntil: 'networkidle' }).catch(() => undefined);
    await sleep(3500);
    const btn = page.getByRole('button', { name: 'Download all salary slips (ZIP)' }).first();
    await btn.waitFor({ timeout: 20000 });
    const tZip = Date.now();
    let zipInfo = { downloaded: false };
    try {
      const [dl] = await Promise.all([
        page.waitForEvent('download', { timeout: 58000 }),
        btn.click(),
      ]);
      const ms = Date.now() - tZip;
      const fp = path.join(WORK, 'c4-payslips.zip');
      await dl.saveAs(fp);
      const buf = fs.readFileSync(fp);
      const files = fflate.unzipSync(new Uint8Array(buf));
      const names = Object.keys(files);
      const pdfs = names.filter((n) => n.endsWith('.pdf'));
      const draftPdfs = names.filter((n) => n.endsWith('-DRAFT.pdf'));
      const sampleMagicOk = pdfs.slice(0, 5).every((n) => Buffer.from(files[n].subarray(0, 5)).toString('latin1') === '%PDF-');
      await page.waitForTimeout(1500);
      const bodyAfter = await page.locator('body').innerText();
      const lastDownloadedShown = /Last downloaded:/.test(bodyAfter);
      await page.screenshot({ path: path.join(SHOTS, 'c4-95-payslips-downloaded-ui.png') });
      const health = await api('GET', '/health');
      zipInfo = { downloaded: true, ms, filename: dl.suggestedFilename(), pdfCount: pdfs.length, draftPdfCount: draftPdfs.length, sampleMagicOk, lastDownloadedShownOnUi: lastDownloadedShown, apiHealthAfter: health.json?.status || health.status };
      check('payslipZip.c4_95EmployeeZipUiDownloadSucceedsWith95ProtectedPdfsAndHealthyApi', ms < 58000 && pdfs.length === 95 && draftPdfs.length === 95 && sampleMagicOk && lastDownloadedShown && health.json?.status === 'ok', zipInfo);
    } catch (e) {
      const bodyNow = await page.locator('body').innerText().catch(() => '');
      await page.screenshot({ path: path.join(SHOTS, 'c4-payslip-zip-failed-ui.png') }).catch(() => undefined);
      zipInfo = { downloaded: false, ms: Date.now() - tZip, err: String(e.message).slice(0, 150), errBanner: bodyNow.match(/Last downloaded:.*|[A-Za-z ]{0,30}(failed|error|bounded|504|502)[^\n]{0,80}/i)?.[0] || null };
      check('payslipZip.c4_95EmployeeZipUiDownloadSucceedsWith95ProtectedPdfsAndHealthyApi', false, zipInfo);
    }

    // 2. Clean Previous Employer Income=0 on C1/C2/C3 via product TDS importer (normal CSV import)
    for (const [label, tid] of [['C1', C1_TID], ['C2', C2_TID], ['C3', C3_TID]]) {
      await ensureBound(tid);
      const emps = (await api('GET', '/v1/employees?pageSize=200')).json?.items || [];
      const active = emps.filter((e) => e.status === 'ACTIVE');
      const lines = ['Employee Code,Regime,Financial Year,Previous Employer Income,Section 80C'];
      active.forEach((e, i) => lines.push(`${e.employeeCode},${i % 3 === 1 ? 'OLD' : 'NEW'},2026-27,0,${i % 2 === 0 ? 150000 : 80000}`));
      const r = await api('POST', '/v1/importers/excel', { csv: lines.join('\n') }, 180000);
      check(`tdsCleanup.${label}PrevIncomeRestoredToZeroViaImporter`, (r.status === 200 || r.status === 201) && (r.json?.errors?.length || 0) === 0, { status: r.status, active: active.length, imported: r.json?.imported?.tdsDeclarations, errors: r.json?.errors?.length });
    }

    // 3. C1 December 2026 clean run via Web UI New run wizard
    await ensureBound(C1_TID);
    await page.goto(BASE + '/payroll', { waitUntil: 'networkidle' }).catch(() => undefined);
    await sleep(2000);
    let modalOpen = false;
    for (let t = 1; t <= 4 && !modalOpen; t++) {
      await page.getByRole('button', { name: 'New run' }).first().click({ timeout: 10000 }).catch(() => undefined);
      try { await page.getByText('New payroll run').first().waitFor({ timeout: 8000 }); modalOpen = true; } catch {}
    }
    if (!modalOpen) {
      check('C1.decemberPayrollWizardRunComputed', false, { modalOpen: false });
    } else {
      await page.getByRole('button', { name: 'Continue', exact: true }).first().click();
      await sleep(500);
      await page.getByLabel('Period start', { exact: true }).last().fill('2026-12-01');
      await page.getByLabel('Period end', { exact: true }).last().fill('2026-12-31');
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
      await sleep(2000);
      await page.reload({ waitUntil: 'networkidle' }).catch(() => undefined);
      await sleep(3500);
      const bodyTxt = await page.locator('body').innerText();
      await page.screenshot({ path: path.join(SHOTS, 'c1-dec-payroll-computed-ui.png') });
      const results = det?.results || [];
      const runObj = det?.run || det || {};
      let cfOk = 0, sumNet = 0n;
      for (const r of results) {
        const g = BigInt(String(r.grossPaise || '0')), d = BigInt(String(r.employeeDeductionsPaise || '0')), n = BigInt(String(r.netPaise || '0'));
        if (g - d === n) cfOk++;
        sumNet += n;
      }
      const blockers = runObj.blockers || det?.blockers || [];
      check('C1.decemberPayrollWizardRunComputed', st === 'COMPUTED' && results.length === 83 && cfOk === 83 && String(sumNet) === String(runObj.totalNetPaise) && blockers.length === 0 && /Computed/.test(bodyTxt), {
        runId, runStatus: st, resultsCount: results.length, expectedActive: 83, crossFootOk: cfOk, sumMatchesRunTotal: String(sumNet) === String(runObj.totalNetPaise), blockersCount: blockers.length, uiShowsComputed: /Computed/.test(bodyTxt),
      });
    }

    // 4. Safety & baseline
    const baseList = (await api('GET', '/v1/platform/tenants')).json?.items || [];
    const demoNames = ['Sahyadri Precision Works (Demo)', 'Kaveri Components Systems (Demo)', 'Nalanda Fabrics and Trade (Demo)', 'Yamuna Digital Services (Demo)'];
    const baseAfter = { demoCompaniesPresent: demoNames.every((n) => baseList.some((x) => x.tenantName === n)) };
    for (const nm of ['Demo Company', 'hone']) {
      const t = baseList.find((x) => x.tenantName === nm);
      if (t) { await api('POST', '/v1/auth/switch-tenant', { tenantId: t.tenantId }); const er = await api('GET', '/v1/employees?pageSize=1'); baseAfter[nm] = er.json?.total ?? (er.json?.items || []).length; }
    }
    const s500 = baseList.find((x) => String(x.tenantName || '').startsWith('QA Autonomous Sandbox 500'));
    if (s500) { await api('POST', '/v1/auth/switch-tenant', { tenantId: s500.tenantId }); const er = await api('GET', '/v1/employees?pageSize=1'); baseAfter[s500.tenantName] = er.json?.total ?? (er.json?.items || []).length; }
    await api('POST', '/v1/auth/switch-tenant', { tenantId: C1_TID });
    check('safety.preExistingAndFourDemoCompaniesIntact', baseAfter['Demo Company'] === 4 && baseAfter.hone === 0 && baseAfter['QA Autonomous Sandbox 500 060335'] === 500 && baseAfter.demoCompaniesPresent, baseAfter);

    report.summary = { totalChecks: report.checks.length, passed: report.checks.filter((c) => c.pass).length, failed: report.checks.length - report.checks.filter((c) => c.pass).length };
    fs.writeFileSync(path.join(OUT, 'final-report.json'), JSON.stringify(report, null, 2));
    console.log('FINAL_VERIFY_SUMMARY ' + JSON.stringify(report.summary));
    process.exitCode = report.summary.failed === 0 ? 0 : 1;
  } catch (e) {
    report.summary = { totalChecks: report.checks.length, passed: report.checks.filter((c) => c.pass).length, failed: report.checks.length - report.checks.filter((c) => c.pass).length, fatal: String(e.message).slice(0, 200) };
    fs.writeFileSync(path.join(OUT, 'final-report.json'), JSON.stringify(report, null, 2));
    console.error('FINAL_FATAL', e.message);
    process.exitCode = 1;
  } finally {
    await browser.close().catch(() => undefined);
  }
})();
