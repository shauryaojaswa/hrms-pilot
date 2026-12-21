# Load test report — 300 concurrent users

**Date:** 2026-12-17
**Repo state:** commit `ba03641`, working tree dirty (other sessions were editing `apps/api` concurrently).
**Verdict:** the API serves 300 concurrent sessions without 5xx errors in the read and payroll
scenarios, but **does not meet the latency targets at 300 users**: read p95 23.4 s, payroll preview
p95 2.53 s, mixed p95 4.15 s with 2.42 % client timeouts. The main limits are the request-scoped
connection pool (10) and the single Node event loop; the `GET /v1/employees` N+1 amplifies both.

## Configuration

| | |
|---|---|
| API | NestJS, `npx tsx apps/api/src/main.ts`, dev auth (`x-tenant-id` / `x-user-id` / `x-roles`), one process |
| Pool | `PG_POOL_MAX=10` (the default) for every run in this report |
| Database | Postgres 17 in Docker Desktop, host port 55432, shared schema with row-level security |
| Load tenant | `load_tenant` (`d118238c-f79e-488d-bc76-3946852d2ee3`): 300 employees, 600 salary versions, 300 bank accounts, 9,000 attendance days (22 PRESENT + 8 WEEKLY_OFF per employee, Nov 2026), 3 locations (MH, KA, TN-GCC), one dev user |
| Harness | `tests/load/load.mjs` — virtual users, each doing a 1–3 request navigation then a jittered 2.5 s think time. 300 VUs, 30 s ramp, 180 s hold, 10 s warmup excluded |
| Machine | 8 logical CPUs, 7.8 GB RAM, Docker Desktop; 0.2–0.8 GB free RAM during runs. The machine is shared with other sessions and the C: drive was effectively full during the early runs (11 GB were moved to E: mid-session) |

The load model is *sessions*, not a fixed request rate: 300 users with think time still drive
several hundred requests per second. The measured numbers are pessimistic versus production
because API, load generator, Postgres and other sessions share one 8-core / 8 GB machine.

Reproduce with:

```powershell
node tests/load/seed.mjs
.\tests\load\run.ps1 -Scenario read    -Vus 300 -Duration 180 -Pool 10
.\tests\load\run.ps1 -Scenario payroll -Vus 300 -Duration 180 -Pool 10
.\tests\load\run.ps1 -Scenario mixed   -Vus 300 -Duration 180 -Pool 10
```

## Results at 300 VUs (PG_POOL_MAX=10)

| Scenario | RPS | p50 | p95 | p99 | max | Error rate |
|---|---:|---:|---:|---:|---:|---:|
| read-heavy | 37.0 | 3,873 ms | 23,399 ms | 27,445 ms | 29,915 ms | 0 % |
| payroll preview (1 employee) | 76.4 | 1,105 ms | 2,532 ms | 4,843 ms | 5,151 ms | 0 % |
| mixed (85 % read / 15 % preview) | 102.2 | 616 ms | 4,151 ms | 30,330 ms | 33,485 ms | 2.42 % |

Targets: reads p95 < 300 ms, preview p95 < 2 s, error rate < 0.1 %. All three scenarios miss the
read target; payroll misses the 2 s target; mixed misses all three.

### read-heavy

| Endpoint | reqs | p50 | p95 | p99 |
|---|---:|---:|---:|---:|
| `GET /v1/employees?page=1..3&pageSize=50` | 2,256 | 4,363 ms | 26,652 ms | 28,123 ms |
| `GET /health/ready` | 380 | 3,693 ms | 22,467 ms | 26,751 ms |
| `GET /v1/attendance/sheet` | 2,278 | 3,959 ms | 22,410 ms | 26,979 ms |
| `GET /v1/employees/:id` | 2,153 | 4,437 ms | 21,743 ms | 26,962 ms |
| `GET /health` (no DB) | 341 | 7 ms | 70 ms | 522 ms |

