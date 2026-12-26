-- 0101_payroll_frozen_run_context.sql
-- F-03 / F-04 / F-05 expand-only migration: lossless frozen snapshot storage,
-- frozen run context, per-statement input hashes and explicit hash versions.
--
-- Keeps the legacy `payroll_inputs_snapshot.payload` jsonb column exactly as it
-- was (existing readers such as per-day-salary and exports still read
-- `payload.attendance`). New runs ALSO write a lossless typed encoding into
-- `canonical_snapshot` (text) with `snapshot_encoding_version = 2`, and pin
-- their period/policy/rule packs/employee order on `payroll_runs` in typed
-- text columns so bigint paise and Decimal values survive without jsonb
-- reinterpreting them.
--
-- All added columns are nullable or have constant defaults, so existing rows
-- read back unchanged (hash_version defaults to 1 for legacy rows, and
-- canonical_snapshot stays NULL for legacy snapshots - the runner refuses to
-- mix legacy and v2 snapshots in one run). The two version columns are bigint
-- (not smallint) because squawk's prefer-bigint-over-smallint rule rejects
-- new 16-bit columns; values are 1 or 2.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE payroll_inputs_snapshot
  ADD COLUMN IF NOT EXISTS canonical_snapshot text,
  ADD COLUMN IF NOT EXISTS snapshot_encoding_version bigint NOT NULL DEFAULT 1;

ALTER TABLE payroll_runs
  ADD COLUMN IF NOT EXISTS hash_version bigint NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS frozen_policy_text text,
  ADD COLUMN IF NOT EXISTS frozen_period_text text,
  ADD COLUMN IF NOT EXISTS frozen_packs_text text,
  ADD COLUMN IF NOT EXISTS frozen_employee_ids uuid[],
  ADD COLUMN IF NOT EXISTS frozen_engine_version text,
  ADD COLUMN IF NOT EXISTS frozen_settlement_inputs jsonb;

ALTER TABLE payroll_statements
  ADD COLUMN IF NOT EXISTS hash_version bigint NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS input_hash text;

COMMENT ON COLUMN payroll_inputs_snapshot.canonical_snapshot IS
  'Lossless typed-codec encoding (snapshot_encoding_version = 2) of the frozen employee snapshot (F-05).';
COMMENT ON COLUMN payroll_inputs_snapshot.snapshot_encoding_version IS
  '1 = legacy jsonb-only snapshot; 2 = canonical_snapshot text carries the lossless payload.';
COMMENT ON COLUMN payroll_runs.frozen_policy_text IS
  'Typed-codec encoding of the effective payroll policy frozen at Phase 1 (F-03).';
COMMENT ON COLUMN payroll_runs.frozen_period_text IS
  'Typed-codec encoding of the period context (start/end/financialYear) frozen at Phase 1 (F-03).';
COMMENT ON COLUMN payroll_runs.frozen_packs_text IS
  'Typed-codec encoding of the effective rule packs (including bigint paise) frozen at Phase 1 (F-03).';
COMMENT ON COLUMN payroll_runs.frozen_employee_ids IS
  'Ordered frozen employee id list for the run; finalize asserts statements equal this set exactly (F-03).';
COMMENT ON COLUMN payroll_runs.frozen_engine_version IS
  'Engine version pinned when the run inputs were frozen (F-03/F-24).';
COMMENT ON COLUMN payroll_runs.hash_version IS
  'Canonical hash encoding version for new hashes of this run (1 legacy, 2 planned F-09).';
COMMENT ON COLUMN payroll_statements.input_hash IS
  'Per-employee engine inputHash for this statement (F-04).';
COMMENT ON COLUMN payroll_statements.hash_version IS
  'Canonical hash encoding version of this statement output_hash.';

RESET lock_timeout;
RESET statement_timeout;
