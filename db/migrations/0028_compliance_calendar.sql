-- 0028: compliance calendar items + filing records.
CREATE TABLE compliance_calendar_items (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id),
  period_id      uuid NOT NULL,
  run_id         uuid,
  obligation_type text NOT NULL CHECK (obligation_type IN (
    'PF_ECR', 'ESI', 'PT', 'LWF', 'TDS_24Q', 'PT_CHALLAN', 'TDS_PAYMENT'
  )),
  state_code     text,
  local_body     text,
  due_date       date NOT NULL,
  amount_paisa   bigint NOT NULL CHECK (amount_paisa >= 0),
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),

  FOREIGN KEY (tenant_id, period_id) REFERENCES payroll_periods (tenant_id, id),
  FOREIGN KEY (tenant_id, run_id) REFERENCES payroll_runs (tenant_id, id)
);

CREATE TABLE compliance_filings (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL REFERENCES tenants(id),
  item_id           uuid NOT NULL,
  filing_date       date NOT NULL,
  reference         text,
  amount_filed_paisa bigint NOT NULL CHECK (amount_filed_paisa >= 0),
  difference_paisa  bigint NOT NULL,
  filed_by          uuid,
  created_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, item_id) REFERENCES compliance_calendar_items (tenant_id, id)
);

-- RLS
ALTER TABLE compliance_calendar_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE compliance_calendar_items FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON compliance_calendar_items
  USING (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());

ALTER TABLE compliance_filings ENABLE ROW LEVEL SECURITY;
ALTER TABLE compliance_filings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON compliance_filings
  USING (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());

CREATE UNIQUE INDEX compliance_calendar_items_period_obligation_uq
  ON compliance_calendar_items (tenant_id, period_id, obligation_type, COALESCE(state_code, ''), COALESCE(local_body, ''));

CREATE INDEX compliance_calendar_items_tenant_period_idx
  ON compliance_calendar_items (tenant_id, period_id, obligation_type);
CREATE INDEX compliance_filings_tenant_item_idx
  ON compliance_filings (tenant_id, item_id, created_at);

GRANT SELECT, INSERT, UPDATE ON compliance_calendar_items TO hrms_app;
GRANT SELECT, INSERT ON compliance_filings TO hrms_app;