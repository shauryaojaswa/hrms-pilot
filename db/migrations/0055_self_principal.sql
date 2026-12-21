-- 0055_self_principal.sql
-- The employee who acts on their OWN record: a second kind of principal.
--
-- THE GAP
--
-- A session resolves to a TENANT. Inside a tenant, "what may this caller
-- see" is a WIDENING set: `memberships.entity_id` names the legal entities a
-- payroll manager may run payroll for, and `reportIds` names the direct
-- reports of a manager. Both are nullable, and NULL means UNRESTRICTED.
--
-- Employee self-service is the opposite shape: a NARROWING constraint - "this
-- employee's own record, and nothing else" - and a set of things you may
-- reach cannot express "exactly one, and no set membership".
--
-- `memberships.employee_id` is the only thing that names the employee, and
-- until now it was enforced by a per-controller equality check
--
--     if (ctx.employeeId !== id) requireRoles(ctx, 'hr.view');
--
-- which is a CONVENTION and not a boundary. One new controller that forgets
-- the line is a horizontal privilege bug inside the tenant: any employee can
-- read any colleague's documents. The existing controllers repeat the check,
-- so today it is correct - but it is correct by discipline, and the next
-- feature in this area is a document vault.
--
-- WHAT THIS ADDS
--
-- 1. A SECOND, TRANSACTION-LOCAL SETTING: `app.employee_id`.
--    `DatabaseService.withSelf(tenantId, employeeId, fn)` sets it alongside
--    `app.tenant_id`, and the policies below AND the self predicate, so a
--    transaction that named an employee can only see that employee's rows.
--    A transaction that does NOT set it - every existing call, including every
--    administrator - sees the tenant exactly as before. The setting is
--    transaction-local (`set_config(..., true)`), so a pooled connection can
--    never carry one request's employee into the next request's query: the
--    same property the tenant setting already relies on.
--
-- 2. `app_current_employee()`: the reader for that setting, exactly like
--    `app_current_tenant()`.
--
-- 3. `app_employee_tenant(employee_id)`: the ONE sanctioned question "which
--    tenant owns this employee id", answered without revealing anything else.
--    It is the credential-exchange shape `app_session_tenant` already uses
--    (0051): a narrow SECURITY DEFINER function, so a membership that points
--    at ANOTHER tenant's employee can be REFUSED instead of followed. It
--    returns a tenant id - not a name, not a salary, not a date.
--
-- 4. A TENANT-SAFE FOREIGN KEY on `memberships.employee_id`. The column had
--    NO foreign key at all (0001), so a membership could name any employee in
--    any tenant, and nothing but the application layer stood between that row
--    and another tenant's data. The composite key
--    `(tenant_id, employee_id) -> employees (tenant_id, id)` is the same
--    tenant-safety pattern every child table in this schema uses.
--
--    It is added NOT VALID: the constraint is enforced for every row written
--    from now on, and the existing rows are validated afterwards, under a lock
--    that does not block reads or writes - and only when the data allows it.
--    A binding that already crosses a tenant boundary is a fact about the
--    data, not a reason to fail a deployment; the migration says so out loud
--    and leaves the operator to repair it. The application refuses to follow
--    such a binding in the meantime (see the self principal).
--
-- 5. THE POLICIES. Four tables carry "this employee's own rows": the
--    employee record itself, the salary versions, the payslip statements and
--    the leave requests. Their `tenant_isolation` policies are REPLACED with
--    ones that AND the self predicate:
--
--      USING (tenant_id = app_current_tenant()
--             AND (app_current_employee() IS NULL OR employee_id = app_current_employee()))
--
--    `app_current_employee() IS NULL` is the ADMIN case: with no employee in
--    context the predicate reduces to the old one, so an administrator sees
--    the tenant exactly as before. Nothing is weakened; the policy is only
--    NARROWER, and only for a transaction that named an employee.
--
-- WHY THE POLICIES ARE REPLACED AND NOT ADDED
--
-- The policies here are PERMISSIVE, so two policies on one table OR together:
-- a second, narrower policy would have been swallowed by the first, and the
-- narrowing would have been a comment rather than a boundary. The policies
-- are therefore replaced, one per table, and the tables are named here so
-- the change is auditable.
--
-- The lock and the statement are both bounded: a migration must not queue
-- behind a long transaction.

SET lock_timeout = '3s';
SET statement_timeout = '30s';

-- ---------------------------------------------------------------------------
-- The second setting, and its reader
-- ---------------------------------------------------------------------------

