-- 0057_document_vault.sql
-- The document vault: the metadata of every employee document, the ledger of
-- what happened to it, and the rules that keep a document inside its tenant
-- AND inside its employee.
--
-- WHY THIS FILE EXISTS
--
-- The design (docs/ONBOARDING-DESIGN.md §3.1) makes the requirement
-- catalogue TENANT DATA, not code: `document_requirements` rows say which
-- document types a tenant asks for and whether they are required. The document
-- itself is a row in `employee_documents`; the BYTES live in the documents
-- bucket under `documents/<tenant>/<employee>/<documentId>/<safeName>`
-- (design §2.2) and never in the database. A row is never overwritten: a
-- replacement is a NEW row with `supersedes_id`, and the old row moves to
-- SUPERSEDED, so an auditor's "what did we see at the time" answer survives.
--
-- THREE GATES, THREE PLACES (design §2.3)
--
--   presence     - derived from these rows against `document_requirements`
--   verification - `employee_documents.verification_status` (+ evidence rows)
--   processing   - a decision taken elsewhere (the payroll gate / an override)
--
-- They are NOT the same fact and this schema keeps them apart. Presence is
-- DERIVED (a checklist), verification is a COLUMN with its own vocabulary, and
-- the processing decision is never written onto a document row. A completed
-- checklist is not a verified identity; that separation is the point of this
-- schema and it is why `format_check` is a separate field from
-- `verification_status`: a shape check says "the number could exist", never
-- "this is the person".
--
-- THE EMPLOYEE DIMENSION (design §2.1)
--
-- `app.employee_id` is a TRANSACTION-LOCAL setting, set only on the self
-- surface. The policies below AND it with the tenant:
--
--   USING (tenant_id = app_current_tenant()
--          AND (app_current_employee() IS NULL OR employee_id = app_current_employee()))
--
-- An admin transaction (no employee setting) sees the whole tenant; a self
-- transaction sees exactly one employee even if the service forgets its WHERE.
-- `app_current_employee()` returns NULL when the setting is absent, so the
-- tenant rule alone still holds and an admin transaction is unaffected.
--
-- THE VERIFICATION LOCK (design §4.4, lock 2)
--
-- A row may say VERIFIED only if it names a REAL provider:
--
--   CHECK (verification_status <> 'VERIFIED'
--          OR (provider_id IS NOT NULL AND length(trim(provider_id)) > 0
--              AND provider_id <> 'none'))
--
-- and 'none' - the id of the only adapter in the tree, which verifies nothing
-- - may not be recorded as a provider at all. A buggy service, a stray
-- UPDATE, or raw SQL cannot write a verified row without a provider id: the
-- database refuses it.
--
-- The lock and the statement are bounded: a migration must not queue behind a
-- long transaction.
--
-- THE FILE NUMBER
--
-- The design's §6 plan names 0055/0056 for the vault and its evidence. The
-- self principal took 0055, so the vault is 0057, the evidence 0058 and the
-- indexes 0059. The numbers moved; the design did not.

SET lock_timeout = '3s';
SET statement_timeout = '30s';

-- ───────────────────────── the employee scope ─────────────────────────
-- The reader for the self-scope setting is `app_current_employee()`: the
-- same shape `app_current_tenant()` has in 0001 - NULL when the setting is
-- absent, which means "no employee restriction", never "every employee".
--
-- The self principal (0055) creates it, and this file does NOT redefine it:
-- one function, one meaning, and the policies below AND the same predicate
-- the self principal's own policies use. But this file also does not DEPEND
-- on that file being present, so the reader is created here if - and only if
-- - it is missing. A migration that cannot be applied because another
-- migration is absent is a migration that breaks the whole chain.
DO $outer$
BEGIN
  IF to_regprocedure('app_current_employee()') IS NULL THEN
    EXECUTE $inner$
      CREATE FUNCTION app_current_employee() RETURNS uuid
      LANGUAGE sql STABLE AS $body$
        SELECT NULLIF(current_setting('app.employee_id', true), '')::uuid
      $body$
    $inner$;
  END IF;
END
$outer$;

