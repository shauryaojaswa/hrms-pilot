-- 0034_device_ingestion.sql
-- Device ingestion gateway: registration, batches, raw punch retention.

ALTER TABLE biometric_devices
  ADD COLUMN IF NOT EXISTS make text,
  ADD COLUMN IF NOT EXISTS model text,
  ADD COLUMN IF NOT EXISTS credential_hash text,
  ADD COLUMN IF NOT EXISTS time_offset_minutes int NOT NULL DEFAULT 330,
  ADD COLUMN IF NOT EXISTS revoked_at timestamptz,
  ADD COLUMN IF NOT EXISTS raw_retention_days int NOT NULL DEFAULT 90;

ALTER TABLE attendance_punches
  ADD COLUMN IF NOT EXISTS device_timestamp text,
  ADD COLUMN IF NOT EXISTS raw_payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS raw_retention_until timestamptz NOT NULL DEFAULT (now() + interval '90 days');

CREATE TABLE IF NOT EXISTS device_ingestion_batches (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  device_id       uuid NOT NULL,
  batch_id        text NOT NULL,
  batch_hash      text NOT NULL,
  punch_count     int NOT NULL DEFAULT 0,
  received_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, device_id, batch_id),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, device_id) REFERENCES biometric_devices (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS device_ingestion_batches_device_idx ON device_ingestion_batches (tenant_id, device_id, received_at DESC);

ALTER TABLE device_ingestion_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE device_ingestion_batches FORCE ROW LEVEL SECURITY;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='device_ingestion_batches' AND policyname='tenant_isolation') THEN
    CREATE POLICY tenant_isolation ON device_ingestion_batches
      USING (tenant_id = app_current_tenant())
      WITH CHECK (tenant_id = app_current_tenant());
  END IF;
END $$;

GRANT SELECT, INSERT ON device_ingestion_batches TO hrms_app;
