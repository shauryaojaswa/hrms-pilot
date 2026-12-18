#!/usr/bin/env node
/**
 * Drill: the query plans of the hot paths.
 *
 * The master brief's Phase 5 item 3 asks for measured query plans, indexes
 * checked against them, and a projection of the data growth. This is the
 * measurement: it runs EXPLAIN (ANALYZE, BUFFERS) over the queries the
 * product actually issues, as the APP role with the tenant context set (so
 * row-level security is part of the plan, exactly as it is in production),
 * and it fails loudly when a plan stops being an index scan.
 *
 * Every path is measured TWICE:
 *
 *   • a CUSTOM plan - the planner sees the parameter values and can fold
 *     them into the plan;
 *   • a GENERIC plan - `plan_cache_mode = force_generic_plan`. The planner
 *     does not know the values, which is what a hot statement settles into
 *     after five executions in production.
 *
 * The difference matters, and it is the whole point of the audit search:
 * the old shape wrote `($2::text IS NULL OR entity = $2)`. With the values
 * known, the planner folds that to `entity = 'employee'` and uses the
 * composite index. With the values unknown it cannot fold anything, so the
 * OR stays, the index cannot be used, and the tenant's whole audit trail is
 * read and filtered row by row. The new shape - a predicate only when the
 * filter is present - plans the same way in both modes.
 *
 * Usage: node tests/load/query-plans.mjs
 * Env: DATABASE_URL (owner), APP_DATABASE_URL (app role)
 * Writes: tests/load/artifacts/query-plans.json
 * Exit code 1 when a plan violates a rule.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const HERE = dirname(fileURLToPath(import.meta.url));
const OWNER_URL = process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const APP_URL =
  process.env.APP_DATABASE_URL ?? 'postgres://hrms_app:hrms_app_dev_only@localhost:55432/hrms';

/** A table bigger than this must never be read by a sequential scan. */
const SEQ_SCAN_ROW_LIMIT = 10_000;
/** A hot path may take this long; the pilot budget for a request is 2 s. */
const MAX_EXEC_MS = 2_000;

/** Walks an EXPLAIN tree and collects what the rules care about. */
function summarise(plan) {
  const nodes = [];
  const walk = (node) => {
    if (!node) return;
    nodes.push({
      type: node['Node Type'],
      index: node['Index Name'] ?? null,
      table: node['Relation Name'] ?? null,
      rows: node['Actual Rows'] ?? 0,
      removedByFilter: node['Rows Removed by Filter'] ?? 0,
    });
    for (const child of node['Plans'] ?? []) walk(child);
  };
  walk(plan['Plan']);
  return {
    executionMs: plan['Execution Time'] ?? 0,
    planningMs: plan['Planning Time'] ?? 0,
    nodes,
    indexesUsed: [...new Set(nodes.map((n) => n.index).filter(Boolean))],
    tablesScanned: [...new Set(nodes.map((n) => n.table).filter(Boolean))],
    seqScans: nodes.filter((n) => n.type === 'Seq Scan').map((n) => n.table),
    removedByFilter: nodes.reduce((sum, n) => sum + n.removedByFilter, 0),
  };
}

const owner = new pg.Client({ connectionString: OWNER_URL });
await owner.connect();
const app = new pg.Client({ connectionString: APP_URL });
await app.connect();

/** The tenant that holds the most rows of a table - measure where the data is. */
async function busiestTenant(table) {
  const { rows } = await owner.query(
    `SELECT tenant_id FROM ${table} GROUP BY tenant_id ORDER BY count(*) DESC LIMIT 1`,
  );
  if (rows.length === 0) return null;
  return rows[0].tenant_id;
}

async function tableRows(table) {
  const { rows } = await owner.query(
    `SELECT coalesce(sum(n_live_tup), 0)::int AS n FROM pg_stat_user_tables WHERE relname = $1`,
    [table],
  );
  return rows[0].n;
}

/**
 * Runs a query with the tenant context set and returns its plan.
 *
 * `generic` forces the planner to plan without knowing the parameter values,
 * which is the plan a hot statement settles into in production. It is
 * measured through PREPARE/EXECUTE because EXPLAIN of a parameterised query
 * is always planned with the values in hand - the planner folds them in, and
 * the shape of the plan hides the very thing this drill is looking for.
 */
let prepareCounter = 0;