Every VU had a request in flight at peak (`peak in-flight=300`), yet only 37 req/s completed.
`/health` stays fast because it never touches the database; every DB-backed route queues together.

### payroll preview

| Endpoint | reqs | p50 | p95 | p99 |
|---|---:|---:|---:|---:|
| `POST /v1/payroll/preview` | 15,273 | 1,105 ms | 2,532 ms | 4,843 ms |

Serial latency for one preview is ~15 ms, so 300 VUs make it ~75–170× slower. A second 300-VU run
was aborted earlier when the API process was terminated mid-run (`EXIT code=-1`, after the DB
container had been restarted by something outside this session); the run above completed with 0 errors.

### mixed

The timeline shows the failure mode clearly: with all 300 VUs ramped the API held ~212 req/s at
p95 ≈ 124 ms for the first 30 s, then degraded monotonically (p95 476 ms → 1.6–2.3 s), and collapsed
to 30 s client timeouts from ~150 s (`p95 33 s`, 494 failures). Failures were almost all
`network:timeout` (client timeout at 30 s) across every DB-backed endpoint. At the end of the run the
API process had exited again.

## The worker drill: killing the worker in the middle of a month

**Harness:** `node tests/load/worker-drill.mjs` (writes `tests/load/artifacts/worker-drill.json`).
The brief asks for "retrying or re-claiming must never duplicate money or artifacts", and a test
cannot prove that on its own: it needs a process that actually dies.

| Step | What happened |
|---|---|
| The month is enqueued | 60 employees, one run |
| The worker is KILLED (not asked to stop) | after 25 employees had been computed |
| The lease expires | 15 s (the drill shortens the lease so the drill does not take five minutes) |
| A new worker claims the job | the expired lease is taken |
| The month finishes | **COMPUTED**, 60 statements, 600 lines, 60 obligations |

The checks:

| Check | Result |
|---|---|
| The run finished | ok |
| One statement per employee | ok (60 statements for 60 employees) |
| One payment obligation per employee | ok (60) |
| No duplicated money line | ok (600 lines) |

**What the drill found.** The first run of the drill failed, and it found a defect that no test
would have: a worker that died left its job `LEASED`, and `claim_next_job` only ever took a job
whose status was `PENDING`. The lease expired and nothing reclaimed it - the month stayed at
COMPUTING for ever, with no error anywhere. The payroll of 200 employees had silently stopped.
The claim now also takes a job whose lease has expired (migration 0029), and the attempts counter
still bounds the retries.
## The fairness measurement

**Harness:** `node tests/load/worker-fairness.mjs` (writes
`tests/load/artifacts/worker-fairness.json`).

The brief asks for per-tenant fairness: one tenant with 5,000 employees must not starve a tenant
with 5. Three tenants with a month each are queued at the same time and the worker is started
once; the measurement watches the order in which they make progress.

| Check | Result |
|---|---|
| Every run finished | ok |
| The tenants interleaved | ok |
| Every tenant started before one finished | ok |

The order the tenants progressed: t0:0 t1:0 t2:0 t0:25 t1:25 t2:25 t0:40 t1:40.

**What the measurement found.** A deferred job kept the `run_at` it was queued with, so the
tenant with the most chunks kept winning the queue: the first tenant ran its whole month before
the second tenant had computed a single chunk. The deferred job now goes to the back of the
queue (`run_at = now()`), and the tenants take turns.
## The reconciliation rehearsal

**Harness:** `node tests/load/reconciliation-rehearsal.mjs` (writes
`tests/load/artifacts/reconciliation-rehearsal.json`).

The pilot's real gate is a parallel run: the client's incumbent payroll next to ours, every
rupee of difference explained and signed off. The rehearsal runs that loop end to end with a
synthetic "incumbent" file, because the loop has to work before the client's data arrives.

