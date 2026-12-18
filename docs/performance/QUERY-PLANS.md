# Query plans and data growth - measured, not asserted

**Measured:** 18 Dec 2026, commit `b293a88` + the audit-plan changes in this
cycle, against the local Docker Postgres on :55432.

The master brief's Phase 5 item 3 asks for measured query plans, indexes
checked against them, and a projection of the data growth. This is that
measurement. Two drills produce it, and both fail loudly:

```
node tests/load/query-plans.mjs       # the plans of the hot paths
node tests/load/growth-projection.mjs # the rates, the projection, the triggers
```

## How the plans are measured, and why it is done twice

Every path is measured as the **app role** with the tenant context set, so
row-level security is part of the plan exactly as it is in production, and
twice:

- **a custom plan** - the planner sees the parameter values and folds them
  into the plan;
- **a generic plan** - `plan_cache_mode = force_generic_plan`. The planner
  does not know the values, which is what a hot statement settles into after
  five executions in production.

The second measurement is the one that matters, and it is not the same. The
custom plan is measured through `EXPLAIN` with the values bound; the generic
plan is measured through `PREPARE`/`EXECUTE`, because `EXPLAIN` of a
parameterised query is always planned with the values in hand and folds
things the production plan cannot fold.

A parameterised equality gets the planner's **default selectivity (0.5 %)**,
not the column's statistics. That single fact explains most of what follows.

## The hot paths

Table sizes at the time of the measurement: `attendance_days` 57,835 rows,
`employees` 2,179, `payroll_lines` 13,580, `payroll_statements` 1,485,
`employee_salary_versions` 2,289, `audit_log` 411.

