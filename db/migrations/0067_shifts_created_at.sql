-- 0067: shifts get the column their own listing already asked for.
--
-- GET /v1/shifts ordered by created_at, exactly like its four sibling lists
-- (legal_entities, work_locations, departments, designations). But the shifts
-- table, created in 0003, never had the column - so every call answered 500
-- with `column "created_at" does not exist`. It shipped like that because no
-- test ever asked the endpoint for anything; apps/api/test/reference-shifts
-- now does, against the live database.
--
-- Adding a column with a default is an expand: existing rows all receive the
-- moment of the migration and nothing reads the table any differently. The
-- applied 0003 is left exactly as it was.

ALTER TABLE shifts ADD COLUMN created_at timestamptz NOT NULL DEFAULT now();