-- ───────────────────────── the requirement catalogue ─────────────────────────
-- Tenant data, not code (design §3.1). The document_type vocabulary is the
-- closed list the design names - nothing else may be stored, so a typo cannot
-- become a document type.
CREATE TABLE document_requirements (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id),
  document_type    text NOT NULL CHECK (document_type IN (
                     'AADHAAR',
                     'PAN',
                     'MARKSHEET_10',
                     'MARKSHEET_12',
                     'BANK_PROOF',
                     'ADDRESS_PROOF',
                     'PASSPORT_PHOTO',
                     'QUALIFICATION_OTHER',
                     'EXPERIENCE_LETTER'
                   )),
  label            text NOT NULL CHECK (length(trim(label)) > 0),
  required         boolean NOT NULL DEFAULT true,
  -- Phase 1 keeps this to 'all' (design §3.1); it is jsonb so a later
  -- department/entity scope can be added without a vocabulary change.
  applies_to       jsonb NOT NULL DEFAULT '{"scope":"all"}'::jsonb,
  -- NULL = keep until the employee leaves. The design makes retention a
  -- TENANT POLICY and refuses to invent a number (design §8.6).
  -- bigint, not int: the squawk gate refuses a 32-bit integer column, and a
  -- month count has no business being near the int limit.
  retention_months bigint CHECK (retention_months IS NULL OR retention_months > 0),
  active           boolean NOT NULL DEFAULT true,
  created_by       uuid,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);
CREATE TRIGGER document_requirements_updated_at
  BEFORE UPDATE ON document_requirements
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ───────────────────────── the documents ─────────────────────────
-- One row per uploaded file, versioned, never overwritten.
--
-- `verification_status` and `format_check` are DIFFERENT fields and stay
-- different: the format check is a typo check on the shape of a number, and
-- it never moves the verification status (design §2.3.1).
--
-- The Aadhaar/PAN NUMBER IS NOT STORED HERE (design §5(b)): only the masked
-- display form and a keyed HMAC-SHA-256 match key are kept. A plain hash would
-- be brute-forceable - twelve digits is a small space - so the key is derived
-- from the server-side identifier key with a domain label, and the clear
-- value is never written anywhere.
CREATE TABLE employee_documents (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL REFERENCES tenants(id),
  employee_id         uuid NOT NULL,
  document_type       text NOT NULL CHECK (document_type IN (
                        'AADHAAR',
                        'PAN',
                        'MARKSHEET_10',
                        'MARKSHEET_12',
                        'BANK_PROOF',
                        'ADDRESS_PROOF',
                        'PASSPORT_PHOTO',
                        'QUALIFICATION_OTHER',
                        'EXPERIENCE_LETTER'
                      )),
  status              text NOT NULL DEFAULT 'PENDING_UPLOAD'
                      CHECK (status IN ('PENDING_UPLOAD', 'UPLOADED', 'SUPERSEDED', 'WITHDRAWN')),
  verification_status text NOT NULL DEFAULT 'NOT_VERIFIED'
                      CHECK (verification_status IN ('NOT_VERIFIED', 'PENDING', 'VERIFIED', 'FAILED', 'INCONCLUSIVE', 'EXPIRED')),
  -- NEVER a state. A shape check, labelled as such, in its own field.
  format_check        text NOT NULL DEFAULT 'NOT_CHECKED'
                      CHECK (format_check IN ('NOT_CHECKED', 'WELL_FORMED', 'MALFORMED')),
  -- The provider that produced the verification result. NULL until one does.
  provider_id         text,
  verified_at         timestamptz,
  evidence_ref        text,
  -- The masked identifier and its keyed match key (design §5(b)). The clear
  -- value is never stored: it is used for the mask and the match key and then
  -- discarded.
  identifier_kind     text CHECK (identifier_kind IS NULL OR identifier_kind IN ('AADHAAR', 'PAN')),
  identifier_masked   text,
  identifier_match_key text,
  -- The consent that covers the collection of an identity document. Aadhaar
  -- s.29(3) requires the purpose to be given IN WRITING before identity
  -- information is used or disclosed, so the consent is recorded BEFORE the
  -- document is accepted and the row carries the reference (design §3.1,
  -- §4.5). NULL for a document that carries no identity information.
  consent_id          uuid,
  -- The object, not the bytes: the key, the name, the type, the size and the
  -- digest. The bytes live in the bucket (SSE-KMS, bucket policy).
  s3_key              text,
  file_name           text,
  content_type        text,
  size_bytes          bigint CHECK (size_bytes IS NULL OR size_bytes >= 0),
  sha256              text,
  uploaded_by         uuid,
  uploaded_at         timestamptz,
  supersedes_id       uuid,
  expires_at          timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  -- Tenant-safe composite foreign keys: a document can never point at another
  -- tenant's employee, and a replacement can never point at another tenant's
  -- document.
  FOREIGN KEY (tenant_id, employee_id) REFERENCES employees (tenant_id, id),
  FOREIGN KEY (tenant_id, supersedes_id) REFERENCES employee_documents (tenant_id, id),
  FOREIGN KEY (tenant_id, consent_id) REFERENCES privacy_consents (tenant_id, id),
  -- THE LOCK. A VERIFIED row must name a real provider.
  CONSTRAINT employee_documents_verified_needs_provider
    CHECK (verification_status <> 'VERIFIED'
           OR (provider_id IS NOT NULL AND length(trim(provider_id)) > 0 AND provider_id <> 'none')),
  -- 'none' is the noop verifier's id. It may never be recorded as a provider,
  -- in any state.
  CONSTRAINT employee_documents_provider_not_none
    CHECK (provider_id IS NULL OR provider_id <> 'none'),
  -- A verification timestamp or an evidence reference belongs to a result.
  CONSTRAINT employee_documents_verified_at_needs_result
    CHECK (verified_at IS NULL OR verification_status IN ('VERIFIED', 'EXPIRED')),
  CONSTRAINT employee_documents_evidence_ref_needs_result
    CHECK (evidence_ref IS NULL OR verification_status IN ('VERIFIED', 'EXPIRED')),
  -- An UPLOADED document has bytes; a PENDING one does not (yet).
  CONSTRAINT employee_documents_uploaded_has_object
    CHECK (status <> 'UPLOADED' OR (s3_key IS NOT NULL AND sha256 IS NOT NULL))
);

