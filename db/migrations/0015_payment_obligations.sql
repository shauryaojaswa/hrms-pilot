-- 0015: per-employee/per-run payment obligation ledger + serialised bank batches.
CREATE TABLE payment_obligations (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  run_id        uuid NOT NULL,
  employee_id   uuid NOT NULL,
  amount_paisa  bigint NOT NULL CHECK (amount_paisa >= 0),
  status        text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'CREDITED', 'VOIDED')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, run_id, employee_id),
  FOREIGN KEY (tenant_id, run_id) REFERENCES payroll_runs (tenant_id, id),
  FOREIGN KEY (tenant_id, employee_id) REFERENCES employees (tenant_id, id)
);

ALTER TABLE disbursement_lines ADD COLUMN IF NOT EXISTS run_id uuid;
UPDATE disbursement_lines dl
   SET run_id = db.run_id
  FROM disbursement_batches db
 WHERE db.tenant_id = dl.tenant_id AND db.id = dl.batch_id AND dl.run_id IS NULL;

ALTER TABLE disbursement_lines
  ADD CONSTRAINT disbursement_lines_run_fk
  FOREIGN KEY (tenant_id, run_id) REFERENCES payroll_runs (tenant_id, id);

CREATE UNIQUE INDEX IF NOT EXISTS disbursement_lines_obligation_uq
  ON disbursement_lines (tenant_id, run_id, employee_id)
  WHERE status IN ('PENDING', 'CREDITED');

-- RLS
ALTER TABLE payment_obligations ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_obligations FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON payment_obligations
  USING (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());

GRANT SELECT, INSERT, UPDATE ON payment_obligations TO hrms_app;
GRANT SELECT, INSERT, UPDATE ON disbursement_lines TO hrms_app;