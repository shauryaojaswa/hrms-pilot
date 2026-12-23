-- Platform operators: one human, many companies.
--
-- Until now a user row belonged to exactly one tenant and `users.id` was the
-- Cognito subject, so one identity could not hold a user row in two tenants.
-- A platform operator is the narrow exception: ONE operator identity, and one
-- ordinary tenant user row per company it may enter, so memberships, roles,
-- scope and row-level security stay exactly as they are for everybody else.
--
-- The two new tables carry NO tenant_id on purpose: they are the platform's
-- own registry, they are reachable only through the SECURITY DEFINER doors
-- below, and the app role is given no privilege on them at all. RLS is
-- enabled AND forced with no policy, so even a grant would see nothing.
--
-- EXPAND only: nothing existing changes behaviour. The operator user rows are
-- created by `app_operator_bind_tenant`, and the app role may not write
-- `users.operator_id` itself (column-level revoke), so a binding can only be
-- made through that door.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE platform_operators (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cognito_sub    text NOT NULL,
  email          text,
  display_name   text NOT NULL CHECK (length(trim(display_name)) > 0),
  status         text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'DISABLED')),
  last_tenant_id uuid REFERENCES tenants(id) ON DELETE SET NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (cognito_sub)
);
CREATE TRIGGER platform_operators_updated_at
  BEFORE UPDATE ON platform_operators
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
ALTER TABLE platform_operators ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform_operators FORCE ROW LEVEL SECURITY;
-- No policy: the app role sees nothing. Only the doors below read or write it.
REVOKE ALL ON platform_operators FROM hrms_app;

CREATE TABLE operator_tenant_access (
  operator_id uuid NOT NULL REFERENCES platform_operators(id) ON DELETE CASCADE,
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  roles       text[] NOT NULL DEFAULT '{}',
  created_by  uuid,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (operator_id, tenant_id)
);
ALTER TABLE operator_tenant_access ENABLE ROW LEVEL SECURITY;
ALTER TABLE operator_tenant_access FORCE ROW LEVEL SECURITY;
REVOKE ALL ON operator_tenant_access FROM hrms_app;

-- The binding from a tenant user row to the operator that owns it. One row per
-- (tenant, operator): the unique index is created CONCURRENTLY in 0075, because
-- `users` is an existing table.
ALTER TABLE users ADD COLUMN IF NOT EXISTS operator_id uuid;
-- The app role may READ the binding but never write it: a tenant-side bug (or
-- a compromised tenant endpoint) cannot make a user an operator. Only the
-- door below writes this column.
REVOKE INSERT (operator_id), UPDATE (operator_id) ON users FROM hrms_app;

-- ───────────────────────────── the doors ─────────────────────────────
-- Every door answers one narrow question, is SECURITY DEFINER (it has to see
-- across tenants to answer), is NOT executable by PUBLIC, and is granted to
-- the app role only.

-- Which operator is this verified Cognito subject? NULL when it is not one.
CREATE OR REPLACE FUNCTION app_operator_by_sub(p_sub text)
RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT o.id FROM platform_operators o
   WHERE o.cognito_sub = p_sub AND o.status = 'ACTIVE'
