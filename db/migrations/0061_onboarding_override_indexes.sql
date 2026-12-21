-- 0061_onboarding_override_indexes.sql
-- The indexes of the override table, built CONCURRENTLY.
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
    'onboarding_overrides_emp_idx',
    'onboarding_overrides_actor_idx',
    'onboarding_overrides_active_idx'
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
-- "Which overrides does this employee have?" - the readiness check and the
-- employee's own view.
CREATE INDEX CONCURRENTLY IF NOT EXISTS onboarding_overrides_emp_idx
  ON onboarding_overrides (tenant_id, employee_id, created_at DESC);

-- migrate:split
-- "Which overrides did this admin grant?" - the report the design asks for
-- (design §3.7: an override becomes a habit, so it must be countable).
CREATE INDEX CONCURRENTLY IF NOT EXISTS onboarding_overrides_actor_idx
  ON onboarding_overrides (tenant_id, actor_id, created_at DESC);

-- migrate:split
-- The LIVE override of one employee: not revoked, not expired. This is the
-- row the processing gate reads, and it is the only one it may read.
CREATE INDEX CONCURRENTLY IF NOT EXISTS onboarding_overrides_active_idx
  ON onboarding_overrides (tenant_id, employee_id, expires_at)
  WHERE revoked_at IS NULL;

-- migrate:split
-- The settings above are session level, and the runner reuses one connection
-- for every migration: they must not leak into the next file.
RESET lock_timeout;
RESET statement_timeout;
