-- 0065_employee_invite_indexes.sql
-- The indexes of the invite table, built CONCURRENTLY.
--
-- WHY A SEPARATE FILE
--
-- The rule squawk enforces on this repository is "a plain CREATE INDEX takes a
-- SHARE lock on the table and blocks writes for the length of the build".
-- `CREATE INDEX CONCURRENTLY` cannot run inside a transaction block, so this
-- file is applied outside one and in pieces (the runner sends each piece on
-- its own; see db/scripts/migrate.mjs). Every statement is guarded with IF
-- NOT EXISTS and an interrupted build's INVALID index is dropped first, so
-- the file can be re-run after a failure.
--
-- The lock and the statement are bounded: a migration must not queue behind a
-- long transaction.
--
-- migrate:no-transaction

-- migrate:split
SET lock_timeout = '3s';
SET statement_timeout = '30s';

-- migrate:split
-- An interrupted concurrent build leaves an INVALID index behind, and
-- `CREATE INDEX IF NOT EXISTS` would then skip the real one - so the invalid
-- ones are dropped first and the migration can be re-run.
DO $$
DECLARE
  idx text;
BEGIN
  FOREACH idx IN ARRAY ARRAY[
    'employee_invites_emp_idx',
    'employee_invites_active_idx'
  ] LOOP
    IF EXISTS (
      SELECT 1
        FROM pg_index i
        JOIN pg_class c ON c.oid = i.indexrelid
       WHERE c.relname = idx
         AND NOT i.indisvalid
    ) THEN
      EXECUTE format('DROP INDEX IF EXISTS %I', idx);
    END IF;
  END LOOP;
END $$;

-- migrate:split
-- "Which invites does this employee have?" - the administrator's view, and
-- the employee's own.
CREATE INDEX CONCURRENTLY IF NOT EXISTS employee_invites_emp_idx
  ON employee_invites (tenant_id, employee_id, created_at DESC);

-- migrate:split
-- "Which live invites does this tenant have?" - the outstanding ones, which
-- is the list an administrator works through.
CREATE INDEX CONCURRENTLY IF NOT EXISTS employee_invites_active_idx
  ON employee_invites (tenant_id, status, expires_at)
  WHERE status = 'PENDING';

-- migrate:split
-- The settings above are session level, and the runner reuses one connection
-- for every migration: they must not leak into the next file.
RESET lock_timeout;
RESET statement_timeout;
