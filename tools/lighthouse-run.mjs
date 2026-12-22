#!/usr/bin/env node
/**
 * Lighthouse (mobile, throttled) over the three shell routes.
 *
 * DEV-AUTH SEEDING
 *
 * The web app in dev auth mode holds its identity in localStorage. A Lighthouse
 * browser starts with an empty profile, so on its own it gets redirected to
 * /login and the numbers measure the sign-in page rather than the product.
 *
 * When LIGHTHOUSE_TENANT_ID + LIGHTHOUSE_USER_ID are set (LIGHTHOUSE_ROLES
 * optional), this script launches ONE Chrome with a throwaway profile, seeds
 * the dev context on the app's origin through the DevTools protocol, and then
 * points every Lighthouse run at that Chrome (`--port`, with
 * `--disable-storage-reset` so the seeded localStorage survives). Each report
 * keeps its final URL so a redirect is visible instead of silently averaged in.
 *
 * The seeding uses the chrome-launcher that ships with the globally installed
 * lighthouse; nothing is added to package.json.
 */
import { spawnSync, execSync } from 'node:child_process';
import { writeFileSync, mkdirSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const ROOT = process.cwd();
const BASE = process.env.LIGHTHOUSE_BASE ?? 'http://localhost:3001';
const ROUTES = ['/', '/payroll', '/self'];
const OUT_DIR = join(ROOT, 'docs', 'design');
const TMP = 'D:\\code\\cache\\temp\\opencode\\lh';

const DEV_CONTEXT = {
  tenantId: process.env.LIGHTHOUSE_TENANT_ID ?? '',
  userId: process.env.LIGHTHOUSE_USER_ID ?? '',
  roles: process.env.LIGHTHOUSE_ROLES ?? '',
};

mkdirSync(OUT_DIR, { recursive: true });
mkdirSync(TMP, { recursive: true });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function runLighthouse(url, port) {
  const slug = url === '/' ? 'home' : url.replace(/\//g, '_').replace(/^_/, '');
  const outPath = join(TMP, `${slug}.json`);
  const fullUrl = BASE.replace(/\/$/, '') + url;
  const args = [
    fullUrl,
    '--output=json',
    `--output-path=${outPath}`,
    '--form-factor=mobile',
    '--throttling-method=simulate',
    '--quiet',
  ];
  if (port) {
    // Connect to the Chrome that holds the seeded dev identity, and keep its
    // storage: Lighthouse clears storage before a run by default.
    args.push(`--port=${port}`, '--disable-storage-reset');
  } else {
    args.push('--chrome-flags=--headless=new --no-sandbox');
  }
  const res = spawnSync('lighthouse', args, { stdio: 'inherit', shell: true });
  if (res.status !== 0) {
    throw new Error(`lighthouse failed for ${fullUrl} (exit ${res.status})`);
  }
  if (!existsSync(outPath)) {
    throw new Error(`lighthouse produced no output for ${fullUrl}`);
  }
  return JSON.parse(readFileSync(outPath, 'utf8'));
}

function loadChromeLauncher() {
  try {
    const globalRoot = execSync('npm root -g', { encoding: 'utf8' }).trim();
    const require = createRequire(import.meta.url);
    return require(join(globalRoot, 'lighthouse', 'node_modules', 'chrome-launcher'));
  } catch (error) {
    console.warn(`chrome-launcher unavailable (${error.message}); measuring without a seeded identity`);
    return null;
  }
}

/** Connect to a DevTools target: a minimal send(method, params) over WebSocket. */
async function openCdp(wsUrl, label) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', () => reject(new Error(`could not connect to the ${label} tab`)), { once: true });
  });
  let seq = 0;
  const pending = new Map();
  ws.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const waiter = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error.message));
      else waiter.resolve(message.result);
    }
  });
  return {
    send: (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = ++seq;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      }),
    close: () => ws.close(),
  };
}

async function seedDevContext(port, context) {
  const origin = new URL(BASE).origin;
  const opened = await fetch(
    `http://127.0.0.1:${port}/json/new?${encodeURIComponent(`${BASE}/login`)}`,
    { method: 'PUT' },
  );
  const target = await opened.json();
  const cdp = await openCdp(target.webSocketDebuggerUrl, 'seed');
  await cdp.send('Page.enable');
  await cdp.send('Page.navigate', { url: `${BASE}/login` });
  let ready = false;
  for (let i = 0; i < 150; i++) {
    const probe = await cdp.send('Runtime.evaluate', {
      expression: 'location.origin + "|" + document.readyState',
      returnByValue: true,
    });
    if (probe.result?.value === `${origin}|complete`) {
      ready = true;
      break;
    }
    await sleep(100);
  }
  if (!ready) {
    cdp.close();
    throw new Error(`seed page never reached ${origin}`);
  }

  const script = [
    `localStorage.setItem('hrms.dev.tenantId', ${JSON.stringify(context.tenantId)})`,
    `localStorage.setItem('hrms.dev.userId', ${JSON.stringify(context.userId)})`,
    `localStorage.setItem('hrms.dev.roles', ${JSON.stringify(context.roles)})`,
  ].join('; ');
  const result = await cdp.send('Runtime.evaluate', { expression: script, returnByValue: true });
  if (result.exceptionDetails) {
    cdp.close();
    throw new Error('could not write the dev context to localStorage');
  }
  cdp.close();
  await fetch(`http://127.0.0.1:${port}/json/close/${target.id}`).catch(() => undefined);
}

