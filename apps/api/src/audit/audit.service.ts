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
  limit?: number;
}

export interface AuditEntry {
  id: string;
  action: string;
  actor: string | null;
  entity: string;
  entityId: string | null;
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

@Injectable()
export class AuditService {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  async list(tenantId: string, query: AuditQuery): Promise<{ items: AuditEntry[] }> {
    const limit = this.boundedLimit(query.limit);
    const entity = query.entity?.trim() || null;
    const entityId = query.entityId?.trim() || null;

    return this.db.withTenant(tenantId, async (client) => {
      const result = await client.query<{
        id: string;
        actor_id: string | null;
        action: string;
        entity: string;
        entity_id: string | null;
        recorded_at: Date;
        prev_hash: string | null;
        entry_hash: string | null;
      }>(
        `SELECT id, actor_id, action, entity, entity_id, recorded_at, prev_hash, entry_hash
           FROM audit_log
          WHERE tenant_id = $1
            AND ($2::text IS NULL OR entity = $2)
            AND ($3::text IS NULL OR entity_id = $3)
          ORDER BY id DESC
          LIMIT $4`,
        [tenantId, entity, entityId, limit],
      );
      return {
        items: result.rows.map((row) => ({
          id: String(row.id),
          action: row.action,
          actor: row.actor_id,
          entity: row.entity,
          entityId: row.entity_id,
          recordedAt: row.recorded_at,
          prevHash: row.prev_hash,
          entryHash: row.entry_hash,
        })),
      };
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

  private boundedLimit(value: number | undefined): number {
    if (value === undefined) return 50;
    if (!Number.isFinite(value) || value < 1) {
      throw new BadRequestException('limit must be a positive integer');
    }
    return Math.min(Math.trunc(value), 500);
  }
}
