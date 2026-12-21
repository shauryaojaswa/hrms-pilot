-- 0058_document_verification_evidence.sql
-- The evidence a provider leaves behind - and the second half of the
-- verification lock (design §4.4).
--
-- WHY A SEPARATE TABLE
--
-- `employee_documents` holds the CURRENT state of a document: it is mutable
-- (a replacement supersedes it, a verification result replaces the previous
-- one). Evidence is the opposite: it is a record of what a provider said, and
-- it must not be edited afterwards. It therefore lives in its own table, and
-- it is append-only.
--
-- THE LOCK
--
--   provider_id text NOT NULL CHECK (provider_id <> 'none' AND length(trim(provider_id)) > 0)
--
-- 'none' is the id of the only adapter in the tree - the noop verifier, which
-- verifies nothing (design §4.2). Evidence from 'none' is refused by the
-- database, so even a service that tried to record a fake result could not
-- leave one behind. A VERIFIED document row additionally requires a provider
-- id (0057), so the two tables have to agree before a document can read as
-- verified.
--
-- There is NO evidence in this table today: no provider is configured and no
-- provider may be configured until the owner has licensed one. The table is
-- the seam's landing place, not a claim that anything has been verified.
--
-- The lock and the statement are bounded: a migration must not queue behind a
-- long transaction.

SET lock_timeout = '3s';
SET statement_timeout = '30s';

CREATE TABLE document_verification_evidence (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id),
  document_id  uuid NOT NULL,
  employee_id  uuid NOT NULL,
  -- The provider that produced this evidence. Never 'none'.
  provider_id  text NOT NULL CONSTRAINT document_verification_evidence_provider_not_none
                CHECK (provider_id <> 'none' AND length(trim(provider_id)) > 0),
  -- The provider's own reference for the check it performed.
  provider_ref text,
  -- How it was checked (the provider's method name).
  method       text,
  -- The provider's own timestamp for the check.
  verified_at  timestamptz,
  -- Where the evidence itself lives (the provider's receipt).
  evidence_ref text,
  outcome      text NOT NULL CHECK (outcome IN ('VERIFIED', 'FAILED', 'INCONCLUSIVE', 'PENDING')),
  detail       jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by   uuid,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, document_id) REFERENCES employee_documents (tenant_id, id),
  FOREIGN KEY (tenant_id, employee_id) REFERENCES employees (tenant_id, id)
);

ALTER TABLE document_verification_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE document_verification_evidence FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON document_verification_evidence
  USING (tenant_id = app_current_tenant()
         AND (app_current_employee() IS NULL OR employee_id = app_current_employee()))
  WITH CHECK (tenant_id = app_current_tenant()
              AND (app_current_employee() IS NULL OR employee_id = app_current_employee()));

-- Read and append only: evidence is never edited and never removed.
GRANT SELECT, INSERT ON document_verification_evidence TO hrms_app;
REVOKE DELETE ON document_verification_evidence FROM hrms_app;

CREATE TRIGGER document_verification_evidence_append_only
  BEFORE UPDATE OR DELETE ON document_verification_evidence
  FOR EACH ROW EXECUTE FUNCTION reject_mutation();
