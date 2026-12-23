-- 0088_payroll_period_key_indexes.sql
-- The identity indexes of payroll_periods, built CONCURRENTLY.
--
-- WHY A SEPARATE FILE
--
-- The rule squawk enforces on this repository is "a plain CREATE INDEX takes a
-- SHARE lock on the table and blocks writes for the length of the build". On
-- `payroll_periods` - a table every run reads and writes - that is a payroll
-- freeze, not a slow query.
--
-- `CREATE INDEX CONCURRENTLY` cannot run inside a transaction block, so this
-- file is applied outside one and in pieces (the runner sends each piece on
-- its own; see db/scripts/migrate.mjs). Every statement is guarded with IF
-- NOT EXISTS, so the file can be re-run after a failure.
--
-- The lock and the statement are bounded: a migration must not queue behind a
-- long transaction.
--
-- migrate:no-transaction

-- migrate:split
SET lock_timeout = '3s';
SET statement_timeout = '30s';

-- migrate:split
-- One period per (tenant, start/end): this is the identity the run upsert keys
-- on (`ON CONFLICT (tenant_id, period_key)`), so a second period in the same
-- month can no longer rewrite the first one's dates. 0087 backfilled every
-- existing row and refused duplicates, so the build cannot fail on data.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS payroll_periods_tenant_period_key_uq
  ON payroll_periods (tenant_id, period_key);

-- migrate:split
-- "Which periods came from this cycle version?" - the read behind the cycle
-- history and the overlap check before a cycle is backdated.
CREATE INDEX CONCURRENTLY IF NOT EXISTS payroll_periods_tenant_cycle_idx
  ON payroll_periods (tenant_id, cycle_id);

-- migrate:split
-- The cycle lookup the generator makes: this tenant's cycle versions, newest
-- first. It belongs here rather than in 0087 because squawk refuses a plain
-- CREATE INDEX even on a brand-new table, and the honest answer is a
-- concurrent build, not an argument with the linter.
CREATE INDEX CONCURRENTLY IF NOT EXISTS payroll_cycles_effective_idx
  ON payroll_cycles (tenant_id, effective_from DESC);

-- migrate:split
-- The settings above are session level, and the runner reuses one connection
-- for every migration: they must not leak into the next file.
RESET lock_timeout;
RESET statement_timeout;
