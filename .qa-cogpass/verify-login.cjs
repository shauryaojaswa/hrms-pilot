const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('/tmp/qa-deps/node_modules/playwright');
const OUT = path.join(process.cwd(), '.qa-cogpass', 'out');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const browser = await chromium.launch({ headless: true, args: ['--disable-dev-shm-usage'] });
  const res = { uiLoginOk: false, meStatus: 0, meEmail: null, landedUrl: null };
  try {
    const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
    const page = await ctx.newPage();
    for (let a = 1; a <= 4 && !res.landedUrl; a++) {
      await page.goto('https://hrlance.in/login', { waitUntil: 'networkidle', timeout: 45000 }).catch(() => undefined);
      await sleep(1200);
      await page.getByText('Continue with your work account').first().click({ timeout: 10000 }).catch(() => undefined);
      let onCog = false;
      try { await page.waitForURL((u) => u.hostname.includes('amazoncognito.com'), { timeout: 15000 }); onCog = true; } catch {}
      if (!onCog) continue;
      await page.locator('input[name="username"]:visible').first().fill('amit@hrlance.in');
      await page.locator('input[name="password"]:visible').first().fill(process.env.NEW_PASS);
      await page.locator('input[name="signInSubmitButton"]:visible, input[type="submit"]:visible').first().click();
      try {
        await page.waitForURL((u) => u.hostname === 'hrlance.in' && u.pathname !== '/login' && !u.pathname.startsWith('/v1/auth/callback'), { timeout: 30000 });
        res.landedUrl = page.url();
      } catch {
        res.landedUrl = null;
      }
    }
    if (res.landedUrl) {
      const me = await ctx.request.get('https://hrlance.in/v1/auth/me');
      res.meStatus = me.status();
      const j = await me.json().catch(() => ({}));
      res.meEmail = j.email || null;
      res.tenantId = j.tenantId || null;
      res.uiLoginOk = res.meStatus === 200 && res.meEmail === 'amit@hrlance.in';
    }
  } catch (e) {
    res.err = String(e.message || e).slice(0, 250);
  } finally {
    fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(res, null, 2));
    console.log('UI_LOGIN_VERIFY ' + JSON.stringify(res));
    try { await browser.close(); } catch {}
  }
  process.exit(0);
})();
