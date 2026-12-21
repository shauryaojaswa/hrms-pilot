# Support and ownership — who does what when it breaks

**Written:** 18 Dec 2026 · **Parent:** `docs/MASTER-PILOT-TO-SCALE-PROMPT.md` (Phase 5 item 6),
`docs/DELIVERY-PLAN.md` (Phase 5)

The master brief's Phase 5 item 6 ends with "**support ownership**", and it was the one part of
that item with nothing written down. This is it. It is deliberately small and honest: at v1 the
support organisation is one person (the product owner) and a small set of written runbooks, and
saying so is better than a support SLA we cannot keep.

## 1. The support model

| | |
|---|---|
| **Who holds the pager** | the product owner (the person who ran the deployment). Named here, not "the team" |
| **What we answer** | anything about the payroll the product produced: a wrong amount, a missing statement, a run that did not finish, a file that will not upload |
| **When we answer** | a payroll-affecting incident: **same day**. A question: **two working days** |
| **What we never do** | give a statutory answer on the client's behalf. Our PF/ESI/PT/TDS output is computed from rule packs that carry citations, but no portal and no bank has validated a single file we produce - every file says `verification.status = "UNVERIFIED"`. A statutory conclusion is the client's payroll owner's and their SME's, and we say so in writing |
| **What we do not support** | the six states deliberately not encoded (Meghalaya, Sikkim, Manipur, Jharkhand, Puducherry, and Tamil Nadu outside Greater Chennai); the Kerala Shops & CE fund; the unvalidated bank layouts; the ESIC portal's gross-vs-wages reading, which is flagged for the SME |

## 2. The alarms, and what each one means

Every alarm publishes to one SNS topic (`<prefix>-alerts`) with an email subscription
(`alarm_email` in the Terraform variables). The dashboard is `<prefix>-overview`.

