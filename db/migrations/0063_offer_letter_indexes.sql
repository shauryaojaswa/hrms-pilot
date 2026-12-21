-- 0063_offer_letter_indexes.sql
-- The indexes of the offer letter, built CONCURRENTLY.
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
    'employee_letters_emp_idx',
    'employee_letters_number_idx',
    'letter_acceptances_letter_idx',
    'letter_acceptances_emp_idx'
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
-- "Which letters does this employee hold?" - the employee's own view and the
-- administrator's.
CREATE INDEX CONCURRENTLY IF NOT EXISTS employee_letters_emp_idx
  ON employee_letters (tenant_id, employee_id, generated_at DESC);

-- migrate:split
-- The letter number, as a lookup.
CREATE INDEX CONCURRENTLY IF NOT EXISTS employee_letters_number_idx
  ON employee_letters (tenant_id, letter_number);

-- migrate:split
-- The acceptances of one letter, in order.
CREATE INDEX CONCURRENTLY IF NOT EXISTS letter_acceptances_letter_idx
  ON letter_acceptances (tenant_id, letter_id, accepted_at DESC);

-- migrate:split
-- The acceptances of one employee, in order.
CREATE INDEX CONCURRENTLY IF NOT EXISTS letter_acceptances_emp_idx
  ON letter_acceptances (tenant_id, employee_id, accepted_at DESC);

-- migrate:split
-- The settings above are session level, and the runner reuses one connection
-- for every migration: they must not leak into the next file.
RESET lock_timeout;
RESET statement_timeout;