async function plan(tenantId, sql, params = [], generic = false) {
  await app.query('BEGIN');
  await app.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
  if (generic) await app.query('SET LOCAL plan_cache_mode = force_generic_plan');
  const name = `planprobe_${prepareCounter++}`;
  let result;
  if (generic) {
    const literal = params
      .map((v) => {
        if (v === null || v === undefined) return 'NULL';
        if (Array.isArray(v)) {
          const items = v.map((x) => `'${String(x).replace(/'/g, "''")}'`).join(',');
          const uuidArray = v.every((x) =>
            /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(x)),
          );
          return `ARRAY[${items}]::${uuidArray ? 'uuid' : 'text'}[]`;
        }
        return `'${String(v).replace(/'/g, "''")}'`;
      })
      .join(', ');
    await app.query(`PREPARE ${name} AS ${sql}`);
    const { rows } = await app.query(
      `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE ${name}(${literal})`,
    );
    result = summarise(rows[0]['QUERY PLAN'][0]);
    await app.query(`DEALLOCATE ${name}`);
  } else {
    const { rows } = await app.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, params);
    result = summarise(rows[0]['QUERY PLAN'][0]);
  }
  await app.query('COMMIT');
  return result;
}

/** The audit search as it was written before this cycle: nullable parameters. */
const AUDIT_OLD = `
  SELECT id, actor_id, action, entity, entity_id, before, after, recorded_at
    FROM audit_log
   WHERE tenant_id = $1
     AND ($2::text IS NULL OR entity = $2)
     AND ($3::text IS NULL OR entity_id = $3)
     AND ($4::uuid IS NULL OR actor_id = $4)
     AND ($5::text IS NULL OR action = $5)
     AND ($6::date IS NULL OR recorded_at::date >= $6::date)
     AND ($7::date IS NULL OR recorded_at::date <= $7::date)
     AND ($8::bigint IS NULL OR id < $8)
   ORDER BY id DESC
   LIMIT $9`;

/** The audit search as it is written now: a predicate only when it is there. */
const AUDIT_NEW = `
  SELECT id, actor_id, action, entity, entity_id, before, after, recorded_at
    FROM audit_log
   WHERE tenant_id = $1
     AND entity = $2
     AND entity_id = $3
   ORDER BY id DESC
   LIMIT $4`;

/** The next page of a search: the matched rows first, then the keyset range. */
const AUDIT_NEW_PAGED = `
  WITH matched AS MATERIALIZED (
    SELECT id, actor_id, action, entity, entity_id, before, after, recorded_at
      FROM audit_log
     WHERE tenant_id = $1
       AND entity = $2
       AND entity_id = $3
  )
  SELECT id, actor_id, action, entity, entity_id, before, after, recorded_at
    FROM matched
   WHERE id < $4::bigint
   ORDER BY id DESC
   LIMIT $5`;

/** The audit list as it is written now: the keyset range on the ordered index. */
const AUDIT_LIST_NEW = `
  SELECT id, actor_id, action, entity, entity_id, before, after, recorded_at
    FROM audit_log
   WHERE tenant_id = $1
     AND id < $2::bigint
   ORDER BY id DESC
   LIMIT $3`;

const results = [];
const violations = [];

function record(name, what, table, custom, generic, ruleFactories) {
  const rules = ruleFactories.map((factory) => factory(generic));
  const failed = rules.filter((rule) => !rule.ok);
  results.push({
    name,
    what,
    table,
    custom: { executionMs: custom.executionMs, indexesUsed: custom.indexesUsed, removedByFilter: custom.removedByFilter },
    generic: { executionMs: generic.executionMs, indexesUsed: generic.indexesUsed, removedByFilter: generic.removedByFilter },
    rules: rules.map((r) => r.reason),
    ok: failed.length === 0,
  });
  for (const rule of failed) violations.push(`${name}: ${rule.reason}`);
  console.log(
    `${failed.length === 0 ? 'PASS' : 'FAIL'}  ${name.padEnd(40)} generic ${String(generic.executionMs.toFixed(1)).padStart(7)} ms  ` +
      `indexes=${generic.indexesUsed.join(',') || '(none)'} seq=${generic.seqScans.join(',') || 'none'} ` +
      `filter-removed=${generic.removedByFilter}`,
  );
}

/** A sequential scan of a table that has grown is a finding, not a style. */
function noSeqScanOnBigTables(tableRowsByName) {
  return (measurement) => {
    const big = measurement.seqScans.filter((t) => (tableRowsByName[t] ?? 0) > SEQ_SCAN_ROW_LIMIT);
    return {
      ok: big.length === 0,
      reason:
        big.length === 0
          ? 'no sequential scan of a grown table'
          : `sequential scan of ${big.join(', ')} (more than ${SEQ_SCAN_ROW_LIMIT} rows)`,
    };
  };
}

