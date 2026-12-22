-- 0069: a payslip can be HELD before it is delivered, and a release can name
-- the employees it covers.
--
-- The release console (pattern P-4 in docs/COMPETITIVE-GAP-ANALYSIS.md) is
-- the moment of the month where a wrong name is most expensive: a payslip,
-- once sent, cannot be unsent. The API delivered EVERY payslip of a run or
-- none, so the only way to keep one back was to release nothing - which is
-- how a payroll manager ends up mailing payslips by hand.
--
-- Held is a property of a delivery, not a status: a held delivery is still
-- PENDING (or FAILED), it is simply not sent. That keeps the delivery state
-- machine exactly as it was - nothing that reads 'PENDING' has to learn a new
-- word - and the hold records who held it, when, and why, because "why is
-- Priya's payslip not going out" is a question someone will ask.
--
-- Expand only: a new column with a default reads no row differently.

-- The runner wraps each migration in its own transaction: these bounds apply
-- here and nowhere else.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE payroll_release_deliveries
  ADD COLUMN held        boolean NOT NULL DEFAULT false,
  ADD COLUMN held_reason text,
  ADD COLUMN held_by     uuid,
  ADD COLUMN held_at     timestamptz;

COMMENT ON COLUMN payroll_release_deliveries.held IS
  'A held delivery is not sent: the payslip exists and is kept back on purpose. A SENT delivery can never be held - a payslip that has been delivered cannot be undelivered.';
COMMENT ON COLUMN payroll_release_deliveries.held_reason IS
  'Why it is held, in the words of whoever held it. Null when not held.';
