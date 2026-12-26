#!/usr/bin/env node
// Read-only pre/post migration release verifier for one-off db-tools tasks.
// Prints ONLY aggregate counts and migration filenames/checksum match results —
// never cell values, identifiers or connection strings. Performs zero writes.
import { readdir, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import pg from 'pg';

const migrationsDir = fileURLToPath(new URL('../migrations/', import.meta.url));
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('DATABASE_URL is required');
  process.exit(2);
}

const client = new pg.Client({ connectionString: databaseUrl });
await client.connect();
try {
  const files = (await readdir(migrationsDir)).filter((f) => f.endsWith('.sql')).sort();
  const { rows: migRows } = await client.query('SELECT id, checksum FROM schema_migrations');
  const appliedById = new Map(migRows.map((r) => [r.id, r.checksum]));

  const missingIds = [];
  const checksumMismatchIds = [];
  for (const f of files) {
    const want = createHash('sha256').update(await readFile(join(migrationsDir, f), 'utf8')).digest('hex');
    const got = appliedById.get(f);
    if (got === undefined) missingIds.push(f);
    else if (got !== want) checksumMismatchIds.push(f);
  }

  const tables = {};
  for (const [key, table] of [
    ['tenants', 'tenants'],
    ['employees', 'employees'],
    ['legalEntities', 'legal_entities'],
    ['payrollRuns', 'payroll_runs'],
    ['payrollStatements', 'payroll_statements'],
    ['jobs', 'jobs'],
    ['auditLog', 'audit_log'],
  ]) {
    const r = await client.query(`SELECT count(*)::int AS c FROM ${table}`);
    tables[key] = r.rows[0].c;
  }

  const out = {
    appliedCount: migRows.length,
    repoFileCount: files.length,
    missingInDbCount: missingIds.length,
    missingIds: missingIds.slice(0, 20),
    checksumMismatchCount: checksumMismatchIds.length,
    checksumMismatchIds: checksumMismatchIds.slice(0, 20),
    tables,
  };
  console.log('RELEASE_DB_CHECK_JSON ' + JSON.stringify(out));
  console.log('RELEASE_DB_CHECK_DONE');
} finally {
  await client.end();
}
