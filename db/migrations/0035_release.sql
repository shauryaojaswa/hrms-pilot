-- 0035: payroll release + per-employee delivery tracking.
ALTER TABLE payroll_runs DROP CONSTRAINT IF EXISTS payroll_runs_status_check;
ALTER TABLE payroll_runs
  ADD CONSTRAINT payroll_runs_status_check
  CHECK (status IN ('DRAFT','COMPUTING','COMPUTED','PENDING_APPROVAL','APPROVED','LOCKED','PUBLISHED','VOIDED','SUPERSEDED'));

CREATE TABLE IF NOT EXISTS payroll_releases (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  run_id          uuid NOT NULL,
  status          text NOT NULL DEFAULT 'COMPLETED' CHECK (status IN ('COMPLETED','PARTIAL')),
  released_by     uuid,
  released_at     timestamptz NOT NULL DEFAULT now(),
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, run_id)
);
CREATE INDEX payroll_releases_run_idx ON payroll_releases (tenant_id, run_id);

CREATE TABLE IF NOT EXISTS payroll_release_deliveries (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  release_id      uuid NOT NULL,
  run_id          uuid NOT NULL,
  employee_id     uuid NOT NULL,
  channel         text NOT NULL CHECK (channel IN ('EMAIL','FILE','NOOP','SMTP')),
  status          text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','SENT','FAILED','DEAD_LETTERED')),
  attempts        int NOT NULL DEFAULT 0,
  last_error      text,
  notification_id uuid,
  queued_at       timestamptz NOT NULL DEFAULT now(),
  sent_at         timestamptz,
  failed_at       timestamptz,
  dead_lettered_at timestamptz,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, run_id, employee_id)
);
CREATE INDEX payroll_release_deliveries_release_idx ON payroll_release_deliveries (tenant_id, release_id, status);
CREATE INDEX payroll_release_deliveries_status_idx ON payroll_release_deliveries (tenant_id, status, queued_at);

CREATE TABLE IF NOT EXISTS payroll_release_delivery_dead_letters (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  delivery_id   uuid NOT NULL,
  run_id        uuid NOT NULL,
  employee_id   uuid NOT NULL,
  channel       text NOT NULL,
  attempts      int NOT NULL,
  last_error    text,
  failed_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX payroll_release_delivery_dead_letters_tenant_idx ON payroll_release_delivery_dead_letters (tenant_id, failed_at DESC);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['payroll_releases','payroll_release_deliveries','payroll_release_delivery_dead_letters'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())',
      t
    );
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE ON payroll_releases TO hrms_app;
GRANT SELECT, INSERT, UPDATE ON payroll_release_deliveries TO hrms_app;
GRANT SELECT, INSERT ON payroll_release_delivery_dead_letters TO hrms_app;
