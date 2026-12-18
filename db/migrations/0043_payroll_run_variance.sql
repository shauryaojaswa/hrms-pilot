-- 0043: payroll run variance (per-employee, per-component attribution vs previous run).
--
-- Amounts (current_paise, previous_paise, delta_paisa) are IMMUTABLE once
-- written: a variance row is a record of what the two runs said. Only the
-- explanation fields (classification, note) may be updated later, and only to
-- attach a DATA/RULE/BUG reason. This keeps money append-only while still
-- letting a manager classify an unexplained variance.
CREATE TABLE payroll_run_variance (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id),
  run_id           uuid NOT NULL,
  previous_run_id  uuid NOT NULL,
  employee_id      uuid NOT NULL,
  component_code   text NOT NULL,
  current_paise    bigint NOT NULL,
  previous_paise   bigint NOT NULL,
  delta_paise      bigint NOT NULL,
  classification   text CHECK (classification IN ('DATA', 'RULE', 'BUG')),
  note             text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, run_id, previous_run_id, employee_id, component_code),
  FOREIGN KEY (tenant_id, run_id) REFERENCES payroll_runs (tenant_id, id),
  FOREIGN KEY (tenant_id, previous_run_id) REFERENCES payroll_runs (tenant_id, id),
  FOREIGN KEY (tenant_id, employee_id) REFERENCES employees (tenant_id, id)
);

CREATE INDEX payroll_run_variance_tenant_run_idx ON payroll_run_variance (tenant_id, run_id);
CREATE INDEX payroll_run_variance_tenant_prev_idx ON payroll_run_variance (tenant_id, previous_run_id);

ALTER TABLE payroll_run_variance ENABLE ROW LEVEL SECURITY;
ALTER TABLE payroll_run_variance FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON payroll_run_variance;
CREATE POLICY tenant_isolation ON payroll_run_variance
  USING (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());

-- Protect immutable money columns and forbid delete. Only classification + note
-- may change, and a non-empty note is enforced when a classification is set.
CREATE OR REPLACE FUNCTION payroll_run_variance_protect() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'payroll_run_variance is append-only for deletes';
  END IF;
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.run_id IS DISTINCT FROM OLD.run_id
     OR NEW.previous_run_id IS DISTINCT FROM OLD.previous_run_id
     OR NEW.employee_id IS DISTINCT FROM OLD.employee_id
     OR NEW.component_code IS DISTINCT FROM OLD.component_code
     OR NEW.current_paise IS DISTINCT FROM OLD.current_paise
     OR NEW.previous_paise IS DISTINCT FROM OLD.previous_paise
     OR NEW.delta_paise IS DISTINCT FROM OLD.delta_paise
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'payroll_run_variance money/identity columns are immutable';
  END IF;
  IF NEW.classification IS NOT NULL AND (NEW.note IS NULL OR length(trim(NEW.note)) = 0) THEN
    RAISE EXCEPTION 'note is required when classification is set';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER payroll_run_variance_protect_trigger
  BEFORE UPDATE OR DELETE ON payroll_run_variance
  FOR EACH ROW EXECUTE FUNCTION payroll_run_variance_protect();

GRANT SELECT, INSERT, UPDATE ON payroll_run_variance TO hrms_app;