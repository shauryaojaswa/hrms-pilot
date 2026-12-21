-- 0064_employee_invites.sql
-- The employee's own account: a one-time invite code (design §3.1, "Account
-- provisioning"; the owner's question: "how does an employee get an account?").
--
-- THE GAP THIS FILLS
--
-- Until now an ADMIN bound a user to an employee: `admin.bindUser` wrote the
-- `users` row and the `memberships` row together. That is correct, and it does
-- not scale to onboarding 200 people - every join is a person at a keyboard.
-- There was no self-service path at all.
--
-- THE DESIGN'S THREE OPTIONS, AND THE ONE THAT WAS BUILT
--
--   (a) an admin issues a one-time invite code, the employee redeems it;
--   (b) the employee self-registers with a tenant and an employee code;
--   (c) a join link carrying a signed token.
--
-- (b) is out: an employee code is a short, guessable string ("E-0001"), and
-- letting the claimant NAME the employee turns a guess into a takeover. (c) is
-- out: a signed token in a URL is a bearer credential that travels through
-- logs, referrers, chat apps and browser history, and it needs a signing
-- secret shared with the web app.
--
-- So (a), built so that it is NOT a bearer token in a URL:
--
--   * the code is 120 bits of CSPRNG entropy, shown to the administrator ONCE;
--   * the row stores only a KEYED HASH of the code - the clear code is never
--     written to a column, a log, an audit row or an error message;
--   * the code is bound to ONE employee and ONE tenant by a composite foreign
--     key, so a code can never name a record of another tenant;
--   * it EXPIRES, and it is SINGLE USE: the redemption is a conditional
--     UPDATE, so two racing redemptions cannot both win;
--   * it can only be redeemed by an identity that is not already bound to a
--     different employee - the redemption creates the binding, and the
--     redeemer NEVER chooses which employee they are;
--   * every attempt is rate limited and audited.
--
-- WHY THE CODE IS THE CREDENTIAL, AND HOW THE TENANT IS FOUND
--
-- The invite names the tenant - that is the whole point of it: a self-signed
-- up Cognito user has no tenant claim, so the invite is what carries the
-- tenant. Reading a tenant-scoped row by a secret BEFORE the tenant is known
-- is the credential exchange this schema already does twice:
-- `app_session_tenant(session_id)` (0051) and `app_employee_tenant(employee_id)`
-- (0055). `app_invite_tenant(code_hash)` is the third, and it is deliberately
-- narrow: it returns a TENANT ID and nothing else - no employee, no email, no
-- name. The row itself is then read inside that tenant's context, where the
-- ordinary policy decides what is visible.
--
-- `app_user_employees(user_id)` is the same shape for the other half of the
-- rule: "which employee is this account already bound to", answered without
-- revealing anything but an employee id.
--
-- THE ROW IS EVIDENCE
--
-- An invite says "on this day, this employer gave this person a way to make
-- an account". It is never edited. The only things that may change are the
-- redemption and the revocation, and neither can be taken back: a redeemed
-- invite cannot be un-redeemed, and a revoked one cannot be un-revoked.
--
-- The lock and the statement are bounded: a migration must not queue behind a
-- long transaction.

SET lock_timeout = '3s';
SET statement_timeout = '30s';

-- ---------------------------------------------------------------------------
-- The table
-- ---------------------------------------------------------------------------
CREATE TABLE employee_invites (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id),
  employee_id  uuid NOT NULL,
  -- The code, HASHED. The clear code exists once, in the administrator's
  -- hands, and is never written anywhere.
  code_hash    text NOT NULL,
  status       text NOT NULL DEFAULT 'PENDING'
                 CHECK (status IN ('PENDING', 'REDEEMED', 'REVOKED')),
  -- WHO issued it: the authenticated user id, never an email typed into a
  -- form.
  issued_by    uuid NOT NULL,
  -- HOW LONG it lives. An invite that never expires is a standing key.
  expires_at   timestamptz NOT NULL,
  redeemed_at  timestamptz,
  redeemed_by  uuid,
  revoked_at   timestamptz,
  revoked_by   uuid,
  revocation_reason text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  -- One code, one row. The hash is unique across the whole table, so the
  -- same code can never be redeemed against two employees or two tenants.
  UNIQUE (code_hash),
  -- Tenant-safe: an invite can never name another tenant's employee.
  FOREIGN KEY (tenant_id, employee_id) REFERENCES employees (tenant_id, id),
  -- An expiry is in the future or absent, never in the past at the moment of
  -- writing.
  CONSTRAINT employee_invites_expiry_is_not_past CHECK (expires_at > created_at),
  -- A redemption names when and who.
  CONSTRAINT employee_invites_redeemed_is_complete
    CHECK (status <> 'REDEEMED' OR (redeemed_at IS NOT NULL AND redeemed_by IS NOT NULL)),
  -- A revocation carries a reason and a name, exactly like the override's.
  CONSTRAINT employee_invites_revoked_is_complete
    CHECK (status <> 'REVOKED' OR (revoked_at IS NOT NULL AND revoked_by IS NOT NULL
                                   AND revocation_reason IS NOT NULL))
);

