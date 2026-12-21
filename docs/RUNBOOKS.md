# Runbooks - what to do when it breaks

These are the four procedures the brief names: an incident, a payroll that has to be resumed, a
rule pack that has to be rolled back, and a tenant that has to be onboarded. They are written for
the person on call, on the deployed stack, at 9am on a month-end morning.

Every command here is one that exists in this repository or one that AWS provides. Nothing here
is aspirational: if a command is not in this file, it has not been run.

**Before you start.** The three commands that answer "what is actually broken":

```sh
# 1. The whole stack, through five independent doors.
node tools/deployed-check.mjs

# 2. What ECS says about each task.
aws ecs describe-services --cluster hrms-prod-cluster --services api worker web pgbouncer \
  --query 'services[].[serviceName,runningCount,desiredCount,deployments[0].rolloutState]' --output table

# 3. The API's structured log - one JSON object per line, with the request id.
aws logs tail /ecs/hrms-prod/api --since 30m --format short
```

`deployed-check` names the failing door: the edge, the origin, the services, the database, the
identity, the behaviour, or the agent-facing surface. Start there and trust it before you trust
your own reading of the symptom.

---

## 1. Incident runbook - the stack is unhealthy

### 1.1 Which door is closed?

`deployed-check` prints one line per check and the section it belongs to. That section IS the
diagnosis:

| Failing section | What it means | Go to |
|---|---|---|
| 1. THE EDGE | CloudFront is not answering, or is answering 5xx | 1.2 |
| 2. THE ORIGIN | The load balancer cannot reach the API target | 1.3 |
| 3. THE SERVICES | A task is not running, or is pending a deploy | 1.4 |
| 4. THE DATABASE | The schema, the roles, or the isolation proof | 1.5 |
| 5. THE IDENTITY | Cognito, the client, or the callback URL | 1.6 |
| 6. THE BEHAVIOUR | The stack is up but refusing | 1.7 |
| 7. THE AGENT SURFACE | The stack is fine; a non-browser reader is not being served | 1.8 |

### 1.2 The edge is broken

The CloudFront distribution points at the load balancer. Check both:

```sh
aws cloudfront list-distributions --query 'DistributionList.Items[0].[DomainName,Status,LastModifiedTime]' --output table
# then ask the ORIGIN directly - the ALB's own name, no edge in front:
aws elbv2 describe-load-balancers --query 'LoadBalancers[0].DNSName' --output text
```

If the origin answers and the edge does not, it is CloudFront. If the origin does not answer
either, it is 1.3.

### 1.3 The origin cannot reach the API

```sh
aws elbv2 describe-target-health --region ap-south-1 --target-group-arn <api target group arn> \
  --query 'TargetHealthDescriptions[].[Target.Id,TargetHealth.State,TargetHealth.Reason]' --output table
```

Three reasons it happens, in the order they occur:

1. **The task is gone.** A deploy that failed to start leaves a task that never ran. Check 1.4.
2. **The security group changed.** The API's security group accepts traffic only from the load
   balancer. A hand-edited rule breaks it. The Terraform is the truth:
   `terraform plan` in `infra/terraform` and look for a diff on `aws_security_group`.
3. **The database is unreachable from the task.** The API's task is healthy but the DB is not.
   That is 1.5, and it presents here.

### 1.4 A task is not running

```sh
aws ecs describe-tasks --cluster hrms-prod-cluster \
  --tasks $(aws ecs list-tasks --cluster hrms-prod-cluster --desired-status STOPPED --query 'taskArns' --output text) \
  --query 'tasks[].[lastStatus,stoppedReason,containers[0].exitCode]' --output table
```

| `stoppedReason` | What it means | What to do |
|---|---|---|
| `Essential container in task exited` | the process crashed | read the log for that task: `aws logs tail /ecs/hrms-prod/api --since 15m` |
| `OutOfMemoryError` | the task hit its memory limit | see 1.4.1 |
| `CannotPullContainerError` | the image tag does not exist in ECR | the tag in `envs/prod.tfvars` was not pushed |
| `ResourceInitializationError` | the environment contract is incomplete | the task needs its fourteen variables; a missing one fails here |

