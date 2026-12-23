-- 0081_employee_import_actor_columns.sql
--
-- The actor columns of an import batch are ids, not references.
--
-- 0080 gave `created_by` and `committed_by` a foreign key to users. That is
-- stricter than the rest of the product, and wrong for it: audit_log and every
-- other record of who did something carry the actor's id without a foreign key,
-- because dev mode (AUTH_MODE=dev) accepts an id that has no users row, and
-- because a user row may be removed while the record of what they did must
-- stay. A foreign key here turned a legitimate preview into a 400 that named
-- a constraint instead of a mistake.
--
-- EXPAND only: the columns and their data stay; two constraints go.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE employee_import_batches
  DROP CONSTRAINT IF EXISTS employee_import_batches_created_by_fkey;
ALTER TABLE employee_import_batches
  DROP CONSTRAINT IF EXISTS employee_import_batches_committed_by_fkey;

COMMENT ON COLUMN employee_import_batches.created_by IS
  'The user id that staged the preview. An id, not a foreign key - the same shape as audit_log.actor_id.';
COMMENT ON COLUMN employee_import_batches.committed_by IS
  'The user id that committed the batch. An id, not a foreign key - the same shape as audit_log.actor_id.';

RESET lock_timeout;
RESET statement_timeout;