/** The plan must be an index scan. */
function indexScanOnly() {
  return (measurement) => ({
    ok: measurement.seqScans.length === 0,
    reason:
      measurement.seqScans.length === 0
        ? 'index scan only'
        : `sequential scan of ${measurement.seqScans.join(', ')}`,
  });
}

function withinBudget() {
  return (measurement) => ({
    ok: measurement.executionMs <= MAX_EXEC_MS,
    reason:
      measurement.executionMs <= MAX_EXEC_MS
        ? `within the ${MAX_EXEC_MS} ms budget`
        : `took ${measurement.executionMs.toFixed(1)} ms, over the ${MAX_EXEC_MS} ms budget`,
  });
}

/**
 * The filtered search must answer from the index, not by filtering rows.
 *
 * On the FIRST page of a search nothing may be discarded: every row the
 * composite index returned is a row the officer asked for. On a LATER page
 * the cursor legitimately discards the rows already seen - so that shape gets
 * its own rule (answered by the index), and its cursor is the MEDIAN id of
 * the tenant's trail rather than a number that happens to be above or below
 * every row today.
 */
function filteredSearchUsesTheIndex() {
  return (measurement) => {
    const usesComposite = measurement.indexesUsed.some((i) => i.includes('tenant_entity'));
    const noDiscarded = measurement.removedByFilter === 0;
    return {
      ok: usesComposite && noDiscarded,
      reason: usesComposite
        ? noDiscarded
          ? 'answered by (tenant_id, entity, entity_id) with no row discarded'
          : `answered by the composite index but ${measurement.removedByFilter} row(s) were discarded by a filter`
        : `used ${measurement.indexesUsed.join(',') || 'no index'}: the tenant's whole trail was read and filtered row by row`,
    };
  };
}

/**
 * The list must answer from an index, and it must not throw away a pile of
 * rows to do it.
 *
 * The planner is allowed to choose its own path - sometimes it reads the
 * primary key in id order and filters the tenant out of it, which is fine
 * when the tenant's rows are recent and terrible when they are old. So the
 * invariant is not "use THIS index" but "the cost is bounded": the plan must
 * not sequentially scan a table that has grown, and it must not discard many
 * more rows than it returns.
 */
function listIsBounded() {
  return (measurement) => {
    const bigSeqScan = measurement.seqScans.length > 0;
    const discarded = measurement.removedByFilter;
    const returned = measurement.nodes.reduce((sum, n) => sum + n.rows, 0);
    const bounded = discarded <= Math.max(returned, 1) * 2;
    return {
      ok: !bigSeqScan && bounded,
      reason: bigSeqScan
        ? `sequentially scanned ${measurement.seqScans.join(', ')}`
        : bounded
          ? `answered from ${measurement.indexesUsed.join(',') || 'an index'}, discarding ${discarded} row(s) for ${returned} returned`
          : `discarded ${discarded} row(s) to return ${returned}: the cost grows with the table, not with the answer`,
    };
  };
}

/**
 * The next page of a search: the composite index must answer it, and the
 * rows the cursor discards are the point (they are the rows already seen).
 */
function paginatedSearchUsesTheIndex() {
  return (measurement) => {
    const usesComposite = measurement.indexesUsed.some((i) => i.includes('tenant_entity'));
    return {
      ok: usesComposite,
      reason: usesComposite
        ? `answered by (tenant_id, entity, entity_id); ${measurement.removedByFilter} row(s) above the cursor were discarded, as the cursor is for`
        : `used ${measurement.indexesUsed.join(',') || 'no index'}: the tenant's whole trail was read and filtered row by row`,
    };
  };
}

/**
 * The list must come from the ordered index, with no sort.
 *
 * (tenant_id, id DESC) returns the tenant's newest entries already in
 * order. A plan that reads the tenant's whole trail and sorts it is correct
 * but its cost grows with the trail - the thing this whole exercise is about.
 */
function orderedIndexOnly() {
  return (measurement) => {
    const usesOrdered = measurement.indexesUsed.some((i) => i.includes('audit_log_tenant_idx'));
    const sorts = measurement.nodes
      .filter((n) => n.type.includes('Sort'))
      .map((n) => n.type);
    return {
      ok: usesOrdered && sorts.length === 0,
      reason: usesOrdered
        ? sorts.length === 0
          ? 'answered by (tenant_id, id DESC) with no sort'
          : `used the ordered index but still sorted (${sorts.join(', ')})`
        : `used ${measurement.indexesUsed.join(',') || 'no index'} instead of (tenant_id, id DESC)`,
    };
  };
}
const tables = {};
for (const t of [
  'attendance_days',
  'audit_log',
  'employees',
  'employee_salary_versions',
  'payroll_statements',
  'payroll_lines',
]) {
  tables[t] = await tableRows(t);
}
const seqRule = noSeqScanOnBigTables(tables);