| Alarm | What it means | What the operator does |
|---|---|---|
| `<prefix>-api-unhealthy` | a target is failing `/health/ready` - the API cannot get a DB connection in 2 s, or the task is wedged | check the task: `aws ecs describe-services --cluster <cluster> --services <api>` and the task's stopped reason. A task that cannot reach the DB is a network or a database problem; a task that is out of memory is the export bound (see below) |
| `<prefix>-alb-5xx` | the API is answering 5xx | read the API's structured log (one JSON object per line, with the request id). A 5xx during a month-end run means the run is failing - use the payroll resumption runbook |
| `<prefix>-api-cpu-high` | the API service is above 80 % CPU for 10 minutes | check whether a payroll run is in flight. The run **yields between employees** now, so one tenant's flood no longer starves another's reads (measured: the quiet tenant's p95 went from 4,406 ms to 1,209 ms in `noisy-neighbour.json`, 18 Dec 2026). If it is still high, the run is doing more work than one tenant's month |
| `<prefix>-rds-cpu-high` | the database is above 80 % CPU | the same question: a run, an import, or the noisy neighbour drill. Postgres 17 on a `db.t4g.micro` is small on purpose (ADR-013) |
| `<prefix>-rds-free-storage-low` | the database volume is running out of space | free storage means the WAL and the maintenance are competing. Check the growth projection (`node tests/load/growth-projection.mjs`) before growing the volume - the answer may be a partition (ADR-017), not a bigger disk |
| `<prefix>-web-cpu-high` | the web task is above 80 % CPU | the web app is a thin Next.js server. If it is hot, a page is rendering something it should not (a list without a page size). The employee list is paged; the audit trail is keyset-paged |
| `<prefix>-api-memory-high` | the API service is above 90 % of the task's memory for 10 minutes - it is heading for an OOM kill | the export is **bounded** at 2,000 employees and refuses above it, so this is not the export. Check the bound before raising it (`HRMS_MAX_EXPORT_EMPLOYEES`), and check what is holding memory: a long-lived request, or a task that never released its pool connections |

## 3. The month-end rules

A payroll month is the one period where a deployment is not allowed to be clever.

| Rule | Why |
|---|---|
| **No deployment between the run and the bank file being sent.** A restart is survivable - the drill proves it (`deploy-during-payroll.mjs`: the run finishes, one statement per employee, no duplicate) - but a deployment during the approval window invites a question we would rather not have to answer | the run's manifest is frozen and its results are persisted; a deploy cannot change a computed rupee |
| **A run that fails is resumed, never re-created.** The run is idempotent by request hash and its manifest is frozen; a retry with the same request replays the same result. `infra/DEPLOY.md` has the resume sequence | a second run for the same period and entity is refused, so the money cannot be computed twice |
| **The bank file is generated once.** One live instruction per (run, bank): a `GENERATED`, `SENT` or `CONFIRMED` batch blocks another. A `FAILED` or `RECONCILED` batch may be regenerated | two uploads would pay everyone twice |
| **After a rule pack is published, the cached copy is dropped immediately** | a new rule must not wait five seconds to apply |
| **The statutory files are filed by the client.** We produce them; the client files them. Every file carries `UNVERIFIED` and says why | no portal has validated our layout |

## 4. The escalation ladder

The incumbents advertise a five-level support ladder. Ours has three, and we say what each one
is, because a ladder nobody can staff is marketing.

| Level | Who | What they do |
|---|---|---|
| **L1 - the operator** | the product owner | the first answer: what happened, what the data says, what the runbook says to do. The runbooks are `infra/DEPLOY.md` (payroll resumption, rule-pack rollback, tenant onboarding, incident) |
| **L2 - engineering** | the same person, with the code | the thing L1 could not answer: a wrong amount, a missing line, a file that does not match the portal's expectation |
| **L3 - the client** | the client's payroll owner and their SME | the statutory judgement. We supply the trace - every rupee links to its rule, its inputs, its versions and its rule-pack version - and they decide |

**When a client's escalation is about a number, we send the trace, not a promise.** "Explain this
rupee" is an API route and a UI drawer; that is the whole point of the trace tree the engine
emits anyway.

## 5. The things we say, and the things we do not

| Say | Do not say |
|---|---|
| "The computed amount is ₹X, and here is the rule, the inputs and the version that produced it" | "that is correct" - no portal has validated our reading |
| "the file's layout is unvalidated; check it with the portal before you file it" | "this will upload to the portal" |
| "the engine refuses to encode a rate set nobody has verified" | "the rate for <state> is <guess>" |
| "here is what the parallel run found, classified, with a signed report" | "our payroll matches yours" - that is the client's sign-off to make, over two cycles |

## 6. What still has to be filled in before go-live

| Item | Who | Why it matters |
|---|---|---|
| the named owner and their contact details, in the Terraform `alarm_email` and in the SNS topic's subscription list | the product owner | the seven metric alarms publish to a topic with **no subscriber**, so today an alarm would fire into a void. `tools/deployed-check.mjs` now fails until an address is subscribed, so the gap cannot be invisible |
| the customer's escalation contact, and the hours during a filing window | the client's payroll owner | a filing deadline does not respect a support rota |
| the escalation ladder's L2 rota, when there is more than one person | the product owner | today the ladder is one person deep |
| **a daily database snapshot, or an account off the free tier** | the product owner | the PITR window is **one day**, not seven, because RDS refuses more on the free tier. The database can be rebuilt to any point in the last 24 hours and not one second before that. Two ways to close it: set `db_backup_retention_days = 7` (a one-line change, needs the account upgraded), or take a daily snapshot and keep a fortnight of them (a scheduled task and a small retention policy). `docs/RPO-RTO.md` has the detail |
| the four runbooks rehearsed by somebody who did not write them | the product owner | `docs/RUNBOOKS.md` exists and is written against real commands, but a runbook that has only been read is not a runbook |
