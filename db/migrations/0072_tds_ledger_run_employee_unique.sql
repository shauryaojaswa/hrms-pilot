-- 0072_tds_ledger_run_employee_unique.sql
-- One TDS ledger entry per payroll run and employee - enforced by the DATABASE.
--
-- `tds_ledger` now has a writer: `persistRunOutput` (the API sync path) and the
-- worker's chunk writer append one row per employee whose run computed TDS, in
-- the same transaction as the run's lines and statements. A re-run of a period
-- is a NEW payroll run and gets its own row; a retry of the SAME run must never
-- append a second entry, and Form 16 / Form 130 sums the per-period figures.
--
-- The writer uses `ON CONFLICT (tenant_id, run_id, employee_id) DO NOTHING`.
-- This unique index is what makes that safe at the database rather than in the
-- application.
--
-- The index is built CONCURRENTLY, which cannot run inside a transaction
-- block, so this file is applied outside one and in pieces (the runner sends
-- each piece on its own). The lock and the statement are bounded: a migration
-- must not queue behind a long transaction.
--
-- migrate:no-transaction

-- migrate:split
SET lock_timeout = '3s';
SET statement_timeout = '30s';

-- migrate:split
-- An interrupted concurrent build leaves an INVALID index behind, and
-- `CREATE INDEX IF NOT EXISTS` would then skip the real one - so the invalid
-- one is dropped first and the migration can be re-run.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
     WHERE c.relname = 'tds_ledger_run_employee_uidx'
       AND NOT i.indisvalid
  ) THEN
    EXECUTE 'DROP INDEX IF EXISTS tds_ledger_run_employee_uidx';
  END IF;
END $$;

-- migrate:split
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS tds_ledger_run_employee_uidx
  ON tds_ledger (tenant_id, run_id, employee_id);

-- migrate:split
-- The settings above are session level, and the runner reuses one connection
-- for every migration: they must not leak into the next file.
RESET lock_timeout;
RESET statement_timeout;
