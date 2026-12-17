-- 0032_privacy.sql
-- Digital Personal Data Protection Act 2023 workflows: notice versions, consents,
-- consent withdrawals (append-only), data-subject requests, and a sanctioned
-- biometric purge used by erasure resolutions.

CREATE TABLE privacy_notices (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  version       int NOT NULL,
  text          text NOT NULL,
  effective_from date NOT NULL,
  published_by  uuid,
  published_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, version),
  UNIQUE (tenant_id, id)
);

CREATE TABLE privacy_consents (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  employee_id   uuid NOT NULL,
  purpose       text NOT NULL,
  notice_id     uuid NOT NULL,
  notice_version int NOT NULL,
  recorded_at   timestamptz NOT NULL DEFAULT now(),
  recorded_by   uuid,
  method        text,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, employee_id) REFERENCES employees (tenant_id, id),
  FOREIGN KEY (tenant_id, notice_id) REFERENCES privacy_notices (tenant_id, id)
);
CREATE INDEX privacy_consents_emp_idx ON privacy_consents (tenant_id, employee_id, recorded_at DESC);

CREATE TABLE privacy_consent_withdrawals (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  consent_id    uuid NOT NULL,
  withdrawn_at  timestamptz NOT NULL DEFAULT now(),
  withdrawn_by  uuid,
  reason        text,
  effect        text,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, consent_id) REFERENCES privacy_consents (tenant_id, id)
);
CREATE INDEX privacy_consent_withdrawals_consent_idx ON privacy_consent_withdrawals (tenant_id, consent_id, withdrawn_at DESC);

CREATE TABLE privacy_requests (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  employee_id   uuid NOT NULL,
  request_type  text NOT NULL CHECK (request_type IN ('ACCESS', 'ERASURE')),
  status        text NOT NULL DEFAULT 'QUEUED' CHECK (status IN ('QUEUED', 'IN_PROGRESS', 'COMPLETED', 'REFUSED')),
  requested_at  timestamptz NOT NULL DEFAULT now(),
  requested_by  uuid,
  owner_id      uuid,
  resolved_at   timestamptz,
  resolution    jsonb,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, employee_id) REFERENCES employees (tenant_id, id)
);
CREATE INDEX privacy_requests_queue_idx ON privacy_requests (tenant_id, status, requested_at);

-- RLS
ALTER TABLE privacy_notices ENABLE ROW LEVEL SECURITY;
ALTER TABLE privacy_notices FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON privacy_notices
  USING (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());

ALTER TABLE privacy_consents ENABLE ROW LEVEL SECURITY;
ALTER TABLE privacy_consents FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON privacy_consents
  USING (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());

ALTER TABLE privacy_consent_withdrawals ENABLE ROW LEVEL SECURITY;
ALTER TABLE privacy_consent_withdrawals FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON privacy_consent_withdrawals
  USING (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());

ALTER TABLE privacy_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE privacy_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON privacy_requests
  USING (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());

GRANT SELECT, INSERT ON privacy_notices TO hrms_app;
GRANT SELECT, INSERT ON privacy_consents TO hrms_app;
GRANT SELECT, INSERT ON privacy_consent_withdrawals TO hrms_app;
GRANT SELECT, INSERT, UPDATE ON privacy_requests TO hrms_app;

-- Append-only: notice history and consent withdrawals are never updated/deleted.
CREATE TRIGGER privacy_notices_append_only BEFORE UPDATE OR DELETE ON privacy_notices FOR EACH ROW EXECUTE FUNCTION reject_mutation();
CREATE TRIGGER privacy_consent_withdrawals_append_only BEFORE UPDATE OR DELETE ON privacy_consent_withdrawals FOR EACH ROW EXECUTE FUNCTION reject_mutation();
-- Consents themselves are also append-only records: a withdrawal is a separate row.
CREATE TRIGGER privacy_consents_append_only BEFORE UPDATE OR DELETE ON privacy_consents FOR EACH ROW EXECUTE FUNCTION reject_mutation();

-- Sanctioned biometric purge used when an erasure request is completed.
-- attendance_punches is otherwise append-only; this is the only sanctioned delete path.
CREATE OR REPLACE FUNCTION privacy_purge_employee_biometric(p_tenant uuid, p_employee uuid)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  n integer := 0;
BEGIN
  ALTER TABLE attendance_punches DISABLE TRIGGER attendance_punches_append_only;
  DELETE FROM attendance_punches WHERE tenant_id = p_tenant AND employee_id = p_employee;
  GET DIAGNOSTICS n = ROW_COUNT;
  ALTER TABLE attendance_punches ENABLE TRIGGER attendance_punches_append_only;
  RETURN n;
END;
$$;
GRANT EXECUTE ON FUNCTION privacy_purge_employee_biometric(uuid, uuid) TO hrms_app;