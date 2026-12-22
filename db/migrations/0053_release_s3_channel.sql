-- 0053: the S3 delivery channel, and an honest release status.
--
-- THE S3 CHANNEL
--
-- The deployed stack already had everything a payslip needs to be archived:
-- the documents bucket (infra/terraform/s3.tf), the `payslips/*` grant on
-- the api task role (infra/terraform/iam.tf) and S3_BUCKET in the task
-- environment (infra/terraform/ecs.tf). Nothing used them, because the
-- release only knew four channels and the one an operator would reach for
-- in production - EMAIL - had no mail server behind it. So EMAIL quietly
-- became FILE, and FILE wrote to a Windows path inside a Linux container,
-- on an ephemeral disk, and the release said every payslip was SENT.
--
-- 'S3' is that destination, as a channel of its own: the payslip is written
-- to `payslips/<tenant>/...` and the delivery is recorded only when the
-- object is really there.
--
-- THE RELEASE STATUS
--
-- A release whose deliveries all failed was recorded as 'PARTIAL', which
-- reads like "some of it worked" when none of it did. 'FAILED' says what
-- happened.
--
-- THE LOCK
--
-- These are vocabulary widenings, and a vocabulary widening is a drop and a
-- re-add - Postgres has no "ALTER CONSTRAINT". The lock is bounded:
-- `lock_timeout` and `statement_timeout` are set, the new constraints are
-- added NOT VALID (no table scan, no blocked writes) and validated
-- afterwards under a lock that does not block reads or writes. The runner
-- applies the whole file in one transaction, so the old constraint and the
-- new one never both exist and never both do not: the guarantee is replaced
-- atomically.
--
-- The constraint names are the ones Postgres gave them when the tables were
-- created (0035_release.sql); they are named explicitly here so the
-- migration does not depend on that naming. The rows that exist today all
-- satisfy the new constraints (their channels are EMAIL/FILE/NOOP/SMTP and
-- their statuses are COMPLETED/PARTIAL).

SET lock_timeout = '3s';
SET statement_timeout = '30s';

ALTER TABLE payroll_release_deliveries
  DROP CONSTRAINT IF EXISTS payroll_release_deliveries_channel_check;

ALTER TABLE payroll_release_deliveries
  ADD CONSTRAINT payroll_release_deliveries_channel_check
  CHECK (channel IN ('EMAIL','FILE','NOOP','SMTP','S3')) NOT VALID;

ALTER TABLE payroll_release_deliveries
  VALIDATE CONSTRAINT payroll_release_deliveries_channel_check;

ALTER TABLE payroll_releases
  DROP CONSTRAINT IF EXISTS payroll_releases_status_check;

ALTER TABLE payroll_releases
  ADD CONSTRAINT payroll_releases_status_check
  CHECK (status IN ('COMPLETED','PARTIAL','FAILED')) NOT VALID;

ALTER TABLE payroll_releases
  VALIDATE CONSTRAINT payroll_releases_status_check;

RESET lock_timeout;
RESET statement_timeout;
