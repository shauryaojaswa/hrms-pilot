#!/usr/bin/env node
/**
 * REGENERATE THE GOLDEN FILES — a deliberate act.
 *
 * The golden test NEVER rewrites its own expectation. Rewriting a golden is
 * a decision a human makes after reading the diff, and this script is the
 * only sanctioned way to make it: it re-runs the golden suite with
 * HRMS_UPDATE_GOLDEN=1, which makes the suite write each golden and print
 * exactly what changed.
 *
 * Use it like this:
 *
 *   1. npm run test:golden            → read the failure and understand it
 *   2. npm run test:golden:update     → rewrite the goldens, and READ what it printed
 *   3. git diff                       → check that the new numbers are the ones you want
 *   4. npm run test:golden            → the suite is green against the new goldens
 *
 * Step 3 is the point. A golden that changed without anyone reading why is a
 * rubber stamp with extra steps.
 */
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..', '..', '..');
const vitestCli = require.resolve('vitest/vitest.mjs');

console.log('');
console.log('  REGENERATING THE GOLDEN FILES');
console.log('  Read the diff below, then `git diff` the goldens before you commit them.');
console.log('');

const result = spawnSync(
  process.execPath,
  [vitestCli, 'run', 'packages/payroll-engine/test/golden', '--reporter=default'],
  {
    cwd: repoRoot,
    stdio: 'inherit',
    env: { ...process.env, HRMS_UPDATE_GOLDEN: '1' },
  },
);

if (result.error) {
  console.error(`Could not run vitest: ${result.error.message}`);
  process.exit(1);
}

process.exit(result.status ?? 1);
