-- 0021_attendance_lock_strict.sql
-- Tighten the lock guard: the first version only compared the columns it knew
-- about, so a locked day could still be changed through any other column.
--
-- The rule is now simple and total: a locked attendance day may only be
-- UNLOCKED. Any other change — to any column — is refused, and the correction
-- must go through an arrears run.

CREATE OR REPLACE FUNCTION reject_locked_attendance_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  changed boolean;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.locked_at IS NOT NULL THEN
      RAISE EXCEPTION 'attendance_days % for employee % is locked; correct it through an arrears run',
        OLD.day_date, OLD.employee_id;
    END IF;
    RETURN OLD;
  END IF;

  IF OLD.locked_at IS NOT NULL THEN
    -- The only permitted update is clearing the lock, with nothing else changed.
    changed := (NEW.locked_at IS NOT NULL) OR
      (NEW.tenant_id, NEW.employee_id, NEW.day_date, NEW.shift_id, NEW.status,
       NEW.first_in_at, NEW.last_out_at, NEW.worked_minutes, NEW.ot_minutes,
       NEW.lop_weight, NEW.computed_version, NEW.computed_at)
      IS DISTINCT FROM
      (OLD.tenant_id, OLD.employee_id, OLD.day_date, OLD.shift_id, OLD.status,
       OLD.first_in_at, OLD.last_out_at, OLD.worked_minutes, OLD.ot_minutes,
       OLD.lop_weight, OLD.computed_version, OLD.computed_at);

    IF changed THEN
      RAISE EXCEPTION 'attendance_days % for employee % is locked; correct it through an arrears run',
        OLD.day_date, OLD.employee_id;
    END IF;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS attendance_days_lock_guard ON attendance_days;
CREATE TRIGGER attendance_days_lock_guard
  BEFORE UPDATE OR DELETE ON attendance_days
  FOR EACH ROW EXECUTE FUNCTION reject_locked_attendance_mutation();
