-- 0006_attendance_day_status_vocabulary.sql
-- Align attendance_days.status with the engine's DayStatus vocabulary.
--
-- The LOP weight of a day is decided by the calculator (Code on Wages: absent
-- and loss-of-pay leave cost a full day, paid leave costs nothing). If the
-- database and the engine disagree about what 'LEAVE' means, the same sheet
-- produces different money in two places. One vocabulary, end to end.
ALTER TABLE attendance_days DROP CONSTRAINT IF EXISTS attendance_days_status_check;
ALTER TABLE attendance_days ADD CONSTRAINT attendance_days_status_check
  CHECK (status IN ('PRESENT', 'HALF_DAY', 'ABSENT', 'WEEKLY_OFF', 'HOLIDAY',
                     'PAID_LEAVE', 'LOP_LEAVE', 'ON_DUTY', 'WFH', 'MATERNITY'));
