/**
 * Audit trail reads and chain verification.
 *
 * audit_log is append-only and hash-chained per tenant by a DB trigger. Rows
 * carry a hash_version: v1 rows use the exact legacy preimage from
 * 0001_platform.sql, while v2 rows use an injective, domain-separated,
 * timezone-independent preimage (audit_preimage_v2 in migration 0099).
 *
 * verify() walks the chain oldest → newest in bounded keyset batches of 5,000
 * rows. Each batch is its own short withTenant read transaction (the pool
 * connection is released between batches), and the expected hash is computed
 * inside SQL by the same helper the trigger uses: constant Node memory even
 * for tenants with millions of audit rows, and v1/v2 rows verify identically
 * regardless of JS formatting.
 */
import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { DatabaseService } from '../db/database.service.js';

export interface AuditQuery {
  entity?: string;
  entityId?: string;
  actorId?: string;
  action?: string;
  from?: string;
  to?: string;
  cursor?: string;
  limit?: number;
}

export interface AuditEntry {
  id: string;
  action: string;
  actor: string | null;
  /**
   * The actor's name and email, resolved from the users table by the API.
   *
   * The screen used to resolve ids itself by calling /v1/admin/users, which
   * answers only for an unrestricted tenant admin - a payroll manager with
   * scoped access saw "5173cdfa." where the auditor needed a name. Reading
   * the audit trail is already gated by payroll.view; showing WHO did the
   * thing is part of what that permission means.
   */
  actorName: string | null;
  actorEmail: string | null;
  entity: string;
  entityId: string | null;
  before: unknown;
  after: unknown;
  recordedAt: Date;
  prevHash: string | null;
  entryHash: string | null;
}

export interface AuditVerifyResult {
  ok: boolean;
  checked: number;
  firstBreak?: {
    id: string;
    reason: 'PREV_HASH_MISMATCH' | 'ENTRY_HASH_MISMATCH';
    expectedPrevHash: string | null;
    actualPrevHash: string | null;
    expectedEntryHash: string;
    actualEntryHash: string | null;
  } | null;
  /** Additive: last audit row id proven intact (null for an empty chain). */
  verifiedThroughId?: string | null;
}

interface ChainRow {
  id: string;
  hash_version: number;
  prev_hash: string | null;
  entry_hash: string | null;
  expected_hash: string;
}

export const AUDIT_VERIFY_BATCH_SIZE = 5000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The top of the id space.
 *
 * The audit trail's ids come from one sequence, so "everything" is "anything
 * below this". It is the cursor for the first page of the list.
 */
const MAX_ID = '9223372036854775807';

@Injectable()
export class AuditService {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  async list(tenantId: string, query: AuditQuery): Promise<{ items: AuditEntry[]; nextCursor: string | null }> {
    const limit = this.boundedLimit(query.limit);
    const entity = query.entity?.trim() || null;
    const entityId = query.entityId?.trim() || null;
    const actorId = query.actorId?.trim() || null;
    const action = query.action?.trim() || null;
    const from = this.validateDate(query.from, 'from');
    const to = this.validateDate(query.to, 'to');
    const cursor = this.validateCursor(query.cursor);

    if (actorId !== null && !UUID_RE.test(actorId)) {
      throw new BadRequestException('actorId must be a valid uuid');
    }

