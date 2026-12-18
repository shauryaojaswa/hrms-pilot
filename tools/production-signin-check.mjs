#!/usr/bin/env node
/**
 * The production sign-in path, end to end, in a browser.
 *
 * Locally everything ran in DEV auth mode: the tenant and the user were HTTP
 * headers, and the browser held nothing. The deployed product does neither -
 * the browser goes to the identity provider's hosted UI, comes back with an
 * authorisation code, and the API exchanges it for a token and creates a
 * server-side session in an HttpOnly cookie. That path had never been
 * exercised, so it was untested code: an outage in production would have been
 * the first time it ran.
 *
 * This drives the REAL path against the production-shaped local stack
 * (infra/docker-compose.local.yml):
 *
 *   1. the login page shows the hosted-UI button, not the dev form
 *   2. the browser is sent to the identity provider and comes back with a code
 *   3. the API exchanges the code, verifies the token and sets the session
 *   4. the session cookie is HttpOnly and the browser holds no token
 *   5. the session works: the API answers "who am I" with the tenant
 *   6. and the production property holds: a request carrying the DEV headers
 *      is REFUSED, because in jwt mode the headers are not an identity
 *
 * Usage: node tools/production-signin-check.mjs
 * Requires: the local stack up, and the identity stand-in running.
 * Exit code 1 when a check fails.
 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const API = process.env.LOCAL_API_BASE ?? 'http://api.payroll.localhost:3000';
const WEB = process.env.LOCAL_WEB_BASE ?? 'http://payroll.localhost:3001';
const ISSUER = process.env.OIDC_ISSUER ?? 'http://localhost:8443';
const TENANT = process.env.LOCAL_TENANT ?? '';
const USER = process.env.LOCAL_USER ?? '11111111-1111-4111-8111-111111111111';
const ROLES =
  process.env.LOCAL_ROLES ??
  'hr.view,hr.write,payroll.view,payroll.run,payroll.approve,payroll.export,payroll.bank';

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` - ${detail}` : ''}`);
}

async function waitFor(url, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return true;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

if (!(await waitFor(`${API}/health`))) {
  console.error(`the API is not up at ${API}. Start the local stack first:`);
  console.error('  docker compose --env-file infra/docker-compose.local.env -f infra/docker-compose.local.yml up -d');
  process.exit(1);
}
if (!(await waitFor(`${WEB}/login`))) {
  console.error(`the web app is not up at ${WEB}`);
  process.exit(1);
}

let standIn = null;
if (!(await waitFor(`${ISSUER}/health`, 2000))) {
  standIn = spawn(process.execPath, ['tools/oidc-stand-in.mjs', '--port', '8443', '--issuer', ISSUER], {
    cwd: REPO,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  standIn.stdout.on('data', () => {});
  if (!(await waitFor(`${ISSUER}/health`, 20_000))) {
    console.error('the identity stand-in did not start');
    process.exit(1);
  }
}

const browser = await chromium.launch();
const context = await browser.newContext();
const page = await context.newPage();

try {
  await page.goto(`${WEB}/login`);
  const body = await page.textContent('body');
  check(
    'the login page shows the hosted-UI button, not the dev form',
    body.includes('Continue with your work account') && !body.includes('Sign in (dev)'),
  );

  await page.getByRole('button', { name: /Continue with your work account/i }).click();
  await page.waitForURL(/oauth2\/authorize/, { timeout: 30_000 });
  check('the browser is sent to the identity provider', page.url().includes('/oauth2/authorize'));

  await page.getByLabel('Tenant UUID').fill(TENANT);
  await page.getByLabel('User UUID').fill(USER);
  await page.getByLabel('Roles (comma separated)').fill(ROLES);
  await page.getByRole('button', { name: 'Sign in' }).click();

  await page.waitForURL(/\/auth\/callback/, { timeout: 30_000 });
  await page.waitForURL(/\/$/, { timeout: 30_000 });
  const dash = await page.textContent('body');
  check('the browser lands on the dashboard', /Dashboard|Headcount|headcount/i.test(dash ?? ''));

  // The session cookie: HttpOnly, and the browser holds no token.
  const cookies = await context.cookies();
  const session = cookies.find((c) => c.name === 'hrms_session');
  check('the session cookie exists', !!session, session ? `domain ${session.domain}` : 'no cookie');
  check('the session cookie is HttpOnly', session?.httpOnly === true);
  const storage = await page.evaluate(() => ({
    local: Object.keys(window.localStorage),
    session: Object.keys(window.sessionStorage),
  }));
  check(
    'the browser holds no token in web storage',
    !storage.local.some((k) => /token|jwt|session/i.test(k)) &&
      !storage.session.some((k) => /token|jwt|session/i.test(k)),
    JSON.stringify(storage),
  );

  // The session works.
  const me = await page.evaluate(async (api) => {
    const res = await fetch(`${api}/v1/auth/me`, { credentials: 'include' });
    return { status: res.status, body: await res.text() };
  }, API);
  check('the API answers who-am-I with the session', me.status === 200, me.body.slice(0, 160));
  check('the tenant comes from the token, not from a header', me.body.includes(TENANT));

  // The production property: the dev headers are NOT an identity.
  const withHeaders = await fetch(`${API}/v1/auth/me`, {
    headers: { 'x-tenant-id': TENANT, 'x-user-id': USER, 'x-roles': ROLES },
  });
  check(
    'a request carrying the dev headers is refused',
    withHeaders.status === 401 || withHeaders.status === 403,
    `status ${withHeaders.status}`,
  );
} catch (error) {
  check('the sign-in flow completed', false, error instanceof Error ? error.message : String(error));
} finally {
  await browser.close();
  if (standIn) standIn.kill();
}

const failed = results.filter((r) => !r.ok);
console.log('');
if (failed.length > 0) {
  console.log(`${failed.length} check(s) failed:`);
  for (const f of failed) console.log(`  - ${f.name}${f.detail ? ` (${f.detail})` : ''}`);
  process.exit(1);
}
console.log(`all ${results.length} checks passed: the production sign-in path works locally`);
