# ADR-019: One operator, many companies

- Status: accepted
- Date: 2026-12-23
- Applies to: `db/migrations/0074_platform_operators.sql`, `0075_platform_operator_indexes.sql`,
  `0076_users_operator_id_guard.sql`, `apps/api/src/operator/**`, `apps/api/src/platform/**`,
  `apps/api/src/auth/auth.controller.ts`

## Context

The product was built for one company per account: a user row belongs to exactly one
tenant, `users.id` IS the Cognito subject, the session carries one tenant id, and no API
provisions a tenant. An owner who runs payroll for several client companies therefore had
no way to work: N companies meant N logins and an ops script per company.

Three shapes were possible:

1. **One tenant, many legal entities.** All companies inside one RLS boundary. Every
   per-tenant setting (documents, feature flags, rule packs, settings) would have to become
   per-entity, and one company's data would sit in the same boundary as another's. The
   owner chose against it.
2. **A second identity system** (an operator directory with its own tokens). Clean, and
   twice the surface to secure.
3. **A platform operator who enters a company as an ordinary tenant user.** One operator
   record, and one ordinary `users` + `memberships` row per company it may enter, so
   inside a company nothing is special: the same roles, the same scope resolution, the
   same row-level security.

## Decision

Option 3.

- `platform_operators` and `operator_tenant_access` are the platform's own registry. They
  carry no tenant context by design, they have RLS **enabled and forced with no policy**,
  and the app role holds **no privilege** on them at all. They are reachable only through
  narrow `SECURITY DEFINER` doors (`app_operator_by_sub`, `app_operator_of_user`,
  `app_operator_tenants`, `app_operator_tenant_user`, `app_operator_bind_tenant`,
  `app_operator_last_tenant`, `app_operator_set_last_tenant`), each answering one question,
  each not executable by PUBLIC.
- A tenant user row is bound to its operator by `users.operator_id`, and **only the bind
  door may write it**. A column-level `REVOKE` cannot express that - the app role holds the
  table-level privilege, which implies the column - so 0076 enforces it with a trigger that
  refuses any change to the column unless the transaction carries the flag the door sets.
- There is deliberately **no endpoint that creates an operator**. An operator is the only
  identity that can create companies, so it is created by an ops script with the owner
  connection (`db/scripts/create-platform-operator.mjs`).
- A company switch is a **server-side re-bind of the session**: `POST /v1/auth/switch-tenant`
  verifies access, destroys the old session, issues a new one bound to the target company,
  and writes an audit row in **both** companies. The tenant id in the body is a request,
  never an identity; a company the operator may not enter is a 403, never a redirect.
- The landing company at sign-in is the one the token names if the operator may enter it,
  otherwise the last one used, otherwise the first.

## Consequences

- The tenant side of the product is untouched: an operator inside a company is an ordinary
  tenant user with a membership.
- `db:verify` grew from 224 to 265 checks and still passes; the registry tables are
  asserted to have no policy and no app privilege, and the doors are asserted to be
  `SECURITY DEFINER`, not PUBLIC-executable and executable by the app role.
- A session still freezes its roles for eight hours (unchanged), and a switch creates a new
  session, so a switch is also the way to pick up a role change.
- The platform surface is rate limited per operator (30 a minute) because it is not behind
  the tenant guard and therefore not covered by the guard's limiter.

## Alternatives rejected

- **A tenant-scoped `operator_tenant_access`** (readable by the tenant it names): it would
  tell every company which operators hold access to it, for no product reason.
- **Letting the app role write `users.operator_id`**: any tenant-side bug could make a user
  an operator, and an operator can create companies.
- **Client-supplied tenant id on every request** (a header switch): the guard would have to
  trust a header in production, which is exactly what the tenancy rules forbid.
