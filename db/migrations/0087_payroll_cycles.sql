-- 0087_payroll_cycles.sql
--
-- O7 (Model A): the per-company payroll cycle, effective-dated, and the
-- period identity that follows it.
--
-- WHY THIS EXISTS
--
-- A company does not all pay on the same frame. `tenants.payroll_calendar`
-- records the cycle chosen when the company was created - a calendar month,
-- or an anchor day (the 21st to the 20th) - but nothing stored that choice as
-- history, and `payroll_periods` was unique on (tenant_id, year, month), so a
-- second period starting in the same month (a transition period, or an anchor
-- period next to a calendar one) had nowhere to live and the run upsert
-- rewrote the first period's dates instead.
--
-- This migration is the EXPAND half of the expand/contract:
--   1. `payroll_cycles` - one row per version of the company's cycle, closed by
--      `effective_to`, never deleted. A cycle change is a NEW row.
--   2. `payroll_periods` gains `period_key` (start/end), `label` and `cycle_id`.
--      `period_key` is the period's identity from now on; the old
--      (tenant_id, year, month) unique stays until a later CONTRACT migration,
--      after nothing uses it for identity.
--   3. `period_key` is backfilled for every existing row, and the unique index
--      that makes it an identity is built CONCURRENTLY in 0088 (outside a
--      transaction - a plain CREATE INDEX would lock the table).
--
-- `year`/`month` stay as the START-month label (dual write) so every existing
-- reader keeps working; they become nullable in the contract phase.
--
-- The runner wraps this migration in its own transaction: these bounds apply
-- here and nowhere else.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- ───────────────────────── the cycle ─────────────────────────

CREATE TABLE payroll_cycles (
  tenant_id             uuid NOT NULL REFERENCES tenants(id),
  id                    uuid NOT NULL DEFAULT gen_random_uuid(),
  -- CALENDAR_MONTH = the 1st to the last day; ANCHOR_DAY n = the n-th of one
  -- month to the (n-1)-th of the next, clamped to a shorter month.
  cycle_kind            text NOT NULL CHECK (cycle_kind IN ('CALENDAR_MONTH', 'ANCHOR_DAY')),
  -- bigint, not int: squawk's prefer-bigint-over-int refuses 32-bit integer
  -- columns in a new table. The CHECK keeps the real domain to a day 1..31.
  anchor_day            bigint CHECK (anchor_day IS NULL OR anchor_day BETWEEN 1 AND 31),
  -- The day salary is paid, and the day attendance closes. Configuration the
  -- period generator does not need, but the owner asked for it and it belongs
  -- to the same effective-dated row.
  pay_day               bigint CHECK (pay_day IS NULL OR pay_day BETWEEN 1 AND 31),
  attendance_cutoff_day bigint CHECK (attendance_cutoff_day IS NULL OR attendance_cutoff_day BETWEEN 1 AND 31),
  -- No period is generated before this date (a company that started mid-month
  -- gets a short first period).
  payroll_start_date    date,
  effective_from        date NOT NULL,
  effective_to          date CHECK (effective_to IS NULL OR effective_to >= effective_from),
  created_by            uuid,
  created_at            timestamptz NOT NULL DEFAULT now(),
  -- An anchor cycle without an anchor is not a cycle.
  CHECK (cycle_kind <> 'ANCHOR_DAY' OR anchor_day IS NOT NULL),
  -- The tenant-leading key. It is ALSO the unique constraint the composite
  -- foreign key from payroll_periods (tenant_id, cycle_id) references, so no
  -- separate UNIQUE (tenant_id, id) is needed.
  PRIMARY KEY (tenant_id, id)
);

COMMENT ON TABLE payroll_cycles IS
  'The company''s payroll cycle, effective-dated. A change is a new row that closes the previous one (effective_to = day before); rows are never deleted.';
COMMENT ON COLUMN payroll_cycles.effective_from IS
  'First day this cycle applies. The previous open row is closed at effective_from - 1 day.';
COMMENT ON COLUMN payroll_cycles.payroll_start_date IS
  'No payroll period is generated before this date; a mid-month start produces a short first period.';

ALTER TABLE payroll_cycles ENABLE ROW LEVEL SECURITY;
ALTER TABLE payroll_cycles FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON payroll_cycles
  USING (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());

-- Read, create and close. NO DELETE: a cycle version is history, and it is
-- retired by closing it, not by removing it.
GRANT SELECT, INSERT, UPDATE ON payroll_cycles TO hrms_app;

-- The lookup index on (tenant_id, effective_from DESC) lives in 0088: squawk
-- refuses a plain CREATE INDEX here even though this table is new and empty.

-- ───────────────────────── the period identity ─────────────────────────

-- Nullable ON PURPOSE: squawk rightly refuses NOT NULL on an existing table,
-- and the column is filled by the backfill below and by every writer from now
-- on. The unique index is built CONCURRENTLY in 0088.
ALTER TABLE payroll_periods
  ADD COLUMN period_key text,
  ADD COLUMN label      text,
  ADD COLUMN cycle_id   uuid;

-- `start/end` is the identity: two periods that start in the same calendar
-- month (a transition period and the anchor period after it) are two periods.
UPDATE payroll_periods
   SET period_key = to_char(start_date, 'YYYY-MM-DD') || '/' || to_char(end_date, 'YYYY-MM-DD')
 WHERE period_key IS NULL;

