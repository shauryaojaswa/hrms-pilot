-- 0084_document_types.sql
--
-- The document vocabulary is TENANT DATA, not a nine-value CHECK.
--
-- O6: a company may add its own tenth (or fiftieth) document type in the UI,
-- and it must appear in its checklist, its missing-document report and its
-- upload. Until now `document_requirements.document_type` and
-- `employee_documents.document_type` both carried a CHECK over nine fixed
-- strings, and the API checked `isDocumentType` against that same list, so
-- no company could ask for anything else.
--
-- WHAT THIS DOES
--   1. `document_types`: per-company catalogue (code, label, verifiable,
--      active, is_standard, retention_months). Only AADHAAR and PAN may be
--      marked `verifiable` - a company cannot invent a document an authority
--      never checks and call it verifiable (design 4.1).
--   2. Seeds the nine standard types for every tenant that already exists,
--      and updates `provision_tenant` so a company created after this runs
--      gets them at birth. It does NOT touch `document_requirements`:
--      existing checklists are unchanged.
--   3. Drops the two nine-value CHECKs and replaces them with tenant-safe
--      foreign keys `(tenant_id, document_type) -> document_types
--      (tenant_id, code)`. An existing row still names a type in the
--      catalogue; a typo that names no type is refused by the FK.
--   4. RLS enabled and FORCED, tenant-leading PK, no DELETE grant.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE document_types (
  tenant_id        uuid NOT NULL REFERENCES tenants(id),
  code             text NOT NULL CHECK (code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  label            text NOT NULL CHECK (length(trim(label)) > 0),
  verifiable       boolean NOT NULL DEFAULT false
                     CHECK (NOT verifiable OR code IN ('AADHAAR', 'PAN')),
  active           boolean NOT NULL DEFAULT true,
  is_standard      boolean NOT NULL DEFAULT false,
  retention_months bigint CHECK (retention_months IS NULL OR retention_months > 0),
  created_by       uuid,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, code)
);

COMMENT ON TABLE document_types IS
  'The document types a company recognises. Seeded with the nine standard types; a company adds its own active ones in the UI. Only AADHAAR and PAN can be verifiable.';
COMMENT ON COLUMN document_types.verifiable IS
  'True only for AADHAAR and PAN: those are the only documents a licensed provider checks against an authority (design 4.1). Never true for a company-added type.';
COMMENT ON COLUMN document_types.code IS
  'Stable upper-case key stored in document_requirements.document_type and employee_documents.document_type. Never changes once used.';

CREATE TRIGGER document_types_updated_at
  BEFORE UPDATE ON document_types
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE document_types ENABLE ROW LEVEL SECURITY;
ALTER TABLE document_types FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON document_types
  USING (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());

GRANT SELECT, INSERT, UPDATE ON document_types TO hrms_app;

-- The nine standard types, for every tenant that already exists.
INSERT INTO document_types (tenant_id, code, label, verifiable, is_standard)
SELECT t.id, v.code, v.label, v.verifiable, true
  FROM tenants t
  CROSS JOIN (VALUES
    ('AADHAAR', 'Aadhaar', true),
    ('PAN', 'PAN', true),
    ('BANK_PROOF', 'Bank proof', false),
    ('PASSPORT_PHOTO', 'Passport photo', false),
    ('ADDRESS_PROOF', 'Address proof', false),
    ('MARKSHEET_10', 'Class 10 marksheet', false),
    ('MARKSHEET_12', 'Class 12 marksheet', false),
    ('QUALIFICATION_OTHER', 'Other qualification', false),
    ('EXPERIENCE_LETTER', 'Experience letter', false)
  ) AS v(code, label, verifiable)
ON CONFLICT (tenant_id, code) DO NOTHING;

-- New tenants get the same nine types in their vocabulary at birth.
CREATE OR REPLACE FUNCTION provision_tenant(
  p_name text,
  p_statutory jsonb DEFAULT '{}'::jsonb,
  p_calendar jsonb DEFAULT '{}'::jsonb
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE new_id uuid;
BEGIN
  IF coalesce(trim(p_name), '') = '' THEN
    RAISE EXCEPTION 'tenant name is required';
  END IF;
  INSERT INTO tenants (name, statutory_config, payroll_calendar)
  VALUES (trim(p_name), p_statutory, p_calendar)
  RETURNING id INTO new_id;

  INSERT INTO document_types (tenant_id, code, label, verifiable, is_standard)
  VALUES
    (new_id, 'AADHAAR', 'Aadhaar', true, true),
    (new_id, 'PAN', 'PAN', true, true),
    (new_id, 'BANK_PROOF', 'Bank proof', false, true),
    (new_id, 'PASSPORT_PHOTO', 'Passport photo', false, true),
    (new_id, 'ADDRESS_PROOF', 'Address proof', false, true),
    (new_id, 'MARKSHEET_10', 'Class 10 marksheet', false, true),
    (new_id, 'MARKSHEET_12', 'Class 12 marksheet', false, true),
    (new_id, 'QUALIFICATION_OTHER', 'Other qualification', false, true),
    (new_id, 'EXPERIENCE_LETTER', 'Experience letter', false, true)
  ON CONFLICT (tenant_id, code) DO NOTHING;

  RETURN new_id;
END $$;
REVOKE ALL ON FUNCTION provision_tenant(text, jsonb, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION provision_tenant(text, jsonb, jsonb) TO hrms_app;

-- Replace the nine-value CHECKs with tenant-safe foreign keys to the catalogue.
ALTER TABLE document_requirements
  DROP CONSTRAINT IF EXISTS document_requirements_document_type_check;
ALTER TABLE employee_documents
  DROP CONSTRAINT IF EXISTS employee_documents_document_type_check;

ALTER TABLE document_requirements
  ADD CONSTRAINT document_requirements_type_fk
  FOREIGN KEY (tenant_id, document_type)
  REFERENCES document_types (tenant_id, code)
  NOT VALID;
ALTER TABLE document_requirements VALIDATE CONSTRAINT document_requirements_type_fk;

ALTER TABLE employee_documents
  ADD CONSTRAINT employee_documents_type_fk
  FOREIGN KEY (tenant_id, document_type)
  REFERENCES document_types (tenant_id, code)
  NOT VALID;
ALTER TABLE employee_documents VALIDATE CONSTRAINT employee_documents_type_fk;

RESET lock_timeout;
RESET statement_timeout;
