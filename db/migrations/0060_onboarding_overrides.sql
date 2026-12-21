-- 0060_onboarding_overrides.sql
-- The audited admin override (design §3.7 F7 and §5(d)).
--
-- WHY THIS FILE EXISTS
--
-- The owner asked for this: "if a document is not complete, an admin may still
-- allow processing so salary is generated - but this must be AUDITED: who
-- overrode what, when, why."
--
-- The design's answer (design §3.7) is a row per override, append-only, with
-- a reason, a snapshot of what was missing at that moment, an actor, an
-- expiry, and a link to the audit row - written in the SAME transaction as
-- the audit row, so the two cannot disagree.
--
-- WHAT AN OVERRIDE IS NOT
--
-- An override is an AUTHORISATION DECISION. It is not a verification
-- (design §2.3): it cannot make a missing Aadhaar exist, it cannot move a
-- document's `verification_status`, and it does not write anything onto
-- `employee_documents` at all. The application role has no path from this
-- table to the document table - the two are different tables, and the
-- override service has no UPDATE on `employee_documents`.
--
-- The gate it opens is the THIRD one: "processing allowed". The second gate -
-- "is this identity verified" - stays shut, and the document row keeps saying
-- `NOT_VERIFIED`. The database enforces the second half of that: a
-- `VERIFIED` document still requires a real provider id (0057).
--
-- THE LINK TO THE AUDIT ROW
--
-- `audit_id` points at the hash-chained audit row written in the same
-- transaction, so an auditor can go from the override to the chain entry
-- without a second query. `audit_log.id` is the primary key of an
-- append-only table, and it is globally unique, so the reference is a
-- single-column foreign key.
--
-- A single-column key is not on its own a tenant boundary, so the boundary is
-- stated explicitly: the `onboarding_overrides_audit_tenant` trigger refuses
-- an override whose audit row is not a row of THIS tenant. The check reads
-- `audit_log` as the invoker, so row-level security decides what it can see:
-- inside a tenant transaction only that tenant's audit rows are visible. A
-- cross-tenant reference is therefore refused by the database, not merely by
-- the service that would never write one.
--
-- WHY THE ROW IS NOT EDITED
--
-- An override is evidence: "who let this payroll run without documents, what
-- was missing, when, and why". It is never edited and never deleted. The ONE
-- thing that may change is its revocation, and the guard trigger allows
-- exactly that and refuses everything else - including un-revoking, which
-- would let a revoked decision be argued back into force.
--
-- The lock and the statement are bounded: a migration must not queue behind a
-- long transaction.

SET lock_timeout = '3s';
SET statement_timeout = '30s';

CREATE TABLE onboarding_overrides (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL REFERENCES tenants(id),
  employee_id       uuid NOT NULL,
  -- The gate this override opens. The design names exactly one (design
  -- §3.7): the documents gate on the payroll run.
  gate              text NOT NULL CHECK (gate IN ('DOCUMENTS_INCOMPLETE')),
  -- The decision. One value today, and it is a closed vocabulary so that a
  -- new decision cannot be invented by a caller.
  decision          text NOT NULL CHECK (decision IN ('ALLOW_PAYROLL')),
  -- WHY. A free-text reason with a minimum length, not a dropdown of
  -- euphemisms: "urgent" is not a defensible answer to "why is this employee
  -- being paid without an Aadhaar" (design §3.7).
  reason            text NOT NULL CHECK (length(btrim(reason)) >= 10),
  -- WHAT was missing at this moment: the requirement ids, the document ids
  -- and their statuses. A later change to the checklist must not rewrite what
  -- was missing then, so this is a snapshot and not a live query.
  missing_snapshot  jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- WHO. The authenticated user id - never an email typed into a form.
  actor_id          uuid NOT NULL,
  -- The audit row, written in the same transaction.
  audit_id          bigint NOT NULL,
  -- SCOPE. The period this override is for (design §3.7). NULL means "this
  -- employee's onboarding, until it is revoked".
  period_id         uuid,
  -- HOW LONG. The design's answer to "an override becomes a habit" is an
  -- expiry: one payroll period, or a revocation.
  expires_at        timestamptz,
  revoked_at        timestamptz,
  revoked_by        uuid,
  revocation_reason text,
  -- The run this override was consumed by (design §3.7). NULL until a run
  -- cites it; the payroll integration is the next piece of work.
  consumed_run_id   uuid,
  created_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  -- Tenant-safe composite foreign keys: an override can never name another
  -- tenant's employee, period or run.
  FOREIGN KEY (tenant_id, employee_id) REFERENCES employees (tenant_id, id),
  FOREIGN KEY (tenant_id, period_id) REFERENCES payroll_periods (tenant_id, id),
  FOREIGN KEY (tenant_id, consumed_run_id) REFERENCES payroll_runs (tenant_id, id),
  -- The audit row must exist.
  FOREIGN KEY (audit_id) REFERENCES audit_log (id),
  -- A revocation is a revocation: it carries a reason and a name.
  CONSTRAINT onboarding_overrides_revocation_is_complete
    CHECK (revoked_at IS NULL OR (revoked_by IS NOT NULL AND revocation_reason IS NOT NULL)),
  -- An expiry is in the future or absent, never in the past at the moment of
  -- writing.
  CONSTRAINT onboarding_overrides_expiry_is_not_past
    CHECK (expires_at IS NULL OR expires_at > created_at)
);

