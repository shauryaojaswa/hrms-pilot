-- 0059_document_vault_indexes.sql
-- The indexes of the document vault, built CONCURRENTLY.
--
-- WHY A SEPARATE FILE
--
-- The rule squawk enforces on this repository is "a plain CREATE INDEX takes a
-- SHARE lock on the table and blocks writes for the length of the build". On
-- a table that already holds rows that is a payroll outage; on a brand new
-- table it is harmless - nobody can be writing to a table that did not exist
-- a second ago - but the linter cannot know that, and the honest answer is
-- not to argue with the linter on every table.
--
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
    'document_requirements_active_uq',
    'employee_documents_current_uq',
    'employee_documents_emp_idx',
    'employee_documents_type_idx',
    'employee_document_events_doc_idx',
    'employee_document_events_emp_idx',
    'document_verification_evidence_doc_idx'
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
-- One requirement row per document type per tenant, while it is active. A
-- retired requirement keeps its row; a second active one would be a second
-- answer to the same question.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS document_requirements_active_uq
  ON document_requirements (tenant_id, document_type)
  WHERE active;

-- migrate:split
-- One LIVE document per type per employee. A replacement supersedes the old
-- row (which moves to SUPERSEDED) instead of overwriting it, so the live
-- set stays a set.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS employee_documents_current_uq
  ON employee_documents (tenant_id, employee_id, document_type)
  WHERE status = 'UPLOADED';

-- migrate:split
-- The checklist reads one employee's documents, newest first.
CREATE INDEX CONCURRENTLY IF NOT EXISTS employee_documents_emp_idx
  ON employee_documents (tenant_id, employee_id, uploaded_at DESC);

-- migrate:split
-- "Which documents of this type does this tenant hold?" - the admin view.
CREATE INDEX CONCURRENTLY IF NOT EXISTS employee_documents_type_idx
  ON employee_documents (tenant_id, document_type, uploaded_at DESC);

-- migrate:split
-- The ledger of one document, in order.
CREATE INDEX CONCURRENTLY IF NOT EXISTS employee_document_events_doc_idx
  ON employee_document_events (tenant_id, document_id, id DESC);

-- migrate:split
-- The ledger of one employee's documents, in order.
CREATE INDEX CONCURRENTLY IF NOT EXISTS employee_document_events_emp_idx
  ON employee_document_events (tenant_id, employee_id, recorded_at DESC);

-- migrate:split
-- The evidence of one document, in order.
CREATE INDEX CONCURRENTLY IF NOT EXISTS document_verification_evidence_doc_idx
  ON document_verification_evidence (tenant_id, document_id, created_at DESC);

-- migrate:split
-- The settings above are session level, and the runner reuses one connection
-- for every migration: they must not leak into the next file.
RESET lock_timeout;
RESET statement_timeout;
