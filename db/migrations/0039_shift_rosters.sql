-- 0039: effective-dated shift rosters.
--
-- A roster is the PATTERN of working/off days (and the shift it points at) for
-- a location or an individual employee, effective-dated so a mid-month change
-- applies from the day it takes effect. The payroll reads it to know which days
-- are the employee's rostered day off; the attendance sheet is the observed
-- truth, and a disagreement is reported, not resolved silently.

CREATE TABLE shift_rosters (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  employee_id     uuid,
  location_id     uuid,
  shift_id        uuid,
  effective_from  date NOT NULL,
  effective_to    date,
  weekly_offs     int[] NOT NULL DEFAULT '{0}',
  name            text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (employee_id IS NOT NULL OR location_id IS NOT NULL),
  UNIQUE (tenant_id, employee_id, location_id, effective_from),
  FOREIGN KEY (tenant_id, employee_id) REFERENCES employees (tenant_id, id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES work_locations (tenant_id, id),
  FOREIGN KEY (tenant_id, shift_id) REFERENCES shifts (tenant_id, id)
);

CREATE INDEX shift_rosters_emp_idx ON shift_rosters (tenant_id, employee_id, effective_from);
CREATE INDEX shift_rosters_loc_idx ON shift_rosters (tenant_id, location_id, effective_from);

ALTER TABLE shift_rosters ENABLE ROW LEVEL SECURITY;
ALTER TABLE shift_rosters FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON shift_rosters
  USING (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());

GRANT SELECT, INSERT, UPDATE, DELETE ON shift_rosters TO hrms_app;
