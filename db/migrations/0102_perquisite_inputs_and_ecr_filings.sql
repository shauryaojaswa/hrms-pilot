-- 0102: perquisite / LTA declaration inputs (F-37/F-33) and operator-recorded ECR
--       filing fingerprints for the Re-ECR planner (F-32/F-18).
--
-- Both are NEW tenant tables: RLS ENABLE + FORCE, tenant-isolation policy
-- (+ dual employee self-service read scope on perquisite inputs), minimal GRANTs.
-- No portal state is invented: ecr_filing_records stores ONLY what an operator
-- explicitly records as already filed on the portal (marked UNVERIFIED).

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- 1. Perquisite & LTA declaration inputs per employee and payroll period start.
--    `items` is a JSON array of PerquisiteInput / LtaClaimInput objects (money
--    fields as integer paise strings); validated by the API before writing and
--    loaded into EmployeeSnapshot.perquisites / .ltaClaims by the assembler.
CREATE TABLE employee_perquisite_inputs (
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  employee_id   uuid NOT NULL,
  period_start  date NOT NULL,
  period_end    date NOT NULL,
  items         jsonb NOT NULL,
  created_by    uuid,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, employee_id, period_start, period_end),
  FOREIGN KEY (tenant_id, employee_id) REFERENCES employees (tenant_id, id)
);

ALTER TABLE employee_perquisite_inputs ENABLE ROW LEVEL SECURITY;
ALTER TABLE employee_perquisite_inputs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON employee_perquisite_inputs
  USING (tenant_id = app_current_tenant() AND (app_current_employee() IS NULL OR employee_id = app_current_employee()))
  WITH CHECK (tenant_id = app_current_tenant() AND (app_current_employee() IS NULL OR employee_id = app_current_employee()));
GRANT SELECT, INSERT, UPDATE ON employee_perquisite_inputs TO hrms_app;

-- Secondary index built CONCURRENTLY in 0103 (outside transaction, squawk-clean).

-- 2. Operator-recorded ECR filing state per wage month (Re-ECR planner input).
CREATE TABLE ecr_filing_records (
  id                         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id                  uuid NOT NULL REFERENCES tenants(id),
  wage_month                 date NOT NULL,
  return_type                text NOT NULL CHECK (return_type IN ('REGULAR', 'SUPPLEMENTARY', 'REVISED')),
  run_id                     uuid,
  reference                  text NOT NULL CHECK (length(trim(reference)) > 0),
  member_fingerprints        jsonb NOT NULL,
  other_return_in_process    boolean NOT NULL DEFAULT false,
  payment_process_initialized boolean NOT NULL DEFAULT false,
  created_by                 uuid,
  created_at                 timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, wage_month, return_type, reference),
  FOREIGN KEY (tenant_id, run_id) REFERENCES payroll_runs (tenant_id, id)
);

ALTER TABLE ecr_filing_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE ecr_filing_records FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON ecr_filing_records
  USING (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());
-- Append-only record of what the operator says was filed: no UPDATE/DELETE.
GRANT SELECT, INSERT ON ecr_filing_records TO hrms_app;

RESET lock_timeout;
RESET statement_timeout;
