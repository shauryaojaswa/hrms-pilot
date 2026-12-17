# ADR-014: Server-side sessions in Postgres, not in process memory

- Status: accepted
- Date: 2026-12-17
- Applies to: `apps/api/src/session/**`, `db/migrations/0022_identity_sessions.sql`

## Context

The identity flow replaced the pasted-JWT development login with a Cognito
hosted-UI authorisation-code flow (PKCE, S256) and an HttpOnly session cookie.
The first implementation kept two maps in the API process: the live sessions
and the pending authorisation requests.

That is wrong for the deployment shape we actually have, and wrong for two
reasons that only show up in production:

1. **The API runs as more than one task.** The load balancer distributes
   requests across tasks. A session created on task A is invisible to task B,
   so with two tasks roughly half of all requests after a login would fail with
   a 401 - and it would look like a random, intermittent authentication
   fault, not a configuration mistake.
2. **A deploy destroys every session.** The map dies with the process, so every
   user is signed out on each rollout.

The same argument applies to the pending authorisation request: the browser
starts the flow on one task and the callback can land on another, so the PKCE
verifier would not be found and the sign-in would fail at random.

The stateless alternative was considered and rejected: a cookie that carries
the whole tenant context signed with HMAC needs no server state at all, but it
cannot be revoked. For a payroll product, "this person was removed from
Cognito five minutes ago and still holds a valid session" is not acceptable,
and a server-side row can be deleted the moment the account is closed.

## Decision

Sessions and pending authorisation requests live in Postgres, and the
database enforces who may see them.

- `app_sessions`: one row per signed-in browser. The cookie carries an opaque
  256-bit session id and a signed expiry; the row carries the tenant id, the
  user id and the role list.
- `oauth_auth_requests`: one row per pending authorisation request, keyed by
  the `state`. The verifier is consumed exactly once (`DELETE ... RETURNING`),
  so a state can never be replayed and two racing callbacks cannot both
  succeed.

The visibility rule for identity rows is deliberately **not** the tenant rule:

> A session id IS the credential. The app role may read exactly the row whose
> id it presents, and no other row. A tenant context is never enough to read a
> session, and a session id never exposes anything else.

Row-level security expresses this directly:

```sql
CREATE POLICY app_sessions_select ON app_sessions
  FOR SELECT USING (session_id = app_current_session());
CREATE POLICY app_sessions_insert ON app_sessions
  FOR INSERT WITH CHECK (tenant_id = app_current_tenant());
```

`app_current_session()` is `NULLIF(current_setting('app.session_id', true), '')`:
with no identity setting in the transaction every statement sees zero rows.
The transaction-local setting is set by `DatabaseService.withIdentity()` and
`withTenantIdentity()` on the same pooled connection, so a connection can never
carry an identity into the next request.

Two consequences worth writing down:

- **Creating a session needs both settings.** The INSERT policy wants the
  tenant; the `RETURNING` clause re-checks the SELECT policy, which wants the
  session id. A row the caller may not read cannot be returned, so the caller
  has to be the identity it just created. This is why
  `withTenantIdentity()` exists.
- **Logging out deletes the row**, so the session dies on every task at once,
  not just in the browser that asked.

## Consequences

- A session lookup is one indexed primary-key read on a small table. It is on
  the request path, so it is measured with the rest of the request path
  (`docs/performance/LOAD-TEST-REPORT.md`).
- The identity tables carry no payroll data: a tenant id, a user id and a role
  list. `db/scripts/verify-rls.mjs` checks them separately from the
  tenant-scoped tables, with their own isolation assertions, so the tripwire
  on the tenant-table count still catches every ordinary tenant table.
- Role changes and offboarding take effect when the session is destroyed; a
  role change is otherwise frozen for the life of the session (8 hours by
  default). The Cognito claims are read once, at sign-in.
- The signing secret is read from `SESSION_SECRET` and has **no default in
  production**: the process refuses to start without it. A shared, published
  fallback secret would let anyone who has read the source forge a cookie.
- The web app and the API live on sibling hosts, so the cookie is issued for
  their shared parent domain (`COOKIE_DOMAIN`, e.g. `.hrms.example.com`).
  Without it the web app never sees the cookie and the sign-in loop never
  ends.
