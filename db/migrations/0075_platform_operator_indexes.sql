-- 0075_platform_operator_indexes.sql
-- The one index O1 needs on an EXISTING table: at most one tenant user row per
-- (tenant, operator). Created CONCURRENTLY because `users` is a live table.
--
-- migrate:no-transaction

-- migrate:split
SET lock_timeout = '3s';
SET statement_timeout = '30s';

-- migrate:split
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS users_operator_uq
  ON users (tenant_id, operator_id)
  WHERE operator_id IS NOT NULL;