| Step | What happened |
|---|---|
| Three employees are paid | a real run, through the API |
| The incumbent file is built | the run's own figures, with one component amount 10,000 paise (Rs 100) lower |
| The file is imported and compared | exactly one difference |
| The difference is classified | RULE, with a note, and the note is kept |
| The report is signed | the hash changes when the classification changes |

| Check | Result |
|---|---|
| One difference found | ok |
| It is the difference we made | ok (10,000 paise, to the paisa) |
| The classification is recorded | ok |
| The report is signed | ok |

### Two cycles

The gate is "two parallel cycles finish with **zero unexplained differences**". The rehearsal runs the
cycle twice: the second import brings the same file, the same one difference comes back, it is
classified again, and nothing is left unexplained.

| Check | Result |
|---|---|
| One difference found | ok |
| It is the difference we made (to the paisa) | ok |
| The classification is recorded | ok |
| The report is signed | ok |
| **No unexplained differences across the two cycles** | ok (0 unexplained) |
**What the rehearsal changed.** The comparison reported every component our run has and the
incumbent's file does not, which buried the one difference that mattered in 25 others. The file
now defines the scope: a component the incumbent did not report cannot be compared, and the
totals (gross and net) always are.
## The pilot vertical slice, 200 employees

**Date:** 2026-12-17 (the run that produced `tests/load/artifacts/pilot-run.json`)
**Harness:** `node tests/load/pilot-run.mjs --employees 200` - one tenant, one API process,
Postgres 17 in Docker (host port 55432), the same machine as the load tests above.

This is the Phase 2 gate that can be measured without a human: **200 employees arrive through
the API, the month is run, approved by a second person, locked and turned into a bank file -
and every step is timed.**

| Step | What happened | Time |
|---|---|---|
| Import | 200 employees, 200 salary versions and 6,000 attendance days from a 6,000-row CSV | 8843 ms |
| Bank accounts | 200 accounts created and 200 approved (a second person each time) | 3448 ms |
| Payroll run | enqueued, then computed by the worker in bounded chunks of 25 | 64 ms + **6283 ms** |
| Approval | a second user, after acknowledging the warnings (TDS_INPUT_MISSING, BONUS_DAYS_UNKNOWN) | 109 ms |
| Lock | the run frozen | 97 ms |
| Bank file | 200 payment lines, control total 468463267 paise | 379 ms |
| **Total** | the whole cycle | **19222 ms** |

The money has to add up, and it does:

| Check | Result |
|---|---|
| One statement per employee | ok (200) |
| The statements add up to the run | ok (gross 525833267, net 468463267 paise) |
| The bank's control total is the net | ok |
| Every statement has lines | ok (1851 lines) |
| Every line has a trace | ok (1851 traced) |

**What this does not prove.** The worker path IS what was measured: the run is enqueued,
computed in chunks of 25 employees, and finalised only on the last chunk. What is not measured
is a worker under load with several tenants at once, and a run that fails halfway and is
resumed.
The CSV carried no TDS declarations, so every employee raised `TDS_INPUT_MISSING`, and no
establishment type was given, so `BONUS_DAYS_UNKNOWN` was raised as well: both were
acknowledged by the approver rather than assumed away. The bank file layout is our own CSV
layout - no bank has confirmed it (see `docs/compliance/FILE-FORMAT-VALIDATION.md`).
## Bottlenecks (with evidence)

### 1. One pool connection is held for the whole request, and the pool is 10

`DatabaseService.withTenant` (`apps/api/src/db/database.service.ts:57-81`) takes a client, runs
`BEGIN`, `set_config('app.tenant_id', …, true)`, the handler, `COMMIT`, and only then releases it.
A request therefore occupies a pool slot for its entire wall time, including JSON mapping and
engine compute. `pg_stat_activity` sampled during the read run showed exactly **10 `hrms-api`
connections, 8 of them `idle in transaction`** while 300 VUs were in flight. With a service time of
~70 ms for a list request, 10 slots cap that endpoint near 140 req/s; the measured 37 req/s means
the per-request service time under contention is ~270 ms. Queueing, not query cost, makes p50 3.9 s.

