# ADR-017: Growth, partitioning, rollups and read replicas - the triggers and the order

- **Status:** accepted
- **Date:** 2026-12-18
- **Relates to:** the master brief's Phase 5 item 3 ("Measure query plans and data growth. Add indexes, partition high-volume punches/attendance only when justified, use rollups/read replicas when reporting affects OLTP, and document each trigger in an ADR")

## Context

The pilot runs on one Postgres instance (`db.t4g.micro`, single-AZ - ADR-013).
Everything the product writes lives in that one database: the attendance
sheet, the payroll lines, the audit trail, the statements. Phase 5 item 3
asks three questions:

1. what do the hot paths' query plans actually look like;
2. how fast does the data grow;
3. what triggers a partition, a rollup, or a read replica - and what
   triggers are *not* met at pilot scale.

The answer has to be measured, not asserted. Two drills now exist for it:

| Drill | What it produces |
|---|---|
| `tests/load/query-plans.mjs` | the plan of every hot path, as the app role with RLS on, in a custom plan AND in a generic plan |
| `tests/load/growth-projection.mjs` | the measured rates, the projection, and whether a trigger is already crossed |

The measured numbers are in `docs/performance/QUERY-PLANS.md`. This ADR
records the decisions and the triggers.

## The decisions

### 1. No partitioning at pilot scale - and the trigger that changes that

The projection (`growth-projection.mjs`, 200 employees per tenant, 10 tenants,
3 years) puts the largest table at **7.2 million rows**, against a trigger of
20 million. Partitioning `attendance_days` by month today would buy nothing
and cost a lot: the primary key would have to include the partition key, every
query would have to carry the month, and the payroll run - which reads a month
of attendance for every employee - would have to find that month in the
partition list first.

The trigger is written down so the decision is revisited by a number and not
by a mood:

| Table | Action | Trigger | Why that number |
|---|---|---|---|
| `attendance_days` | partition by month | 20,000,000 rows | the sheet grows with every employee every day; a month per partition keeps a partition's index small enough to stay in cache on a `db.t4g.micro`'s memory |
| `audit_log` | partition by month | 10,000,000 rows | the trail is append-only and is never read across more than a quarter; a month per partition also turns the chain check into a per-partition job |
| `payroll_lines` | roll up the old runs and archive | 20,000,000 rows | a payslip is read once and then kept; the lines of a closed run are evidence, not a hot path |
| `payroll_statements` | roll up the old runs | 5,000,000 rows | one row per employee per run; a decade of payroll is a lot of rows that are read once |

The drill exits non-zero when a trigger is crossed, so the trigger cannot
quietly become true without anybody noticing.

### 2. The partitioning order is expand/contract, and the tenant's key goes first

When a trigger is crossed, the partition has to be added without a lock that
takes the payroll down. The order, decided now so it is not improvised under
pressure:

1. **Expand**: add the new partition key and the new indexes beside the old
   ones. Nothing reads the new shape yet.
2. **Backfill**: move the rows in batches, with a bounded transaction, and
   record the high-water mark so the move can be resumed.
3. **Contract**: switch the reads to the new shape, then drop the old index
   and - only then - the old partition.

`audit_log` is the hard one: it is hash-chained by a trigger and append-only
by another. A partition change must not break the chain: the chain is
per-tenant, and the trigger serialises appends per tenant, so a tenant's
chain may not straddle two partitions without the verification being taught
to walk them in order. The chain check (`/v1/audit/verify`) walks one
tenant's rows in id order; after partitioning it must walk the partitions in
order and treat the id sequence as continuous across them. That change is
part of the trigger work, not an afterthought.

### 3. Rollups before a replica

Reporting and OLTP share one instance. When reporting starts to hurt, the
first move is a rollup - a monthly summary table - and only then a replica.

The trigger for a rollup is measured, not guessed: **a reporting query that
takes more than 200 ms more than three times in a week**, or a reporting
query that holds a snapshot long enough to make the OLTP path wait.

The trigger for a read replica is: **reporting traffic above 25 % of the
instance's query capacity**, or an OLTP p95 that moves when a report is
running. At pilot scale - one client, one month at a time - neither is close,
so a replica is not built. It is also not free: a replica on the minimum-cost
pilot shape would double the database bill for no measured benefit.

### 4. Indexes are added when a plan says so, and the drill keeps them honest

The drill fails when a hot path stops being an index scan, when a grown table
is read sequentially, or when the audit search starts filtering rows it did
not have to. That is the standing check on the index set.

## What this ADR changed in the product

The measurement found two real defects in the audit trail's query, and both
were fixed in `apps/api/src/audit/audit.service.ts`:

1. **The nullable-parameter filter shape.** `($2::text IS NULL OR entity = $2)`
   is not an equality the planner can use. The filtered search read the
   tenant's whole trail and filtered it row by row: **96 rows discarded** per
   search, measured, and that number grows with the tenant's trail. The
   filter is now a plain equality when it is there, and absent when it is
   not.
2. **The list without a keyset range.** `ORDER BY id DESC LIMIT 50` with only
   `tenant_id` as a predicate made the planner read the tenant's whole trail
   and sort it. The first page is now the next page with the cursor at the
   top of the id space, which is a range on `(tenant_id, id DESC)` and an
   index-only scan of exactly fifty rows.

The measurement also caught the regression the first fix would have caused:
adding the keyset range to the *filtered* search flipped the planner back to
the ordered index and the search went back to reading the whole trail. The
filtered, paginated search therefore materialises the matched rows first and
applies the range to them. The drill measures all three shapes.

## Consequences

- The pilot needs no partitioning, no rollup table and no replica. The
  triggers are written so the next engineer sees a number, not an opinion.
- The audit trail's queries are now index-driven, and the drill fails loudly
  if that stops being true.
- The chain check across partitions is named as work that belongs to the
  partition work, not to the next person who happens to touch `audit_log`.
