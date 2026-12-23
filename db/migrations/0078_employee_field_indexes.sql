-- 0078_employee_field_indexes.sql
-- The indexes of the employee field definitions, built CONCURRENTLY.
--
-- WHY A SEPARATE FILE
--
-- The rule squawk enforces on this repository is "a plain CREATE INDEX takes a
-- SHARE lock on the table and blocks writes for the length of the build". On
-- `employees` - a table that is written on every hire and every correction -
-- that is not a slow query, it is a hiring freeze. The linter cannot know
-- that a brand new table is harmless, and the honest answer is not to argue
-- with the linter on every table.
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
-- One field key per tenant: the key is what the value is stored under in
-- employees.custom_fields, so two definitions with the same key would be two
-- answers to the same question - and the value would have no single owner.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS employee_field_definitions_key_uq
  ON employee_field_definitions (tenant_id, field_key);

-- migrate:split
-- "Which employees have a vehicle number?" - the filter on the employee list
-- reads the value out of the jsonb bag, and a GIN index is what makes that
-- an index scan instead of a scan of the whole tenant.
CREATE INDEX CONCURRENTLY IF NOT EXISTS employees_custom_fields_gin
  ON employees USING gin (custom_fields);

-- migrate:split
-- The settings above are session level, and the runner reuses one connection
-- for every migration: they must not leak into the next file.
RESET lock_timeout;
RESET statement_timeout;
