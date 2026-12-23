/**
 * SAVED VIEWS: a filter preset per report, kept in `tenant_settings`.
 *
 * The setting is effective-dated like every other tenant setting: a write
 * CLOSES the open row (`recorded_until = now()`) and INSERTS a new one with
 * `recorded_at = clock_timestamp()`. The latest row is the one with
 * `recorded_until IS NULL`; the closed rows are the history of what the views
 * were, and nothing is ever edited in place.
 *
 * Mutations take a per-tenant advisory lock first, so two concurrent saves
 * cannot both read the same list and each write back a list missing the
 * other's view.
 *
 * The stored value is `{ views: [{ id, report, name, filters, updatedAt }] }`.
 * A view names one of the FOUR reports and a filter bag that `readFilters`
 * has already whitelisted - never SQL, never a table name.
 */
import type pg from 'pg';
import { REPORT_KINDS, type ReportFilters, type ReportKind, type SavedView } from './reports.types.js';

export const SAVED_VIEWS_SETTING_KEY = 'report_saved_views';

/** The open setting row's value, parsed leniently: a corrupt row is an empty list, never a 500. */
export function parseSavedViews(value: unknown): SavedView[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  const views = (value as { views?: unknown }).views;
  if (!Array.isArray(views)) return [];
  const out: SavedView[] = [];
  for (const entry of views) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const view = entry as Record<string, unknown>;
    if (typeof view.id !== 'string' || view.id === '') continue;
    if (typeof view.name !== 'string' || view.name === '') continue;
    if (typeof view.report !== 'string' || !(REPORT_KINDS as readonly string[]).includes(view.report)) continue;
    if (!view.filters || typeof view.filters !== 'object' || Array.isArray(view.filters)) continue;
    out.push({
      id: view.id,
      report: view.report as ReportKind,
      name: view.name,
      filters: view.filters as ReportFilters,
      updatedAt: typeof view.updatedAt === 'string' ? view.updatedAt : '',
    });
  }
  return out;
}

/** The tenant's saved views: the latest open setting row, or none. */
export async function loadSavedViews(client: pg.PoolClient, tenantId: string): Promise<SavedView[]> {
  const result = await client.query<{ value: unknown }>(
    `SELECT value FROM tenant_settings
      WHERE tenant_id = $1 AND key = $2 AND recorded_until IS NULL
      ORDER BY recorded_at DESC
      LIMIT 1`,
    [tenantId, SAVED_VIEWS_SETTING_KEY],
  );
  return parseSavedViews(result.rows[0]?.value);
}

/** Close the open row and insert the new list. Caller holds the lock and the transaction. */
export async function saveSavedViews(
  client: pg.PoolClient,
  tenantId: string,
  userId: string,
  views: SavedView[],
): Promise<void> {
  await client.query(
    `UPDATE tenant_settings
        SET recorded_until = now(),
            valid_to = CASE WHEN valid_from < current_date THEN current_date - 1 ELSE current_date END
      WHERE tenant_id = $1 AND key = $2 AND recorded_until IS NULL`,
    [tenantId, SAVED_VIEWS_SETTING_KEY],
  );
  await client.query(
    `INSERT INTO tenant_settings (tenant_id, key, value, valid_from, recorded_at, created_by)
     VALUES ($1, $2, $3::jsonb, current_date, clock_timestamp(), $4)`,
    [tenantId, SAVED_VIEWS_SETTING_KEY, JSON.stringify({ views }), userId],
  );
}

/** Serialise this tenant's saved-view writes inside their transaction. */
export async function lockSavedViews(client: pg.PoolClient, tenantId: string): Promise<void> {
  await client.query(`SELECT pg_advisory_xact_lock(hashtext('report_saved_views'), hashtext($1::text))`, [
    tenantId,
  ]);
}
