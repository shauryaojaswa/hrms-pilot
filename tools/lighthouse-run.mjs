#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = process.cwd();
const BASE = process.env.LIGHTHOUSE_BASE ?? 'http://localhost:3001';
const ROUTES = ['/', '/payroll', '/self'];
const OUT_DIR = join(ROOT, 'docs', 'design');
const TMP = 'D:\\\\code\\\\cache\\\\temp\\\\opencode\\\\lh';

mkdirSync(OUT_DIR, { recursive: true });
mkdirSync(TMP, { recursive: true });

function runLighthouse(url) {
  const slug = url === '/' ? 'home' : url.replace(/\//g, '_').replace(/^_/, '');
  const outPath = join(TMP, `${slug}.json`);
  const fullUrl = BASE.replace(/\/$/, '') + url;
  const args = [
    fullUrl,
    '--output=json',
    `--output-path=${outPath}`,
    '--form-factor=mobile',
    '--throttling-method=simulate',
    '--chrome-flags=--headless=new --no-sandbox',
    '--quiet',
  ];
  const res = spawnSync('lighthouse', args, { stdio: 'inherit', shell: true });
  if (res.status !== 0) {
    throw new Error(`lighthouse failed for ${fullUrl} (exit ${res.status})`);
  }
  if (!existsSync(outPath)) {
    throw new Error(`lighthouse produced no output for ${fullUrl}`);
  }
  return JSON.parse(readFileSync(outPath, 'utf8'));
}

const rows = [];
for (const route of ROUTES) {
  console.log(`\n=== Lighthouse: ${route} ===`);
  const json = runLighthouse(route);
  const perf = Math.round((json.categories?.performance?.score ?? 0) * 100);
  const a11y = Math.round((json.categories?.accessibility?.score ?? 0) * 100);
  const bp = Math.round((json.categories?.['best-practices']?.score ?? 0) * 100);
  const cls = json.audits?.['cumulative-layout-shift']?.numericValue ?? null;
  const scriptItem = (json.audits?.['resource-summary']?.details?.items ?? []).find(
    (i) => i.resourceType === 'script',
  );
  const scriptBytes = scriptItem?.transferSize ?? null;
  rows.push({ route, perf, a11y, bp, cls, scriptBytes });
}

const lines = [];
lines.push('# Lighthouse (mobile, throttled)');
lines.push('');
lines.push(`Base URL: ${BASE}`);
lines.push(`Generated: ${new Date().toISOString()}`);
lines.push('');
lines.push('| Route | Performance | Accessibility | Best practices | CLS | Shell-route JS (bytes) |');
lines.push('|---|---:|---:|---:|---:|---:|');
for (const r of rows) {
  lines.push(
    `| ${r.route} | ${r.perf} | ${r.a11y} | ${r.bp} | ${r.cls === null ? 'n/a' : r.cls.toFixed(4)} | ${r.scriptBytes === null ? 'n/a' : r.scriptBytes} |`,
  );
}
lines.push('');
lines.push('Budgets: performance >= 90, accessibility >= 95, best-practices >= 90, CLS < 0.02, shell-route JS <= 180000 bytes gzipped.');
lines.push('');
const failures = [];
for (const r of rows) {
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