-- ---------------------------------------------------------------------------
-- The reader for a presented invite code, and the two narrow questions
-- ---------------------------------------------------------------------------

-- The credential the caller presents, read from the transaction-local setting.
-- Unset means "no invite was presented", and every statement sees no invite.
CREATE OR REPLACE FUNCTION app_current_invite() RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('app.invite_code', true), '')
$$;

-- WHICH TENANT OWNS THIS INVITE?
--
-- Deliberately narrow: a tenant id and nothing else - no employee, no email,
-- no name. It has to be SECURITY DEFINER because the caller does not know the
-- tenant yet - that is the question. It is not executable by PUBLIC: an
-- answer that is only useful to somebody inside a tenant is not a public
-- function.
CREATE OR REPLACE FUNCTION app_invite_tenant(p_code_hash text) RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT i.tenant_id FROM employee_invites i WHERE i.code_hash = p_code_hash
$$;

REVOKE ALL ON FUNCTION app_invite_tenant(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_invite_tenant(text) TO hrms_app;

-- WHICH EMPLOYEE IS THIS ACCOUNT ALREADY BOUND TO?
--
-- The rule the redemption enforces: an account that is already somebody's
-- employee cannot be redeemed into somebody else's record. The function
-- answers with employee ids and nothing else, so the check never reads a
-- name, an email or a salary.
CREATE OR REPLACE FUNCTION app_user_employees(p_user_id uuid) RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT DISTINCT m.employee_id
    FROM memberships m
   WHERE m.user_id = p_user_id AND m.employee_id IS NOT NULL
$$;

REVOKE ALL ON FUNCTION app_user_employees(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_user_employees(uuid) TO hrms_app;

-- ---------------------------------------------------------------------------
-- The row is evidence
-- ---------------------------------------------------------------------------
-- The only thing that may change is the redemption and the revocation. The
-- employee, the code, the issuer, the expiry and the creation moment are
-- what they were when the invite was issued.
CREATE FUNCTION guard_employee_invite_columns() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.employee_id IS DISTINCT FROM OLD.employee_id
     OR NEW.code_hash IS DISTINCT FROM OLD.code_hash
     OR NEW.issued_by IS DISTINCT FROM OLD.issued_by
     OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'employee_invites: this row is evidence - insert a new invite instead of editing it';
  END IF;
  -- A decision that can be taken back was never a decision.
  IF OLD.status = 'REDEEMED' AND NEW.status <> 'REDEEMED' THEN
    RAISE EXCEPTION 'employee_invites: a redeemed invite cannot be un-redeemed';
  END IF;
  IF OLD.status = 'REVOKED' AND NEW.status <> 'REVOKED' THEN
    RAISE EXCEPTION 'employee_invites: a revoked invite cannot be un-revoked';
  END IF;
  IF OLD.redeemed_at IS NOT NULL AND NEW.redeemed_at IS DISTINCT FROM OLD.redeemed_at THEN
    RAISE EXCEPTION 'employee_invites: a redeemed invite cannot be un-redeemed';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER employee_invites_guard
  BEFORE UPDATE ON employee_invites
  FOR EACH ROW EXECUTE FUNCTION guard_employee_invite_columns();

-- ---------------------------------------------------------------------------
-- Row-level security
-- ---------------------------------------------------------------------------
-- The tenant's own invites. A self transaction (app.employee_id set) sees
-- only that employee's invites, exactly like the document tables.
ALTER TABLE employee_invites ENABLE ROW LEVEL SECURITY;
ALTER TABLE employee_invites FORCE ROW LEVEL SECURITY;

CREATE POLICY employee_invites_select ON employee_invites
  FOR SELECT USING (
    tenant_id = app_current_tenant()
    AND (app_current_employee() IS NULL OR employee_id = app_current_employee())
  );

-- Only a tenant-wide transaction may mint an invite. An employee can never
-- issue one - not even for themselves.
CREATE POLICY employee_invites_insert ON employee_invites
  FOR INSERT WITH CHECK (
    tenant_id = app_current_tenant()
    AND app_current_employee() IS NULL
  );

-- Only a tenant-wide transaction may consume or revoke one.
CREATE POLICY employee_invites_update ON employee_invites
  FOR UPDATE USING (
    tenant_id = app_current_tenant()
    AND app_current_employee() IS NULL
  )
  WITH CHECK (
    tenant_id = app_current_tenant()
    AND app_current_employee() IS NULL
  );

-- ---------------------------------------------------------------------------
-- Privileges
-- ---------------------------------------------------------------------------
-- Read, mint, consume. The table is never deleted from: an invite is evidence
-- of what the employer did, and the erasure path is the sanctioned privacy
-- workflow.
GRANT SELECT, INSERT, UPDATE ON employee_invites TO hrms_app;
REVOKE DELETE ON employee_invites FROM hrms_app;

RESET lock_timeout;
RESET statement_timeout;
