# Database

Postgres 17, shared schema, row-level security on every tenant table.

## Local development

```powershell
npm run db:up        # docker compose: postgres:17-alpine on localhost:5432
npm run db:migrate   # forward-only, checksum-guarded; --status lists applied/pending
npm run db:verify    # structural + live two-tenant isolation proof (rolled back at the end)
npm run db:down      # stop and DELETE the volume
```

Connection strings (override with env vars):

| Purpose | Variable | Default |
|---|---|---|
| Migrations / owner | `DATABASE_URL` | `postgres://postgres:hrms_dev_only@localhost:55432/hrms` |
| Runtime app | `APP_DATABASE_URL` | `postgres://hrms_app:hrms_app_dev_only@localhost:55432/hrms` |

These credentials exist only in local Docker. Production uses Secrets Manager.

**Host port:** the container is published on **55432**, not 5432, because this machine already runs a
native `postgresql-x64-17` service on 5432. Both can run side by side; point `DATABASE_URL` at
whichever you intend to use.

## No Docker? (Windows Home / virtualization disabled)

Docker Desktop needs WSL2 or Hyper-V. On a machine where the firmware virtualization switch is off
(`VirtualizationFirmwareEnabled: False`) it fails with
`Wsl/Service/RegisterDistro/CreateVm/HCS/ERROR_NOT_SUPPORTED` and cannot be fixed from the OS.
Until that is enabled in BIOS, run the same server from portable binaries — no admin rights:

```powershell
# one-time: download + extract the EnterpriseDB binaries (334 MB)
curl.exe -L -o pg17.zip https://get.enterprisedb.com/postgresql/postgresql-17.9-1-windows-x64-binaries.zip
# extract so that <dir>\pgsql\bin\initdb.exe exists, then:
.\db\scripts\local-pg.ps1 start      # initdb, start on 127.0.0.1:5432, create role + database
npm run db:migrate
npm run db:verify
.\db\scripts\local-pg.ps1 stop
```

Identical credentials and behaviour to the compose file; only the process supervisor differs.

## Rules baked into the schema

1. Every tenant-scoped table has `tenant_id` and `ENABLE` + `FORCE ROW LEVEL SECURITY`, with the
   predicate `tenant_id = app_current_tenant()`. With no tenant context the function returns NULL,
   so **zero rows** are visible — never "all rows".
2. Child rows use composite foreign keys `(tenant_id, parent_id) → parent (tenant_id, id)`, so a
   row cannot point at another tenant's parent even if RLS were bypassed.
3. Money and audit tables are append-only (`reject_mutation()` trigger + revoked privileges).
   Corrections are reversal rows, never in-place edits.
4. The runtime role `hrms_app` has `NOBYPASSRLS`, cannot insert tenants (only `provision_tenant()`),
   and cannot write global rule-packs.
5. Every index leads with `tenant_id`.
6. Tenant context must be set **per transaction** with `SET LOCAL` / `set_config(..., true)` — never
   session-level `SET`, which leaks across pooled connections.

## Writing a migration

Every migration that takes a lock on an existing table starts by putting a bound on it, so a
busy table can never be blocked indefinitely and a stuck DDL can never hang a deploy:

```sql
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
```

This is what the migration lint (`npm run db:lint`) enforces. Two of its findings are accepted
in the baseline rather than fixed, and here is the whole story so nobody re-opens it by
accident: `0067_shifts_created_at.sql` was applied to development and to production before it
was linted, and **an applied migration is never edited** - `migrate.mjs` refuses to run on a
checksum mismatch, so editing the file would stop both environments from migrating at all.
The lock it takes is an `ALTER TABLE ... ADD COLUMN` with a default on `shifts`, a table with
a handful of rows, measured as instant. The findings are real as pattern, harmless as
instance, and recorded as known.

## Production notes

- The role that owns `provision_tenant()` must have `BYPASSRLS` (or be superuser). `tenants` uses
  `FORCE ROW LEVEL SECURITY`, so a plain owner would be blocked from inserting with no tenant
  context. On RDS this means running migrations as the master user.
- Run migrations as the owner role; the app connects as `hrms_app` through PgBouncer in
  **transaction** mode, re-issuing `SET LOCAL app.tenant_id` on every transaction.
- `db:verify` should run in CI against an ephemeral Postgres before every deploy.
