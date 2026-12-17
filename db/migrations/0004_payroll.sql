-- 0004_payroll.sql
-- Rule packs, payroll runs, frozen input snapshots, append-only money lines.

-- ───────────────────────── rule packs ─────────────────────────
-- Global platform packs have tenant_id NULL; tenants may add private packs.
-- Only the migration/owner role can write this table; hrms_app has SELECT only.
CREATE TABLE rule_packs (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid REFERENCES tenants(id),          -- NULL = platform pack shared by all tenants
  code            text NOT NULL CHECK (code IN ('PF', 'ESI', 'PT', 'LWF', 'TDS', 'BONUS', 'GRATUITY', 'WAGES')),
  state           text,
  local_body      text,
  version         text NOT NULL,
  effective_from  date NOT NULL,
  effective_to    date,
  payload         jsonb NOT NULL,
  status          text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'PUBLISHED', 'RETIRED')),
  published_by    uuid,
  approved_by     uuid,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (effective_to IS NULL OR effective_to >= effective_from),
  CHECK (approved_by IS NULL OR approved_by <> published_by)
);
CREATE UNIQUE INDEX rule_packs_identity_uq ON rule_packs (
  code, coalesce(tenant_id, '00000000-0000-0000-0000-000000000000'::uuid),
  coalesce(state, ''), coalesce(local_body, ''), version
);
CREATE INDEX rule_packs_lookup_idx ON rule_packs (code, state, local_body, effective_from);

ALTER TABLE rule_packs ENABLE ROW LEVEL SECURITY;
ALTER TABLE rule_packs FORCE ROW LEVEL SECURITY;
CREATE POLICY rule_packs_read ON rule_packs FOR SELECT
  USING (tenant_id IS NULL OR tenant_id = app_current_tenant());
CREATE POLICY rule_packs_write ON rule_packs FOR ALL
  USING (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, UPDATE ON rule_packs TO hrms_app;

-- ───────────────────────── periods & runs ─────────────────────────

CREATE TABLE payroll_periods (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  year          int NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  month         int NOT NULL CHECK (month BETWEEN 1 AND 12),
  start_date    date NOT NULL,
  end_date      date NOT NULL,
  status        text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'LOCKED', 'CLOSED')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, year, month),
  CHECK (end_date >= start_date)
);

CREATE TABLE payroll_runs (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  period_id       uuid NOT NULL,
  entity_id       uuid NOT NULL,
  status          text NOT NULL DEFAULT 'DRAFT'
                  CHECK (status IN ('DRAFT', 'COMPUTING', 'COMPUTED', 'PENDING_APPROVAL', 'APPROVED', 'LOCKED', 'VOIDED')),
  run_kind        text NOT NULL DEFAULT 'REGULAR' CHECK (run_kind IN ('REGULAR', 'OFF_CYCLE', 'ARREARS', 'SUPPLEMENTARY')),
  engine_version  text NOT NULL,
  snapshot_hash   text,
  created_by      uuid,
  approved_by     uuid,
  approved_at     timestamptz,
  locked_at       timestamptz,
  voided_at       timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (approved_by IS NULL OR approved_by <> created_by),
  FOREIGN KEY (tenant_id, period_id) REFERENCES payroll_periods (tenant_id, id),
  FOREIGN KEY (tenant_id, entity_id) REFERENCES legal_entities (tenant_id, id)
);
CREATE INDEX payroll_runs_period_idx ON payroll_runs (tenant_id, period_id, created_at DESC);
CREATE TRIGGER payroll_runs_updated_at BEFORE UPDATE ON payroll_runs FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE payroll_run_steps (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  run_id        uuid NOT NULL,
  step          text NOT NULL,
  status        text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'RUNNING', 'DONE', 'FAILED')),
  started_at    timestamptz,
  finished_at   timestamptz,
  counts        jsonb NOT NULL DEFAULT '{}'::jsonb,
  error         text,
  UNIQUE (tenant_id, run_id, step),
  FOREIGN KEY (tenant_id, run_id) REFERENCES payroll_runs (tenant_id, id)
);

-- Frozen engine inputs per employee. Re-running uses THIS payload, not live data.
-- (id, tenant_id, hash) lets payroll_lines reference the exact snapshot revision.
CREATE TABLE payroll_inputs_snapshot (
  run_id        uuid NOT NULL,
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  employee_id   uuid NOT NULL,
  input_rev     int NOT NULL DEFAULT 1,
  payload       jsonb NOT NULL,
  hash          text NOT NULL,
  PRIMARY KEY (tenant_id, run_id, employee_id, input_rev),
  FOREIGN KEY (tenant_id, run_id) REFERENCES payroll_runs (tenant_id, id),
  FOREIGN KEY (tenant_id, employee_id) REFERENCES employees (tenant_id, id)
);
CREATE TRIGGER payroll_inputs_snapshot_append_only BEFORE UPDATE OR DELETE ON payroll_inputs_snapshot FOR EACH ROW EXECUTE FUNCTION reject_mutation();

-- ───────────────────────── money lines (append-only) ─────────────────────────