| Path | Custom plan | Generic plan | Index (generic) | Rows discarded |
|---|---|---|---|---|
| payroll run: attendance for a period | 1.2 ms | 0.4 ms | `attendance_days_period_idx` | 0 |
| payroll run: salary versions | 3.7 ms | 1.5 ms | `employee_salary_versions_emp_idx` | 200 (closed versions - the filter's job) |
| employee list page | 0.5 ms | 1.7 ms | `employees_tenant_created_idx` | 0 |
| audit trail: unfiltered, before the keyset range | 1.5 ms | 0.9 ms | `audit_log_tenant_entity_idx` | 0, but the tenant's **whole** trail was read and sorted |
| audit trail: unfiltered, **now** | 0.4 ms | 0.6 ms | `audit_log_tenant_idx` - index-only | 0 |
| audit trail: filtered, **old shape** | 0.4 ms | 0.4 ms | `audit_log_tenant_entity_idx` | **every row it read** (96 on the pilot data, 402 on the rebuilt database) |
| audit trail: filtered, **new shape** | 0.3 ms | 0.3 ms | `audit_log_tenant_entity_idx` | 0 |
| audit trail: filtered, next page | 0.9 ms | 0.3 ms | `audit_log_tenant_entity_idx` | 0 |
| run statements (the export) | 0.9 ms | 0.6 ms | `payroll_statements_tenant_id_run_id_employee_id_key` | 0 |

Every path is an index scan, and every path is under a millisecond at this
size. The interesting numbers are the **rows discarded** and the **index**,
because those are what do not improve with more rows.

## The two defects the measurement found

### 1. The nullable-parameter filter shape (the filtered search)

The audit trail's search was written as:

```sql
WHERE tenant_id = $1
  AND ($2::text IS NULL OR entity = $2)
  AND ($3::text IS NULL OR entity_id = $3)
  ...
```

That reads like a nullable parameter, and it is not one: the predicate is not
an equality on the column, so the composite index
`(tenant_id, entity, entity_id)` cannot answer it. The planner falls back to
the tenant's slice and filters row by row.

**Measured:** every row the tenant owns was discarded and re-filtered - 96 rows on
the pilot data (whose tenant owned 96), 402 on the rebuilt database. On a
tenant with a year of trail the same query reads a year of trail to answer one
question. The payroll officer's "who changed this
employee" gets slower every month the tenant runs.

**Fixed:** the filter is a plain equality when it is present, and absent from
the WHERE when it is not. Measured after the fix: **0 rows discarded**.

### 2. The list without a keyset range (the recent entries)

`ORDER BY id DESC LIMIT 50` with `tenant_id` as the only predicate made the
planner read the tenant's whole trail and sort it - because a parameterised
tenant equality is estimated at 0.5 % of the table, and sorting 0.5 % of the
table looks cheap. The sort was the whole cost, and it grows with the
tenant's trail.

**Fixed:** the first page is the next page with the cursor at the top of the
id space. `id < $cursor` is a range on `(tenant_id, id DESC)`, and the plan
becomes an **index-only scan of exactly fifty rows** with no sort.

### 3. The regression the measurement caught

Adding the keyset range to the *filtered* search flipped the planner back to
the ordered index: the range made the ordered path look cheap, and then the
filter was applied to every row the tenant owns - 96 rows discarded again.

**Fixed:** the filtered, paginated search materialises the matched rows
first and applies the range to them, so the composite index still answers
the equality. This is why the drill measures three shapes of the same query
and not one.

### 4. The date filter cast the column

`recorded_at::date >= $6::date` puts the cast on the **indexed column**, so
no index can be used for it. `recorded_at >= $6::date` casts the parameter
instead, keeps the column bare, and lets `(tenant_id, recorded_at DESC)`
answer it. The upper bound is the day *after* the to-date, so a whole day is
included - the same rows the old form included, and the test pins the
boundary.

## The growth projection

`growth-projection.mjs` measures the rates from the database that exists and
states the two assumptions a human has to state (how many employees a tenant
has, how many tenants the service carries). The measured rates:

| Rate | Value | How it was measured |
|---|---|---|
| attendance days per employee per month | 30 | the busiest tenant's days over its employees |
| audit rows per tenant per payroll month | 4 | computed, approved, locked, bank file - the busiest tenant's month |
| payroll lines per statement | 8.7 | counted per STATEMENT, not per run: a run is many statements, and measuring per run made the rate 36 times too high and crossed the archiving trigger for a table that has no reason to be archived |
| audit rows per employee per month | **0.2 (assumed)** | not measurable from test fixtures: an employee is changed a few times a year, not a few times a month |

Projection at 200 employees per tenant, 10 tenants, 3 years:

| Table | Rows today | Rows per tenant per year | Rows at scale | Trigger | Status |
|---|---|---|---|---|---|
| `attendance_days` | 57,835 | 72,000 | 2,160,000 | 20,000,000 | not crossed |
| `audit_log` | 411 | 528 | 15,840 | 10,000,000 | not crossed |
| `payroll_lines` | 5,805 | 20,880 | 626,400 | 20,000,000 | not crossed |
| `payroll_statements` | 1,485 | 2,400 | 72,000 | 5,000,000 | not crossed |

**No trigger is crossed**, so the pilot needs no partitioning, no rollup
table and no read replica. The triggers, the reasons behind them and the
expand/contract order are in
`docs/architecture/adr/ADR-017-growth-partitioning-and-replicas.md`.

## Honest limits

- The numbers are from one Docker Postgres on an 8 GB laptop, with the
  seeded data. They are the *shape* of the plans and the *direction* of the
  costs, not a capacity plan for the deployed instance.
- A parameterised tenant equality is estimated at 0.5 % of the table, so the
  planner's choice can change as the table's tenant mix changes. The drill
  measures the generic plan for exactly that reason, and the keyset range
  removes the dependence on the estimate for the list.
- The projection's per-employee audit rate is an assumption, stated as such
  in the script and in the table above.
- A partitioned `audit_log` must still verify one tenant's hash chain across
  the partitions. That work is named in ADR-017 as part of the partition
  work, not left as a surprise.
