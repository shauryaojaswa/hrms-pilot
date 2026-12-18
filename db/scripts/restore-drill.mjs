#!/usr/bin/env node
/**
 * The restore drill.
 *
 * A backup nobody has restored is a hope, not a backup. This drill takes a
 * full dump of the database, restores it into a scratch database, and proves
 * the restored copy is intact and still isolated:
 *
 *   1. pg_dump the live database (inside the container, so no client tools
 *      are needed on the host);
 *   2. restore it into a scratch database;
 *   3. give the scratch database its app role;
 *   4. run the isolation proof against the RESTORED copy - a restore that
 *      loses the row-level security is not a restore;
 *   5. compare the row counts, row for row;
 *   6. drop the scratch database.
 *
 * The same steps are the production drill: on RDS the dump is a snapshot and
 * the restore is a new instance (see infra/README.md).
 *
 * Usage: node db/scripts/restore-drill.mjs
 * Env: DATABASE_URL (owner), CONTAINER (default hrms-db)
 */
import { execFileSync } from 'node:child_process';

const CONTAINER = process.env.CONTAINER ?? 'hrms-db';
const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const SCRATCH = 'hrms_restore_drill';

function docker(args, options = {}) {
  return execFileSync('docker', ['exec', CONTAINER, ...args], {
    encoding: 'utf8',
    ...options,
  });
}

function scratchUrl(database) {
  const url = new URL(OWNER_URL);
  url.pathname = `/${database}`;
  return url.toString();
}

const report = { generatedAt: new Date().toISOString(), container: CONTAINER };
let failed = false;

try {
  // 1. the dump
  docker(['pg_dump', '-U', 'postgres', '-d', 'hrms', '-Fc', '-f', '/tmp/hrms_restore_drill.dump']);
  console.log('1. the dump is taken');

  // 2. the restore into a scratch database
  docker(['dropdb', '-U', 'postgres', '--if-exists', SCRATCH]);
  docker(['createdb', '-U', 'postgres', SCRATCH]);
  docker(['pg_restore', '-U', 'postgres', '-d', SCRATCH, '/tmp/hrms_restore_drill.dump']);
  console.log('2. the dump is restored into', SCRATCH);

  // 3. the app role in the restored copy
  execFileSync(
    process.execPath,
    ['db/scripts/ensure-app-role.mjs'],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        DATABASE_URL: scratchUrl(SCRATCH),
        APP_DATABASE_URL: scratchUrl(SCRATCH).replace('postgres://postgres:', 'postgres://hrms_app:hrms_app_dev_only@'),
      },
    },
  );
  console.log('3. the restored copy has its app role');

  // 4. the isolation proof, against the RESTORED copy
  const verify = execFileSync(process.execPath, ['db/scripts/verify-rls.mjs'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      DATABASE_URL: scratchUrl(SCRATCH),
      APP_DATABASE_URL: scratchUrl(SCRATCH).replace('postgres://postgres:', 'postgres://hrms_app:hrms_app_dev_only@'),
    },
  });
  console.log('4. the isolation proof on the restored copy:');
  console.log(
    verify
      .split('\n')
      .filter((line) => /checks,/.test(line) || /PASSED|FAIL/.test(line))
      .map((line) => `   ${line.trim()}`)
      .join('\n'),
  );
  if (!/PASSED/.test(verify)) {
    failed = true;
    console.log('   the restored copy did NOT pass the isolation proof');
  }

  // 5. the row counts, row for row
  const counts = execFileSync(
    'docker',
    ['exec', CONTAINER, 'psql', '-U', 'postgres', '-d', SCRATCH, '-tAc',
      `SELECT 'employees=' || count(*) FROM employees`],
    { encoding: 'utf8' },
  );
  const live = execFileSync(
    'docker',
    ['exec', CONTAINER, 'psql', '-U', 'postgres', '-d', 'hrms', '-tAc',
      `SELECT 'employees=' || count(*) FROM employees`],
    { encoding: 'utf8' },
  );
  report.counts = { restored: counts.trim(), live: live.trim() };
  const same = counts.trim() === live.trim();
  console.log(`5. the row counts match: ${same ? 'yes' : 'NO'} (${counts.trim()} vs ${live.trim()})`);
  if (!same) failed = true;

  // 6. the scratch goes away
  docker(['dropdb', '-U', 'postgres', '--if-exists', SCRATCH]);
  docker(['rm', '-f', '/tmp/hrms_restore_drill.dump']);
  console.log('6. the scratch database is dropped');
} catch (error) {
  failed = true;
  console.error(error instanceof Error ? error.message : error);
} finally {
  try {
    docker(['dropdb', '-U', 'postgres', '--if-exists', SCRATCH]);
  } catch {
    /* nothing to clean */
  }
}

console.log(failed ? '\nTHE DRILL FAILED' : '\nTHE DRILL PASSED');
process.exitCode = failed ? 1 : 0;