### 2. `GET /v1/employees` is an N+1 (51 queries per page)

`EmployeesService.list` (`apps/api/src/employees/employees.service.ts:41-49`) runs the count and the
page query, then calls `mapEmployee` for every row, and `mapEmployee`
(`employees.service.ts:248-278`) issues one `employee_bank_accounts` query **per employee**. One
page of 50 = 1 count + 1 page + 50 bank queries = **51 round trips in a single transaction**. The
`Promise.all` over those rows also runs queries concurrently on one `pg` client, which is invalid
usage and produces the runtime warning `Calling client.query() when the client is already executing
a query is deprecated`. Measured serially: list 73 ms vs employee detail 7 ms (10×). `EXPLAIN`
shows the count (0.7 ms) and page (1.7 ms) queries are cheap and the per-employee bank lookup is
0.2 ms — the cost is round trips and pool hold time, multiplied by 300 users.

### 3. Payroll preview is CPU-bound on the single event loop

`PayrollService.preview` (`apps/api/src/payroll/payroll.service.ts:86-91`) does a tenant
transaction for rule packs, another for snapshot assembly, then runs `computePayrollRun`
synchronously. During payroll load the API process used **4–6 CPU-seconds per 6 s wall** (i.e. ~100 %
of one core) while the Postgres container spiked to **189 % CPU**. The engine is fast serially
(~15 ms for one employee), but all previews for all 300 users share one thread, so p95 grows to
2.5 s and p99 to 4.8 s. Each preview also acquires the pool **twice**, doubling the pressure from
bottleneck 1.

### 4. Readiness shares the tenant pool

`GET /health/ready` calls `DatabaseService.ping()`, which takes a connection from the same 10-slot
pool. Under read load it had p95 22.5 s while `/health` (no DB) stayed at 70 ms. A readiness probe
can therefore time out and mark a healthy pod unready exactly when traffic is high.

### 5. Every request pays BEGIN / set_config / COMMIT round trips

`withTenant` issues three statements around the handler's work. Without PgBouncer, each of those is
a real round trip on the request's only connection. This is small per request but is pure pool-hold
time when the pool is the constraint.

### Environment caveat

The machine ran at 0.2–0.8 GB free RAM with other sessions active; two runs had the API process
terminated mid-flight (exit code -1, no JS stack trace) and the Postgres container was restarted once
by something outside this session. The C: drive was also effectively full (0.1 GB) until 11 GB were
moved to E: mid-session. These events affect *stability*, not the latency conclusion: the runs that
completed did so with 0 % server errors and multi-second queueing at 300 VUs.

## Recommended fixes, in priority order

1. **Put PgBouncer (transaction mode) in front of Postgres and raise `PG_POOL_MAX` (e.g. 10 → 50).**
   Evidence: 10 pool slots were saturated with 300 in-flight requests and p50 was pure queueing.
   The app already sets the tenant with `set_config(..., true)`, which is transaction-local, so it is
   PgBouncer-transaction-mode safe. Keep the Postgres backend count bounded (default
   `max_connections` is 100) rather than raising the pool alone.
2. **Fix the N+1 in `EmployeesService.list`.** Load bank accounts for the whole page in one query
   (`WHERE tenant_id=$1 AND employee_id = ANY($2::uuid[])`) or a `LEFT JOIN LATERAL`, group in JS,
   and stop issuing concurrent queries on one client. Evidence: 51 queries per page, list 10× the
   latency of detail serially, and the pg concurrency warning. This cuts pool-hold time for the most
   common endpoint by roughly an order of magnitude.
