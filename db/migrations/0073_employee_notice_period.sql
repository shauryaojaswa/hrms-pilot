-- 0073: the employee's contractual notice period, for full-and-final settlement.
--
-- A full-and-final settlement could not compute notice pay from the employee
-- master: the notice period was not stored anywhere, so the engine could only
-- warn that the data was missing. This adds the contractual notice period in
-- days as a NULLABLE column on employees.
--
-- It is deliberately NOT used as notice pay automatically. Whether any notice
-- pay is payable at exit is a settlement decision (notice served, waived, or
-- paid in lieu), recorded explicitly on the settlement run as noticePayDays
-- (0 means notice was served and nothing is payable). A guessed payout on a
-- separation is a money bug, so the column is master data and the run carries
-- the decision.
--
-- Expand only: a new nullable column reads no existing row differently.
-- RLS and grants are already on employees.

-- The runner wraps each migration in its own transaction: these bounds apply
-- here and nowhere else.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE employees
  ADD COLUMN notice_period_days integer
  CHECK (notice_period_days IS NULL OR notice_period_days >= 0);

COMMENT ON COLUMN employees.notice_period_days IS
  'Contractual notice period in days (0 allowed). Null when not recorded. Master data only: notice pay at settlement is recorded per run, never assumed from this column.';
