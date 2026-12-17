-- 0003_attendance.sql
-- Biometric ingestion, day summaries, leave ledger. Full attendance module is Phase 2+;
-- these are the tables the biometric→payroll bridge writes into.

CREATE TABLE biometric_devices (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  location_id     uuid NOT NULL,
  serial_number   text NOT NULL,
  label           text,
  /** ZKTeco ADMS push credentials (stored hashed at app layer where applicable). */
  comm_key_hash   text,
  last_seen_at    timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, serial_number),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES work_locations (tenant_id, id)
);

-- Raw punches: append-only. Dedup key (tenant_id, employee_id, device_punch_id)
-- makes gateway replays idempotent.
CREATE TABLE attendance_punches (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  employee_id     uuid NOT NULL,
  device_id       uuid,
  device_punch_id text NOT NULL,
  punch_type      text NOT NULL DEFAULT 'AUTO' CHECK (punch_type IN ('IN', 'OUT', 'AUTO')),
  occurred_at     timestamptz NOT NULL,
  recorded_at     timestamptz NOT NULL DEFAULT now(),
  source          text NOT NULL DEFAULT 'BIOMETRIC' CHECK (source IN ('BIOMETRIC', 'WEB', 'MOBILE', 'CSV', 'MANUAL')),
  flags           jsonb NOT NULL DEFAULT '{}'::jsonb,
  FOREIGN KEY (tenant_id, employee_id) REFERENCES employees (tenant_id, id),
  FOREIGN KEY (tenant_id, device_id) REFERENCES biometric_devices (tenant_id, id)
);
CREATE UNIQUE INDEX attendance_punches_dedup_uq ON attendance_punches (tenant_id, employee_id, device_punch_id);
CREATE INDEX attendance_punches_day_idx ON attendance_punches (tenant_id, employee_id, occurred_at);
CREATE TRIGGER attendance_punches_append_only BEFORE UPDATE OR DELETE ON attendance_punches FOR EACH ROW EXECUTE FUNCTION reject_mutation();

CREATE TABLE shifts (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL REFERENCES tenants(id),
  location_id       uuid,
  name              text NOT NULL,
  start_time        time NOT NULL,
  end_time          time NOT NULL,
  /** Crosses midnight (e.g. 22:00 → 06:00). Day is assigned by shift start. */
  crosses_midnight  boolean NOT NULL DEFAULT false,
  break_minutes     int NOT NULL DEFAULT 0 CHECK (break_minutes >= 0),
  grace_minutes     int NOT NULL DEFAULT 0,
  half_day_minutes  int NOT NULL,
  full_day_minutes  int NOT NULL,
  ot_after_minutes  int NOT NULL DEFAULT 0,
  ot_enabled        boolean NOT NULL DEFAULT false,
  weekly_offs       int[] NOT NULL DEFAULT '{0}',  -- 0 = Sunday … 6 = Saturday
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES work_locations (tenant_id, id)
);

CREATE TABLE holidays (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  location_id     uuid,
  holiday_date    date NOT NULL,
  name            text NOT NULL,
  kind            text NOT NULL DEFAULT 'PUBLIC' CHECK (kind IN ('PUBLIC', 'OPTIONAL', 'RESTRICTED')),
  FOREIGN KEY (tenant_id, location_id) REFERENCES work_locations (tenant_id, id)
);
-- A table-level UNIQUE would not dedupe when location_id IS NULL (state-wide holidays), so the
-- tenant-wide row is keyed on a sentinel UUID.
CREATE UNIQUE INDEX holidays_uq ON holidays (
  tenant_id, holiday_date, coalesce(location_id, '00000000-0000-0000-0000-000000000000'::uuid), lower(name)
);

CREATE TABLE leave_types (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  code            text NOT NULL,
  name            text NOT NULL,
  is_paid         boolean NOT NULL DEFAULT true,
  annual_quota    numeric(6, 2),
  carry_forward   boolean NOT NULL DEFAULT false,
  UNIQUE (tenant_id, code),
  UNIQUE (tenant_id, id)
);

-- Leave balance is always derived from this append-only ledger — never a stored mutable number.
CREATE TABLE leave_ledger (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  employee_id     uuid NOT NULL,
  leave_type_id   uuid NOT NULL,
  day_date        date NOT NULL,
  qty             numeric(5, 2) NOT NULL CHECK (qty <> 0),
  reference_type  text NOT NULL,
  reference_id    uuid,
  note            text,
  posted_at       timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, employee_id) REFERENCES employees (tenant_id, id),
  FOREIGN KEY (tenant_id, leave_type_id) REFERENCES leave_types (tenant_id, id)
);
CREATE INDEX leave_ledger_emp_idx ON leave_ledger (tenant_id, employee_id, leave_type_id, day_date);
CREATE TRIGGER leave_ledger_append_only BEFORE UPDATE OR DELETE ON leave_ledger FOR EACH ROW EXECUTE FUNCTION reject_mutation();

-- Day summary: the materialised output of computeAttendanceDay, one row per employee-day.
CREATE TABLE attendance_days (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL REFERENCES tenants(id),
  employee_id       uuid NOT NULL,
  day_date          date NOT NULL,
  shift_id          uuid,
  status            text NOT NULL CHECK (status IN ('PRESENT', 'ABSENT', 'HALF_DAY', 'LEAVE', 'HOLIDAY', 'WEEKLY_OFF', 'ON_DUTY')),
  first_in_at       timestamptz,
  last_out_at       timestamptz,
  worked_minutes    int NOT NULL DEFAULT 0 CHECK (worked_minutes >= 0),
  ot_minutes        int NOT NULL DEFAULT 0 CHECK (ot_minutes >= 0),
  lop_weight        numeric(3, 2) NOT NULL DEFAULT 0 CHECK (lop_weight IN (0, 0.5, 1)),
  computed_version  text NOT NULL,
  computed_at       timestamptz NOT NULL DEFAULT now(),
  locked_at         timestamptz,
  UNIQUE (tenant_id, employee_id, day_date),
  FOREIGN KEY (tenant_id, employee_id) REFERENCES employees (tenant_id, id),
  FOREIGN KEY (tenant_id, shift_id) REFERENCES shifts (tenant_id, id)
);
CREATE INDEX attendance_days_period_idx ON attendance_days (tenant_id, day_date, employee_id);

-- ───────────────────────── RLS + privileges ─────────────────────────

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'biometric_devices', 'attendance_punches', 'shifts', 'holidays', 'leave_types',
    'leave_ledger', 'attendance_days'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())',
      t
    );
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON biometric_devices, shifts, holidays, leave_types, attendance_days TO hrms_app;
GRANT SELECT, INSERT ON attendance_punches, leave_ledger TO hrms_app;
