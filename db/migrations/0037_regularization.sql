-- 0037_regularization.sql
-- Attendance regularization: a manager requests a correction, a SECOND person
-- approves it. The sheet is never changed until approval. The original values
-- are preserved on the request and in the audit log.

CREATE TABLE attendance_regularizations (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id                 uuid NOT NULL REFERENCES tenants(id),
  employee_id               uuid NOT NULL,
  day_date                  date NOT NULL,
  -- requested (new) values
  requested_status          text NOT NULL CHECK (requested_status IN (
                              'PRESENT','HALF_DAY','ABSENT','WEEKLY_OFF','HOLIDAY',
                              'PAID_LEAVE','LOP_LEAVE','ON_DUTY','WFH','MATERNITY')),
  requested_worked_minutes  int NOT NULL CHECK (requested_worked_minutes >= 0),
  requested_ot_minutes      int NOT NULL DEFAULT 0 CHECK (requested_ot_minutes >= 0),
  reason                    text NOT NULL CHECK (length(trim(reason)) > 0),
  -- who raised it
  requested_by              uuid NOT NULL,
  requested_at              timestamptz NOT NULL DEFAULT now(),
  -- decision
  status                    text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED')),
  decided_by                uuid,
  decided_at                timestamptz,
  decision_note             text,
  -- original values captured at request time (the correction is not a rewrite)
  original_status           text,
  original_worked_minutes   int,
  original_ot_minutes       int,
  original_first_in_at      timestamptz,
  original_last_out_at      timestamptz,
  original_locked_at        timestamptz,
  applied_at                timestamptz,
  CONSTRAINT attendance_regularizations_decision_ck CHECK (
    (status = 'PENDING' AND decided_by IS NULL AND decided_at IS NULL)
    OR (status IN ('APPROVED','REJECTED') AND decided_by IS NOT NULL AND decided_at IS NOT NULL)
  ),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, employee_id) REFERENCES employees (tenant_id, id)
);

-- One pending request per employee/day prevents conflicting corrections.
CREATE UNIQUE INDEX attendance_regularizations_pending_uq
  ON attendance_regularizations (tenant_id, employee_id, day_date)
  WHERE status = 'PENDING';

CREATE INDEX attendance_regularizations_tenant_employee_day_idx
  ON attendance_regularizations (tenant_id, employee_id, day_date DESC);

CREATE INDEX attendance_regularizations_tenant_status_idx
  ON attendance_regularizations (tenant_id, status, requested_at DESC);

ALTER TABLE attendance_regularizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE attendance_regularizations FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON attendance_regularizations
  USING (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());

GRANT SELECT, INSERT, UPDATE ON attendance_regularizations TO hrms_app;