-- The human label of an existing period. A full calendar month keeps its name;
-- anything else is named by its dates (the generator writes richer labels for
-- new rows).
UPDATE payroll_periods
   SET label = CASE
         WHEN start_date = date_trunc('month', start_date)::date
          AND end_date = (date_trunc('month', start_date) + interval '1 month - 1 day')::date
           THEN to_char(start_date, 'FMMonth YYYY')
         ELSE to_char(start_date, 'YYYY-MM-DD') || ' to ' || to_char(end_date, 'YYYY-MM-DD')
       END
 WHERE label IS NULL;

-- The unique index in 0088 CANNOT be created if the backfill produced two rows
-- with the same identity: CREATE INDEX CONCURRENTLY would fail halfway and
-- leave an invalid index behind, after this file was already recorded as
-- applied. Refuse now, in the same transaction, naming the duplicates.
DO $$
DECLARE
  duplicate record;
BEGIN
  SELECT tenant_id, period_key, count(*) AS rows
    INTO duplicate
    FROM payroll_periods
   GROUP BY tenant_id, period_key
  HAVING count(*) > 1
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION
      'payroll_periods has % rows with period_key % for tenant %; resolve the duplicate before 0088 can build the unique index',
      duplicate.rows, duplicate.period_key, duplicate.tenant_id;
  END IF;
END $$;

-- The cycle a period was generated from. Nullable: legacy periods predate it.
-- NOT VALID: the constraint is enforced for new rows without scanning (and
-- locking) the whole table here; the scan is a later, deliberate step.
ALTER TABLE payroll_periods
  ADD CONSTRAINT payroll_periods_cycle_fk
  FOREIGN KEY (tenant_id, cycle_id) REFERENCES payroll_cycles (tenant_id, id)
  NOT VALID;

-- ───────────────────────── seed the existing companies ─────────────────────────
--
-- One cycle row per existing tenant, from the calendar it already stored:
-- `{ "cycle": { "kind", "anchorDay", "payDay", "attendanceCutoffDay" },
--    "payrollStartDate" }`.
-- Guarded by NOT EXISTS so the file is safe to re-run and safe on an empty
-- database. A tenant created afterwards gets its rows from the API (the
-- payroll-cycles service, which falls back to tenants.payroll_calendar in
-- memory until a cycle is persisted).
WITH raw_cycle AS (
  SELECT t.id AS tenant_id,
         COALESCE(t.payroll_calendar->'cycle'->>'kind', 'CALENDAR_MONTH') AS raw_kind,
         CASE WHEN (t.payroll_calendar->'cycle'->>'anchorDay') ~ '^[0-9]{1,2}$'
               AND (t.payroll_calendar->'cycle'->>'anchorDay')::int BETWEEN 1 AND 31
              THEN (t.payroll_calendar->'cycle'->>'anchorDay')::int END AS anchor_day,
         CASE WHEN (t.payroll_calendar->'cycle'->>'payDay') ~ '^[0-9]{1,2}$'
               AND (t.payroll_calendar->'cycle'->>'payDay')::int BETWEEN 1 AND 31
              THEN (t.payroll_calendar->'cycle'->>'payDay')::int END AS pay_day,
         CASE WHEN (t.payroll_calendar->'cycle'->>'attendanceCutoffDay') ~ '^[0-9]{1,2}$'
               AND (t.payroll_calendar->'cycle'->>'attendanceCutoffDay')::int BETWEEN 1 AND 31
              THEN (t.payroll_calendar->'cycle'->>'attendanceCutoffDay')::int END AS attendance_cutoff_day,
         CASE WHEN t.payroll_calendar->>'payrollStartDate' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
              THEN (t.payroll_calendar->>'payrollStartDate')::date END AS payroll_start_date
    FROM tenants t
), tenant_cycle AS (
  SELECT tenant_id,
         CASE WHEN raw_kind = 'ANCHOR_DAY' AND anchor_day IS NOT NULL
              THEN 'ANCHOR_DAY' ELSE 'CALENDAR_MONTH' END AS cycle_kind,
         anchor_day,
         pay_day,
         attendance_cutoff_day,
         payroll_start_date
    FROM raw_cycle
)
INSERT INTO payroll_cycles
  (tenant_id, cycle_kind, anchor_day, pay_day, attendance_cutoff_day,
   payroll_start_date, effective_from)
SELECT tenant_id,
       cycle_kind,
       CASE WHEN cycle_kind = 'ANCHOR_DAY' THEN anchor_day END,
       pay_day,
       attendance_cutoff_day,
       payroll_start_date,
       -- The cycle applies from the company's payroll start, or from a date
       -- early enough to cover every period a tenant can ask about.
       COALESCE(payroll_start_date, DATE '2020-01-01')
  FROM tenant_cycle
 WHERE NOT EXISTS (
   SELECT 1 FROM payroll_cycles c WHERE c.tenant_id = tenant_cycle.tenant_id
 );

-- The settings above are session level once the transaction ends, and the
-- runner reuses one connection for every migration: they must not leak into
-- the next file.
RESET lock_timeout;
RESET statement_timeout;