**1.4.1 Out of memory.** The export is bounded at 2,000 employees and refuses above it
(`HRMS_MAX_EXPORT_EMPLOYEES`), so the export is not the cause. Check what is holding memory: a
long-lived request, or a task that never released its pool connections. Restart the task and
watch it: `aws ecs start-task --cluster hrms-prod-cluster --task-definition <api task def>:<revision>`.

### 1.5 The database is the problem

Run the isolation proof from INSIDE the VPC - it is a one-off task, and the database has no
public endpoint:

```sh
.\infra\scripts\run-db-task.ps1 -Command 'node db/scripts/verify-rls.mjs'
```

| What it says | What it means |
|---|---|
| the schema is behind | a migration did not run: `.\infra\scripts\run-db-task.ps1 -Command 'node db/scripts/migrate.mjs'` |
| the app role can log in but is not a plain role | `.\infra\scripts\run-db-task.ps1 -Command 'node db/scripts/ensure-app-role.mjs'` |
| a tenant sees another's rows | **stop.** This is a data-isolation failure. Take the API out of service, then call the product owner |
| the database is out of CPU or storage | see the alarm table in `docs/SUPPORT-OWNERSHIP.md` |
| the database is **unreachable** | every signed-in user gets `503 the session store is unavailable`. **That is a server failure, not a signed-out user** - retry, and do NOT send anyone to the sign-in page. Before this was fixed the outage was reported as a 401, and the web app's 401 handler sent every user through Cognito again: a database that was briefly down signed the whole product out (19 December, 08:52:56 - 08:53:21) |

### 1.6 The identity is broken

```sh
aws cognito-idp describe-user-pool --user-pool-id <pool id> --query 'UserPool.[Status,Domain,LastModifiedDate]' --output table
aws cognito-idp describe-user-pool-client --user-pool-id <pool id> --client-id <client id> \
  --query 'UserPoolClient.[ClientName,CallbackURLs,ExplicitAuthFlows,SupportedIdentityProviders]' --output table
```

The sign-in URL must redirect to the Cognito hosted domain, and the callback must name the
**deployed** origin - a placeholder callback is the single most common cause of "the sign-in
loops back to the login page".

### 1.7 The stack is up but refusing

| Symptom | Cause | Action |
|---|---|---|
| 401 on every request | no session, or the session expired | normal - the API is deny-by-default. A signed-out browser gets 401 by design |
| 401 `no_session` | the browser had no cookie | see 1.7.1. The message names the real problem: a browser holds no token, and the cookie is its only credential |
| **503 `the session store is unavailable`** | **the database could not be reached** | **this is NOT a signed-out user. Retry. Do NOT send anyone to the sign-in page** - a store that cannot be reached is a server failure, and treating it as an authentication failure signs every user out at once (that is what happened on 19 December) |
| 401 `missing_header` | an API client sent no `Authorization` header | a bearer client must send one; a browser never does |
| 403 with a role name | the signed-in user's role is missing | a role change, not a fault: bind the role in the tenant admin screen |
| 429 `rate_limit_exceeded` | the quota is spent | the `Retry-After` header says how long to wait. Do NOT retry in a loop |
| 5xx with a request id | the server failed | the same request id is in the API log with the stack trace |

**1.7.1 The browser lost its session cookie.** The session lives in an HttpOnly cookie called
`hrms_session`, host-only, `Secure`, `SameSite=Lax`, eight hours. Check, in the browser's
network panel, whether the request carries a `Cookie` header at all:

- **The request carries no `Cookie` header** - the browser dropped it. Look for a `Set-Cookie`
  on the response that overwrote it, and check the cookie's `Path` and `Domain`. The cookie is
  set with `Path=/` and no `Domain`, so it is host-only: a web app and an API on different
  hostnames cannot share it, which is why this deployment serves both from one hostname.