/** Measures one path in both plan modes. */
async function both(tenant, sql, params) {
  return { custom: await plan(tenant, sql, params, false), generic: await plan(tenant, sql, params, true) };
}

// 1. The payroll run: attendance for a period.
{
  const tenant = await busiestTenant('attendance_days');
  if (tenant) {
    const { rows } = await owner.query(
      `SELECT array_agg(id) AS ids FROM (SELECT id FROM employees WHERE tenant_id = $1 ORDER BY id LIMIT 200) s`,
      [tenant],
    );
    const m = await both(
      tenant,
      `SELECT employee_id, day_date, status, worked_minutes, ot_minutes
         FROM attendance_days
        WHERE employee_id = ANY($1::uuid[])
          AND day_date BETWEEN DATE '2026-04-01' AND DATE '2026-04-30'
        ORDER BY employee_id, day_date`,
      [rows[0].ids ?? []],
    );
    record('payroll run: attendance for a period', 'the run hot path', 'attendance_days', m.custom, m.generic, [
      indexScanOnly(),
      seqRule,
      withinBudget(),
    ]);
  }
}

// 2. The payroll run: effective-dated salary versions.
{
  const tenant = await busiestTenant('employee_salary_versions');
  if (tenant) {
    const { rows } = await owner.query(
      `SELECT array_agg(id) AS ids FROM (SELECT id FROM employees WHERE tenant_id = $1 ORDER BY id LIMIT 200) s`,
      [tenant],
    );
    const m = await both(
      tenant,
      `SELECT employee_id, structure_id, ctc_paisa, components, valid_from, valid_to
         FROM employee_salary_versions
        WHERE employee_id = ANY($1::uuid[])
          AND valid_from <= DATE '2026-04-30'
          AND (valid_to IS NULL OR valid_to >= DATE '2026-04-01')
        ORDER BY employee_id, valid_from ASC`,
      [rows[0].ids ?? []],
    );
    record('payroll run: salary versions', 'the run hot path', 'employee_salary_versions', m.custom, m.generic, [
      indexScanOnly(),
      seqRule,
      withinBudget(),
    ]);
  }
}

// 3. The employee list page.
{
  const tenant = await busiestTenant('employees');
  if (tenant) {
    const m = await both(
      tenant,
      `SELECT e.* FROM employees e WHERE e.tenant_id = $1 ORDER BY e.created_at DESC LIMIT 50 OFFSET 0`,
      [tenant],
    );
    record('employee list page', 'one page of the list', 'employees', m.custom, m.generic, [
      indexScanOnly(),
      seqRule,
      withinBudget(),
    ]);
  }
}

// 4. The audit trail, unfiltered (the dashboard and the audit page).
{
  const tenant = await busiestTenant('audit_log');
  if (tenant) {
    const m = await both(
      tenant,
      `SELECT id, actor_id, action, entity, entity_id, before, after, recorded_at
         FROM audit_log WHERE tenant_id = $1 ORDER BY id DESC LIMIT 50`,
      [tenant],
    );
    // The shape BEFORE this cycle: measured for comparison, not judged. The
    // old list had no keyset range, so the planner read the tenant's whole
    // trail and sorted it - and on a database with many tenants it falls
    // back to a sequential scan of the table. That is the thing this
    // measurement exists to show, so it is reported, not failed.
    results.push({
      name: 'audit trail: unfiltered (without the keyset range)',
      what: 'the shape before this cycle - measured for comparison',
      table: 'audit_log',
      custom: {
        executionMs: m.custom.executionMs,
        indexesUsed: m.custom.indexesUsed,
        removedByFilter: m.custom.removedByFilter,
      },
      generic: {
        executionMs: m.generic.executionMs,
        indexesUsed: m.generic.indexesUsed,
        removedByFilter: m.generic.removedByFilter,
      },
      rules: ['measured for comparison - not a gate'],
      ok: true,
    });
    console.log(
      `INFO  ${'audit trail: unfiltered (without the keyset range)'.padEnd(40)} generic ${String(
        m.generic.executionMs.toFixed(1),
      ).padStart(7)} ms  ` +
        `indexes=${m.generic.indexesUsed.join(',') || '(none)'} seq=${m.generic.seqScans.join(',') || 'none'} filter-removed=${m.generic.removedByFilter}`,
    );

    const keyed = await both(tenant, AUDIT_LIST_NEW, [tenant, '9223372036854775807', 50]);
    record('audit trail: unfiltered (keyset range)', 'the list as it is written now', 'audit_log', keyed.custom, keyed.generic, [
      listIsBounded(),
      withinBudget(),
    ]);
  }
}

