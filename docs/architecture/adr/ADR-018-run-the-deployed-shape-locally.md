# ADR-018: Run the deployed shape locally - and what it found

- **Status:** accepted
- **Date:** 18 Dec 2026
- **Relates to:** ADR-013 (the minimum-cost pilot shape), ADR-014 (server-side sessions),
  the master brief's Phase 5 items 3 and 6

## Context

The deployed product is the three built images, the API and the worker as separate
containers, the app role (NOBYPASSRLS) reaching the database through PgBouncer in
transaction pooling mode, a production environment contract of fourteen variables, and
the production authentication path: the browser goes to the identity provider's hosted
UI, comes back with an authorisation code, and the API exchanges it for a token and
creates a server-side session in an HttpOnly cookie.

**None of that had ever been run.** Everything local was the source on the host, the
dev auth mode (the tenant and the user as HTTP headers), and a direct database
connection. The CI that would have caught the difference has never run either: the
commits are local only, there is no remote.

So the code that ships - the image, the migration chain, the pooler, the sign-in
flow - was unexercised code, and the brief's instruction to get as close to
production as possible turned into: **run the deployed shape here.**

## Decision

### 1. There is a local production-shaped stack, and it uses the built images

`infra/docker-compose.local.yml` runs the same images, the same topology and the same
connection path as the Terraform:

```
browser --> web (Next.js production bundle)  :3001
        --> api (NestJS production bundle)   :3000 --> pgbouncer --> postgres
                      worker (the SAME image, another command) --> pgbouncer
```

The differences are three and only three: the database is a container rather than
RDS, the pooler speaks plain Postgres (RDS forces TLS and the local container has no
certificate), and the identity provider is a local stand-in. Everything else - the
production environment contract, the app role through the pooler, the worker as its
own container, the production auth mode - is the deployed shape.

**The one thing the local stack does NOT do is terminate TLS**, and it does not
need to: the URLs are `http://`, but the session cookie is still marked **Secure**
(production mode always marks it), and a browser enforces that on `localhost` -
which is a trustworthy origin - so the browser DROPS it if the stack ever sends it
over a connection that is not secure. The Secure-cookie behaviour is therefore
exercised, not bypassed. The deployed stack terminates TLS at the load balancer,
and the browser's rule is the same there.

`infra/scripts/init-local-stack.ps1` is the one-time setup: the local secrets (in a
gitignored file, because the repository holds no key), the images, a migrated and
seeded database, and the stand-in.

### 2. The identity provider is a stand-in, not a simulator

`tools/oidc-stand-in.mjs` speaks the parts of the protocol the API uses: the hosted
UI, the authorisation code, the PKCE challenge (checked with S256, exactly as the
provider does), the token endpoint, and the JWKS. It mints the token the API expects
(`iss`, `aud`, `sub`, `custom:tenant_id`, `custom:roles`) and the API verifies it
with its own verifier.

`tools/oidc-stand-in-check.mjs` proves that the stand-in is a real provider rather
than a shape: the API's own verifier accepts its token, and refuses a token for
another client, a token signed by another key, an expired token, and a token request
with the wrong PKCE verifier. Ten checks.

`tools/production-signin-check.mjs` then drives the whole path in a browser and
checks the production property that matters: **a request carrying the dev headers is
refused (401)**, because in jwt mode the headers are not an identity.

### 3. The cookie's Secure flag follows the connection - and production is always secure

A browser DROPS a Secure cookie over plain HTTP, so the production auth path could
not run locally at all. The flag now follows the request's actual transport
(`req.secure`, which honours the trusted proxy hop), and **inside production it is
always on**: there is no configuration that can weaken it.

### 4. A fresh database must migrate cleanly, and that is now a check

`db/scripts/fresh-migrate-check.mjs` creates an empty database, migrates it from
zero, and fails if a single migration does not apply. It is in the CI.

## What running the deployed shape found

Three defects that no existing database, no unit test and no local run could see.

### 1. The image could not start at all

The bundle was built with esbuild's `--packages=external`, which externalises every
bare specifier - including the workspace packages, whose package.json points at
**TypeScript sources**. The image's `dist/api.js` therefore imported
`@hrms/payroll-runner` at runtime, Node resolved it to a `.ts` file and refused it:

```
Error [ERR_MODULE_NOT_FOUND]: Cannot find module
'/app/node_modules/@hrms/payroll-runner/src/index.ts' imported from /app/dist/api.js
```

The CI's smoke test would have caught it, and the CI has never run. The first-party
packages are now aliased to their sources so esbuild compiles them into the bundle
(the build asserts that no `@hrms/` import survives), and the image carries **both**
bundles - the API's and the worker's - because the deployed worker runs the same
image with a different command.

### 2. A fresh database could not migrate

Migration `0001_platform.sql` created the `idempotency_keys` table, and migration
`0045_idempotency_keys.sql` created it again with the shape the code actually uses.
Every database migrated before 0045 existed was fine - 0001 did not create the table
yet - so nothing complained. A **fresh** database failed at 0045 with "relation
idempotency_keys already exists", and every migration after it never ran: the rate
limits, the manager scope, the onboarding templates. **A new deployment would have
come up without its rate limits.**

The table now has one owner: 0045. The check above is the guard.

### 3. The deployed pooler listened on the wrong port

The Terraform gives the PgBouncer task a port mapping of 6432 and builds the
application's `DATABASE_URL` with `:6432`. The image reads its listen port from
`LISTEN_PORT`, which defaults to **5432** - and the task never set it. The deployed
pooler would have listened on 5432 while the API's URL pointed at 6432: the API
could never have reached its own database.

`LISTEN_PORT` is now set from the same local the URL uses.

## Consequences

- The deployed shape is now runnable on a laptop, and the sign-in path is proved
  rather than assumed.
- The CI's image smoke test now starts the image with the **production**
  environment contract (fourteen variables) and asserts that the dev headers are
  refused, so the image that ships is the image that was tested.
- The cost of this decision is one more thing to keep in step: the local stack is a
  copy of the deployed shape, and a change to one that is not made in the other is
  now a visible difference rather than a silent one.
