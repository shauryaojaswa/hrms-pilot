-- 0010_disbursement_and_notifications.sql
-- Disbursement saga (bank files) and notification fan-out.
--
-- Money rule enforced by this schema: a batch is NEVER born paid. It starts
-- GENERATED, is explicitly SENT to the bank, and only becomes CONFIRMED from a
-- bank confirmation that credits individual lines. The CHECK constraints below
-- make the timestamps prove it (no confirmed_at without sent_at), and the
-- service enforces the full state machine.
--
-- Same tenant pattern as every other table: tenant_id + ENABLE/FORCE RLS with
-- app_current_tenant(), composite FKs, indexes that lead with tenant_id.

-- ───────────────────────── disbursement batches ─────────────────────────

CREATE TABLE disbursement_batches (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL REFERENCES tenants(id),
  run_id              uuid NOT NULL,
  -- The bank the file is addressed to; format is the file layout. They are the
  -- same value today (one layout per bank) but kept separate so a bank can gain
  -- a second layout without a data migration.
  bank_code           text NOT NULL CHECK (bank_code IN ('HDFC', 'ICICI', 'SBI', 'AXIS', 'CSV')),
  format              text NOT NULL CHECK (format IN ('HDFC', 'ICICI', 'SBI', 'AXIS', 'CSV')),
  status              text NOT NULL DEFAULT 'GENERATED'
                      CHECK (status IN ('GENERATED', 'SENT', 'CONFIRMED', 'FAILED', 'RECONCILED')),
  generated_at        timestamptz NOT NULL DEFAULT now(),
  sent_at             timestamptz,
  confirmed_at        timestamptz,
  control_total_paisa bigint NOT NULL CHECK (control_total_paisa >= 0),
  file_hash           text NOT NULL CHECK (length(file_hash) = 64),
  -- v1 has no object storage in the API process: the payment instruction is
  -- kept with the batch. It contains full account numbers by necessity (it is
  -- what the bank executes), so it is only returned to payroll.bank callers.
  file_content        text NOT NULL,
  created_by          uuid,
  UNIQUE (tenant_id, id),
  -- The saga can never skip a state at the storage layer either.
  CHECK (sent_at IS NULL OR generated_at <= sent_at),
  CHECK (confirmed_at IS NULL OR sent_at IS NOT NULL),
  CHECK (status <> 'SENT' OR sent_at IS NOT NULL),
  CHECK (status <> 'CONFIRMED' OR confirmed_at IS NOT NULL),
  FOREIGN KEY (tenant_id, run_id) REFERENCES payroll_runs (tenant_id, id)
);
CREATE INDEX disbursement_batches_run_idx ON disbursement_batches (tenant_id, run_id, generated_at DESC);
CREATE INDEX disbursement_batches_status_idx ON disbursement_batches (tenant_id, status, generated_at DESC);

-- ───────────────────────── disbursement lines ─────────────────────────

CREATE TABLE disbursement_lines (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             uuid NOT NULL REFERENCES tenants(id),
  batch_id              uuid NOT NULL,
  employee_id           uuid NOT NULL,
  -- The full account number is NEVER stored here: the batch's file body is the
  -- only place it lives, and this column is what every API response exposes.
  account_number_masked text NOT NULL,
  ifsc                  text NOT NULL CHECK (ifsc ~ '^[A-Z]{4}0[A-Z0-9]{6}$'),
  amount_paisa          bigint NOT NULL CHECK (amount_paisa > 0),
  status                text NOT NULL DEFAULT 'PENDING'
                        CHECK (status IN ('PENDING', 'CREDITED', 'RETURNED')),
  bank_reference        text,
  returned_reason       text,
  UNIQUE (tenant_id, id),
  -- A line can only be CREDITED with a bank reference, RETURNED with a reason.
  CHECK (status <> 'CREDITED' OR bank_reference IS NOT NULL),
  CHECK (status <> 'RETURNED' OR returned_reason IS NOT NULL),
  FOREIGN KEY (tenant_id, batch_id) REFERENCES disbursement_batches (tenant_id, id),
  FOREIGN KEY (tenant_id, employee_id) REFERENCES employees (tenant_id, id)
);
CREATE INDEX disbursement_lines_batch_idx ON disbursement_lines (tenant_id, batch_id, status);
CREATE INDEX disbursement_lines_employee_idx ON disbursement_lines (tenant_id, employee_id);

-- ───────────────────────── notifications ─────────────────────────

CREATE TABLE notifications (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  channel         text NOT NULL CHECK (channel IN ('EMAIL', 'WHATSAPP', 'SMS')),
  recipient       text NOT NULL CHECK (length(trim(recipient)) > 0),
  subject         text,
  body            text NOT NULL,
  template        text,
  status          text NOT NULL DEFAULT 'QUEUED' CHECK (status IN ('QUEUED', 'SENT', 'FAILED')),
  error           text,
  -- Producer-supplied dedup key. NULL means "always create a new row"; a
  -- non-NULL key is unique per tenant, so a retried producer cannot fan out a
  -- second message. Enforced by the partial unique index, not by app logic.
  idempotency_key text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  sent_at         timestamptz,
  UNIQUE (tenant_id, id)
);
CREATE UNIQUE INDEX notifications_idempotency_uq ON notifications (tenant_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
CREATE INDEX notifications_queue_idx ON notifications (tenant_id, status, created_at)
  WHERE status = 'QUEUED';
CREATE INDEX notifications_recipient_idx ON notifications (tenant_id, recipient, created_at DESC);

-- ───────────────────────── row-level security ─────────────────────────

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['disbursement_batches', 'disbursement_lines', 'notifications'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())',
      t
    );
  END LOOP;
END $$;

-- ───────────────────────── privileges ─────────────────────────
-- No DELETE: a generated payment instruction is evidence. Corrections are
-- status changes, never removal.

GRANT SELECT, INSERT, UPDATE ON disbursement_batches, disbursement_lines, notifications TO hrms_app;