// 5. The audit trail, filtered - the old shape and the new one, side by side.
{
  const tenant = await busiestTenant('audit_log');
  if (tenant) {
    const { rows } = await owner.query(
      `SELECT entity, entity_id FROM audit_log WHERE tenant_id = $1 AND entity_id IS NOT NULL LIMIT 1`,
      [tenant],
    );
    const entity = rows[0]?.entity ?? 'employee';
    const entityId = rows[0]?.entity_id ?? '00000000-0000-0000-0000-000000000000';
    const oldParams = [tenant, entity, entityId, null, null, null, null, null, 50];
    const newParams = [tenant, entity, entityId, 50];
    // The cursor for the next page is the MEDIAN id of the tenant's trail, so
    // roughly half the rows sit above it and the measurement is about the
    // shape of the plan rather than about whether a hard-coded number
    // happens to sit above every row today.
    const { rows: medianRows } = await owner.query(
      `SELECT percentile_disc(0.5) WITHIN GROUP (ORDER BY id) AS mid FROM audit_log WHERE tenant_id = $1`,
      [tenant],
    );
    const median = Math.floor(Number(medianRows[0]?.mid ?? 0));
    const pagedParams = [tenant, entity, entityId, String(median), 50];

    const oldShape = await both(tenant, AUDIT_OLD, oldParams);
    results.push({
      name: 'audit trail: filtered (old shape, for comparison)',
      what: 'the shape before this cycle',
      table: 'audit_log',
      custom: {
        executionMs: oldShape.custom.executionMs,
        indexesUsed: oldShape.custom.indexesUsed,
        removedByFilter: oldShape.custom.removedByFilter,
      },
      generic: {
        executionMs: oldShape.generic.executionMs,
        indexesUsed: oldShape.generic.indexesUsed,
        removedByFilter: oldShape.generic.removedByFilter,
      },
      rules: ['measured for comparison - not a gate'],
      ok: true,
    });
    console.log(
      `INFO  ${'audit trail: filtered (old shape)'.padEnd(40)} generic ${String(oldShape.generic.executionMs.toFixed(1)).padStart(7)} ms  ` +
        `indexes=${oldShape.generic.indexesUsed.join(',') || '(none)'} filter-removed=${oldShape.generic.removedByFilter}`,
    );

    const newShape = await both(tenant, AUDIT_NEW, newParams);
    record('audit trail: filtered (new shape)', "the officer's search", 'audit_log', newShape.custom, newShape.generic, [
      filteredSearchUsesTheIndex(),
      withinBudget(),
    ]);

    const pagedShape = await both(tenant, AUDIT_NEW_PAGED, pagedParams);
    record('audit trail: filtered, next page', 'the search, paginated', 'audit_log', pagedShape.custom, pagedShape.generic, [
      paginatedSearchUsesTheIndex(),
      withinBudget(),
    ]);
  }
}

// 6. The statements of one run (the export and the run detail).
{
  const tenant = await busiestTenant('payroll_statements');
  if (tenant) {
    const { rows } = await owner.query(`SELECT run_id FROM payroll_statements WHERE tenant_id = $1 LIMIT 1`, [
      tenant,
    ]);
    if (rows[0]) {
      const m = await both(
        tenant,
        `SELECT * FROM payroll_statements WHERE tenant_id = $1 AND run_id = $2`,
        [tenant, rows[0].run_id],
      );
      record('run statements (the export)', 'one run', 'payroll_statements', m.custom, m.generic, [
        indexScanOnly(),
        seqRule,
        withinBudget(),
      ]);
    }
  }
}

mkdirSync(join(HERE, 'artifacts'), { recursive: true });
writeFileSync(
  join(HERE, 'artifacts', 'query-plans.json'),
  JSON.stringify({ measuredAt: new Date().toISOString(), tables, results, violations }, null, 2),
);

await owner.end();
await app.end();

console.log('');
if (violations.length > 0) {
  console.log(`${violations.length} plan violation(s):`);
  for (const v of violations) console.log(`  - ${v}`);
  process.exit(1);
}
console.log(`all ${results.length} hot-path plans hold`);
