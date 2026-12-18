#!/usr/bin/env node
/**
 * A FRESH database must migrate cleanly.
 *
 * The migration chain had a hole: migration 0001 created the
 * `idempotency_keys` table, and migration 0045 created it again with a
 * different shape. Every database migrated BEFORE 0045 existed was fine
 * (0001 did not create the table yet), so nothing complained - until a fresh
 * database hit "relation idempotency_keys already exists" at 0045, and every
 * migration after it (the rate limits, the manager scope) never ran. A new
 * deployment would have come up without its rate limits.
 *
 * The databases in this repository had been migrated for months, so nothing
 * could see it. This drill sees it: it creates an EMPTY database, migrates
 * it from zero, and fails if a single migration does not apply.
 *
 * Usage: node db/scripts/fresh-migrate-check.mjs
 * Env: DATABASE_URL (owner), FRESH_DB_NAME (default hrms_fresh_migrate)
 * Exit code 1 when the chain does not complete.
 */
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const here = dirname(fileURLToPath(import.meta.url));
const ownerUrl =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const scratch = process.env.FRESH_DB_NAME ?? 'hrms_fresh_migrate';

const owner = new pg.Client({ connectionString: ownerUrl });
await owner.connect();

// A scratch database, created from nothing.
await owner.query(`DROP DATABASE IF EXISTS ${scratch}`);
await owner.query(`CREATE DATABASE ${scratch}`);
await owner.end();

const scratchUrl = ownerUrl.replace(/\/[^/]*(\?|$)/, `/${scratch}$1`);
let failed = false;

try {
  const out = execFileSync(process.execPath, [join(here, 'migrate.mjs')], {
    env: { ...process.env, DATABASE_URL: scratchUrl },
    encoding: 'utf8',
  });
  const applied = (out.match(/applied (\d+) migration/) ?? [])[1] ?? '0';
  console.log(`fresh database: ${applied} migration(s) applied`);
  if (Number(applied) === 0) {
    console.log('the fresh database applied NO migrations - the chain is not running at all');
    failed = true;
  }
  // And every migration must be recorded as applied.
  const status = execFileSync(process.execPath, [join(here, 'migrate.mjs'), '--status'], {
    env: { ...process.env, DATABASE_URL: scratchUrl },
    encoding: 'utf8',
  });
  const pending = status.split('\n').filter((l) => l.startsWith('PENDING'));
  if (pending.length > 0) {
    console.log(`${pending.length} migration(s) are still pending:`);
    for (const p of pending) console.log(`  ${p}`);
    failed = true;
  }
} catch (error) {
  console.log('the fresh migration FAILED:');
  console.log(error instanceof Error ? error.message : String(error));
  failed = true;
} finally {
  const cleanup = new pg.Client({ connectionString: ownerUrl });
  await cleanup.connect();
  await cleanup.query(`DROP DATABASE IF EXISTS ${scratch}`);
  await cleanup.end();
}

if (failed) {
  console.log('');
  console.log('a fresh database cannot be migrated - a new deployment would come up half-migrated');
  process.exit(1);
}
console.log('a fresh database migrates cleanly');