$$;
REVOKE ALL ON FUNCTION app_operator_by_sub(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_operator_by_sub(text) TO hrms_app;

-- Is this tenant user row an operator's? Answers for ONE tenant user, so a
-- caller can only ever ask about a row it already holds a session for.
CREATE OR REPLACE FUNCTION app_operator_of_user(p_tenant_id uuid, p_user_id uuid)
RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT o.id
    FROM users u
    JOIN platform_operators o ON o.id = u.operator_id
   WHERE u.tenant_id = p_tenant_id AND u.id = p_user_id AND o.status = 'ACTIVE'
$$;
REVOKE ALL ON FUNCTION app_operator_of_user(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_operator_of_user(uuid, uuid) TO hrms_app;

-- The companies this operator may enter, with the tenant user row it lands in.
-- Headcount and the last run are COUNTS AND STATUSES only: the door never
-- returns a row of another tenant's data.
CREATE OR REPLACE FUNCTION app_operator_tenants(p_operator_id uuid)
RETURNS TABLE (
  tenant_id       uuid,
  tenant_name     text,
  roles           text[],
  user_id         uuid,
  headcount       bigint,
  last_run_status text,
  last_run_at     timestamptz,
  created_at      timestamptz
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT a.tenant_id,
         t.name,
         a.roles,
         u.id,
         (SELECT count(*) FROM employees e WHERE e.tenant_id = a.tenant_id),
         (SELECT r.status FROM payroll_runs r
           WHERE r.tenant_id = a.tenant_id ORDER BY r.created_at DESC LIMIT 1),
         (SELECT r.created_at FROM payroll_runs r
           WHERE r.tenant_id = a.tenant_id ORDER BY r.created_at DESC LIMIT 1),
         t.created_at
    FROM operator_tenant_access a
    JOIN platform_operators o ON o.id = a.operator_id AND o.status = 'ACTIVE'
    JOIN tenants t ON t.id = a.tenant_id
    LEFT JOIN users u ON u.tenant_id = a.tenant_id AND u.operator_id = a.operator_id
   WHERE a.operator_id = p_operator_id
   ORDER BY t.created_at
$$;
REVOKE ALL ON FUNCTION app_operator_tenants(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_operator_tenants(uuid) TO hrms_app;

-- The tenant user row an operator lands in when it enters one company.
-- NULL means "this operator may not enter that tenant" - the switch is refused.
CREATE OR REPLACE FUNCTION app_operator_tenant_user(p_operator_id uuid, p_tenant_id uuid)
RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT u.id
    FROM operator_tenant_access a
    JOIN platform_operators o ON o.id = a.operator_id AND o.status = 'ACTIVE'
    JOIN users u ON u.tenant_id = a.tenant_id AND u.operator_id = a.operator_id
   WHERE a.operator_id = p_operator_id AND a.tenant_id = p_tenant_id
$$;
REVOKE ALL ON FUNCTION app_operator_tenant_user(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_operator_tenant_user(uuid, uuid) TO hrms_app;

-- The one door that binds an operator to a company: it creates (or refreshes)
-- the tenant user row, its membership and the access row, and returns the user
-- id. Idempotent: calling it twice for the same operator and tenant returns
-- the same user id and leaves one row per table.
CREATE OR REPLACE FUNCTION app_operator_bind_tenant(
  p_operator_id uuid,
  p_tenant_id   uuid,
  p_roles       text[],
  p_created_by  uuid
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_user_id uuid;
  v_email   text;
  v_name    text;
BEGIN
  SELECT o.email, o.display_name INTO v_email, v_name
    FROM platform_operators o
   WHERE o.id = p_operator_id AND o.status = 'ACTIVE';
  IF v_name IS NULL THEN
    RAISE EXCEPTION 'platform operator % is not active', p_operator_id;
  END IF;

  -- The writes below are tenant rows. The function runs as its owner, and the
  -- tenant context is set anyway so the tenant policies are satisfied even if
  -- the owner role does not bypass row-level security.
  PERFORM set_config('app.tenant_id', p_tenant_id::text, true);

  SELECT u.id INTO v_user_id
    FROM users u
   WHERE u.tenant_id = p_tenant_id AND u.operator_id = p_operator_id;

  IF v_user_id IS NULL THEN
    v_user_id := gen_random_uuid();
    INSERT INTO users (id, tenant_id, email, full_name, status, operator_id)
    VALUES (v_user_id, p_tenant_id,
            coalesce(v_email, p_operator_id::text || '@operator.invalid'),
            v_name, 'ACTIVE', p_operator_id);
  ELSE
    UPDATE users
       SET full_name = v_name,
           email = coalesce(v_email, email),
           status = 'ACTIVE',
           updated_at = now()
     WHERE tenant_id = p_tenant_id AND id = v_user_id;
  END IF;

  INSERT INTO memberships (tenant_id, user_id, roles, scopes)
  VALUES (p_tenant_id, v_user_id, coalesce(p_roles, '{}'), '{}'::jsonb)
  ON CONFLICT (tenant_id, user_id) DO UPDATE SET roles = EXCLUDED.roles;

  INSERT INTO operator_tenant_access (operator_id, tenant_id, roles, created_by)
  VALUES (p_operator_id, p_tenant_id, coalesce(p_roles, '{}'), p_created_by)
  ON CONFLICT (operator_id, tenant_id) DO UPDATE SET roles = EXCLUDED.roles;

  RETURN v_user_id;
END $$;
REVOKE ALL ON FUNCTION app_operator_bind_tenant(uuid, uuid, text[], uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_operator_bind_tenant(uuid, uuid, text[], uuid) TO hrms_app;

-- Where the operator landed last, if that company is still one it may enter.
CREATE OR REPLACE FUNCTION app_operator_last_tenant(p_operator_id uuid)
RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT o.last_tenant_id
    FROM platform_operators o
   WHERE o.id = p_operator_id AND o.status = 'ACTIVE'
     AND EXISTS (
       SELECT 1 FROM operator_tenant_access a
        WHERE a.operator_id = o.id AND a.tenant_id = o.last_tenant_id
     )
$$;
REVOKE ALL ON FUNCTION app_operator_last_tenant(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_operator_last_tenant(uuid) TO hrms_app;

CREATE OR REPLACE FUNCTION app_operator_set_last_tenant(p_operator_id uuid, p_tenant_id uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  UPDATE platform_operators o
     SET last_tenant_id = p_tenant_id, updated_at = now()
   WHERE o.id = p_operator_id AND o.status = 'ACTIVE'
     AND EXISTS (
       SELECT 1 FROM operator_tenant_access a
        WHERE a.operator_id = o.id AND a.tenant_id = p_tenant_id
     );
END $$;
REVOKE ALL ON FUNCTION app_operator_set_last_tenant(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_operator_set_last_tenant(uuid, uuid) TO hrms_app;

RESET lock_timeout;
RESET statement_timeout;
