-- 0090_leave_opening_imports.sql
--
-- O8: opening leave balances imported per employee and leave type, with
-- maker-checker.
--
-- WHY THIS EXISTS
--
-- A company that moves onto this product already has balances: the owner's
-- sheet says "12.5 PL, 7.25 CL" for a person. There was no way to say that.
-- The ledger only ever received a credit through an accrual, a carry-forward
-- or an encashment, so the first day of leave after go-live was judged against
-- a balance of zero - and a person who had 12.5 days was refused.
--
-- The import is a STAGED PROPOSAL, not a balance column:
--
--   leave_opening_imports       one batch, PENDING -> APPLIED or REJECTED
--   leave_opening_import_rows   one row per employee and leave type
--
-- The balance itself stays where it has always been: in the append-only
-- `leave_ledger`. Approving a batch INSERTs an `OPENING_BALANCE` credit for
-- each row and marks the batch APPLIED in the same transaction; it never
-- writes a mutable balance. A batch is never deleted - REJECTED and APPLIED
-- are both kept as history - so the app role gets no DELETE.
--
-- Two people are needed to move money-like balances: the person who proposed
-- a batch cannot approve it (the same maker-checker rule leave requests
-- already follow). The rule is enforced in the API inside the locked
-- transaction, and `proposed_by` / `decided_by` here are the evidence.
--
-- `row_index` and `rows.result` are the per-row record: the 1-based line of
-- the upload (so a person can find it in their file) and, after approval,
-- `CREDITED` or `ALREADY_OPENING` (the employee already had an opening
-- balance for that type from an earlier batch - never credited twice).
--
-- The runner wraps this migration in its own transaction: these bounds apply
-- here and nowhere else.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- ───────────────────────── the batch ─────────────────────────

CREATE TABLE leave_opening_imports (
  tenant_id    uuid NOT NULL REFERENCES tenants(id),
  id           uuid NOT NULL DEFAULT gen_random_uuid(),
  -- PENDING until a second person decides. APPLIED = the ledger credits were
  -- posted in the same transaction; REJECTED = nothing was posted, ever.
  status       text NOT NULL DEFAULT 'PENDING'
                 CHECK (status IN ('PENDING', 'APPLIED', 'REJECTED')),
  -- What the proposer wrote about the batch ("March migration, PL/CL").
  note         text,
  -- Who proposed and who decided. An id, not a foreign key - the same shape
  -- as employee_import_batches.created_by: the record of who did it outlives
  -- the user row, and dev mode accepts an id with no users row.
  proposed_by  uuid NOT NULL,
  proposed_at  timestamptz NOT NULL DEFAULT now(),
  decided_by   uuid,
  decided_at   timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  -- The tenant-leading key. It is ALSO the unique constraint the composite
  -- foreign key from the rows references, so no separate UNIQUE (tenant_id, id)
  -- is needed.
  PRIMARY KEY (tenant_id, id)
);

COMMENT ON TABLE leave_opening_imports IS
  'One maker-checker opening-balance import. Approving it posts OPENING_BALANCE credits to leave_ledger and marks it APPLIED in one transaction; it is never deleted.';
COMMENT ON COLUMN leave_opening_imports.status IS
  'PENDING until decided. APPLIED means every row was resolved (credited or already had an opening balance); REJECTED means nothing was ever posted.';

-- ───────────────────────── the rows ─────────────────────────

CREATE TABLE leave_opening_import_rows (
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  batch_id      uuid NOT NULL,
  -- 1-based line of the upload. bigint, not int: squawk refuses 32-bit integer
  -- columns in a new table, and the API returns it as a Number.
  row_index     bigint NOT NULL CHECK (row_index > 0),
  employee_id   uuid NOT NULL,
  leave_type_id uuid NOT NULL,
  days          numeric(6,2) NOT NULL CHECK (days > 0),
  -- The outcome after approval: CREDITED (this row posted a ledger credit) or
  -- ALREADY_OPENING (the employee already had an opening balance for this
  -- type, so nothing was posted). NULL while the batch is PENDING.
  result        text CHECK (result IS NULL OR result IN ('CREDITED', 'ALREADY_OPENING')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  -- One row per upload line, and one opening row per employee and type per
  -- batch (a duplicate inside one file is refused at propose time). Both
  -- constraints carry their own index, so the batch listing needs no
  -- separate CREATE INDEX.
  UNIQUE (tenant_id, batch_id, row_index),
  UNIQUE (tenant_id, batch_id, employee_id, leave_type_id),
  FOREIGN KEY (tenant_id, batch_id) REFERENCES leave_opening_imports (tenant_id, id),
  FOREIGN KEY (tenant_id, employee_id) REFERENCES employees (tenant_id, id),
  FOREIGN KEY (tenant_id, leave_type_id) REFERENCES leave_types (tenant_id, id)
);

COMMENT ON TABLE leave_opening_import_rows IS
  'One proposed opening balance: days for an employee and leave type. result records what approval did with it (CREDITED or ALREADY_OPENING).';
COMMENT ON COLUMN leave_opening_import_rows.row_index IS
  'The 1-based line of the uploaded file, so a person can find the row. bigint because squawk refuses int in a new table; the API casts it to a Number.';

-- ───────────────────────── RLS + privileges ─────────────────────────

ALTER TABLE leave_opening_imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE leave_opening_imports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON leave_opening_imports
  USING (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());

ALTER TABLE leave_opening_import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE leave_opening_import_rows FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON leave_opening_import_rows
  USING (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());

-- Read, propose and decide. NO DELETE: a batch is history, and the ledger it
-- posts to is append-only.
GRANT SELECT, INSERT, UPDATE ON leave_opening_imports TO hrms_app;
GRANT SELECT, INSERT, UPDATE ON leave_opening_import_rows TO hrms_app;

-- The settings above are session level once the transaction ends, and the
-- runner reuses one connection for every migration: they must not leak into
-- the next file.
RESET lock_timeout;
RESET statement_timeout;
