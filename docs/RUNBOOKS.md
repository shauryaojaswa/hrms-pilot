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

## 5. Employee self sign-up runbook - letting an employee make their own account

**This is an operator decision about your own identity provider, and this product never makes it
for you.** There is no code in this repository that calls AWS to change a user pool, and there
must not be one: flipping a production identity provider's sign-up policy is a decision with
consequences for every other client of that pool, and it belongs to a person who can be asked
about it.

The product side is built and needs nothing from you. This section is the **provider** side.

### 5.1 What the product does, and what it refuses to do

| | |
|---|---|
| the product DOES | mint a one-time invite code for an employee, bound to that employee and that tenant, expiring, hashed at rest, single use |
| the product DOES | redeem that code after the identity provider has vouched for the person, and create the membership binding |
| the product DOES NOT | create a Cognito account, set a pool attribute, enable self sign-up, or call AWS to find out whether self sign-up is on |
| the employee SEES | "ask your employer for an invite code", and where to type it |

The tenant comes from the invite, not from a token claim - that is why the invite exists: a
person who signs themselves up has no `custom:tenant_id`, and the invitation is what carries it.

### 5.2 Turning self sign-up on (the operator's decision)

In the Cognito console: **User pools → your pool → Sign-up experience → "Allow self-registration"**
→ set it to **Enabled**. Or:

```sh
aws cognito-idp update-user-pool --user-pool-id <pool id> \
  --admin-create-user-config AllowAdminCreateUserOnly=false \
  --username-attributes email \
  --auto-verified-attributes email
```

Then, for the app client:

```sh
# The hosted UI must be allowed to sign people up.
aws cognito-idp update-user-pool-client --user-pool-id <pool id> --client-id <client id> \
  --explicit-auth-flows ALLOW_REFRESH_TOKEN_AUTH ALLOW_USER_SRP_AUTH ALLOW_USER_PASSWORD_AUTH \
  --supported-identity-providers COGNITO
```

And the redirect URI of the hosted UI must be the API's callback (it already is, for the ordinary
sign-in - the invite flow uses the SAME callback and the SAME client).

**Read this before you run it.** Self sign-up means anybody who can reach the hosted UI can create
an account in your pool. An account with no membership is not an employee: it cannot reach any
tenant's data, because the product resolves the tenant from a membership and there is none. It
costs you a user row in the pool and nothing else. If your pool serves other clients, turning
self sign-up on for them too is a decision about THEM - hence the operator decision.

### 5.3 The product's own switch, per tenant

The product can refuse self sign-up for ONE tenant without touching the pool:

```sh
# Turn the invite redemption off for this tenant (the flag is read on every attempt).
curl -s -X PATCH https://<host>/v1/admin/feature-flags \
  -H "Cookie: hrms_session=$SESSION" -H "Content-Type: application/json" \
  -d '{"flags":{"employee_self_signup":"off"}}'
```

With the flag off, the join endpoint answers `403` with "Your employer has not enabled self
sign-up. Ask them to create your account for you." - a sentence a person can act on, and never a
500.

### 5.4 When self sign-up is OFF (the honest degradation)

Nothing breaks and nothing is silently wrong:

1. the employee enters their invite code on the sign-in page;
2. the join endpoint refuses it, with the sentence above, and the attempt is on the record;
3. the administrator creates the account instead - the existing tenant-administration path, which
   binds a Cognito user to an employee in one step:

```sh
# The account is created in the pool, and bound to the employee in the product.
aws cognito-idp admin-create-user --user-pool-id <pool id> --username <email> \
  --message-action SUPPRESS --user-attributes Name=<name>,email=<email>
# then bind it in the tenant admin screen (the role is server-enforced)
```

The employee then signs in the ordinary way, and the tenant claim on their account is the one the
administrator gave them.

### 5.5 What to check when an invite does not work

| Symptom | What it means | Where to look |
|---|---|---|
| the join endpoint answers "this invite code is not valid" | the code is unknown, expired, already used, revoked, or mistyped | the employee's documents screen: **Employee account** lists every invite and its state |
| the join endpoint answers 429 | the attempts are being counted - per address and per code | `rate_limit_buckets`, buckets `invite` and `invite_code` |
| the join endpoint answers 403 "not enabled" | the tenant's own switch is off | `tenants.feature_flags->>'employee_self_signup'` |
| the callback answers `?error=invite_not_yours` | the account's email is not the one the invite was addressed to, or the account is already bound to another employee | the audit chain: `ACCESS_DENIED:employee_invite.redeemed` |
| the callback answers `?error=invite_not_valid` | the invite was used, expired or revoked between the join and the callback | the audit chain: `employee_invite.redeem.attempted` |

**The code is never in the audit trail and never in a log.** A refused attempt is recorded with a
fingerprint - eight hex characters of a hash of the hash - and that is all.

### 5.6 What was NOT built, and what you must not assume

- **An Aadhaar or a PAN still needs a recorded consent.** The employee cannot record their own:
  the consent names a notice and a notice version, and which notice applies is the employer's
  decision. Until the employer records a consent for the purpose
  `EMPLOYEE_DOCUMENT_COLLECTION`, the vault refuses the document - and says so.
- **No identity is verified by any of this.** An invite proves that an account redeemed a code an
  administrator issued. It says nothing about who the person is. The three gates are still three
  gates.
- **The audit trail cannot be withdrawn.** It records that a code was issued, presented, and
  refused, and it never records the code itself.

---

## What this file does not cover

| Situation | Where it is answered instead |
|---|---|
| a data-isolation failure | **nowhere - it is an incident, not a procedure. Stop the service and call the product owner** |
| a client disputing a number | `docs/SUPPORT-OWNERSHIP.md` - what we say and what we do not |
| restoring the database | `infra/scripts/restore-drill-rds.ps1` (a snapshot, a restore to a NEW instance, a row-for-row comparison, and the isolation proof on the copy) and `docs/RPO-RTO.md` |
| the monthly operating rhythm | `docs/SUPPORT-OWNERSHIP.md` - the month-end rules and the escalation ladder |