    // The WHERE is built from the filters that are actually present.
    //
    // The shape used to be `($2::text IS NULL OR entity = $2)` for every
    // filter. That reads like a nullable parameter, but the planner cannot
    // use it: the predicate is not an equality on the column, so the search
    // for one employee fell back to scanning the tenant's whole audit trail
    // in id order and filtering row by row. Measured on the pilot data (see
    // docs/performance/QUERY-PLANS.md): the filtered search read the tenant
    // index instead of (tenant_id, entity, entity_id) and its cost grew with
    // the tenant's audit volume - the payroll officer's "who changed this
    // employee" question got slower every month the tenant ran.
    //
    // A filter that is absent is simply not in the WHERE. A filter that is
    // present is a plain equality, which the composite index can answer.
    //
    // The date filter casts the PARAMETER, not the column: `recorded_at::date
    // >= $6::date` puts the cast on the indexed column and no index can be
    // used; `recorded_at >= $6::date` keeps the column bare and the index
    // (tenant_id, recorded_at DESC) answers it. The upper bound is the day
    // AFTER the to-date, so a whole day is included - the same rows the
    // `::date <=` form included.
    const filters: string[] = [];
    const params: unknown[] = [tenantId];
    const add = (clause: string, value: unknown): void => {
      params.push(value);
      filters.push(clause.replace('?', `$${params.length}`));
    };
    if (entity !== null) add('entity = ?', entity);
    if (entityId !== null) add('entity_id = ?', entityId);
    if (actorId !== null) add('actor_id = ?', actorId);
    if (action !== null) add('action = ?', action);
    if (from !== null) add('recorded_at >= ?::date', from);
    if (to !== null) add('recorded_at < (?::date + 1)', to);

    const COLUMNS = 'id, actor_id, action, entity, entity_id, before, after, recorded_at, prev_hash, entry_hash';
    const hasFilters = filters.length > 0;

    // Three shapes, each measured (tests/load/query-plans.mjs):
    //
    // 1. No filters - the recent list. The keyset range on
    //    (tenant_id, id DESC) makes the planner read the newest rows from
    //    that index instead of reading the tenant's whole trail and sorting
    //    it. The first page is the next page with the cursor at the top of
    //    the id space.
    // 2. Filters, no cursor - a search. The composite index
    //    (tenant_id, entity, entity_id) answers the equality and the matched
    //    rows are sorted.
    // 3. Filters AND a cursor - the next page of a search. The range would
    //    make the ordered path look cheap, and then the filter is applied to
    //    every row the tenant owns; so the matched rows are materialised
    //    first and the range is applied to them.
    let sql: string;
    if (!hasFilters) {
      params.push(cursor ?? MAX_ID);
      sql =
        `SELECT ${COLUMNS} FROM audit_log
          WHERE tenant_id = $1 AND id < $${params.length}::bigint
          ORDER BY id DESC
          LIMIT $${params.length + 1}`;
      params.push(limit);
    } else if (cursor === null) {
      params.push(limit);
      sql =
        `SELECT ${COLUMNS} FROM audit_log
          WHERE tenant_id = $1 AND ${filters.join(' AND ')}
          ORDER BY id DESC
          LIMIT $${params.length}`;
    } else {
      params.push(cursor);
      params.push(limit);
      sql =
        `WITH matched AS MATERIALIZED (
            SELECT ${COLUMNS} FROM audit_log
             WHERE tenant_id = $1 AND ${filters.join(' AND ')}
         )
         SELECT ${COLUMNS} FROM matched
          WHERE id < $${params.length - 1}::bigint
          ORDER BY id DESC
          LIMIT $${params.length}`;
    }

    return this.db.withTenant(tenantId, async (client) => {
      const result = await client.query<{
        id: string;
        actor_id: string | null;
        action: string;
        entity: string;
        entity_id: string | null;
        before: unknown;
        after: unknown;
        recorded_at: Date;
        prev_hash: string | null;
        entry_hash: string | null;
      }>(
        sql,
        params,
      );
      const items = result.rows.map((row) => ({
        id: String(row.id),
        action: row.action,
        actor: row.actor_id,
        actorName: null as string | null,
        actorEmail: null as string | null,
        entity: row.entity,
        entityId: row.entity_id,
        before: row.before ?? null,
        after: row.after ?? null,
        recordedAt: row.recorded_at,
        prevHash: row.prev_hash,
        entryHash: row.entry_hash,
      }));
      // Resolve the actors who appear on this page. One extra query per page
      // (never per row); a missing user (deleted since) leaves the id, which
      // is the honest fallback.
      const actorIds = Array.from(
        new Set(items.map((item) => item.actor).filter((id): id is string => typeof id === 'string' && UUID_RE.test(id))),
      );
      if (actorIds.length > 0) {
        const users = await client.query<{ id: string; full_name: string | null; email: string | null }>(
          `SELECT id, full_name, email FROM users WHERE tenant_id = $1 AND id = ANY($2::uuid[])`,
          [tenantId, actorIds],
        );
        const byId = new Map(users.rows.map((u) => [u.id, u]));
        for (const item of items) {
          const whose = item.actor ? byId.get(item.actor) : undefined;
          if (whose) {
            item.actorName = whose.full_name ?? null;
            item.actorEmail = whose.email ?? null;
          }
        }
      }
      const last = items.length > 0 ? items[items.length - 1] : undefined;
      const nextCursor = items.length === limit && last !== undefined ? last.id : null;
      return { items, nextCursor };
    });
  }