- **The request carries the cookie and the API still says `no_session`** - the cookie was signed
  with a different secret than the API is using, or the session row was revoked. The row is
  revoked by a sign-out, and by nothing else.

### 1.8 Only the agent-facing surface is broken

Section 7 of `deployed-check` covers what a reader with no JavaScript sees. A failure there
means the server-rendered text, the Markdown answers, or the discovery documents are wrong - not
that the product is down. The most common cause is a build where the middleware is missing from
the image.

---

## 2. Payroll resumption runbook - a run failed

**The rule that makes this safe: a failed run is RESUMED, never re-created.**

A run's input is frozen into a manifest and its request is hashed. Re-sending the same request
replays the same result; a second run for the same period and entity is refused. That is why
resumption cannot double-pay anybody.

### 2.1 Read what happened

```sh
# The run summary: status, blockers and warnings. The response is { run, results, lines,
# statements }, and `run` has NO failureReason field.
curl -s -H "Cookie: hrms_session=$SESSION" https://<host>/v1/payroll/runs/<runId> | jq '.run | {runId,status,blockers,warnings}'

# The worker log for the attempt - it says why the chunk failed.
aws logs tail /ecs/hrms-prod/worker --since 1h --format short | grep -i "<runId>"
```

A run that fails carries `status: FAILED`; the reason is stored in `payroll_runs.failure_reason`
by the worker and is not part of the API response (the `RunSummary` DTO has `blockers` and
`warnings`, not `failureReason`). If you need the stored reason rather than the log, query it from
the db-tools task:
`SELECT status, failed_at, failure_reason FROM payroll_runs WHERE id = '<runId>';` (The state is allowed by the `payroll_runs_status_check`
constraint; if a failure could not be recorded, the constraint refused the write and the run
would have sat in `COMPUTING` forever - that is fixed, and `0048_payroll_run_failed_status.sql` is
the fix.)

### 2.2 Resume it - the same request, the same key

The worker retries on its own: `WORKER_MAX_ATTEMPTS` (default 5) requeues the job until the
attempts run out, and only then marks the run `FAILED`. So most failures never need a human.

When the run is `FAILED`, resume it by re-sending **the same request with the same
`Idempotency-Key`**:

```sh
curl -s -X POST https://<host>/v1/payroll/runs \
  -H "Cookie: hrms_session=$SESSION" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: <the ORIGINAL key>" \
  -d '{"periodStart":"...","periodEnd":"...","financialYear":"...","entityId":"..."}'
```

| Answer | What it means |
|---|---|
| 200 with the original run | the result was replayed - the same numbers, no second computation |
| 409 `idempotency key reused with a different request` | the body changed. Use the ORIGINAL body and the original key. A different body needs a different key |
| 409 `a run already exists for this period and entity` | a run already exists for that period. Fetch it; do not create a second one |
| 400 with the same key | the previous attempt with this key FAILED - send a NEW `Idempotency-Key` to retry |

### 2.3 If the run is stuck in COMPUTING

A run in `COMPUTING` whose job is gone (the worker was killed mid-run) is requeued by the
worker's lease expiry. Confirm nothing is running before touching it:

```sh
# Is the worker alive and polling?
aws logs tail /ecs/hrms-prod/worker --since 10m --format short | tail -5

# Is the job still leased?
.\infra\scripts\run-db-task.ps1 -Command 'node -e "..."'   # the job row in payroll_jobs
```

The drill that proves this path works is `tests/load/worker-drill.mjs` - it kills the worker
mid-run and asserts exactly one statement per employee.

**Do not delete a run to make the error go away.** A deleted run loses its audit trail, and the
audit chain is what proves the money was computed once.

---

## 3. Rule-pack rollback runbook - a published rule was wrong

**A rule pack is versioned and effective-dated, so the rollback is a new version, not an
edit.** The published version stays in the audit trail.

### 3.1 What is published now

