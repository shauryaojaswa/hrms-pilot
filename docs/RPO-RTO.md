# RPO and RTO — what is promised, what is measured, what is not yet true

**Written:** 18 Dec 2026 · **Parent:** `docs/MASTER-PILOT-TO-SCALE-PROMPT.md` (Phase 5 item 6:
"backup/PITR restore, RPO/RTO evidence"), `docs/SUPPORT-OWNERSHIP.md`,
`infra/README.md` (ADR-013)

The brief asks for RPO/RTO **evidence**, not a promise. This is what is measured today, what the
deployed shape gives us, and — in the last section — the one number that is a target and not yet
a measurement.

## The two definitions, in this product's terms

| | Means | Here |
|---|---|---|
| **RPO** (recovery point objective) | how much work a disaster may destroy | how far back the data can be |
| **RTO** (recovery time objective) | how long the service may be down | how long until payroll works again |

For a payroll product the second one is the one that matters: a client cannot run a second
payroll because our database was down, and the month-end window is fixed by the statutory
calendar, not by us.

## What the deployed pilot shape gives

The pilot is deliberately the cheapest safe shape (ADR-013): a single-AZ `db.t4g.micro` with
automated backups and **PITR enabled**.

**The PITR window is 1 day, not 7.** The account is on the AWS free tier, and RDS refuses a
retention period above one day there (`FreeTierRestrictionError`), so `db_backup_retention_days`
is `1` in `envs/prod.tfvars` even though the variable's default is 7. This is written here
rather than left to be discovered: a reader who assumes a 7-day window will believe they can
recover to a point a week ago, and they cannot.

What that means in practice, stated plainly:

| Question | Answer today |
|---|---|
| Can I recover to a point **within the last 24 hours**? | **Yes**, to within the 5-minute PITR granularity |
| Can I recover to a point **older than 24 hours**? | **No** - there is no backup covering it |
| Is a daily manual snapshot taken? | **No** - not yet; this is the compensating control still owed (see below) |
| What is the trigger to widen the window? | The account leaving the free tier: set `db_backup_retention_days = 7` (the variable default) and re-apply. It is a one-line change and needs no other work |

The row in the table below therefore promises a recovery point of **about 5 minutes for the last
24 hours**, and **nothing at all before that**. A pilot with one client and eight-hour sessions
survives that; a client with a month-end dispute that goes back further does not, which is why
the daily snapshot and the retention upgrade are on the list of things owed before go-live
rather than filed under "nice to have".

| Event | RPO | RTO | Measured? |
|---|---|---|---|
| **Bad write** (a statement computed wrongly, a rule pack published that should not have been) | **0** — the run is immutable and the statement's trace is versioned; the fix is a new run, not a restore | minutes (a new run for the same period) | yes: the run's manifest is frozen, the request hash makes a retry replay, and a second run for the same period and entity is refused |
| **Wrong rule pack published** | 0 — the pack is versioned and effective-dated; publishing a corrected version with a later `effective_from` is the rollback, and the cached copy is dropped immediately | minutes | yes: `POST /v1/rule-packs/:code/versions` + the invalidation in `rule-packs.service.ts` |
| **Database instance lost** (a crash, an AZ going away) | **≤ 5 minutes** — RDS PITR replays to the last transaction before the failure, and the granularity of RDS PITR is 5 minutes | **a restore, not a failover**: the instance is rebuilt from the PITR point and the database is switched over | **not yet measured on AWS** — this is the number the AWS drill produces |
| **The whole account lost** (a region event, a mistake with the Terraform state) | **≤ 5 minutes**, same mechanism | the stack is re-applied from Terraform and the database is restored from a snapshot | **not yet measured on AWS** |

### The honest caveat about single-AZ

The pilot runs a **single-AZ** database on purpose: a standby replica roughly doubles the
database bill, and one client of 200 employees needs far less than `db.t4g.micro` provides
(ADR-013). The cost of that choice is written here rather than buried: **an AZ failure is a
restore, not a failover.** The difference is minutes against hours, and the client will feel it.

The trigger to change it is written down: **when the client count reaches two, or when a month-end
window overlaps an AZ's maintenance, `rds_multi_az` goes to true** — the variable is already in
`infra/terraform/envs/prod.tfvars`, and the bill roughly doubles with it. The value of a pilot is
that the decision is made with the client's real data rather than with a guess.

## The measured evidence

### 1. The local restore drill (`node db/scripts/restore-drill.mjs`)

The drill is the rehearsal of the whole thing, and it is not a "we took a backup" claim:

1. take a full `pg_dump` of the live database;
2. restore it into a **scratch** database;
3. give the restored copy **its own app role** with the same grants;
4. run the **isolation proof against the restored copy** - 121 checks, 0 failures;
5. compare the row counts row for row;
6. drop the scratch.

**Measured on 18 Dec 2026: the drill passed in 10 seconds** (2,885 employees, 121 isolation checks
on the restored copy, the row counts matching). A restore that loses the row-level security is
not a restore, so step 4 is the point of the exercise rather than a formality.

### 2. The chaos drills that protect the money

| Drill | What it proves for this document |
|---|---|
| `worker-drill.mjs` | a worker killed mid-month is reclaimed after its lease expires and finishes the month: one statement, one line set, one obligation per employee. **A payroll run survives the death of the process computing it** |
| `deploy-during-payroll.mjs` | restarting the API mid-run still yields one statement per employee: the run's results are persisted, not held in memory |
| `duplicate-device-push.mjs` | the same punch delivered twice creates one punch: a retried delivery does not double a day's attendance |
| `db-timeout.mjs` | when the database stalls, requests fail cleanly - no hang, no partial write - and the service recovers |
| `noisy-neighbour.mjs` | one tenant's flood does not slow another tenant's reads (quiet p95 1,105 ms under a served flood of 7,737 previews) |

### 3. What the AWS drill has to add

`infra/DEPLOY.md` step 8 makes it mandatory, and it is the gap this document leaves open:

```powershell
# The restore drill, on the deployed instance.
node db/scripts/restore-drill.mjs
```

That drill must be run **against the deployed database** (RDS, not the laptop) and the time it
takes is the **measured** RTO for that shape. Until it has been run, the RTO row above says
"a restore, not a failover" and no number - and that is the honest state of the pilot.

## What a client should be told

> If our database is lost, we rebuild it from the last point before the failure: you lose at
> most five minutes of writes, and we are back in service in the time the AWS drill measured.
> We have rehearsed the restore locally - including the isolation proof on the restored copy -
> and the drill against the deployed instance is part of the go-live checklist.

And, when the second client arrives: the RTO becomes a failover instead of a restore, and the
database bill roughly doubles. That is a decision with the client's money and the client's
payroll calendar, not one to make silently in a Terraform file.
