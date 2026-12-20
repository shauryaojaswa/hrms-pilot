#!/usr/bin/env node
// Forward-only migration runner.
//   node db/scripts/migrate.mjs            apply pending migrations
//   node db/scripts/migrate.mjs --status   list applied / pending
// Env: DATABASE_URL (default: local Docker Postgres 17)
import { readdir, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = join(here, '..', 'migrations');
const databaseUrl =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';

const sha256 = (text) => createHash('sha256').update(text).digest('hex');

const client = new pg.Client({ connectionString: databaseUrl });
await client.connect();

try {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id          text PRIMARY KEY,
      checksum    text NOT NULL,
      applied_at  timestamptz NOT NULL DEFAULT now()
    )
  `);

  const files = (await readdir(migrationsDir)).filter((f) => f.endsWith('.sql')).sort();
  const { rows } = await client.query('SELECT id, checksum FROM schema_migrations');
  const applied = new Map(rows.map((r) => [r.id, r.checksum]));

  if (process.argv.includes('--status')) {
    for (const file of files) {
      const state = applied.has(file) ? 'applied' : 'PENDING';
      console.log(`${state.padEnd(8)} ${file}`);
    }
  } else {
    let count = 0;
    for (const file of files) {
      const sql = await readFile(join(migrationsDir, file), 'utf8');
      const checksum = sha256(sql);
      const previous = applied.get(file);
      if (previous !== undefined) {
        if (previous !== checksum) {
          throw new Error(
            `${file} was modified after being applied (checksum mismatch). ` +
              'Migrations are immutable — add a new migration instead.',
          );
        }
        continue;
      }

      process.stdout.write(`applying ${file} ... `);
      // A migration that says `-- migrate:no-transaction` is applied on its
      // own, OUTSIDE a transaction: `CREATE INDEX CONCURRENTLY` cannot run
      // inside a transaction block, and a non-concurrent index takes a lock
      // that blocks writes for the length of the build. That is the answer the
      // squawk config asks for ("a non-concurrent index has to move to its own
      // migration, outside one"), so the runner can do it.
      //
      // Such a file is split into pieces at its `-- migrate:split` markers and
      // each piece is sent on its own: the runner sends a file as ONE
      // multi-statement query, and Postgres runs such a query in a single
      // implicit transaction - which is exactly what CREATE INDEX CONCURRENTLY
      // refuses. The file is responsible for its own atomicity: it must be
      // written so that re-running it is safe (IF NOT EXISTS, and a cleanup of
      // anything an interrupted build may have left behind).
      if (/--\s*migrate:no-transaction/.test(sql)) {
        try {
          const pieces = sql
            .split(/^\s*--\s*migrate:split\s*$/m)
            .map((piece) => piece.trim())
            .filter((piece) => piece.length > 0);
          for (const piece of pieces) {
            await client.query(piece);
          }
          await client.query('INSERT INTO schema_migrations (id, checksum) VALUES ($1, $2)', [
            file,
            checksum,
          ]);
          count += 1;
          console.log('ok');
        } catch (error) {
          console.log('FAILED');
          throw error;
        }
        continue;
      }
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (id, checksum) VALUES ($1, $2)', [
          file,
          checksum,
        ]);
        await client.query('COMMIT');
        count += 1;
        console.log('ok');
      } catch (error) {
        await client.query('ROLLBACK');
        console.log('FAILED');
        throw error;
      }
    }
    console.log(count === 0 ? 'database is up to date.' : `applied ${count} migration(s).`);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await client.end();
}