3. **Get payroll compute off the request thread.** Run `computePayrollRun` in a `worker_threads`
   pool (or a separate worker process), and cache `rulePacks.effective()` per tenant with a short
   TTL instead of one DB transaction per preview. Evidence: API at ~100 % of one core, preview
   p95 2.5 s at 300 VUs vs 15 ms serial. Also cap concurrent previews per instance so a compute
   burst cannot starve all other routes.
4. **Give `/health/ready` a dedicated connection (or a short timeout and its own tiny pool).**
   Evidence: readiness p95 22.5 s while liveness stayed at 70 ms.
5. **Index and trim the employees list.** Add `employees (tenant_id, created_at DESC)` for the
   `ORDER BY created_at DESC LIMIT/OFFSET` sort and avoid `count(*)` per page (window function or
   cached total). `EXPLAIN` shows a Seq Scan + top-N sort per request; negligible at 300 rows, a full
   sort per page at 100k+.
6. **Scale horizontally.** Both dominant limits (one event loop, one pool) are per process. Several
   API replicas behind a load balancer multiply capacity linearly; fix 1–3 first so each replica is
   efficient.
7. **Reduce statements per transaction.** Fold `set_config` into the first real query where the
   driver allows it, and keep transactions to read paths that genuinely need one.

## Highest sustained concurrency

**This machine cannot serve 300 users within the latency targets.** It sustains 300 *sessions*
without server errors in the read and payroll scenarios, but at multi-second latencies. A read
sweep brackets the breaking point:

| VUs | RPS | p50 | p95 | worst-endpoint p95 | Error rate | Read target |
|---:|---:|---:|---:|---:|---:|---|
| 30 | 22.5 | 23 ms | 161 ms | 196 ms | 0 % | **PASS** |
| 100 | 51.8 | 25 ms | 4,107 ms | 4,283 ms | 0 % | FAIL |
| 300 | 37.0 | 3,873 ms | 23,399 ms | 26,652 ms | 0 % | FAIL |

So the highest concurrency that met the read target on this machine was **30 virtual users**
(p95 196 ms), and it breaks between 30 and 100. Even at 100 VUs the first 20 s served ~75 req/s at
p95 49 ms before the queue built, i.e. the capacity exists briefly but the pool/event loop cannot
sustain it.

Two 100-VU mixed runs were also attempted; both were aborted seconds after start when the
environment killed the process tree, so they produced no artifact and are not counted.

The numbers are pessimistic versus production: API, load generator, Postgres, a Next dev server and
a Playwright suite all shared this 8-core / 8 GB machine, and free RAM stayed at 0.2–1.3 GB.

---

## Pool 50 re-measurement (2026-12-18)

**Repo state:** commit `6d45761` area, read scenario only, one scenario at a time.
**Change since the report above:** the `GET /v1/employees` N+1 is fixed (one bank query and one
salary query for the whole page, not one per row), and the pool was raised from 10 to 50.

| | |
|---|---|
| Scenario | read, 300 VUs, 30 s ramp, 180 s hold, 10 s warmup excluded |
| Pool | `PG_POOL_MAX=50` |
| Window | 200 s |
| Requests | 28,769 |
| Throughput | 143.8 req/s |
| p50 / p95 / p99 / max | 768 / 1571 / 2089 / 2527 ms |
| Errors / client errors / timeouts | 0 / 0 / 0 |
| Peak in flight | 214 |

| Endpoint | reqs | p50 | p95 | p99 |
|---|---:|---:|---:|---:|
| `GET /v1/employees` | 8,656 | 899 ms | 1804 ms | 2178 ms |
| `GET /v1/employees/:id` | 8,512 | 777 ms | 1597 ms | 2018 ms |
| `GET /v1/attendance/sheet` | 8,772 | 716 ms | 1569 ms | 1971 ms |
| `GET /health/ready` | 1,386 | 282 ms | 684 ms | 952 ms |
| `GET /health` | 1,443 | 54 ms | 110 ms | 154 ms |

