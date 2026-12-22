/**
 * Audit trail reads and chain verification.
 *
 * audit_log is append-only and hash-chained per tenant by a DB trigger:
 * entry_hash = sha256(prev_hash | tenant | actor | action | entity | entity_id |
 *                     before | after | recorded_at).
 *
 * verify() walks the chain oldest → newest and recomputes the hash with the
 * EXACT text Postgres used (the raw `before::text`, `after::text` and
 * `recorded_at::text` are selected from SQL rather than reconstructed from JS
 * values, which would lose microseconds and jsonb canonicalisation). The first
 * mismatch is reported with its id and reason.
 *
 * Caveat: timestamptz::text depends on the session TimeZone. Verification must
 * run against a database whose TimeZone matches the one used when the rows were
 * written (normally both are the server default). A timezone change would show
 * up as an ENTRY_HASH_MISMATCH even though the rows are intact.
 */
import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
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
  };
}

interface ChainRow {
  id: string;
  tenant_id: string;
  actor_id: string;
  action: string;
  entity: string;
  entity_id: string;
  before_text: string;
  after_text: string;
  recorded_at_text: string;
  prev_hash: string | null;
  entry_hash: string | null;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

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
    return this.db.withTenant(tenantId, async (client) => {
      const result = await client.query<ChainRow>(
        `SELECT id,
                tenant_id::text                           AS tenant_id,
                coalesce(actor_id::text, '')               AS actor_id,
                action,
                entity,
                coalesce(entity_id, '')                    AS entity_id,
                coalesce(before::text, '')                 AS before_text,
                coalesce(after::text, '')                  AS after_text,
                recorded_at::text                         AS recorded_at_text,
                prev_hash,
                entry_hash
           FROM audit_log
          WHERE tenant_id = $1
          ORDER BY id ASC`,
        [tenantId],
      );

      let expectedPrev: string | null = null;
      let checked = 0;
      for (const row of result.rows) {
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
          };
        }

        // Identical concatenation to the audit_log_chain() trigger.
        const expectedEntry = sha256Hex(
          `${expectedPrev ?? ''}|${row.tenant_id}|${row.actor_id}|${row.action}|${row.entity}|${row.entity_id}|${row.before_text}|${row.after_text}|${row.recorded_at_text}`,
        );
        if (row.entry_hash !== expectedEntry) {
          return {
            ok: false,
            checked,
            firstBreak: {
              id: String(row.id),
              reason: 'ENTRY_HASH_MISMATCH',
              expectedPrevHash: expectedPrev,
              actualPrevHash: row.prev_hash,
              expectedEntryHash: expectedEntry,
              actualEntryHash: row.entry_hash,
            },
          };
        }

        expectedPrev = row.entry_hash;
      }

      return { ok: true, checked };
    });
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
