-- 0082_employee_import_actor_columns_composite.sql
--
-- 0081 meant to drop the actor foreign keys of employee_import_batches, but
-- 0080 declared them as COMPOSITE keys - (tenant_id, created_by) and
-- (tenant_id, committed_by) - so Postgres named them
-- employee_import_batches_tenant_id_created_by_fkey and ..._committed_by_fkey,
-- and 0081's names matched nothing.
--
-- This migration drops the two that exist. The reason is 0081's: an actor id is
-- recorded like audit_log.actor_id, without a foreign key, because dev mode
-- accepts an id with no users row and because the record of what a person did
-- outlives their user row.
--
-- EXPAND only: the columns and their data stay; two constraints go.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE employee_import_batches
  DROP CONSTRAINT IF EXISTS employee_import_batches_tenant_id_created_by_fkey;
ALTER TABLE employee_import_batches
  DROP CONSTRAINT IF EXISTS employee_import_batches_tenant_id_committed_by_fkey;

RESET lock_timeout;
RESET statement_timeout;
