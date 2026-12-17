-- 0009_tds_declarations.sql
-- Employee TDS declarations, per financial year, versioned by valid_from.
--
-- A declaration maps 1:1 onto the payroll engine's TdsInput
-- (packages/payroll-engine/src/types.ts):
--   regime / hra / childrenCount / annualClaims / deductions /
--   previousEmployerIncome / previousEmployerTds / annualEmployerNps
--
-- History is kept the same way as employee_salary_versions: a new declaration
-- closes the previous row (valid_to / recorded_until) and inserts a new one.
-- Nothing is ever deleted.

CREATE TABLE tds_declarations (
  id                             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id                      uuid NOT NULL REFERENCES tenants(id),
  employee_id                    uuid NOT NULL,
  -- Engine TdsInput.regime: 'NEW' is the default regime under s.202 ITA 2025.
  regime                         text NOT NULL CHECK (regime IN ('NEW', 'OLD')),
  -- Indian financial year, April–March, e.g. '2026-27'.
  financial_year                 text NOT NULL CHECK (financial_year ~ '^[0-9]{4}-[0-9]{2}$'),
  -- HRA rent claim (TdsInput.hra.monthlyRentPaise); NULL = no HRA claim.
  hra_monthly_rent_paisa         bigint CHECK (hra_monthly_rent_paisa IS NULL OR hra_monthly_rent_paisa >= 0),
  hra_city                       text,
  children_count                 int NOT NULL DEFAULT 0 CHECK (children_count >= 0),
  -- Annual exemption claims by kind (TdsInput.annualClaims), values are paise strings.
  annual_claims                  jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(annual_claims) = 'object'),
  -- Chapter VI-A deductions (TdsInput.deductions): {"80C": "<paise>", "80D": ...}.
  deductions                     jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(deductions) = 'object'),
  previous_employer_income_paisa  bigint NOT NULL DEFAULT 0 CHECK (previous_employer_income_paisa >= 0),
  previous_employer_tds_paisa     bigint NOT NULL DEFAULT 0 CHECK (previous_employer_tds_paisa >= 0),
  annual_employer_nps_paisa       bigint NOT NULL DEFAULT 0 CHECK (annual_employer_nps_paisa >= 0),
  -- When the declaration took effect (a date) and when it was superseded.
  valid_from                     date NOT NULL,
  valid_to                       date,
  -- When the system recorded it and when that record was closed.
  recorded_at                    timestamptz NOT NULL DEFAULT now(),
  recorded_until                 timestamptz,
  created_by                     uuid,
  UNIQUE (tenant_id, id),
  CHECK (valid_to IS NULL OR valid_to >= valid_from),
  FOREIGN KEY (tenant_id, employee_id) REFERENCES employees (tenant_id, id)
);

-- One declaration per employee, year and effective date. A same-day correction
-- updates that day's row; earlier days stay as history.
CREATE UNIQUE INDEX tds_declarations_version_uq
  ON tds_declarations (tenant_id, employee_id, financial_year, valid_from);
-- The current (open) declaration is read on every payroll snapshot.
CREATE INDEX tds_declarations_current_idx
  ON tds_declarations (tenant_id, employee_id, financial_year DESC)
  WHERE recorded_until IS NULL;

ALTER TABLE tds_declarations ENABLE ROW LEVEL SECURITY;
ALTER TABLE tds_declarations FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tds_declarations
  USING (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());

-- UPDATE is needed to close a version (valid_to / recorded_until); DELETE is not granted.
GRANT SELECT, INSERT, UPDATE ON tds_declarations TO hrms_app;
