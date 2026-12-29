// Post-rollout live verification on https://hrlance.in (runs on GitHub Actions cloud runner).
// Verifies:
//  - 112-payslip bulk ZIP via API completes fast with 112 protected DRAFT PDFs and ZERO /health or /health/ready failures
//  - UI "Download all salary slips (ZIP)" completes and UI shows Last downloaded confirmation
//  - UI salary register (Excel) download works with -DRAFT filename
//  - Header "Exports ▾" menu PT and ECR downloads BOTH succeed via UI (with visibility-aware menu open + dialog capture)
//  - Pragati state intact (112 ACTIVE / 3 DRAFT / Dec run COMPUTED), pre-existing companies untouched (4/0/500), session restored to Pragati.
// Always exits 0; verdict lives in report.json. No real PII is printed (synthetic Pragati codes only; PAN/UAN redacted in report).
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

const PRAGATI_TID = '23c26d68-635a-4369-b45d-ed51daee5371';
const RUN_ID = '44afd07c-b8ec-4ddf-ba11-c411d87e98d8';
const PASS = process.env.QA_LOGIN_PASS;
const report = { environment: 'LIVE https://hrlance.in post-rollout PDF font-cache verification', startedAt: new Date().toISOString(), checks: [], notes: {} };

function sanitize(v) {
  return JSON.parse(JSON.stringify(v ?? null, (_k, val) => typeof val === 'string' ? val.replace(/\b\d{12}\b/g, '<12D>').replace(/\b[A-Z]{5}\d{4}[A-Z]\b/g, '<PAN>') : val));
}
function check(name, pass, detail = {}) {
  report.checks.push({ name, pass: !!pass, detail: sanitize(detail) });
  report.summary = { passed: report.checks.filter((c) => c.pass).length, failed: report.checks.filter((c) => !c.pass).length, total: report.checks.length };
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}`, JSON.stringify(sanitize(detail)).slice(0, 600));
  try { fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2)); } catch {}
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const shot = async (page, name) => { try { await page.screenshot({ path: path.join(SHOTS, name), fullPage: false }); } catch {} };

(async () => {
  const browser = await chromium.launch({ headless: true, args: ['--disable-dev-shm-usage'] });
  try {
    const context = await browser.newContext({ viewport: { width: 1366, height: 900 }, acceptDownloads: true });
    context.setDefaultTimeout(45000);
    const page = await context.newPage();
    const alertMessages = [];
    page.on('dialog', (d) => { alertMessages.push(String(d.message() || '').slice(0, 250)); d.accept().catch(() => undefined); });

    async function api(method, p, body, timeoutMs = 180000) {
      const h = {};
      if (method !== 'GET') { h.origin = BASE; h.referer = BASE + '/'; h['content-type'] = 'application/json'; }
      const r = await context.request.fetch(BASE + p, { method, headers: h, data: body !== undefined ? JSON.stringify(body) : undefined, failOnStatusCode: false, timeout: timeoutMs });
      const text = await r.text();
      let json = null; try { json = JSON.parse(text); } catch {}
      return { status: r.status(), json, text: json ? '' : text.slice(0, 300), headers: r.headers(), rawText: text };
    }
    async function ensureBound(tid) {
      const me = await api('GET', '/v1/auth/me');
      if (me.json?.tenantId !== tid) await api('POST', '/v1/auth/switch-tenant', { tenantId: tid });
    }

    // 1. Login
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
    check('1.loginViaCognitoUi', true);

    // 2. Pragati state intact
    await ensureBound(PRAGATI_TID);
    const emps = (await api('GET', '/v1/employees?pageSize=200')).json?.items || [];
    const activeEmps = emps.filter((e) => e.status === 'ACTIVE');
    const draftEmps = emps.filter((e) => e.status === 'DRAFT');
    const runDet = await api('GET', `/v1/payroll/runs/${RUN_ID}`);
    const runStatus = runDet.json?.run?.status || runDet.json?.status || '';
    check('2.pragatiStateIntact112Active3DraftRunComputed', activeEmps.length === 112 && draftEmps.length === 3 && runStatus === 'COMPUTED', {
      active: activeEmps.length, draft: draftEmps.length, runStatus,
      totalNetPaise: runDet.json?.run?.totalNetPaise || null, blockers: (runDet.json?.run?.blockers || []).length,
    });

    // 3. API archive with concurrent independent health probes (Node fetch, 1s cadence)
    {
      let stopProbe = false;
      const probeResults = [];
      const prober = (async () => {
        while (!stopProbe) {
          const row = { t: Date.now() };
          for (const [key, p] of [['live', '/health'], ['ready', '/health/ready']]) {
            const t0 = Date.now();
            try { const r = await fetch(BASE + p, { signal: AbortSignal.timeout(6000), headers: { connection: 'close' } }); row[key] = r.status; row[key + 'Ms'] = Date.now() - t0; }
            catch { row[key] = 0; row[key + 'Ms'] = Date.now() - t0; }
          }
          probeResults.push(row);
          await sleep(1000);
        }
      })();
      const t0 = Date.now();
      let status = 0, bytes = 0, pdfCount = 0, draftPdfs = 0, allPdfHeader = false, err = null;
      try {
        const r = await context.request.get(`${BASE}/v1/payroll/payslips/archive?runId=${RUN_ID}`, { timeout: 88000 });
        status = r.status();
        const buf = await r.body();
        bytes = buf.length;
        if (status === 200) {
          const files = fflate.unzipSync(new Uint8Array(buf));
          const pdfs = Object.keys(files).filter((n) => n.endsWith('.pdf'));
          pdfCount = pdfs.length;
          draftPdfs = pdfs.filter((n) => n.endsWith('-DRAFT.pdf')).length;
          allPdfHeader = pdfs.length > 0 && pdfs.every((n) => Buffer.from(files[n].slice(0, 5)).toString('latin1') === '%PDF-');
        }
      } catch (e) { err = String(e.message).slice(0, 200); }
      const elapsedMs = Date.now() - t0;
      stopProbe = true;
      await prober;
      const readyBad = probeResults.filter((r) => r.ready !== 200).length;
      const liveBad = probeResults.filter((r) => r.live !== 200).length;
      const maxProbeMs = Math.max(0, ...probeResults.map((r) => Math.max(r.liveMs || 0, r.readyMs || 0)));
      check('3.apiArchive112PdfFastWithZeroHealthOrReadinessFailures', status === 200 && pdfCount === 112 && draftPdfs === 112 && allPdfHeader && elapsedMs < 60000 && readyBad === 0 && liveBad === 0, {
        status, elapsedMs, bytes, pdfCount, draftPdfs, allPdfHeader, probeSamples: probeResults.length, liveNon200: liveBad, readyNon200: readyBad, maxProbeRoundTripMs: maxProbeMs, err,
      });
    }

    // 4. UI Run files downloads: ZIP + register XLSX
    await page.goto(`${BASE}/payroll/runs/${RUN_ID}`, { waitUntil: 'domcontentloaded', timeout: 45000 });
    const zipBtn = page.getByRole('button', { name: 'Download all salary slips (ZIP)' }).first();
    await zipBtn.waitFor({ state: 'visible', timeout: 45000 });
    await sleep(2500);
    await shot(page, '09-run-page-before-zip.png');

    const tZip = Date.now();
    let uiZip = { ok: false };
    try {
      const [dl] = await Promise.all([
        page.waitForEvent('download', { timeout: 60000 }),
        zipBtn.click(),
      ]);
      const ms = Date.now() - tZip;
      const zipDest = path.join(OUT, 'verified-ui-payslips.zip');
      await dl.saveAs(zipDest);
      const b = fs.readFileSync(zipDest);
      const files = fflate.unzipSync(new Uint8Array(b));
      const pdfs = Object.keys(files).filter((n) => n.endsWith('.pdf'));
      const draftPdfs = pdfs.filter((n) => n.endsWith('-DRAFT.pdf'));
      await page.locator('p[role="status"]').filter({ hasText: 'Last downloaded:' }).first().waitFor({ state: 'visible', timeout: 10000 });
      uiZip = { ok: pdfs.length === 112 && draftPdfs.length === 112, ms, filename: dl.suggestedFilename(), pdfCount: pdfs.length, draftPdfCount: draftPdfs.length, zipBytes: b.length };
    } catch (e) { uiZip = { ok: false, ms: Date.now() - tZip, error: String(e.message).slice(0, 200), alerts: alertMessages.slice(-3) }; }
    await sleep(800);
    await page.getByText('Run files').first().scrollIntoViewIfNeeded().catch(() => undefined);
    await shot(page, '10-payslips-zip-ui-downloaded.png');
    check('4.uiBulkPayslipZipDownload112PdfsWithin60s', uiZip.ok, uiZip);

    let regOk = false, regInfo = {};
    try {
      await sleep(1000);
      const [dl] = await Promise.all([
        page.waitForEvent('download', { timeout: 60000 }),
        page.getByRole('button', { name: 'Download salary register (Excel)' }).first().click(),
      ]);
      const fn = dl.suggestedFilename();
      const fp = path.join(WORK, 'reg.xlsx'); await dl.saveAs(fp);
      const b = fs.readFileSync(fp);
      regOk = b.subarray(0, 2).toString('latin1') === 'PK' && /salary-register/.test(fn) && /DRAFT/i.test(fn);
      regInfo = { filename: fn, bytes: b.length };
    } catch (e) { regInfo = { error: String(e.message).slice(0, 160) }; }
    check('5.uiSalaryRegisterExcelDownload', regOk, regInfo);

    // 6. Header Exports menu PT and ECR (visibility-aware open so toggle race cannot happen)
    async function ensureMenuOpenFor(exactName) {
      const item = page.getByRole('button', { name: exactName, exact: true }).first();
      for (let a = 0; a < 4; a++) {
        if (await item.isVisible().catch(() => false)) return item;
        await page.getByRole('button', { name: /^Exports/ }).first().click();
        await sleep(700);
        if (await item.isVisible().catch(() => false)) return item;
      }
      await item.waitFor({ state: 'visible', timeout: 10000 }).catch(() => undefined);
      return item;
    }
    await page.evaluate(() => window.scrollTo(0, 0));
    await sleep(800);
    let ptInfo = { ok: false };
    try {
      const ptItem = await ensureMenuOpenFor('PT');
      const t0 = Date.now();
      const [dl] = await Promise.all([
        page.waitForEvent('download', { timeout: 90000 }),
        ptItem.click(),
      ]);
      const fp = path.join(WORK, 'pt.txt'); await dl.saveAs(fp);
      const bsz = fs.statSync(fp).size;
      ptInfo = { ok: bsz > 500, ms: Date.now() - t0, filename: dl.suggestedFilename(), bytes: bsz };
    } catch (e) { ptInfo = { ok: false, error: String(e.message).slice(0, 160), alerts: alertMessages.slice(-3) }; }
    await sleep(1800);

    let ecrInfo = { ok: false };
    try {
      const ecrItem = await ensureMenuOpenFor('ECR');
      const t0 = Date.now();
      const [dl] = await Promise.all([
        page.waitForEvent('download', { timeout: 90000 }),
        ecrItem.click(),
      ]);
      const ms = Date.now() - t0;
      const fp = path.join(OUT, 'ecr-ui-download.txt'); await dl.saveAs(fp);
      const txt = fs.readFileSync(fp, 'utf8');
      const rows = txt.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.includes('#~#'));
      const all11 = rows.length > 0 && rows.every((l) => l.split('#~#').length === 11);
      ecrInfo = { ok: rows.length === 109 && all11, ms, filename: dl.suggestedFilename(), ecrLines: rows.length, all11Fields: all11, totalBytes: Buffer.byteLength(txt) };
    } catch (e) { ecrInfo = { ok: false, error: String(e.message).slice(0, 180), alerts: alertMessages.slice(-4) }; }
    await sleep(600);
    await page.evaluate(() => window.scrollTo(0, 0));
    await shot(page, '11-ecr-and-pt-ui-downloaded.png');
    check('6.statutoryPtAndEcrBothDownloadViaUiMenu', ptInfo.ok && ecrInfo.ok, { pt: ptInfo, ecr: ecrInfo, dialogMessages: alertMessages });

    // 7. Pre-existing companies untouched
    const baseList = (await api('GET', '/v1/platform/tenants')).json?.items || [];
    const pre = {};
    for (const nm of ['Demo Company', 'hone']) {
      const t = baseList.find((x) => x.tenantName === nm);
      if (t) { await api('POST', '/v1/auth/switch-tenant', { tenantId: t.tenantId }); const er = await api('GET', '/v1/employees?pageSize=1'); pre[nm] = er.json?.total ?? (er.json?.items || []).length; }
    }
    const s500 = baseList.find((x) => String(x.tenantName || '').startsWith('QA Autonomous Sandbox 500'));
    if (s500) { await api('POST', '/v1/auth/switch-tenant', { tenantId: s500.tenantId }); const er = await api('GET', '/v1/employees?pageSize=1'); pre[s500.tenantName] = er.json?.total ?? (er.json?.items || []).length; }
    check('7.preExistingCompaniesUntouched4_0_500', pre['Demo Company'] === 4 && pre['hone'] === 0 && pre[s500 ? s500.tenantName : 'missing'] === 500, pre);

    // 8. Restore session to Pragati and land on run page
    await ensureBound(PRAGATI_TID);
    const meAfter = (await api('GET', '/v1/auth/me')).json?.tenantId;
    await page.goto(`${BASE}/payroll/runs/${RUN_ID}`, { waitUntil: 'networkidle', timeout: 45000 }).catch(() => undefined);
    await sleep(2000);
    await shot(page, '12-final-pragati-run-page.png');
    const hr = await fetch(BASE + '/health/ready', { signal: AbortSignal.timeout(8000) }).catch(() => ({ status: 0 }));
    check('8.sessionRestoredToPragatiAndProdReady', meAfter === PRAGATI_TID && hr.status === 200, { tenantIdMatches: meAfter === PRAGATI_TID, healthReadyStatus: hr.status });
  } catch (e) {
    report.fatal = String(e && e.stack ? e.stack : e).slice(0, 800);
    console.error('VERIFY_FATAL ' + report.fatal);
  } finally {
    report.finishedAt = new Date().toISOString();
    report.summary = { passed: report.checks.filter((c) => c.pass).length, failed: report.checks.filter((c) => !c.pass).length, total: report.checks.length };
    try { fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2)); } catch {}
    try { await browser.close(); } catch {}
  }
  process.exit(0);
})();
