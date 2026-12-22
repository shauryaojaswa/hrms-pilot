#!/usr/bin/env node
/**
 * squawk — the Postgres migration linter.
 *
 * The migrations in `db/migrations` run against a live RDS Postgres 17 in the
 * pilot. A plain `CREATE INDEX` on a non-empty table takes a SHARE lock and
 * blocks INSERT/UPDATE/DELETE for the length of the migration; on
 * `payroll_lines` or `employees` that is a payroll outage, not a slow query.
 * squawk is what turns "that sounds risky" into a list of line numbers.
 *
 * The existing 45 migrations carry a real backlog. That backlog is
 * BASELINED, not silenced and not rewritten: an applied migration is
 * immutable, so editing it to satisfy the linter would break the checksum in
 * `schema_migrations` and change what the database actually contains. The
 * gate is therefore "no NEW findings" — a new migration that takes a lock
 * fails, and the backlog stays visible in the report.
 *
 * Usage:
 *   node tools/testing/squawk-lint.mjs              lint and gate on new findings
 *   node tools/testing/squawk-lint.mjs --report out.json   also write the raw report
 *   node tools/testing/squawk-lint.mjs --write-baseline     accept the current findings
 *   node tools/testing/squawk-lint.mjs "db/migrations/00*.sql"   lint a subset
 *
 * Exit codes: 0 = no new findings, 1 = new findings (or a tool failure).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..');

const CONFIG = join(here, 'squawk', '.squawk.toml');
const BASELINE = join(here, 'squawk', 'baseline.json');
const MIGRATIONS_GLOB = 'db/migrations/*.sql';
/** The major version of the Postgres the pilot runs on. */
const PG_VERSION = '17.0';

const args = process.argv.slice(2);
const writeBaseline = args.includes('--write-baseline');
const reportIndex = args.indexOf('--report');
const reportPath = reportIndex >= 0 ? args[reportIndex + 1] : null;
/** An optional positional argument narrows the lint to a subset of the files. */
const positional = args.find((a) => !a.startsWith('--') && !a.endsWith('.json'));
const migrationsGlob = positional ?? MIGRATIONS_GLOB;

/** Run squawk and return its JSON findings. */
function runSquawk() {
  const entry = join(repoRoot, 'node_modules', 'squawk-cli', 'js', 'bin', 'squawk');
  if (!existsSync(entry)) {
    console.error(
      'squawk is not installed. Run `npm install` at the repository root first.',
    );
    process.exit(1);
  }
  const result = spawnSync(
    process.execPath,
    [
      entry,
      'check',
      '--pg-version',
      PG_VERSION,
      '--config',
      CONFIG,
      '--reporter',
      'json',
      migrationsGlob,
    ],
    { cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  if (result.error) {
    console.error(`squawk could not be run: ${result.error.message}`);
    process.exit(1);
  }
  const stdout = (result.stdout ?? '').trim();
  if (stdout === '') {
    console.error(`squawk produced no report:\n${result.stderr ?? ''}`);
    process.exit(1);
  }
  try {
    return JSON.parse(stdout);
  } catch {
    console.error(`squawk produced output that is not a JSON report:\n${stdout}`);
    process.exit(1);
  }
}

/**
 * A finding is identified by where it is and what it says.
 *
 * The path is NORMALISED to forward slashes. squawk reports the path it was
 * given, so on Windows it says `db\migrations\0001_platform.sql` and on Linux
 * `db/migrations/0001_platform.sql`. The baseline is written on whichever
 * machine wrote it, so without this the same finding has two spellings: the
 * gate matched every finding locally and reported "baseline (known) 0" in CI,
 * with all 236 findings marked NEW and all 236 baseline entries "resolved" -
 * a red gate that said the opposite of what was true.
 */
function keyOf(finding) {
  const file = String(finding.file ?? '').replace(/\\/g, '/');
  return [file, finding.line, finding.rule_name, finding.message].join('|');
}

function countBy(findings, field) {
  const counts = new Map();
  for (const finding of findings) {
    const value = finding[field];
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

const findings = runSquawk();

if (reportPath) {
  writeFileSync(resolve(repoRoot, reportPath), JSON.stringify(findings, null, 2));
  console.log(`report written to ${reportPath}`);
}

if (writeBaseline) {
  const baseline = findings.map((f) => ({
    // Normalised to forward slashes, so the file is identical whichever
    // machine wrote it and whichever machine reads it.
    file: String(f.file ?? '').replace(/\\/g, '/'),
    line: f.line,
    rule_name: f.rule_name,
    message: f.message,
  }));
  writeFileSync(BASELINE, `${JSON.stringify(baseline, null, 2)}\n`);
  console.log(`baseline written: ${baseline.length} findings accepted.`);
  process.exit(0);
}

let baseline = [];
if (existsSync(BASELINE)) {
  baseline = JSON.parse(readFileSync(BASELINE, 'utf8'));
}
const baselineKeys = new Set(baseline.map(keyOf));

const known = findings.filter((f) => baselineKeys.has(keyOf(f)));
const fresh = findings.filter((f) => !baselineKeys.has(keyOf(f)));
const found = new Set(findings.map(keyOf));
const resolved = baseline.filter((b) => !found.has(keyOf(b)));

const files = new Set(findings.map((f) => f.file));
const concurrent = findings.filter((f) => f.rule_name === 'require-concurrent-index-creation');

console.log('squawk — Postgres migration lint');
console.log(`  postgres version    ${PG_VERSION}`);
console.log(`  migrations linted   ${files.size}`);
console.log(`  findings            ${findings.length}`);
console.log(`  baseline (known)    ${known.length}`);
console.log(`  NEW findings        ${fresh.length}`);
console.log(`  resolved since the baseline: ${resolved.length}`);
console.log('');
console.log('  findings by rule');
for (const [rule, count] of countBy(findings, 'rule_name')) {
  console.log(`    ${rule.padEnd(40)} ${count}`);
}
console.log('');
console.log(
  `  lock-taking CREATE INDEX statements (require-concurrent-index-creation): ${concurrent.length}`,
);

if (fresh.length > 0) {
  console.log('');
  console.log('  NEW findings — a migration that takes a lock on a live table:');
  for (const finding of fresh) {
    console.log(`    ${finding.file}:${finding.line} [${finding.rule_name}] ${finding.message}`);
  }
  console.log('');
  console.log(
    '  Fix the migration, or — if the finding is a false positive — accept it with:',
  );
  console.log('    npm run db:lint:baseline');
  process.exit(1);
}

console.log('');
console.log('  no new findings.');
process.exit(0);
