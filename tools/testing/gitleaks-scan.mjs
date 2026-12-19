#!/usr/bin/env node
/**
 * Gitleaks — the secret gate.
 *
 * A credential in git history is a credential forever: cloning the repository
 * clones the secret, and deleting the file in a later commit does not
 * un-clone it. This scan looks for the things that turn a payroll system into
 * an incident: a connection string, a Cognito secret, a KMS key, an `.env`.
 *
 * Two passes:
 *   • gitleaks git          — the committed history, against a baseline of
 *                             the findings that are already in it.
 *   • gitleaks git --staged — what is about to be committed.
 *
 * A NEW secret in any commit, or in the index, fails the run. The baseline
 * exists because this repository's history already contains one thing that
 * LOOKS like a key: an `HRMS_IDENTIFIER_ENCRYPTION_KEY` committed on 18
 * December 2026 and removed later. It is a self-describing placeholder
 * (`ciphertextifier-key-not-used-in-production`), not a credential - but the
 * gate cannot tell a placeholder from a key and should not try. It stays
 * baselined so that the NEXT finding fails the run.
 *
 * Usage:
 *   node tools/testing/gitleaks-scan.mjs
 *
 * Exit codes: 0 = no new secrets, 1 = a new secret (or the tool failed).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..');

const CONFIG = join(here, 'gitleaks', '.gitleaks.toml');
const BASELINE = join(here, 'gitleaks', 'baseline.json');

/** Find gitleaks: an explicit path, then the repo-local install, then PATH. */
function gitleaksCommand() {
  if (process.env.GITLEAKS_BIN) return process.env.GITLEAKS_BIN;
  const local = join(
    here,
    '.bin',
    process.platform === 'win32' ? 'gitleaks.exe' : 'gitleaks',
  );
  if (existsSync(local)) return local;
  const onPath = spawnSync('gitleaks', ['version'], { encoding: 'utf8', shell: false });
  if (!onPath.error && onPath.status === 0) return 'gitleaks';
  return null;
}

const gitleaks = gitleaksCommand();
if (!gitleaks) {
  console.error(
    'gitleaks is not installed.\n' +
      '  npm run secrets:install   (downloads the pinned release)\n' +
      '  or set GITLEAKS_BIN to the executable',
  );
  process.exit(1);
}

const workDir = mkdtempSync(join(tmpdir(), 'gitleaks-'));
const reportPath = join(workDir, 'report.json');
const stagedReportPath = join(workDir, 'staged.json');

function scan(label, extraArgs) {
  const result = spawnSync(
    gitleaks,
    [
      'git',
      '--no-banner',
      '--redact',
      '--config',
      CONFIG,
      '--report-format',
      'json',
      '--report-path',
      reportPath,
      ...extraArgs,
      '.',
    ],
    { cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  if (result.error) {
    console.error(`gitleaks could not be run: ${result.error.message}`);
    rmSync(workDir, { recursive: true, force: true });
    process.exit(1);
  }
  let findings = [];
  if (existsSync(reportPath)) {
    findings = JSON.parse(readFileSync(reportPath, 'utf8'));
  }
  return { label, findings, status: result.status };
}

// The history, against the baseline of the findings that are already in it.
const history = scan('history', existsSync(BASELINE) ? ['--baseline-path', BASELINE] : []);
// The index: what is about to be committed.
const staged = scan('staged', ['--staged']);

rmSync(workDir, { recursive: true, force: true });

const baselineCount = existsSync(BASELINE)
  ? JSON.parse(readFileSync(BASELINE, 'utf8')).length
  : 0;

console.log('gitleaks — secret gate');
console.log(`  binary              ${gitleaks}`);
console.log(`  config              ${CONFIG.replace(repoRoot, '.')}`);
console.log(`  baseline (known)    ${baselineCount}`);
console.log(`  history findings    ${history.findings.length}`);
console.log(`  staged findings     ${staged.findings.length}`);
console.log('');

let failed = false;
for (const pass of [history, staged]) {
  if (pass.findings.length === 0) continue;
  failed = true;
  console.log(`  ${pass.label}: ${pass.findings.length} new secret(s)`);
  for (const finding of pass.findings) {
    console.log(`    ${finding.File}:${finding.StartLine}  [${finding.RuleID}]`);
    console.log(`      ${String(finding.Match ?? '').replace(/\r?\n/g, ' | ')}`);
  }
  console.log('');
}

if (failed) {
  console.log('  A secret does not belong in git. Rotate it, then remove it.');
  process.exit(1);
}

console.log('  no new secrets.');
process.exit(0);
