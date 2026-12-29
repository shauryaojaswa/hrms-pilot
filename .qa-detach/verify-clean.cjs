const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('/tmp/qa-deps/node_modules/playwright');
const OUT = process.env.QA_OUT_DIR || '/tmp/detach';
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const browser = await chromium.launch({ headless: true, args: ['--disable-dev-shm-usage'] });
  const res = { loginOk: false, visibleCompanies: null, addCompanyVisible: false, url: null };
  try {
    const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
    const page = await ctx.newPage();
    let okCog = false;
    for (let a = 1; a <= 4 && !okCog; a++) {
      await page.goto('https://hrlance.in/login', { waitUntil: 'networkidle', timeout: 45000 }).catch(() => undefined);
      await sleep(1200);
      await page.getByText('Continue with your work account').first().click({ timeout: 10000 }).catch(() => undefined);
      try { await page.waitForURL((u) => u.hostname.includes('amazoncognito.com'), { timeout: 15000 }); okCog = true; } catch {}
    }
    if (okCog) {
      await page.locator('input[name="username"]:visible').first().fill('amit@hrlance.in');
      await page.locator('input[name="password"]:visible').first().fill(process.env.QA_LOGIN_PASS);
      await page.locator('input[name="signInSubmitButton"]:visible, input[type="submit"]:visible').first().click();
      await page.waitForURL((u) => u.hostname === 'hrlance.in' && u.pathname !== '/login' && !u.pathname.startsWith('/v1/auth/callback'), { timeout: 45000 });
      res.loginOk = true;
    }
    const t = await ctx.request.get('https://hrlance.in/v1/platform/tenants');
    const j = await t.json().catch(() => ({}));
    res.platformTenantsStatus = t.status();
    res.visibleCompanies = (j.items || []).map((x) => x.tenantName);

    await page.goto('https://hrlance.in/companies', { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.getByText('Add a company').first().waitFor({ state: 'visible', timeout: 30000 }).catch(() => undefined);
    await sleep(2000);
    res.url = page.url();
    res.addCompanyVisible = (await page.getByText('Add a company').count()) > 0;
    res.bodySnippet = (await page.locator('body').innerText()).slice(0, 400);
    await page.screenshot({ path: path.join(OUT, 'clean-companies-page.png'), fullPage: true });
  } catch (e) {
    res.err = String(e.message || e).slice(0, 250);
  } finally {
    fs.writeFileSync(path.join(OUT, 'clean-verify.json'), JSON.stringify(res, null, 2));
    console.log('CLEAN_VERIFY ' + JSON.stringify(res));
    try { await browser.close(); } catch {}
  }
  process.exit(0);
})();
