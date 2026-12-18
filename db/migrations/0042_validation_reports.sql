-- 0042: validation reports (pre-flight payroll checks).
CREATE TABLE validation_reports (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  period      text NOT NULL,
  run_at      timestamptz NOT NULL DEFAULT now(),
  run_by      uuid,
  summary     jsonb NOT NULL DEFAULT '{}'::jsonb,
  findings    jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX validation_reports_tenant_period_idx ON validation_reports (tenant_id, period, run_at DESC);
CREATE INDEX validation_reports_tenant_run_at_idx ON validation_reports (tenant_id, run_at DESC);

ALTER TABLE validation_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE validation_reports FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON validation_reports;
CREATE POLICY tenant_isolation ON validation_reports
  USING (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());

-- Append-only: a report is a record of what was wrong at a moment in time.
CREATE TRIGGER validation_reports_append_only
  BEFORE UPDATE OR DELETE ON validation_reports
  FOR EACH ROW EXECUTE FUNCTION reject_mutation();

GRANT SELECT, INSERT ON validation_reports TO hrms_app;