```sh
curl -s -H "Cookie: hrms_session=$SESSION" https://<host>/v1/rule-packs | jq '[.[]|{code,version,effectiveFrom,status}]'
```

### 3.2 Roll it back

Publish a corrected version whose `effectiveFrom` is later than the bad one:

```sh
curl -s -X POST https://<host>/v1/rule-packs \
  -H "Cookie: hrms_session=$SESSION" \
  -H "Content-Type: application/json" \
  -d '{"code":"<code>","version":<n+1>,"effectiveFrom":"<a later date>","payload":{...corrected...}}'
```

Then approve it through the maker-checker path, the same as any other publication:

```sh
curl -s -X POST https://<host>/v1/rule-packs/requests/<requestId>/approve -H "Cookie: hrms_session=$SESSION"
```

### 3.3 What happens to money already computed

**Nothing.** A run's manifest is frozen and its results are persisted: publishing a corrected
rule does not change a computed rupee. The correction applies to runs computed AFTER the new
version's `effectiveFrom`.

If a run was computed with the bad rule, the fix is a **new run for the same period** - not an
edit of the old one - and the difference between the two is what the variance report is for
(`POST /v1/payroll/runs/:id/variance/:employeeId/:componentCode/classify`).

The cached copy of a rule pack is dropped immediately on publication, so the new rule applies to
the next run without waiting for a cache to expire.

---

## 4. Tenant onboarding runbook - a second client

The gate is: **a second tenant is onboarded in under one business day, without engineering
changes.** The path is a template, not a script.

### 4.1 Prepare the template

```sh
curl -s -X POST https://<host>/v1/onboarding/templates \
  -H "Cookie: hrms_session=$SESSION" -H "Content-Type: application/json" \
  -d '{"name":"<client>","departments":[...],"designations":[...],"locations":[...],"entities":[...]}'
```

### 4.2 Apply it, and READ the result

The onboarding screen applies the template and shows **reconciliation counts and row-level
errors** - how many departments, designations, locations and entities were created, and which
rows were refused and why. A template that reports row-level errors is the point: a silent
partial import is worse than a failed one.

### 4.3 Create the tenant's first user and bind the roles

A tenant is provisioned with its own legal entity and statutory configuration; there is no
self-service signup, because a payroll tenant is not a signup. The first user is created in the
identity provider and bound in the tenant admin screen.

```sh
# The user is created in Cognito, then bound to the tenant with a role.
aws cognito-idp admin-create-user --user-pool-id <pool id> --username <email> \
  --message-action SUPPRESS --user-attributes Name=<name>,email=<email>
# then bind the role in the tenant admin screen (the role is server-enforced)
```

### 4.4 Prove the new tenant is isolated

```sh
# From INSIDE the VPC - the proof provisions two tenants and shows that
# neither can see, count or reach the other's rows.
.\infra\scripts\run-db-task.ps1 -Command 'node db/scripts/verify-rls.mjs'
```

**A tenant that cannot be isolated is not onboarded.** Stop and fix the isolation before the
tenant sees a single payslip.

### 4.5 What a new tenant needs from the client

Per the brief, these are human inputs and cannot be derived:

- the employee master, the salary structures and the policies
- opening YTD and balances
- two to three months of the incumbent payroll, payslips and challans
- the bank template, and the statutory registrations for the states the client operates in

Until the client's own file is reconciled, the tenant's statutory output carries `UNVERIFIED`
and says why.

---

## What this file does not cover

| Situation | Where it is answered instead |
|---|---|
| a data-isolation failure | **nowhere - it is an incident, not a procedure. Stop the service and call the product owner** |
| a client disputing a number | `docs/SUPPORT-OWNERSHIP.md` - what we say and what we do not |
| restoring the database | `infra/scripts/restore-drill-rds.ps1` (a snapshot, a restore to a NEW instance, a row-for-row comparison, and the isolation proof on the copy) and `docs/RPO-RTO.md` |
| the monthly operating rhythm | `docs/SUPPORT-OWNERSHIP.md` - the month-end rules and the escalation ladder |
