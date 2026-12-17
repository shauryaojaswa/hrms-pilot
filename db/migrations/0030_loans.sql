-- 0030: employee loans and advances + instalment schedule.
CREATE TABLE employee_loans (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             uuid NOT NULL REFERENCES tenants(id),
  employee_id           uuid NOT NULL,
  principal_paisa       bigint NOT NULL CHECK (principal_paisa > 0),
  interest_rate_bps     integer NOT NULL CHECK (interest_rate_bps >= 0),
  instalment_count      integer NOT NULL CHECK (instalment_count > 0),
  first_deduction_month date NOT NULL,
  status                text NOT NULL DEFAULT 'ACTIVE'
                        CHECK (status IN ('ACTIVE', 'CLOSED', 'SUSPENDED')),
  created_at            timestamptz NOT NULL DEFAULT now(),
  closed_at             timestamptz,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, employee_id) REFERENCES employees (tenant_id, id)
);

CREATE TABLE employee_loan_instalments (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL REFERENCES tenants(id),
  loan_id           uuid NOT NULL,
  instalment_no     integer NOT NULL CHECK (instalment_no > 0),
  due_date          date NOT NULL,
  principal_paisa   bigint NOT NULL CHECK (principal_paisa >= 0),
  interest_paisa    bigint NOT NULL CHECK (interest_paisa >= 0),
  total_paisa       bigint NOT NULL CHECK (total_paisa >= 0),
  deducted          boolean NOT NULL DEFAULT false,
  deducted_run_id   uuid,
  created_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, loan_id, instalment_no),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, loan_id) REFERENCES employee_loans (tenant_id, id)
);

CREATE INDEX employee_loans_tenant_employee_idx ON employee_loans (tenant_id, employee_id);
CREATE INDEX employee_loan_instalments_tenant_loan_idx ON employee_loan_instalments (tenant_id, loan_id);

-- RLS
ALTER TABLE employee_loans ENABLE ROW LEVEL SECURITY;
ALTER TABLE employee_loans FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON employee_loans
  USING (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());

ALTER TABLE employee_loan_instalments ENABLE ROW LEVEL SECURITY;
ALTER TABLE employee_loan_instalments FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON employee_loan_instalments
  USING (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());

GRANT SELECT, INSERT, UPDATE ON employee_loans TO hrms_app;
GRANT SELECT, INSERT, UPDATE ON employee_loan_instalments TO hrms_app;