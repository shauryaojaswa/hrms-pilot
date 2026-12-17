-- 0033: leave management (types, rules, requests, encashment). Extends leave_types
-- from 0003 and adds leave_requests. leave_ledger stays append-only.
ALTER TABLE leave_types
  ADD COLUMN IF NOT EXISTS leave_kind text NOT NULL DEFAULT 'EARNED'
    CHECK (leave_kind IN ('EARNED','CASUAL','COMP_OFF','OTHER')),
  ADD COLUMN IF NOT EXISTS accrual_frequency text NOT NULL DEFAULT 'YEARLY'
    CHECK (accrual_frequency IN ('MONTHLY','QUARTERLY','YEARLY')),
  ADD COLUMN IF NOT EXISTS max_carry_forward_days numeric(6,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS encashable boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS max_consecutive_days int,
  ADD COLUMN IF NOT EXISTS min_service_days int NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS allow_before_join boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS leave_requests (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  employee_id     uuid NOT NULL,
  leave_type_id   uuid NOT NULL,
  start_date      date NOT NULL,
  end_date        date NOT NULL,
  days            numeric(5,2) NOT NULL CHECK (days > 0),
  status          text NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING','APPROVED','REJECTED','CANCELLED')),
  reason          text,
  requested_by    uuid,
  approved_by     uuid,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, employee_id) REFERENCES employees (tenant_id, id),
  FOREIGN KEY (tenant_id, leave_type_id) REFERENCES leave_types (tenant_id, id),
  CHECK (end_date >= start_date)
);
CREATE INDEX leave_requests_emp_idx ON leave_requests (tenant_id, employee_id, start_date);
CREATE INDEX leave_requests_status_idx ON leave_requests (tenant_id, status);

ALTER TABLE leave_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE leave_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON leave_requests
  USING (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());

GRANT SELECT, INSERT, UPDATE, DELETE ON leave_requests TO hrms_app;
GRANT SELECT, INSERT, UPDATE ON leave_types TO hrms_app;