  async verify(tenantId: string): Promise<AuditVerifyResult> {
    const maxId = await this.db.withTenant(tenantId, async (client) => {
      const r = await client.query<{ max_id: string | null }>(
        `SELECT max(id)::text AS max_id FROM audit_log WHERE tenant_id = $1`,
        [tenantId],
      );
      return r.rows[0]?.max_id ?? null;
    });
    if (maxId === null) {
      return { ok: true, checked: 0, firstBreak: null, verifiedThroughId: null };
    }

    let lastId = '-9223372036854775808';
    let expectedPrev: string | null = null;
    let checked = 0;
    let verifiedThroughId: string | null = null;

    for (;;) {
      const rows = await this.db.withTenant(tenantId, async (client) => {
        const r = await client.query<ChainRow>(
          `SELECT id::text AS id,
                  hash_version,
                  prev_hash,
                  entry_hash,
                  audit_entry_hash_for_row(
                    hash_version, prev_hash, tenant_id, actor_id, action, entity,
                    entity_id, before::text, after::text, recorded_at
                  ) AS expected_hash
             FROM audit_log
            WHERE tenant_id = $1
              AND id > $2::bigint
              AND id <= $3::bigint
            ORDER BY audit_log.id ASC
            LIMIT $4`,
          [tenantId, lastId, maxId, AUDIT_VERIFY_BATCH_SIZE],
        );
        return r.rows;
      });
      if (rows.length === 0) break;

      for (const row of rows) {
        checked += 1;

        if ((row.prev_hash ?? null) !== expectedPrev) {
          return {
            ok: false,
            checked,
            firstBreak: {
              id: String(row.id),
              reason: 'PREV_HASH_MISMATCH',
              expectedPrevHash: expectedPrev,
              actualPrevHash: row.prev_hash,
              expectedEntryHash: '',
              actualEntryHash: row.entry_hash,
            },
            verifiedThroughId,
          };
        }

        if (row.entry_hash !== row.expected_hash) {
          return {
            ok: false,
            checked,
            firstBreak: {
              id: String(row.id),
              reason: 'ENTRY_HASH_MISMATCH',
              expectedPrevHash: expectedPrev,
              actualPrevHash: row.prev_hash,
              expectedEntryHash: row.expected_hash,
              actualEntryHash: row.entry_hash,
            },
            verifiedThroughId,
          };
        }

        expectedPrev = row.entry_hash;
        verifiedThroughId = String(row.id);
        lastId = String(row.id);
      }
      if (rows.length < AUDIT_VERIFY_BATCH_SIZE) break;
    }

    return { ok: true, checked, firstBreak: null, verifiedThroughId };
  }

  private validateDate(value: string | undefined, name: string): string | null {
    if (value === undefined) return null;
    const trimmed = value.trim();
    if (trimmed === '') return null;
    const parsed = new Date(trimmed);
    if (Number.isNaN(parsed.getTime())) {
      throw new BadRequestException(`${name} must be a valid ISO date`);
    }
    return trimmed;
  }

  private validateCursor(value: string | undefined): string | null {
    if (value === undefined) return null;
    const trimmed = value.trim();
    if (trimmed === '') return null;
    if (!/^\d+$/.test(trimmed)) {
      throw new BadRequestException('cursor must be a valid id');
    }
    return trimmed;
  }

  private boundedLimit(value: number | undefined): number {
    if (value === undefined) return 50;
    if (!Number.isFinite(value) || value < 1) {
      throw new BadRequestException('limit must be a positive integer');
    }
    return Math.min(Math.trunc(value), 500);
  }
}
