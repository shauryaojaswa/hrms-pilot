-- 0023: parallel-run reconciliation workspace.
CREATE TABLE reconciliation_imports (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  run_id          uuid NOT NULL,
  file_name       text NOT NULL,
  file_sha256     text NOT NULL,
  raw_content     text NOT NULL,
  status          text NOT NULL DEFAULT 'IMPORTED'
                  CHECK (status IN ('IMPORTED', 'COMPARED', 'SIGNED')),
  imported_by     uuid,
  imported_at     timestamptz NOT NULL DEFAULT now(),
  signed_at       timestamptz,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, run_id) REFERENCES payroll_runs (tenant_id, id)
);
CREATE INDEX reconciliation_imports_run_idx ON reconciliation_imports (tenant_id, run_id, imported_at DESC);

CREATE TABLE reconciliation_differences (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL REFERENCES tenants(id),
  import_id         uuid NOT NULL,
  run_id            uuid NOT NULL,
  employee_code     text NOT NULL,
  component_code    text NOT NULL,
  our_paisa         bigint NOT NULL,
  their_paisa       bigint NOT NULL,
  difference_paisa  bigint NOT NULL,
  classification    text CHECK (classification IN ('DATA', 'RULE', 'BUG')),
  resolution_note   text,
  classified_by     uuid,
  classified_at     timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, import_id) REFERENCES reconciliation_imports (tenant_id, id),
  FOREIGN KEY (tenant_id, run_id) REFERENCES payroll_runs (tenant_id, id)
);
CREATE INDEX reconciliation_differences_import_idx ON reconciliation_differences (tenant_id, import_id, employee_code, component_code);

-- RLS
ALTER TABLE reconciliation_imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE reconciliation_imports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON reconciliation_imports
  USING (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());

ALTER TABLE reconciliation_differences ENABLE ROW LEVEL SECURITY;
ALTER TABLE reconciliation_differences FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON reconciliation_differences
  USING (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());

GRANT SELECT, INSERT, UPDATE, DELETE ON reconciliation_imports, reconciliation_differences TO hrms_app;