-- 0024: salary revisions and arrears tracking.
-- Tracks arrears that have already been paid so a revision is paid exactly once:
-- a retry of the same run, or a later period's run, must not re-pay arrears
-- that an earlier run already paid.

CREATE TABLE salary_revision_arrears (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            uuid NOT NULL REFERENCES tenants(id),
  employee_id          uuid NOT NULL,
  source_period_id     uuid,
  revision_valid_from  date NOT NULL,
  paid_in_run_id       uuid NOT NULL,
  amount_paisa         bigint NOT NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, employee_id, revision_valid_from, source_period_id),
  FOREIGN KEY (tenant_id, employee_id) REFERENCES employees (tenant_id, id),
  FOREIGN KEY (tenant_id, source_period_id) REFERENCES payroll_periods (tenant_id, id),
  FOREIGN KEY (tenant_id, paid_in_run_id) REFERENCES payroll_runs (tenant_id, id)
);

CREATE INDEX salary_revision_arrears_emp_idx
  ON salary_revision_arrears (tenant_id, employee_id, revision_valid_from);

ALTER TABLE salary_revision_arrears ENABLE ROW LEVEL SECURITY;
ALTER TABLE salary_revision_arrears FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON salary_revision_arrears
  USING (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());

GRANT SELECT, INSERT ON salary_revision_arrears TO hrms_app;