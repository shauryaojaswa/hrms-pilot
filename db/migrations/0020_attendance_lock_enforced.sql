-- 0020_attendance_lock_enforced.sql
-- A locked attendance day is a fact payroll already used. Today the lock is a
-- column nothing enforces: the API can still upsert over a locked day, and a
-- post-payroll attendance edit would silently make the run wrong.
--
-- From here the database refuses to change a locked day. A correction after a
-- lock must go through an arrears/adjustment run, never a mutation of history.

CREATE OR REPLACE FUNCTION reject_locked_attendance_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.locked_at IS NOT NULL THEN
      RAISE EXCEPTION 'attendance_days % for employee % is locked; correct it through an arrears run',
        OLD.day_date, OLD.employee_id;
    END IF;
    RETURN OLD;
  END IF;

  IF OLD.locked_at IS NOT NULL THEN
    -- Unlocking is the only permitted change, and only by clearing the stamp.
    IF NEW.locked_at IS NULL AND
       (NEW.status IS DISTINCT FROM OLD.status OR
        NEW.worked_minutes IS DISTINCT FROM OLD.worked_minutes OR
        NEW.ot_minutes IS DISTINCT FROM OLD.ot_minutes OR
        NEW.first_in_at IS DISTINCT FROM OLD.first_in_at OR
        NEW.last_out_at IS DISTINCT FROM OLD.last_out_at) THEN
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
