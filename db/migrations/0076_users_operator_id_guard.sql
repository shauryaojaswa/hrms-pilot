-- 0076_users_operator_id_guard.sql
-- The operator binding on a tenant user row is written by ONE door.
--
-- 0074 tried to enforce that with a column-level REVOKE. It does not hold:
-- the app role holds table-level INSERT/UPDATE on `users` (0001 grants all
-- privileges on every table), and a table-level privilege implies the column,
-- so revoking the column alone changes nothing. This migration replaces that
-- attempt with something the database actually enforces: a BEFORE INSERT OR
-- UPDATE trigger that refuses any write to `users.operator_id` unless the
-- transaction carries the flag `app_operator_bind = 'on'`, which only
-- `app_operator_bind_tenant` sets.
--
-- EXPAND only; no data is rewritten.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE OR REPLACE FUNCTION users_operator_id_guard()
RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (TG_OP = 'INSERT' AND NEW.operator_id IS NOT NULL)
     OR (TG_OP = 'UPDATE' AND NEW.operator_id IS DISTINCT FROM OLD.operator_id) THEN
    IF coalesce(current_setting('app.operator_bind', true), '') <> 'on' THEN
      RAISE EXCEPTION
        'users.operator_id may only be set by app_operator_bind_tenant (0074)';
    END IF;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS users_operator_id_guard ON users;
CREATE TRIGGER users_operator_id_guard
  BEFORE INSERT OR UPDATE ON users
  FOR EACH ROW EXECUTE FUNCTION users_operator_id_guard();

-- The door now raises the flag for its own transaction. Everything else about
-- it is unchanged (0074); a CREATE OR REPLACE keeps the granted signature.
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

  PERFORM set_config('app.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('app.operator_bind', 'on', true);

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

RESET lock_timeout;
RESET statement_timeout;
