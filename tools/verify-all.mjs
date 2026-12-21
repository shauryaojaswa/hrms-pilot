#!/usr/bin/env node
/**
 * One command that answers "is this pilot ready?" - with the counts.
 *
 * WHY THIS EXISTS
 * The drift that mattered this quarter was not a bad test; it was STALE CLAIMS. The documents
 * said 3,355 tests across 57 files when the suite was 638 across 78. They said "SLOs closed -
 * p95 under 300 ms" when every load artifact said 1.2-2.0 s. They said "the payslip PDF is
 * DONE" when there was no PDF renderer in the codebase at all. A number nobody can reproduce is
 * not evidence, and a list of gates nobody runs together is not a gate.
 *
 * So: every gate, one command, exact counts, and an exit code that means something. If a gate
 * fails, this says WHICH and prints what it said. It never reports a pass it did not observe.
 *
 * USAGE
 *   node tools/verify-all.mjs                 the local gates
 *   node tools/verify-all.mjs --e2e           also the browser journeys (slow, needs Postgres)
 *   node tools/verify-all.mjs --deployed      also the live checks (needs AWS + the deployed URL)
 *   node tools/verify-all.mjs --quick         skip the slow suites
 *
 * WHAT IT DOES NOT DO
 * It does not deploy, apply a migration, or change anything. It reads and runs.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const wantE2e = args.includes('--e2e');
const wantDeployed = args.includes('--deployed');
const quick = args.includes('--quick');

const DEPLOYED_URL = process.env.DEPLOYED_URL ?? 'https://d2fra7jilxrhj8.cloudfront.net';

/**
 * A gate: a name, the command that runs it, and how to read the counts out of its output.
 * `parse` returns null when the gate passed but printed no countable summary.
 */
const gates = [
  {
    name: 'typecheck (api, worker, packages)',
    cmd: ['npm', ['run', '--silent', 'typecheck']],
    parse: () => null,
  },
  {
    name: 'typecheck (web)',
    cmd: ['npm', ['run', '--silent', 'typecheck:web']],
    parse: () => null,
  },
  {
    name: 'typecheck (e2e)',
    cmd: ['npm', ['run', '--silent', 'typecheck:e2e']],
    parse: () => null,
  },
  {
    name: 'test suite',
    cmd: ['npx', ['vitest', 'run']],
    parse: vitestCounts,
    slow: true,
  },
  {
    name: 'property tests (fast-check)',
    cmd: ['npm', ['run', '--silent', 'test:property:fastcheck']],
    parse: vitestCounts,
  },
  {
    name: 'golden tests (payroll output)',
    cmd: ['npm', ['run', '--silent', 'test:golden']],
    parse: vitestCounts,
  },
  {
    name: 'tenant isolation proof',
    cmd: ['npm', ['run', '--silent', 'db:verify']],
    parse: (out) => {
      const m = out.match(/(\d+) checks?, (\d+) failure/);
      return m ? `${m[1]} checks, ${m[2]} failures` : null;
    },
  },
  {
    name: 'migration lint (squawk)',
    cmd: ['npm', ['run', '--silent', 'db:lint']],
    parse: (out) => {
      // The report prints two lines: "findings  232" and "NEW findings  0".
      // Match the number AFTER "NEW findings" - the earlier regex read the
      // number before it and reported "232 new" as if nothing were baselined.
      const m = out.match(/NEW findings\s+(\d+)/);
      const known = out.match(/^\s*findings\s+(\d+)/m);
      return known ? `${known[1]} known, ${m ? m[1] : '?'} new` : null;
    },
  },
  {
    name: 'static analysis (semgrep)',
    cmd: ['npm', ['run', '--silent', 'lint:tenancy']],
    parse: (out) => {
      const e = out.match(/ERROR findings\s+(\d+)/);
      const w = out.match(/WARNING findings\s+(\d+)/);
      return e ? `${e[1]} error, ${w ? w[1] : '?'} warning` : null;
    },
  },
  {
    name: 'secret scanning (gitleaks)',
    cmd: ['npm', ['run', '--silent', 'lint:secrets']],
    parse: (out) => {
      const h = out.match(/history findings\s+(\d+)/);
      const s = out.match(/staged findings\s+(\d+)/);
      return h ? `${h[1]} history, ${s ? s[1] : '?'} staged` : null;
    },
  },
];

