-- 0040: access scope. A membership may bind a user to a single employee
-- (self-service) and/or to a legal entity (payroll manager scope). NULL means
-- unrestricted (admin). Enforced in queries, never in the UI.

ALTER TABLE memberships
  ADD COLUMN IF NOT EXISTS entity_id uuid REFERENCES legal_entities(id);

CREATE INDEX IF NOT EXISTS memberships_entity_idx
  ON memberships (tenant_id, entity_id);

-- Self-service employee binding already exists as employee_id; ensure index.
CREATE INDEX IF NOT EXISTS memberships_employee_idx
  ON memberships (tenant_id, employee_id);