/**
 * Clear the HTTP cache between routes (not storage: the seeded identity stays).
 * Without this the later runs reuse what the first one fetched, and the
 * reported script bytes are measured from memory instead of the network.
 */
async function clearBrowserCache(port) {
  const opened = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' });
  const target = await opened.json();
  const cdp = await openCdp(target.webSocketDebuggerUrl, 'cache');
  await cdp.send('Network.enable');
  await cdp.send('Network.clearBrowserCache');
  cdp.close();
  await fetch(`http://127.0.0.1:${port}/json/close/${target.id}`).catch(() => undefined);
}

const seedingRequested = Boolean(DEV_CONTEXT.tenantId && DEV_CONTEXT.userId);
let chrome = null;
let port = null;
let seeded = false;
const profileDir = join(TMP, 'profile');

try {
  if (seedingRequested) {
    const Launcher = loadChromeLauncher();
    if (Launcher) {
      rmSync(profileDir, { recursive: true, force: true });
      mkdirSync(profileDir, { recursive: true });
      chrome = await Launcher.launch({
        chromeFlags: ['--headless=new', '--no-sandbox'],
        userDataDir: profileDir,
        logLevel: 'silent',
      });
      port = chrome.port;
      await seedDevContext(port, DEV_CONTEXT);
      seeded = true;
    }
  }

  const rows = [];
  for (const route of ROUTES) {
    console.log(`\n=== Lighthouse: ${route} ===`);
    if (seeded) await clearBrowserCache(port);
    const json = runLighthouse(route, seeded ? port : null);
    const perf = Math.round((json.categories?.performance?.score ?? 0) * 100);
    const a11y = Math.round((json.categories?.accessibility?.score ?? 0) * 100);
    const bp = Math.round((json.categories?.['best-practices']?.score ?? 0) * 100);
    const cls = json.audits?.['cumulative-layout-shift']?.numericValue ?? null;
    const scriptItem = (json.audits?.['resource-summary']?.details?.items ?? []).find(
      (i) => i.resourceType === 'script',
    );
    const scriptBytes = scriptItem?.transferSize ?? null;
    const finalUrl = json.finalDisplayedUrl ?? null;
    rows.push({ route, perf, a11y, bp, cls, scriptBytes, finalUrl });
  }

  const lines = [];
  lines.push('# Lighthouse (mobile, throttled)');
  lines.push('');
  lines.push(`Base URL: ${BASE}`);
  lines.push(`Generated: ${new Date().toISOString()}`);
  lines.push(
    seeded
      ? `Auth: dev context seeded in localStorage (tenant ${DEV_CONTEXT.tenantId}, user ${DEV_CONTEXT.userId})`
      : 'Auth: none (routes that require sign-in may redirect to /login; check Final URL)',
  );
  lines.push('');
  lines.push('| Route | Final URL | Performance | Accessibility | Best practices | CLS | Shell-route JS (bytes) |');
  lines.push('|---|---|---:|---:|---:|---:|---:|');
  for (const r of rows) {
    const finalPath = r.finalUrl ? new URL(r.finalUrl).pathname : 'n/a';
    lines.push(
      `| ${r.route} | ${finalPath} | ${r.perf} | ${r.a11y} | ${r.bp} | ${r.cls === null ? 'n/a' : r.cls.toFixed(4)} | ${r.scriptBytes === null ? 'n/a' : r.scriptBytes} |`,
    );
  }
  lines.push('');
  lines.push('Budgets: performance >= 90, accessibility >= 95, best-practices >= 90, CLS < 0.02, shell-route JS <= 180000 bytes gzipped.');
  lines.push('');
  const failures = [];
  for (const r of rows) {
    const finalPath = r.finalUrl ? new URL(r.finalUrl).pathname : null;
    if (finalPath !== r.route) failures.push(`${r.route}: measured URL ended at ${finalPath ?? 'unknown'} (redirected - not the page named)`);
    if (r.perf < 90) failures.push(`${r.route}: performance ${r.perf} < 90`);
    if (r.a11y < 95) failures.push(`${r.route}: accessibility ${r.a11y} < 95`);
    if (r.bp < 90) failures.push(`${r.route}: best-practices ${r.bp} < 90`);
    if (r.cls !== null && r.cls >= 0.02) failures.push(`${r.route}: CLS ${r.cls} >= 0.02`);
    if (r.scriptBytes !== null && r.scriptBytes > 180000) failures.push(`${r.route}: shell-route JS ${r.scriptBytes} > 180000`);
  }
  if (failures.length) {
    lines.push('## Budget failures');
    lines.push('');
    for (const f of failures) lines.push(`- ${f}`);
  } else {
    lines.push('All measured routes met every budget.');
  }
  lines.push('');

  writeFileSync(join(OUT_DIR, 'LIGHTHOUSE.md'), lines.join('\n'));
  console.log('\nWrote docs/design/LIGHTHOUSE.md');
  for (const r of rows) console.log(JSON.stringify(r));
} finally {
  if (chrome) {
    try {
      await chrome.kill();
    } catch {
      // Chrome may already have exited.
    }
  }
  if (seeded) {
    try {
      rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // Windows can hold the profile open for a moment after Chrome exits;
      // the next run removes it before seeding.
    }
  }
}
