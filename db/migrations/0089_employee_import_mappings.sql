-- 0089_employee_import_mappings.sql
--
-- O4: a header mapping an operator saves ONCE, so the next workbook with the
-- same layout needs no column re-selection and no re-typed work location.
--
-- WHY THIS EXISTS
--
-- The onboarding parser maps a sheet's columns by their header names. A
-- company whose register says "Staff Key", "Worker Full Name" or "Mobile
-- Custom" gets nothing out of those columns, and an operator who imports the
-- same layout every month re-does the same work every month. A saved mapping
-- remembers the answer against the LAYOUT, not the file: `header_fingerprint`
-- is the mark @hrms/importers computes over the normalised header row, so a
-- new workbook with the same headers is recognised as the same layout and a
-- workbook whose headers moved is not.
--
-- `column_fields` shape (documented on the column below):
--   { "<column key>": "<canonical field>" }
-- where a column key is either the header as written (matched case- and
-- punctuation-insensitively through normalizeHeader) or a 1-based column
-- number written as digits ("3"). The canonical field is one of the parser's
-- own field names (employeeCode, fullName, mobile, dateOfBirth, ...), and a
-- saved mapping's columns are applied by the SAME parser that read the file -
-- the header is renamed to the parser's canonical name, so there is no second
-- extractor to drift from the first.
--
-- `location_id` and `employment_type` are the other two things an operator
-- types for every upload. They are DEFAULTS: an explicit value in the request
-- always wins over a saved one (request > saved fingerprint mapping > parser
-- default).
--
-- A mapping is REPLACED by saving again on the same unique key - it is never
-- deleted - so the app role gets no DELETE.
--
-- The runner wraps this migration in its own transaction: these bounds apply
-- here and nowhere else.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE employee_import_mappings (
  tenant_id          uuid NOT NULL REFERENCES tenants(id),
  id                 uuid NOT NULL DEFAULT gen_random_uuid(),
  -- The layout this mapping is for: the mark @hrms/importers makes of the
  -- normalised header row. Bounded because an unbounded free-text key is not
  -- a fingerprint.
  header_fingerprint text NOT NULL
                       CHECK (length(header_fingerprint) >= 8 AND length(header_fingerprint) <= 128),
  -- What the operator calls this mapping ("Pune register, March layout").
  label              text NOT NULL
                       CHECK (length(trim(label)) > 0 AND length(label) <= 120),
  -- The sheet the layout belongs to. The same headers on a different sheet
  -- are a different mapping: a sheet's kind (employee, apprentice) decides
  -- how its rows are read.
  sheet_name         text NOT NULL
                       CHECK (length(trim(sheet_name)) > 0 AND length(sheet_name) <= 200),
  -- Column key -> canonical field. See the shape above and the COMMENT.
  column_fields      jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- Optional saved defaults. The FK is composite so a mapping can never
  -- point at another tenant's work location.
  location_id        uuid,
  employment_type    text,
  -- An id, not a foreign key - the same shape as employee_import_batches
  -- (0081/0082) and audit_log.actor_id: dev mode accepts an id with no users
  -- row, and the record of who saved a mapping outlives the user row.
  created_by         uuid,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  -- The tenant-leading key, as every tenant table has.
  PRIMARY KEY (tenant_id, id),
  -- The lookup key AND its index: one mapping per sheet layout per tenant.
  -- Saving the same layout again updates this row (ON CONFLICT ... DO UPDATE),
  -- which is why no separate index is needed and nothing is ever deleted.
  UNIQUE (tenant_id, sheet_name, header_fingerprint),
  FOREIGN KEY (tenant_id, location_id) REFERENCES work_locations (tenant_id, id)
);

COMMENT ON TABLE employee_import_mappings IS
  'A saved column mapping for one sheet layout: the header fingerprint identifies the layout, column_fields maps its columns to canonical parser fields, and location_id/employment_type are defaults an explicit request overrides.';
COMMENT ON COLUMN employee_import_mappings.header_fingerprint IS
  'The mark @hrms/importers makes of the normalised header row. A workbook with the same headers gets this mapping applied automatically.';
COMMENT ON COLUMN employee_import_mappings.column_fields IS
  'Column key -> canonical field ({ "Staff Key": "employeeCode", "3": "mobile" }). A key is the header as written (matched case- and punctuation-insensitively) or a 1-based column number as digits. Values are the parser''s own field names.';
COMMENT ON COLUMN employee_import_mappings.location_id IS
  'Optional default work location for this layout. An explicit mappings.locationId in the request wins over it.';
COMMENT ON COLUMN employee_import_mappings.employment_type IS
  'Optional default employment type for this layout. An explicit mappings.employmentType in the request wins over it.';
COMMENT ON COLUMN employee_import_mappings.created_by IS
  'The user id that first saved this mapping. An id, not a foreign key - the same shape as employee_import_batches.created_by. A re-save keeps it.';

ALTER TABLE employee_import_mappings ENABLE ROW LEVEL SECURITY;
ALTER TABLE employee_import_mappings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON employee_import_mappings
  USING (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());

-- Read, save and replace. NO DELETE: a mapping is retired by saving over it.
GRANT SELECT, INSERT, UPDATE ON employee_import_mappings TO hrms_app;

-- The settings above are session level once the transaction ends, and the
-- runner reuses one connection for every migration: they must not leak into
-- the next file.
RESET lock_timeout;
RESET statement_timeout;
