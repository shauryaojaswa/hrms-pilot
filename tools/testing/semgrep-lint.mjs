#!/usr/bin/env node
/**
 * Semgrep — the multi-tenancy gate.
 *
 * The API has exactly one blessed path to the database:
 * `DatabaseService.withTenant()`. Two things bypass it, and both are the
 * kind of defect that shows up as one tenant seeing another tenant's payroll:
 *
 *   • `withPlatform()` — the OWNER pool, which ignores row-level security.
 *   • setting `app.tenant_id` by hand — a context that was not validated as a
 *     uuid, not tied to the caller's identity, and (if it is session-scoped)
 *     not even transaction-local.
 *
 * The rules live in `tools/testing/semgrep/tenancy.yml`. ERROR rules are the
 * gate: any finding fails the run. WARNING rules are reported — they point at
 * code that deserves a look — but they do not fail the build.
 *
 * Usage:
 *   node tools/testing/semgrep-lint.mjs            run the gate and the advisory pass
 *   node tools/testing/semgrep-lint.mjs --json     also write the raw report
 *
 * Exit codes: 0 = no ERROR findings, 1 = ERROR findings (or the tool failed).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..');

const RULES = join(here, 'semgrep', 'tenancy.yml');
/** The shipped code. db/ and tests/ are excluded: those set the tenant
 *  context on purpose, because they are the tools that PROVE the isolation. */
const TARGETS = ['apps', 'packages'];

const args = process.argv.slice(2);
const jsonIndex = args.indexOf('--json');
const jsonPath = jsonIndex >= 0 ? args[jsonIndex + 1] : null;

/** Find semgrep: an explicit path, then PATH, then the Python module. */
function semgrepCommand() {
  if (process.env.SEMGREP_BIN) {
    return { command: process.env.SEMGREP_BIN, prefix: [] };
  }
  const onPath = spawnSync('semgrep', ['--version'], { encoding: 'utf8', shell: false });
  if (!onPath.error && onPath.status === 0) {
    return { command: 'semgrep', prefix: [] };
  }
  const asModule = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-m', 'semgrep', '--version'], {
    encoding: 'utf8',
    shell: false,
  });
  if (!asModule.error && asModule.status === 0) {
    return {
      command: process.platform === 'win32' ? 'python' : 'python3',
      prefix: ['-m', 'semgrep'],
    };
  }
  return null;
}

const semgrep = semgrepCommand();
if (!semgrep) {
  console.error(
    'semgrep is not installed.\n' +
      '  pip install semgrep        (or set SEMGREP_BIN to the executable)',
  );
  process.exit(1);
}

function run(severity) {
  const result = spawnSync(
    semgrep.command,
    [
      ...semgrep.prefix,
      'scan',
      '--config',
      RULES,
      '--severity',
      severity,
      '--metrics=off',
      '--disable-version-check',
      '--no-git-ignore',
      '--json',
      '--quiet',
      ...TARGETS,
    ],
    { cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  if (result.error) {
    console.error(`semgrep could not be run: ${result.error.message}`);
    process.exit(1);
  }
  let report;
  try {
    report = JSON.parse(result.stdout ?? '{}');
  } catch {
    console.error(`semgrep produced output that is not a JSON report:\n${result.stdout ?? ''}`);
    process.exit(1);
  }
  if (report.errors && report.errors.length > 0) {
    for (const error of report.errors) {
      console.error(`semgrep error: ${error.message ?? JSON.stringify(error)}`);
    }
    process.exit(1);
  }
  return { results: report.results ?? [], status: result.status };
}

const errors = run('ERROR');
const warnings = run('WARNING');

if (jsonPath) {
  writeFileSync(
    resolve(repoRoot, jsonPath),
    JSON.stringify({ errors: errors.results, warnings: warnings.results }, null, 2),
  );
  console.log(`report written to ${jsonPath}`);
}

const ruleOf = (finding) => String(finding.check_id ?? '').replace(/^.*\./, '');
const whereOf = (finding) => `${finding.path}:${finding.start?.line ?? 0}`;

console.log('semgrep — multi-tenancy gate');
console.log(`  rules               ${RULES.replace(repoRoot, '.')}`);
console.log(`  targets             ${TARGETS.join(' ')}`);
console.log(`  ERROR findings      ${errors.results.length}`);
console.log(`  WARNING findings    ${warnings.results.length}`);
console.log('');

if (warnings.results.length > 0) {
  console.log('  reported (not fatal)');
  for (const finding of warnings.results) {
    console.log(`    ${whereOf(finding)}  ${ruleOf(finding)}`);
  }
  console.log('');
}

if (errors.results.length > 0) {
  console.log('  ERROR — the tenancy escape hatches:');
  for (const finding of errors.results) {
    console.log(`    ${whereOf(finding)}  ${ruleOf(finding)}`);
    console.log(`      ${String(finding.extra?.message ?? '').trim()}`);
  }
  console.log('');
  console.log('  Use DatabaseService.withTenant() with the caller\'s tenant id.');
  process.exit(1);
}

console.log('  no tenancy escape hatches.');
process.exit(0);
