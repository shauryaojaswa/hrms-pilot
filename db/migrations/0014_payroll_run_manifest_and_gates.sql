-- 0014: run manifest, supersession/void, request-hash idempotency, active-run uniqueness.
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS request_hash text;
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS manifest jsonb;
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS input_hash text;
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS result_hash text;
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS superseded_by_run_id uuid;
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS superseded_at timestamptz;
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS void_reason text;
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS voided_by uuid;
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS acknowledged_warnings jsonb;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payroll_runs_superseded_fk') THEN
    ALTER TABLE payroll_runs
      ADD CONSTRAINT payroll_runs_superseded_fk
      FOREIGN KEY (tenant_id, superseded_by_run_id) REFERENCES payroll_runs (tenant_id, id);
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS payroll_runs_request_hash_uq
  ON payroll_runs (tenant_id, request_hash) WHERE request_hash IS NOT NULL;

-- Supersede pre-existing duplicate active runs so the uniqueness constraint can apply.
WITH ranked AS (
  SELECT id,
         row_number() OVER (
           PARTITION BY tenant_id, period_id, entity_id, run_kind
           ORDER BY created_at DESC, id DESC
         ) AS rn
    FROM payroll_runs
   WHERE status IN ('COMPUTING', 'COMPUTED', 'PENDING_APPROVAL', 'APPROVED', 'LOCKED')
)
UPDATE payroll_runs
   SET status = 'VOIDED', voided_at = now(), void_reason = 'duplicate active run (migration 0014)'
 WHERE id IN (SELECT id FROM ranked WHERE rn > 1);

CREATE UNIQUE INDEX IF NOT EXISTS payroll_runs_active_uq
  ON payroll_runs (tenant_id, period_id, entity_id, run_kind)
  WHERE status IN ('COMPUTING', 'COMPUTED', 'PENDING_APPROVAL', 'APPROVED', 'LOCKED');

CREATE INDEX IF NOT EXISTS payroll_runs_manifest_idx ON payroll_runs (tenant_id, period_id);