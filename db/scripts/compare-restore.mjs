#!/usr/bin/env node
// Compare the row count of every table in the public schema between the live
// database and a restored copy.
//
// Used by the deployed restore drill (infra/scripts/restore-drill-rds.ps1):
// a restored snapshot must have the SAME rows, not just a running database.
//
// Env:
//   DATABASE_URL            the live database (owner)
//   RESTORED_DATABASE_URL   the restored copy (owner)
import pg from 'pg';

const liveUrl = process.env.DATABASE_URL;
const restoredUrl = process.env.RESTORED_DATABASE_URL;
if (!liveUrl || !restoredUrl) {
  console.error('DATABASE_URL and RESTORED_DATABASE_URL are required');
  process.exit(2);
}

const live = new pg.Client({ connectionString: liveUrl });
const restored = new pg.Client({ connectionString: restoredUrl });
await live.connect();
await restored.connect();

let failed = false;
try {
  const tables = (
    await live.query(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
        ORDER BY table_name`,
    )
  ).rows.map((r) => r.table_name);

  let compared = 0;
  let differences = 0;
  for (const table of tables) {
    const ident = '"' + table.replace(/"/g, '""') + '"';
    const [a, b] = await Promise.all([
      live.query(`SELECT count(*)::text AS n FROM ${ident}`),
      restored.query(`SELECT count(*)::text AS n FROM ${ident}`),
    ]);
    const liveCount = a.rows[0].n;
    const restoredCount = b.rows[0].n;
    compared += 1;
    if (liveCount !== restoredCount) {
      differences += 1;
      console.log(`  DIFF ${table}: live=${liveCount} restored=${restoredCount}`);
    }
  }
  console.log(`  ${compared} tables compared, ${differences} differences`);
  failed = differences > 0 || compared === 0;
} finally {
  await live.end();
  await restored.end();
}
process.exit(failed ? 1 : 0);