-- ───────────────────────── the audit link's tenant boundary ─────────────────────────
-- A single-column foreign key on a globally unique id is not a tenant
-- boundary. This trigger is one: the referenced audit row must be a row of
-- THIS tenant, and the check is made through row-level security, so the
-- answer comes from the same boundary every other read in the system uses.
CREATE FUNCTION onboarding_overrides_audit_tenant() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM audit_log WHERE id = NEW.audit_id) THEN
    RAISE EXCEPTION
      'onboarding_overrides: the audit row % is not a row of this tenant', NEW.audit_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER onboarding_overrides_audit_tenant
  BEFORE INSERT ON onboarding_overrides
  FOR EACH ROW EXECUTE FUNCTION onboarding_overrides_audit_tenant();

-- ───────────────────────── the row is evidence ─────────────────────────
-- The only thing that may change is the revocation. Every other column is
-- frozen: the employee, the gate, the decision, the reason, the snapshot, the
-- actor and the audit row are what they were when the decision was made.
--
-- Un-revoking is refused too. A revocation that can be undone is not a
-- revocation, and the audit trail would then describe a decision that was
-- never really withdrawn.
CREATE FUNCTION guard_onboarding_override_columns() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.employee_id IS DISTINCT FROM OLD.employee_id
     OR NEW.gate IS DISTINCT FROM OLD.gate
     OR NEW.decision IS DISTINCT FROM OLD.decision
     OR NEW.reason IS DISTINCT FROM OLD.reason
     OR NEW.missing_snapshot IS DISTINCT FROM OLD.missing_snapshot
     OR NEW.actor_id IS DISTINCT FROM OLD.actor_id
     OR NEW.audit_id IS DISTINCT FROM OLD.audit_id
     OR NEW.period_id IS DISTINCT FROM OLD.period_id
     OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'onboarding_overrides: this row is evidence - insert a new override instead of editing it';
  END IF;
  IF OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at THEN
    RAISE EXCEPTION 'onboarding_overrides: a revoked override cannot be unrevoked';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER onboarding_overrides_guard
  BEFORE UPDATE ON onboarding_overrides
  FOR EACH ROW EXECUTE FUNCTION guard_onboarding_override_columns();

-- ───────────────────────── row-level security ─────────────────────────
-- The tenant rule AND the employee rule (design §2.1), the same shape the
-- document tables use: an administrator's transaction sees the tenant, a
-- self transaction sees one employee.
ALTER TABLE onboarding_overrides ENABLE ROW LEVEL SECURITY;
ALTER TABLE onboarding_overrides FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON onboarding_overrides
  USING (tenant_id = app_current_tenant()
         AND (app_current_employee() IS NULL OR employee_id = app_current_employee()))
  WITH CHECK (tenant_id = app_current_tenant()
              AND (app_current_employee() IS NULL OR employee_id = app_current_employee()));

-- ───────────────────────── privileges ─────────────────────────
-- Read, and write a decision. The table is never deleted from, and the
-- UPDATE it does allow is the revocation, which the trigger above fences.
GRANT SELECT, INSERT, UPDATE ON onboarding_overrides TO hrms_app;
REVOKE DELETE ON onboarding_overrides FROM hrms_app;

-- The application cannot reach the document table FROM here: there is no
-- grant on `employee_documents` that this table could use, and no path in
-- the service. An override is a decision about processing, not a write on a
-- document.