-- The employee in context, or NULL when the transaction is not a SELF
-- transaction. Unset means UNRESTRICTED WITHIN THE TENANT - never
-- "unrestricted overall": the tenant predicate still applies.
CREATE OR REPLACE FUNCTION app_current_employee() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('app.employee_id', true), '')::uuid
$$;

-- Which tenant owns this employee id?
--
-- It is deliberately narrow: a tenant id and nothing else - no name, no
-- salary, no date of birth, no document. A tenant id is not a secret (it is
-- in the verified token's claims), and the row itself is still only readable
-- from inside its own tenant's context.
--
-- It exists for ONE reason: a membership may name an employee that is not in
-- the caller's tenant. The self principal must REFUSE that binding, loudly,
-- rather than follow it into another tenant's data. To say "this binding
-- crosses a tenant boundary" honestly, the answer has to come from a place
-- that can see both tenants - which is exactly what a narrow SECURITY
-- DEFINER function is for, and exactly what `app_session_tenant` (0051) is
-- for the session id.
CREATE OR REPLACE FUNCTION app_employee_tenant(p_employee_id uuid)
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT e.tenant_id FROM employees e WHERE e.id = p_employee_id
$$;

REVOKE ALL ON FUNCTION app_employee_tenant(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_employee_tenant(uuid) TO hrms_app;

-- ---------------------------------------------------------------------------
-- The binding itself becomes tenant-safe
-- ---------------------------------------------------------------------------

-- `memberships.employee_id` had no foreign key: the column is a bare uuid
-- (0001), so a membership could name any employee in any tenant. The
-- composite form is the pattern this schema uses for every child table, and
-- it makes the crossing impossible for every row written from now on.
ALTER TABLE memberships
  ADD CONSTRAINT memberships_tenant_id_employee_id_fkey
  FOREIGN KEY (tenant_id, employee_id) REFERENCES employees (tenant_id, id) NOT VALID;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM memberships m
     WHERE m.employee_id IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM employees e
          WHERE e.tenant_id = m.tenant_id AND e.id = m.employee_id
       )
  ) THEN
    RAISE NOTICE
      'memberships.employee_id: at least one existing binding names an employee outside its own tenant. The new constraint is enforced for every row written from now on; the existing rows are left for the operator to repair. The self principal refuses to follow such a binding.';
  ELSE
    -- SHARE UPDATE EXCLUSIVE: reads and writes carry on while the constraint
    -- is validated.
    ALTER TABLE memberships VALIDATE CONSTRAINT memberships_tenant_id_employee_id_fkey;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- The policies: a self transaction sees ONE employee, an admin sees the tenant
-- ---------------------------------------------------------------------------

-- The employee record itself. The self predicate names the row by its id.
DROP POLICY IF EXISTS tenant_isolation ON employees;
CREATE POLICY tenant_isolation ON employees
  USING (
    tenant_id = app_current_tenant()
    AND (app_current_employee() IS NULL OR id = app_current_employee())
  )
  WITH CHECK (
    tenant_id = app_current_tenant()
    AND (app_current_employee() IS NULL OR id = app_current_employee())
  );

-- The salary versions: the employee's own money, by construction.
DROP POLICY IF EXISTS tenant_isolation ON employee_salary_versions;
CREATE POLICY tenant_isolation ON employee_salary_versions
  USING (
    tenant_id = app_current_tenant()
    AND (app_current_employee() IS NULL OR employee_id = app_current_employee())
  )
  WITH CHECK (
    tenant_id = app_current_tenant()
    AND (app_current_employee() IS NULL OR employee_id = app_current_employee())
  );

-- The payslip statements: the employee's own payslips.
DROP POLICY IF EXISTS tenant_isolation ON payroll_statements;
CREATE POLICY tenant_isolation ON payroll_statements
  USING (
    tenant_id = app_current_tenant()
    AND (app_current_employee() IS NULL OR employee_id = app_current_employee())
  )
  WITH CHECK (
    tenant_id = app_current_tenant()
    AND (app_current_employee() IS NULL OR employee_id = app_current_employee())
  );

-- The leave requests: the employee's own requests.
DROP POLICY IF EXISTS tenant_isolation ON leave_requests;
CREATE POLICY tenant_isolation ON leave_requests
  USING (
    tenant_id = app_current_tenant()
    AND (app_current_employee() IS NULL OR employee_id = app_current_employee())
  )
  WITH CHECK (
    tenant_id = app_current_tenant()
    AND (app_current_employee() IS NULL OR employee_id = app_current_employee())
  );

RESET lock_timeout;
RESET statement_timeout;