**Against the targets:** error rate 0.000 % **PASS** (< 0.1 %). Read p95 1571 ms **FAIL**
(< 300 ms). Raising the pool 10 -> 50 moved read p95 from 23,399 ms to 1571 ms - a ~15x
improvement - and throughput from 37 to 144 req/s. It did not reach the target.

### Serial latency (no contention, same build)

25 sequential requests per endpoint against one API instance, pool 50:

| Endpoint | p50 | p95 |
|---|---:|---:|
| `GET /v1/employees` (page of 50) | 29.7 ms | 41.1 ms |
| `GET /v1/employees/:id` | 11.4 ms | 16.1 ms |
| `GET /v1/attendance/sheet` | 8.3 ms | 10.3 ms |
| `GET /health/ready` | 2.9 ms | 4.1 ms |
| `GET /health` | 1.7 ms | 2.1 ms |

**This is the important number.** The queries are cheap: a 50-employee page costs ~30 ms serially,
not ~900 ms. The gap between 30 ms serial and 768 ms p50 under 300 VUs is
queueing and CPU contention on a shared 8-core / 8 GB box, not query cost. The N+1 fix removed the
per-row round trips; what remains is the single event loop and the pool hold time per request.

### Readiness no longer shares the tenant pool (fixed after this run)

The run above still shows `GET /health/ready` at p95 684 ms while liveness stayed at
110 ms - bottleneck 4 in this report, reproduced. `DatabaseService` now has a dedicated
2-slot probe pool with a 2 s connection timeout, so a probe cannot queue behind the traffic it is
supposed to judge. `apps/api/test/readiness-pool.integration.test.ts` proves it: with every tenant
pool slot held open by a real in-flight transaction, readiness still answers 200 in under 2 s,
while a control tenant request demonstrably does queue. The load numbers above predate that fix;
the next read run will carry it.

### Honest conclusion

The read p95 < 300 ms target is **not met at 300 VUs on this machine**, and this report does not
claim otherwise. The target is defined for the target environment (ADR-013 pilot shape on AWS),
which has not been deployed - no credentials, no domain. What is measured and true: zero errors at
300 concurrent sessions, ~144 req/s sustained, cheap queries serially, and a readiness probe that
no longer fails under load. Closing the latency gate needs either the deployed environment or
horizontal replicas plus PgBouncer - both already listed as recommendations above, neither
available to measure today.

### Variance at pilot scale (18 Dec 2026)

The new per-employee variance endpoint materialises one row per employee per component.
At pilot scale (200 employees x 15 components = 3,000 rows per run, 6,000 lines across the
two runs) the first implementation issued one INSERT per row inside a single transaction:

| Read | One INSERT per row | One batched INSERT |
|---|---:|---:|
| First (materialises 3,000 rows) | 4,090 ms | **655 ms** |
| Second | 3,308 ms | **153 ms** |
| Third | 3,486 ms | **197 ms** |

Same N+1 shape as the employee list, same fix: one statement over `unnest(...)`. The upsert
also became `ON CONFLICT DO NOTHING` - the money columns are immutable by trigger and
`payroll_lines` is insert-only, so the first materialisation of a
(run, previous run, employee, component) is authoritative and a re-read must never try to
change a recorded amount.

### The rate limiter on the request path (18 Dec 2026)

The limiter counts one request per identity in the database, so it costs one round trip on every
request. The same scenario, the same machine, the same 300 VUs:

| | Before the limiter | With the limiter | Change |
|---|---:|---:|---|
| Requests | 28,769 | 25,290 | -12 % |
| Throughput | 143.8 req/s | 126.5 req/s | -12 % |
| p50 | 768 ms | 1088 ms | +42 % |
| **p95** | **1,571 ms** | **2013 ms** | **+28 %** |
| p99 | 2,089 ms | 2397 ms | +15 % |
| max | 2,527 ms | 3481 ms | +38 % |
| Errors / timeouts | 0 / 0 | 0 / 0 | - |

