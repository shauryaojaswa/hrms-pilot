# ADR-016: Idempotency keys and rate limits - how they are keyed, and where they live

- **Status:** accepted
- **Date:** 2026-12-18
- **Relates to:** ADR-014 (server-side sessions), the master brief's idempotency and
  rate-limit gates

## Context

Two gates from the master brief were open:

- **Idempotency on retryable mutations.** A payroll run was idempotent by request
  hash and a bank payment by the obligation ledger. Every other mutation - a
  salary version, a bank account, a loan, an attendance import - double-posted on a
  retry. A network flake while saving a salary version must not create two salary
  versions.
- **Rate limits / quotas.** The brief requires them in the security list. Nothing
  stopped one tenant from flooding the payroll endpoint, the most expensive route
  in the system, or a credential-stuffing flood at the sign-in endpoints.

Both were built in one cycle, and both changed shape while they were being built.
The reasons are recorded here, because the shape is not obvious.

## Decision

### 1. The idempotency key is a tenant row, and the claim is committed before the work

`Idempotency-Key` (an HTTP header) plus a SHA-256 over the method, the path and a
canonicalised body. The key and the request hash are stored in
`idempotency_keys`, a tenant-scoped, RLS-protected table.

- The same key with the **same** body replays the **original** response - the same
  status and the same body - and writes nothing a second time.
- The same key with a **different** body is a **409**. A client that reuses a key
  for a different request has a bug, and a silent overwrite would hide it.
- A key whose first attempt is **still in flight** is a **409**, not a second
  execution. The claim is taken with an atomic
  `INSERT ... ON CONFLICT DO NOTHING`, so two concurrent requests cannot both win.
- **No key means no change**: a client that does not use keys behaves exactly as
  before.

### 2. A claim left by a process that died is taken over after two minutes

This was the defect the first implementation had. The claim was committed before
the mutation ran, so a process killed between the two left the row
`IN_PROGRESS` forever - and every later retry of that key was refused with 409.
The one request that most needed retrying was the one that could never be
retried.

A claim older than two minutes is therefore taken over by a request with the same
key **and the same request hash**. Two minutes is comfortably longer than any
protected mutation (all of them finish in milliseconds) and short enough that a
person retrying after a crash is not blocked. The takeover requires the same hash:
a stale key must never be silently reused for a different body.

### 3. The rate limit is keyed by a VERIFIED identity - which means it runs after the tenant guard

The first implementation keyed the limit in middleware, before the identity was
known, reading the `x-tenant-id` / `x-user-id` headers. That is a limit on the
**development** headers, and in `jwt` mode - production - those headers are
ignored. The limiter would have silently degraded to "per IP" for exactly the
production traffic it was meant to protect, and the per-tenant override would
never have applied at all.

So the limit is checked in **two places**:

| Where | What | Keyed by |
|---|---|---|
| Middleware, before the body parser | the sign-in paths (`/auth`, `/session`, `/login`) | the socket's IP |
| The tenant guard, after the identity is verified | every other route | tenant + user |

The IP is the socket address, never a header: behind the ALB every request
arrives with the same `X-Forwarded-For`, and trusting it would put every user in
one bucket.

### 4. The counters live in Postgres, and the tenant's override is read in the same statement

A new paid service (Redis, Kafka) is not allowed without a measured trigger, and
the job queue already lives in Postgres. The counters are one row per
(bucket, key, window), shared by every API task, so two tasks behind the load
balancer see the same budget.

The tenant's own limits are read from `tenants.feature_flags.rate_limits` **in
the same statement that bumps the counter**. The alternative - a separate read,
or a cache - either costs a second round trip on every request or makes the limit
stale for as long as the cache lives. A cached limit is a limit that does not
apply.

### 5. The sign-in bucket is keyed by the CLIENT's address, and that needed one trusted proxy hop

The sign-in paths are the ones worth attacking, and they have no verified
identity yet, so their bucket is keyed by IP. The first implementation took
the **socket's** address and deliberately ignored `X-Forwarded-For`, with the
comment that trusting it would mean "every user shares one bucket".

That comment was backwards, and the behaviour was worse than the comment
claimed:

- the API's security group accepts connections **from the ALB and nothing
  else** (`infra/terraform/vpc.tf`), so every request arrives through the
  load balancer;
- therefore the socket's address is the **ALB's** address, and every client
  in the world shared **one** bucket;
- so one client's credential-stuffing flood would have throttled **every**
  client's sign-in, and "60 a minute" would have been the whole product's
  budget rather than one person's.

The fix is to trust **exactly one** proxy hop (`apps/api/src/common/proxy.ts`,
called from `main.ts` and from the test that proves it). The ALB appends the
address it saw to `X-Forwarded-For`, so the rightmost entry is the real client
and anything a client put in the header itself is ignored - a client cannot
spoof its way into someone else's bucket. One hop, not `true`: `true` would
trust the whole chain, which is what would actually let a client spoof it.

The test proves the property, not just the mechanism: one client's flood of 70
requests is limited, and **another** client's next request is not. That test
failed before the change, for the reason it exists.

### 6. Deny by default, in both directions

- A route with no configured limit still has one.
- A limiter that **cannot** reach its store refuses the request (a 503), rather
  than letting it through unlimited. A control that switches itself off under
  load is not a control.
- The **readiness probe is never rate limited**. A probe that can be throttled
  marks a healthy pod unready exactly when traffic is high.
- The limits are shaped by the pilot, not by a rule of thumb: `auth` is 60 a
  minute per IP because an office of 200 people shares one NAT address; `write`
  is 600 a minute because a person adds employees one at a time on day one;
  `read` is 60,000 a minute because the 300-VU load scenario drives one identity
  at ~8,600 requests a minute and the read path must not be what breaks the
  measurement.

## Consequences

- One extra database round trip per request. **Measured**: the read scenario at
  300 VUs moved from p95 1,571 ms to 2,013 ms (+28 %), throughput 143.8 to
  126.5 req/s (-12 %). The readiness probe improved, because it no longer queues
  behind the traffic it judges (p95 684 ms to 216 ms). The read p95 target is
  missed either way; the limiter changes the size of the gap, not the conclusion.
  The measurement is the worst case for contention, because the harness drives
  every VU with one identity - that part is reasoning, not measurement, and is
  labelled as such in the load report.
- The idempotency key is opt-in, so nothing breaks for a client that does not use
  it - but a client that does not use it still double-posts on a retry. That is
  stated, not hidden.
- The counters are a write on the read path, in a system whose read path is
  already the slowest one. If that ever becomes the binding constraint, the
  trigger for a different store is written down here: a measured read p95 that
  the counter accounts for, on the target environment.
- The rate limiter is a **platform** control, not a tenant control: its counters
  are keyed by an identity and hold no payroll information, so they are read and
  written with the owner role rather than inside a tenant transaction. A tenant
  transaction would cost four round trips for a counter that needs one.
