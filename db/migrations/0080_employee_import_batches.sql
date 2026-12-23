-- 0080_employee_import_batches.sql
--
-- The onboarding workbook, staged: a PREVIEW the operator can read before
-- anything is written, and the rows it will write.
--
-- The workbook itself is NEVER stored. Its bytes are read once, a sha256 of
-- them is kept so the same file can be recognised, and every row that will be
-- written is kept as a normalised payload. Sensitive identifiers in that
-- payload (PAN, UAN, ESIC, PF account, bank account) are encrypted before they
-- land here, and an Aadhaar is reduced to its last four digits and a keyed
-- HMAC at parse time - the full number does not exist in this table, in any
-- log, or in any response.
--
-- `employee_import_rows.outcome` is what the preview decided for the row:
--   CREATE          a new employee will be written
--   UPDATE          the employee exists and only EMPTY fields will be filled
--   UNCHANGED       the employee exists and already holds these values
--   NEEDS_DECISION  committing would overwrite a value a human set, or the
--                   file holds the same code twice: a person decides
--   REJECT          the row cannot be written (the parser reported an error,
--                   or the code or the name is missing)
--
-- The rows are a record: they are written once by the preview, updated by the
-- commit (an outcome it could not carry out), and never deleted. No DELETE
-- grant.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE employee_import_batches (
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  status        text NOT NULL DEFAULT 'PREVIEWED'
                  CHECK (status IN ('PREVIEWED', 'COMMITTED', 'FAILED')),
  source        text NOT NULL DEFAULT 'ONBOARDING_WORKBOOK',
  -- The name of the uploaded file, as the operator gave it, and a hash of its
  -- bytes. The bytes themselves are not kept.
  file_name     text,
  file_sha256   text NOT NULL,
  -- The per-sheet choices the operator made (work location, employment type).
  mappings      jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- What each sheet was: its kind, its header row and how many rows it held.
  sheet_summary jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- The parser's issues (never a cell value) and the commit's counts.
  issues        jsonb NOT NULL DEFAULT '[]'::jsonb,
  summary       jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by    uuid NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  committed_at  timestamptz,
  committed_by  uuid,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES users (tenant_id, id),
  FOREIGN KEY (tenant_id, committed_by) REFERENCES users (tenant_id, id),
  CHECK (status <> 'COMMITTED' OR committed_at IS NOT NULL)
);

COMMENT ON TABLE employee_import_batches IS
  'One preview of one onboarding workbook: the per-sheet mapping, the parser issues and the commit summary. The workbook itself is not stored - only a sha256 of its bytes.';
COMMENT ON COLUMN employee_import_batches.file_sha256 IS
  'sha256 of the uploaded workbook. Lets an operator recognise the same file uploaded twice without keeping the file.';
COMMENT ON COLUMN employee_import_batches.mappings IS
  'The operator''s per-sheet choices: work location (required for a sheet with rows) and an employment-type override.';
COMMENT ON COLUMN employee_import_batches.summary IS
  'The counts of the preview and, after a commit, of what the commit actually did. A second commit returns this instead of writing again.';

CREATE INDEX employee_import_batches_recent_idx
  ON employee_import_batches (tenant_id, created_at DESC);

CREATE TABLE employee_import_rows (
  tenant_id     uuid NOT NULL,
  batch_id      uuid NOT NULL,
  sheet_name    text NOT NULL,
  sheet_row     integer NOT NULL CHECK (sheet_row > 0),
  outcome       text NOT NULL
                  CHECK (outcome IN ('CREATE', 'UPDATE', 'UNCHANGED', 'NEEDS_DECISION', 'REJECT')),
  -- A machine code and a sentence that never quotes a cell.
  reason        text,
  employee_code text,
  full_name     text,
  -- The normalised payload the commit will write: identifiers encrypted, an
  -- Aadhaar reduced to last4 + HMAC.
  data          jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- The employee the commit created or updated, when it did.
  employee_id   uuid,
  PRIMARY KEY (tenant_id, batch_id, sheet_name, sheet_row),
  FOREIGN KEY (tenant_id, batch_id) REFERENCES employee_import_batches (tenant_id, id),
  FOREIGN KEY (tenant_id, employee_id) REFERENCES employees (tenant_id, id)
);

COMMENT ON TABLE employee_import_rows IS
  'One row of an onboarding workbook, as the preview read it and the commit left it. The payload never holds a full Aadhaar, a clear PAN/UAN/ESIC/PF/bank number, or a password - identifiers are encrypted at the application layer.';

CREATE INDEX employee_import_rows_batch_idx
  ON employee_import_rows (tenant_id, batch_id, outcome);

ALTER TABLE employee_import_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE employee_import_batches FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON employee_import_batches
  USING (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());

ALTER TABLE employee_import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE employee_import_rows FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON employee_import_rows
  USING (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());

-- No DELETE: a preview is a record of what was decided, and of what was done.
GRANT SELECT, INSERT, UPDATE ON employee_import_batches TO hrms_app;
GRANT SELECT, INSERT, UPDATE ON employee_import_rows TO hrms_app;

RESET lock_timeout;
RESET statement_timeout;