-- ───────────────────────── the ledger ─────────────────────────
-- The document's life, as an append-only log (design §3.1). The row is the
-- current state; this is the history.
CREATE TABLE employee_document_events (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  document_id uuid NOT NULL,
  employee_id uuid NOT NULL,
  event       text NOT NULL CHECK (event IN (
                'UPLOADED',
                'SUPERSEDED',
                'VERIFICATION_REQUESTED',
                'VERIFICATION_RESULT',
                'WITHDRAWN',
                'DOWNLOADED',
                'RETENTION_APPLIED'
              )),
  detail      jsonb NOT NULL DEFAULT '{}'::jsonb,
  actor_id    uuid,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, document_id) REFERENCES employee_documents (tenant_id, id),
  FOREIGN KEY (tenant_id, employee_id) REFERENCES employees (tenant_id, id)
);

-- ───────────────────────── row-level security ─────────────────────────
-- Every table carries the tenant rule AND the employee rule (design §2.1).
-- `app_current_employee()` is NULL in an admin transaction, so the employee
-- half of the predicate is simply absent there.
ALTER TABLE document_requirements ENABLE ROW LEVEL SECURITY;
ALTER TABLE document_requirements FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON document_requirements
  USING (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());

ALTER TABLE employee_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE employee_documents FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON employee_documents
  USING (tenant_id = app_current_tenant()
         AND (app_current_employee() IS NULL OR employee_id = app_current_employee()))
  WITH CHECK (tenant_id = app_current_tenant()
              AND (app_current_employee() IS NULL OR employee_id = app_current_employee()));

ALTER TABLE employee_document_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE employee_document_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON employee_document_events
  USING (tenant_id = app_current_tenant()
         AND (app_current_employee() IS NULL OR employee_id = app_current_employee()))
  WITH CHECK (tenant_id = app_current_tenant()
              AND (app_current_employee() IS NULL OR employee_id = app_current_employee()));

-- ───────────────────────── privileges ─────────────────────────
-- No more privilege than needed: the vault is read, requirements are
-- maintained, documents change status, and the ledger only grows.
GRANT SELECT, INSERT, UPDATE ON document_requirements TO hrms_app;
GRANT SELECT, INSERT, UPDATE ON employee_documents TO hrms_app;
GRANT SELECT, INSERT ON employee_document_events TO hrms_app;
GRANT USAGE, SELECT ON SEQUENCE employee_document_events_id_seq TO hrms_app;

-- The application may NOT delete a document. A document is evidence, and the
-- erasure path is the sanctioned privacy workflow (design §3.1), not a DELETE.
REVOKE DELETE ON document_requirements, employee_documents, employee_document_events FROM hrms_app;

-- The ledger is append-only: the trigger is the second line, the privilege
-- above is the first.
CREATE TRIGGER employee_document_events_append_only
  BEFORE UPDATE OR DELETE ON employee_document_events
  FOR EACH ROW EXECUTE FUNCTION reject_mutation();
