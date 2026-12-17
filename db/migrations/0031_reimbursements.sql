-- 0031: reimbursements and FBP (food & beverage) per-day allowances per employee.
CREATE TABLE employee_reimbursements (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  employee_id   uuid NOT NULL,
  purpose       text NOT NULL,
  amount_paisa  bigint NOT NULL CHECK (amount_paisa > 0),
  incurred_on   date NOT NULL,
  proof_ref     text,
  period_id     uuid,
  status        text NOT NULL DEFAULT 'APPROVED' CHECK (status IN ('PENDING','APPROVED','REJECTED')),
  created_by    uuid,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, employee_id) REFERENCES employees (tenant_id, id),
  FOREIGN KEY (tenant_id, period_id) REFERENCES payroll_periods (tenant_id, id)
);

CREATE TABLE employee_fbp (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id),
  employee_id    uuid NOT NULL,
  daily_paisa    bigint NOT NULL CHECK (daily_paisa >= 0),
  effective_from date NOT NULL,
  effective_to   date,
  created_by     uuid,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, employee_id) REFERENCES employees (tenant_id, id)
);

ALTER TABLE employee_reimbursements ENABLE ROW LEVEL SECURITY;
ALTER TABLE employee_reimbursements FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON employee_reimbursements
  USING (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());

ALTER TABLE employee_fbp ENABLE ROW LEVEL SECURITY;
ALTER TABLE employee_fbp FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON employee_fbp
  USING (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());

GRANT SELECT, INSERT, UPDATE, DELETE ON employee_reimbursements, employee_fbp TO hrms_app;