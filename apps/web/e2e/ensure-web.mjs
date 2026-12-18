#!/usr/bin/env node
/**
 * Build the web app once, and only when the build is stale.
 *
 * Two Playwright suites running at the same time both wanted the web server,
 * so both ran `next build` into the SAME `.next` directory - and the builds
 * clashed ("failed to copy traced files"), taking both suites down. A
 * product defect is not what that was; it was two builds writing one
 * directory.
 *
 * So the build is:
 *
 *   • **single-flight**: a lock file means only one build runs at a time;
 *     the other waits for it and then finds the build already there;
 *   • **staleness-checked**: the build is redone when a source file is newer
 *     than it, so a suite never tests yesterday's bundle.
 *
 * Usage: node apps/web/e2e/ensure-web.mjs
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  statSync,
  openSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const HERE = dirname(fileURLToPath(import.meta.url)); // apps/web/e2e
const WEB = join(HERE, '..'); // apps/web
const ROOT = join(WEB, '..', '..'); // repository root
const BUILD_ID = join(WEB, '.next', 'BUILD_ID');
const LOCK = join(HERE, '.build.lock');
const WAIT_MS = Number(process.env.E2E_BUILD_WAIT_MS ?? 15 * 60 * 1000);

/** The newest source file under a directory. */
function newestMtime(dir) {
  if (!existsSync(dir)) return 0;
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      newest = Math.max(newest, newestMtime(path));
    } else {
      newest = Math.max(newest, statSync(path).mtimeMs);
    }
  }
  return newest;
}

/** When the build was made, or 0 when there is no build. */
function buildMtime() {
  if (!existsSync(BUILD_ID)) return 0;
  return statSync(BUILD_ID).mtimeMs;
}

const sources = Math.max(
  newestMtime(join(WEB, 'src')),
  newestMtime(join(WEB, 'app')),
  existsSync(join(WEB, 'next.config.mjs')) ? statSync(join(WEB, 'next.config.mjs')).mtimeMs : 0,
  existsSync(join(WEB, 'package.json')) ? statSync(join(WEB, 'package.json')).mtimeMs : 0,
);

function isFresh() {
  const built = buildMtime();
  return built > 0 && built >= sources;
}

/** Waits for whoever holds the lock to finish. */
function waitForTheOtherBuild() {
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    if (!existsSync(LOCK) && isFresh()) return true;
    // The lock is gone but the build is still stale: that build failed.
    if (!existsSync(LOCK) && buildMtime() < sources) return false;
    spawnSync(process.execPath, ['-e', 'setTimeout(() => {}, 1000)'], { stdio: 'ignore' });
  }
  return false;
}

if (isFresh()) {
  console.log('[ensure-web] the build is already current');
  process.exit(0);
}

let lockHandle;
try {
  lockHandle = openSync(LOCK, 'wx');
  writeFileSync(lockHandle, String(process.pid));
} catch {
  console.log('[ensure-web] another suite is building - waiting for it');
  if (!waitForTheOtherBuild()) {
    console.error('[ensure-web] the other build did not produce a current build');
    process.exit(1);
  }
  console.log('[ensure-web] the build the other suite made is current');
  process.exit(0);
}

try {
  console.log('[ensure-web] building the web app (one build, shared by every suite)');
  const result = spawnSync('npm', ['run', 'build', '-w', '@hrms/web'], {
    cwd: ROOT,
    stdio: 'inherit',
    shell: true,
  });
  if (result.status !== 0) {
    console.error(`[ensure-web] the build failed (exit ${result.status})`);
    process.exit(result.status ?? 1);
  }
} finally {
  try {
    unlinkSync(LOCK);
  } catch {
    /* the lock is already gone */
  }
}

if (!isFresh()) {
  console.error('[ensure-web] the build finished but the output is not there');
  process.exit(1);
}
console.log('[ensure-web] the build is current');
