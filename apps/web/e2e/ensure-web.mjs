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
  readFileSync,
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
const WAIT_MS = Number(process.env.E2E_BUILD_WAIT_MS ?? 5 * 60 * 1000);

/** True when a process with this pid exists on this machine. */
function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to someone else.
    return error?.code === 'EPERM';
  }
}

/**
 * A lock left by a killed or crashed run (taskkill, Ctrl+C mid-build) used to
 * block every later run for 15 minutes while spawning a node process every
 * second to sleep. If the PID that wrote the lock is no longer running, the
 * lock is garbage and can be removed.
 */
function removeStaleLock() {
  try {
    const text = readFileSync(LOCK, 'utf8').trim();
    const pid = Number(text);
    if (!isPidAlive(pid)) {
      unlinkSync(LOCK);
      console.log(`[ensure-web] removed stale build lock (pid ${text} is not running)`);
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Try to take the lock, cleaning a dead owner's lock if one is in the way. */
function tryAcquireLock() {
  try {
    lockHandle = openSync(LOCK, 'wx');
    writeFileSync(lockHandle, String(process.pid));
    return true;
  } catch {
    removeStaleLock();
    return false;
  }
}

/**
 * The auth mode the journeys sign in through.
 *
 * `NEXT_PUBLIC_AUTH_MODE` is baked into the bundle at BUILD time, and the
 * journeys sign in through the dev form (tenant/user/roles in localStorage),
 * so the suite needs a build made with `dev`. A build made for a deployment -
 * which is `jwt` - is a DIFFERENT bundle: the login page shows the hosted
 * identity provider instead of the form the journeys fill, and every test
 * times out waiting for a field that is not there.
 *
 * The mode is written next to the build and checked before it is trusted, so
 * a deployment build can never silently satisfy a journey run.
 */
const AUTH_MODE = 'dev';
const MODE_MARKER = join(WEB, '.next', 'e2e-auth-mode');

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
  if (!(built > 0 && built >= sources)) return false;
  // The build must also have been made for the auth mode the journeys use.
  if (!existsSync(MODE_MARKER)) return false;
  return readFileSync(MODE_MARKER, 'utf8').trim() === AUTH_MODE;
}

/** Waits for whoever holds the lock to finish. */
function waitForTheOtherBuild() {
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    if (!existsSync(LOCK) && isFresh()) return true;
    if (!existsSync(LOCK) && buildMtime() < sources) return false;
    sleepSync(1000);
  }
  return false;
}

let lockHandle;

if (isFresh()) {
  console.log('[ensure-web] the build is already current');
  process.exit(0);
}

for (let attempt = 0; attempt < 2; attempt++) {
  if (tryAcquireLock()) break;
  if (attempt === 1) {
    console.log('[ensure-web] another suite is building - waiting for it');
    if (!waitForTheOtherBuild()) {
      console.error('[ensure-web] the other build did not produce a current build');
      process.exit(1);
    }
    if (isFresh()) {
      console.log('[ensure-web] the build the other suite made is current');
      process.exit(0);
    }
    // The other build finished without producing a current build; try again once.
  }
}
if (!lockHandle) {
  console.error('[ensure-web] could not acquire the build lock');
  process.exit(1);
}
process.on('SIGINT', () => {
  try { unlinkSync(LOCK); } catch {}
  process.exit(130);
});
process.on('SIGTERM', () => {
  try { unlinkSync(LOCK); } catch {}
  process.exit(143);
});

try {
  console.log(`[ensure-web] building the web app for NEXT_PUBLIC_AUTH_MODE=${AUTH_MODE}`);
  const result = spawnSync('npm', ['run', 'build', '-w', '@hrms/web'], {
    cwd: ROOT,
    stdio: 'inherit',
    shell: true,
    // The auth mode is baked into the bundle at build time, so it has to be
    // set HERE rather than at run time - a build made for a deployment and a
    // build made for the journeys are different bundles.
    env: { ...process.env, NEXT_PUBLIC_AUTH_MODE: AUTH_MODE },
  });
  if (result.status !== 0) {
    console.error(`[ensure-web] the build failed (exit ${result.status})`);
    process.exit(result.status ?? 1);
  }
  writeFileSync(MODE_MARKER, AUTH_MODE, 'utf8');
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