if (wantE2e) {
  gates.push({
    name: 'browser journeys',
    cmd: ['npx', ['playwright', 'test']],
    cwd: join(ROOT, 'apps', 'web'),
    env: { DATABASE_URL: process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms' },
    parse: vitestCounts,
    slow: true,
  });
}

/**
 * The agentrail gate, run through an installed CLI when there is one.
 *
 * Returns [command, args] the way a gate wants it. A globally installed
 * `agentrail` (npm i -g agentrail-cli@0.3.1) is preferred because `npx` runs
 * its installer under a lock it re-touches every second and validates by
 * mtime - on Windows that validation is unreliable and npx aborts with
 * ECOMPROMISED before the tool runs, which fails the gate on npm's locking
 * rather than on the product. The npx path stays for machines without it.
 */
function agentrailCmd(...args) {
  const probe = spawnSync('agentrail', ['--version'], { shell: process.platform === 'win32' });
  const installed = probe.status === 0;
  return installed ? ['agentrail', [...args]] : ['npx', ['--yes', 'agentrail-cli@0.3.1', ...args]];
}

if (wantDeployed) {
  gates.push({
    name: 'deployed checks',
    cmd: ['node', ['tools/deployed-check.mjs']],
    parse: (out) => {
      const m = out.match(/(\d+)\/(\d+) checks passed/);
      return m ? `${m[1]}/${m[2]} passed` : null;
    },
  });
  gates.push({
    name: 'agent readiness (agentrail)',
    // Prefer a globally installed agentrail over `npx`. npx's own installer
    // holds a lock it re-touches every second and validates by mtime; on this
    // Windows machine that check is unreliable and npx aborts with
    // ECOMPROMISED ("Lock compromised") before the tool ever runs - the gate
    // then failed on npm's locking rather than on the product. A global
    // install (`npm i -g agentrail-cli@0.3.1`) runs the same pinned version
    // without that lock. The npx path stays for machines without it.
    cmd: agentrailCmd('check', DEPLOYED_URL, '--format', 'markdown'),
    parse: (out) => {
      const m = out.match(/Agentrail Readiness:\s*(\d+)\/100\s*\(([A-Z])\)/);
      return m ? `${m[1]}/100 (${m[2]})` : null;
    },
  });
}

/** The counts a vitest run prints. */
function vitestCounts(out) {
  const tests = out.match(/Tests\s+(\d+) passed/);
  const files = out.match(/Test Files\s+(\d+) passed/);
  const failed = out.match(/(\d+) failed/);
  if (!tests && !files) return null;
  const parts = [];
  if (files) parts.push(`${files[1]} files`);
  if (tests) parts.push(`${tests[1]} tests passed`);
  if (failed) parts.push(`${failed[1]} FAILED`);
  return parts.join(', ');
}

const results = [];
let failed = 0;

for (const gate of gates) {
  if (quick && gate.slow) {
    results.push({ gate: gate.name, status: 'SKIPPED', detail: '--quick' });
    continue;
  }
  const started = Date.now();
  const run = spawnSync(gate.cmd[0], gate.cmd[1], {
    cwd: gate.cwd ?? ROOT,
    encoding: 'utf8',
    shell: process.platform === 'win32',
    env: { ...process.env, ...(gate.env ?? {}) },
    maxBuffer: 64 * 1024 * 1024,
  });
  const out = `${run.stdout ?? ''}\n${run.stderr ?? ''}`;
  const ok = run.status === 0;
  let detail = null;
  try {
    detail = gate.parse(out);
  } catch {
    detail = null;
  }
  const secs = ((Date.now() - started) / 1000).toFixed(1);
  if (!ok) failed++;
  results.push({
    gate: gate.name,
    status: ok ? 'PASS' : 'FAIL',
    detail: detail ?? (ok ? '' : '(no counts parsed - see the output below)'),
    secs,
    output: out,
  });
}

// ── the table ────────────────────────────────────────────────────────────────────────────────────
const width = Math.max(...results.map((r) => r.gate.length), 10);
console.log('');
console.log('PILOT VERIFICATION');
console.log('='.repeat(width + 46));
for (const r of results) {
  const mark = r.status === 'PASS' ? 'ok  ' : r.status === 'SKIPPED' ? 'skip' : 'FAIL';
  console.log(`${mark}  ${r.gate.padEnd(width)}  ${String(r.detail ?? '').padEnd(26)}  ${r.secs ?? ''}`);
}
console.log('='.repeat(width + 46));
const passed = results.filter((r) => r.status === 'PASS').length;
const skipped = results.filter((r) => r.status === 'SKIPPED').length;
console.log(`${passed} passed, ${failed} failed, ${skipped} skipped`);
console.log('');

if (failed) {
  console.log('THE FAILING GATE OUTPUT');
  console.log('-'.repeat(width + 46));
  for (const r of results.filter((x) => x.status === 'FAIL')) {
    console.log(`\n### ${r.gate}`);
    const tail = r.output.split('\n').slice(-40).join('\n');
    console.log(tail);
  }
  console.log('');
}

// The counts above are the record. Write them where they cannot be quietly forgotten.
if (results.some((r) => r.detail) && existsSync(join(ROOT, 'docs'))) {
  const { writeFileSync } = await import('node:fs');
  const stamp = new Date().toISOString().slice(0, 10);
  const lines = [
    `# Verification run - ${stamp}`,
    '',
    'Produced by `node tools/verify-all.mjs`. Every number here is what the command printed;',
    'nothing in this file is a remembered or restated figure.',
    '',
    '| Gate | Result | Counts |',
    '|---|---|---|',
    ...results.map((r) => `| ${r.gate} | ${r.status} | ${r.detail ?? ''} |`),
    '',
  ];
  writeFileSync(join(ROOT, 'docs', 'VERIFICATION-LAST-RUN.md'), lines.join('\n'), 'utf8');
  console.log('written: docs/VERIFICATION-LAST-RUN.md');
}

process.exit(failed ? 1 : 0);