CREATE TABLE payroll_lines (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  run_id          uuid NOT NULL,
  employee_id     uuid NOT NULL,
  component_code  text NOT NULL,
  kind            text NOT NULL CHECK (kind IN ('EARNING', 'DEDUCTION', 'EMPLOYER', 'INFO')),
  amount_paisa    bigint NOT NULL CHECK (amount_paisa >= 0),
  qty             numeric,
  rate_paisa      bigint,
  formula_ref     text,
  trace           jsonb,
  rule_pack_versions jsonb NOT NULL DEFAULT '{}'::jsonb,
  seq             int NOT NULL DEFAULT 0,
  posted_at       timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, run_id) REFERENCES payroll_runs (tenant_id, id),
  FOREIGN KEY (tenant_id, employee_id) REFERENCES employees (tenant_id, id)
);
CREATE UNIQUE INDEX payroll_lines_uq ON payroll_lines (tenant_id, run_id, employee_id, component_code, seq);
CREATE INDEX payroll_lines_employee_idx ON payroll_lines (tenant_id, employee_id, run_id);
CREATE TRIGGER payroll_lines_append_only BEFORE UPDATE OR DELETE ON payroll_lines FOR EACH ROW EXECUTE FUNCTION reject_mutation();

CREATE TABLE payroll_statements (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL REFERENCES tenants(id),
  run_id            uuid NOT NULL,
  employee_id       uuid NOT NULL,
  gross_paisa       bigint NOT NULL CHECK (gross_paisa >= 0),
  deductions_paisa  bigint NOT NULL CHECK (deductions_paisa >= 0),
  net_paisa         bigint NOT NULL,
  employer_cost_paisa bigint NOT NULL DEFAULT 0,
  output_hash       text NOT NULL,
  UNIQUE (tenant_id, run_id, employee_id),
  FOREIGN KEY (tenant_id, run_id) REFERENCES payroll_runs (tenant_id, id),
  FOREIGN KEY (tenant_id, employee_id) REFERENCES employees (tenant_id, id)
);
CREATE TRIGGER payroll_statements_immutable BEFORE UPDATE OR DELETE ON payroll_statements FOR EACH ROW EXECUTE FUNCTION reject_mutation();

-- Non-money, mutable metadata for a statement: PDF location and publication state.
-- Kept out of payroll_statements so the money row stays strictly append-only.
CREATE TABLE payroll_statement_artifacts (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL REFERENCES tenants(id),
  run_id            uuid NOT NULL,
  employee_id       uuid NOT NULL,
  pdf_s3_key        text,
  pdf_generated_at  timestamptz,
  published_at      timestamptz,
  published_by      uuid,
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, run_id, employee_id),
  FOREIGN KEY (tenant_id, run_id, employee_id) REFERENCES payroll_statements (tenant_id, run_id, employee_id)
);
CREATE TRIGGER payroll_statement_artifacts_updated_at BEFORE UPDATE ON payroll_statement_artifacts
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- TDS computed per month accumulates into the FY ledger; rows are never edited, only appended.
CREATE TABLE tds_ledger (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  employee_id   uuid NOT NULL,
  fy            text NOT NULL CHECK (fy ~ '^[0-9]{4}-[0-9]{2}$'),
  period_id     uuid NOT NULL,
  run_id        uuid NOT NULL,
  regime        text NOT NULL CHECK (regime IN ('NEW', 'OLD')),
  taxable_paisa bigint NOT NULL,
  tax_paisa     bigint NOT NULL CHECK (tax_paisa >= 0),
  ytd_tax_paisa bigint NOT NULL CHECK (ytd_tax_paisa >= 0),
  detail        jsonb NOT NULL DEFAULT '{}'::jsonb,
  posted_at     timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, employee_id) REFERENCES employees (tenant_id, id),
  FOREIGN KEY (tenant_id, run_id) REFERENCES payroll_runs (tenant_id, id),
  FOREIGN KEY (tenant_id, period_id) REFERENCES payroll_periods (tenant_id, id)
);
CREATE INDEX tds_ledger_emp_fy_idx ON tds_ledger (tenant_id, employee_id, fy, period_id);
CREATE TRIGGER tds_ledger_append_only BEFORE UPDATE OR DELETE ON tds_ledger FOR EACH ROW EXECUTE FUNCTION reject_mutation();

-- Recoveries / ad-hoc entries (advances, loans, one-time arrears).
CREATE TABLE one_time_entries (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  employee_id   uuid NOT NULL,
  period_id     uuid NOT NULL,
  code          text NOT NULL,
  label         text NOT NULL,
  kind          text NOT NULL CHECK (kind IN ('EARNING', 'DEDUCTION')),
  amount_paisa  bigint NOT NULL CHECK (amount_paisa > 0),
  wage_character text,
  note          text,
  created_by    uuid,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, employee_id) REFERENCES employees (tenant_id, id),
  FOREIGN KEY (tenant_id, period_id) REFERENCES payroll_periods (tenant_id, id)
);

-- ───────────────────────── RLS + privileges ─────────────────────────

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'payroll_periods', 'payroll_runs', 'payroll_run_steps', 'payroll_inputs_snapshot',
    'payroll_lines', 'payroll_statements', 'payroll_statement_artifacts', 'tds_ledger', 'one_time_entries'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())',
      t
    );
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON payroll_periods, payroll_runs, payroll_run_steps, one_time_entries, payroll_statement_artifacts TO hrms_app;
GRANT SELECT, INSERT ON payroll_inputs_snapshot, payroll_lines, payroll_statements, tds_ledger TO hrms_app;
