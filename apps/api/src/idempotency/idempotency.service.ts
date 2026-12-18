import { ConflictException, Inject, Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { DatabaseService } from '../db/database.service.js';

function canonicalize(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalize).join(',') + ']';
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalize((value as any)[k])).join(',') + '}';
}

/**
 * How long a claim may sit IN_PROGRESS before another request with the same
 * key and the same body may take it over.
 *
 * The window has to be longer than any of the mutations this protects (all of
 * them finish in milliseconds) and short enough that a client retrying after a
 * crash is not blocked for long. Two minutes is comfortably on both sides of
 * that: no protected mutation takes anywhere near that long, and a person
 * retrying after a crash will not wait longer than that for the key to free.
 */
const STALE_IN_PROGRESS_MS = 2 * 60 * 1000;

@Injectable()
export class IdempotencyService {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  static hashRequest(method: string, path: string, body: unknown): string {
    const canonical = canonicalize(body === undefined ? null : body);
    return createHash('sha256').update(`${method.toUpperCase()}\n${path}\n${canonical}`).digest('hex');
  }

  async run<TBody>(
    tenantId: string,
    key: string,
    requestHash: string,
    fn: () => Promise<{ status: number; body: TBody }>,
    meta: { route: string; actorId?: string | null } = { route: 'unknown' },
  ): Promise<{ status: number; body: TBody; replayed: boolean }> {
    let claimed = false;
    await this.db.withTenant(tenantId, async (client) => {
      // Claim the key, or take it over from a request that died.
      //
      // The second branch is the important one: a process killed between the
      // claim and the completion leaves the row IN_PROGRESS forever, and every
      // later retry of that key would be refused with 409 - which is exactly
      // the retry a client makes after a crash. A row that has been in
      // progress for more than the stale window belonged to a process that is
      // gone, so the same request may take it over.
      //
      // The takeover requires the SAME request hash: a stale key must never be
      // silently reused for a different body.
      const r = await client.query(
        `INSERT INTO idempotency_keys (tenant_id, key, request_hash, state)
         VALUES ($1, $2, $3, 'IN_PROGRESS')
         ON CONFLICT (tenant_id, key) DO UPDATE
            SET request_hash = EXCLUDED.request_hash,
                created_at   = now(),
                state        = 'IN_PROGRESS'
          WHERE idempotency_keys.state = 'IN_PROGRESS'
            AND idempotency_keys.request_hash = EXCLUDED.request_hash
            AND idempotency_keys.created_at < now() - ($4 || ' milliseconds')::interval
         RETURNING tenant_id, (xmax = 0) AS inserted`,
        [tenantId, key, requestHash, String(STALE_IN_PROGRESS_MS)],
      );
      claimed = r.rows.length > 0;
    });

    if (!claimed) {
      const existing = await this.db.withTenant(tenantId, async (client) => {
        const r = await client.query<{
          request_hash: string; state: string; response_status: number | null; response_body: unknown;
        }>(
          `SELECT request_hash, state, response_status, response_body FROM idempotency_keys WHERE tenant_id=$1 AND key=$2`,
          [tenantId, key],
        );
        return r.rows[0];
      });
      if (!existing) throw new Error('idempotency row missing');
      if (existing.request_hash !== requestHash) {
        throw new ConflictException(
          'idempotency key reused with a different request: send a new Idempotency-Key',
        );
      }
      if (existing.state === 'IN_PROGRESS') {
        throw new ConflictException('request already in progress');
      }
      if (existing.state === 'FAILED') {
        throw new ConflictException(
          'the previous attempt with this key failed: send a new Idempotency-Key to retry',
        );
      }
      // replay audit
      await this.db.withTenant(tenantId, async (client) => {
        await client.query(
          `INSERT INTO audit_log (tenant_id, actor_id, action, entity, entity_id, after)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
          [tenantId, meta.actorId ?? null, 'idempotency.replay', 'idempotency_key', key, JSON.stringify({ route: meta.route, key, replayed: true })],
        );
      });
      return { status: existing.response_status ?? 200, body: existing.response_body as TBody, replayed: true };
    }

    let result: { status: number; body: TBody };
    try {
      result = await fn();
    } catch (err) {
      await this.db.withTenant(tenantId, async (client) => {
        await client.query(
          `UPDATE idempotency_keys SET state='FAILED', completed_at=now() WHERE tenant_id=$1 AND key=$2`,
          [tenantId, key],
        );
      });
      throw err;
    }

    await this.db.withTenant(tenantId, async (client) => {
      await client.query(
        `UPDATE idempotency_keys
            SET state='COMPLETED', response_status=$3, response_body=$4::jsonb, completed_at=now()
          WHERE tenant_id=$1 AND key=$2`,
        [tenantId, key, result.status, JSON.stringify(result.body)],
      );
    });

    return { status: result.status, body: result.body, replayed: false };
  }
}