**The readiness probe got better, not worse:** `/health/ready` p95 fell from 684 ms to 216 ms and p50 from 282 ms to 123 ms, because it now has its own
pool instead of queueing behind the traffic it was judging.

**The cost is stated, not hidden.** A rate limiter is required by the brief, and it is worth 28 %
on a read path that already misses its target by a factor of five. Two honest caveats:

- This is the WORST case for the limiter's contention, because the harness drives all 300 VUs with
  ONE identity, so every request serialises on one counter row. With 300 distinct users - what a
  real 300-user session looks like - there are 300 rows and no such contention, and the extra cost
  is the round trip alone. **That is reasoning, not a measurement**, and it is labelled as such.
- The read target is missed either way. The limiter does not change that conclusion; it changes the
  size of the gap.

Artifact: `tests/load/artifacts/read-300-pool50-20261218-113545.json`.

## Phase 5 drills (2026-12-18)

Commit: `c2ce66b` (working tree adds the drill scripts under `tests/load/`).
Environment: same as above — Postgres 17 in Docker on :55432, API one process,
`PG_POOL_MAX=20` for the chaos drills, 8-core / 8 GB shared machine.

### Duplicate device push
Harness: `node tests/load/duplicate-device-push.mjs`.
Result: PASS — first push inserted 1 punch, second push deduped 1, 1 punch in DB.

### Database timeout
Harness: `node tests/load/db-timeout.mjs`.
Result: PASS — baseline 200, max 4009 ms vs 4000 ms client timeout (no hang),
all 5 requests failed cleanly, recovered to 200 after the lock was released.

### Deploy during a payroll run
Harness: `node tests/load/deploy-during-payroll.mjs`.
Result: PASS — killed after 25 employees, run finished COMPUTED,
40 statements / 40 distinct employees / obligations, 0 duplicate lines.

### Noisy neighbour
Harness: `node tests/load/noisy-neighbour.mjs` (30 quiet VUs browsing, 120 noisy VUs
flooding payroll previews, 60 s, single API process).
Result: **PASS** - quiet tenant read p95 **1209 ms** (target < 2000 ms), 0 timeouts,
0 refusals; noisy tenant **7,337 served** previews, 0 refusals, p95 1,378 ms. (These are the
values in the committed `noisy-neighbour.json`, 18 Dec 2026; an earlier revision of this report
printed 1,105 ms and 7,737 previews from a run that is not in the repository.)

The first measurement of this drill FAILED on this machine: quiet tenant read p95
4406 ms (target < 2000 ms), 0 timeouts, with the same shape of traffic. The
difference is a change in the product, not in the drill: the payroll run now
YIELDS between employees (`computePayrollRunAsync`, proved by
`packages/payroll-engine/test/yielding-run.test.ts` - 5/5, identical results,
totals, warnings, blockers and run hash). One tenant's flood no longer holds
the event loop long enough to slow another tenant's reads.

**A correction this cycle made to the drill itself, and it matters.** The drill counted
5xx and timeouts but not 4xx, so a flood of 429s looked like a clean pass - and it was
one: with the limiter counting payroll previews at 30 a minute for one identity,
**26,922 of the noisy tenant's 26,982 requests were refusals**, and the flood never
reached the engine. The drill was measuring the rate limiter and calling it fairness.
Now the noisy tenant is given its own high limit (a tenant's own override, ADR-016) so
the flood is really served, the drill counts refusals as well as errors, and it FAILS
if the flood was not served. With the flood really served (7,337 previews in the committed
artifact), the quiet tenant's p95 is 1,209 ms - still under the 2,000 ms target, and now it
means something.

Caveat that stays: the drill runs on a shared 8 GB box with the API, Postgres
and the load generator on the same machine, so the absolute numbers are
pessimistic versus production. The comparison that matters is before/after on
the same box.
