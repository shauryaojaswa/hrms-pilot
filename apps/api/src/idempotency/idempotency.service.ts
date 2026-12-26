import { HttpException, Inject, Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type pg from 'pg';
import { DatabaseService } from '../db/database.service.js';
import { log } from '../common/logging.js';
import { writeAuditLog } from '../audit/audit-log.js';
import { canonicalEncodeV2 } from '../../../../packages/payroll-runner/src/canonical-v2.js';
import {
  IdempotencyHttpException,
  idempotencyInProgress,
  idempotencyKeyReused,
  idempotencyLegacyFailed,
  idempotencySuperseded,
} from './idempotency.errors.js';
import { markIdempotentReplay } from './idempotency.interceptor.js';

/** How long a claim may sit IN_PROGRESS before a same-body request takes it over. */
const DEFAULT_STALE_IN_PROGRESS_MS = 2 * 60 * 1000;
const PURGE_BATCH_LIMIT = 5000;
const PURGE_MAX_BATCHES = 100;

export function resolveIdempotencyStaleMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.IDEMPOTENCY_STALE_IN_PROGRESS_MS;
  if (raw === undefined || raw === '') return DEFAULT_STALE_IN_PROGRESS_MS;
  if (!/^\d+$/.test(raw)) {
    throw new RangeError('IDEMPOTENCY_STALE_IN_PROGRESS_MS must be a positive integer');
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError('IDEMPOTENCY_STALE_IN_PROGRESS_MS must be a positive integer');
  }
  return value;
}

export function resolveIdempotencyRetentionDays(
  explicit?: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (explicit !== undefined) {
    if (!Number.isInteger(explicit) || explicit < 1) {
      throw new RangeError('retentionDays must be an integer >= 1');
    }
    return explicit;
  }
  const raw = env.IDEMPOTENCY_KEY_RETENTION_DAYS;
  if (raw === undefined || raw === '') return 7;
  if (!/^\d+$/.test(raw)) {
    throw new RangeError('IDEMPOTENCY_KEY_RETENTION_DAYS must be an integer >= 1');
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError('IDEMPOTENCY_KEY_RETENTION_DAYS must be an integer >= 1');
  }
  return value;
}

interface ExistingRow {
  request_hash: string;
  state: 'IN_PROGRESS' | 'COMPLETED' | 'FAILED';
  attempt_no: string | number;
  response_status: number | null;
  response_body: unknown;
  failure_kind: string | null;
}

interface ExistingRowWithStaleness extends ExistingRow {
  is_stale: boolean;
}

interface ClaimResult {
  claimed: boolean;
  attemptNo?: number;
  existing?: ExistingRow | null;
}

interface IdemMeta {
  route: string;
  actorId?: string | null;
}

interface IdemResult<TBody> {
  status: number;
  body: TBody;
  replayed: boolean;
}

function statusOfFailure(error: unknown): number {
  if (error instanceof HttpException) return error.getStatus();
  const name = (error as { name?: string } | null)?.name;
  switch (name) {
    case 'ValidationError':
    case 'PayrollInputError':
      return 400;
    case 'RulePackError':
    case 'PayrollError':
      return 422;
    case 'UnauthorizedError':
      return 401;
    case 'NotFoundError':
      return 404;
    case 'PayloadTooLargeError':
      return 413;
    default:
      break;
  }
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string') {
    switch (code) {
      case '23505':
      case '23P01':
        return 409;
      case '40001':
      case '40P01':
      case '57014':
      case '55P03':
        return 503;
      default:
        if (
          ['23503', '22P02', '22021', '22003', '22008', '22007', '22001', '23514', '23502'].includes(code)
        ) {
          return 400;
        }
    }
  }
  return 500;
}

/** True only for client-side validation/conflict failures that precede side effects. */
function isReleasableClientError(error: unknown): boolean {
  if (error instanceof HttpException) {
    const status = error.getStatus();
    return status >= 400 && status < 500;
  }
  const name = (error as { name?: string } | null)?.name;
  return (
    name === 'ValidationError' ||
    name === 'PayrollInputError' ||
    name === 'RulePackError' ||
    name === 'PayrollError' ||
    name === 'UnauthorizedError' ||
    name === 'NotFoundError' ||
    name === 'PayloadTooLargeError'
  );
}

/**
 * A safe body to store for an ambiguous/server failure and replay later.
 * For HttpException keep only controlled domain fields; for anything else a
 * non-5xx gets generic text and a 5xx gets the standard internal-error body.
 */
function failureBody(error: unknown, status: number): Record<string, unknown> {
  if (error instanceof HttpException) {
    const raw = error.getResponse();
    if (typeof raw === 'string') return { statusCode: status, error: raw };
    if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
      const record = raw as Record<string, unknown>;
      const out: Record<string, unknown> = { statusCode: status };
      for (const key of [
        'error',
        'message',
        'code',
        'issues',
        'retryAfter',
        'retryAfterSeconds',
        'field',
        'row',
      ]) {
        if (key in record && record[key] !== undefined) out[key] = record[key];
      }
      return out;
    }
  }
  if (status >= 500) return { statusCode: status, error: 'internal error', code: 'INTERNAL' };
  return { statusCode: status, error: 'request could not be processed', code: 'ERROR' };
}

function failureKind(error: unknown, status: number): string {
  if (error instanceof HttpException) return `HTTP_${status}`;
  const name = (error as { name?: string } | null)?.name;
  if (typeof name === 'string' && name.length > 0 && name !== 'Error') return name;
  return status >= 500 ? 'UNEXPECTED' : 'CLIENT_ERROR';
}

function storedFailureException(existing: ExistingRow): IdempotencyHttpException {
  if (existing.response_status === null || existing.response_body === null) {
    return idempotencyLegacyFailed();
  }
  const status = existing.response_status;
  const raw = existing.response_body;
  let body: Record<string, unknown>;
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    body = { ...(raw as Record<string, unknown>), statusCode: status };
  } else {
    body = {
      statusCode: status,
      error: typeof raw === 'string' ? raw : 'request failed',
      code: existing.failure_kind ?? 'ERROR',
    };
  }
  return new IdempotencyHttpException(status, body, { 'Idempotent-Replayed': 'true' });
}

@Injectable()
export class IdempotencyService {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  /**
   * Request fingerprint: canonical V2 encoding (injective, length-prefixed,
   * type-tagged) then SHA-256. No JSON.stringify key/undefined/Date/NaN
   * collisions.
   */
  static hashRequest(method: string, path: string, body: unknown): string {
    const canonical = canonicalEncodeV2(body);
    return createHash('sha256').update(`${method.toUpperCase()}\n${path}\n${canonical}`).digest('hex');
  }

  /**
   * Non-transactional mode for callers whose callback opens its own
   * transactions (controllers/import flows). Claims are fenced with
   * attempt_no: a stale takeover increments the token, and completion/failure
   * updates only succeed while the token still belongs to this attempt.
   *
   * Semantics:
   *  - same key + different body → 409 IDEMPOTENCY_KEY_REUSED
   *  - same key while another request is IN_PROGRESS → 409 with Retry-After: 2
   *  - 4xx validation/conflict failure → claim released (client can retry)
   *  - 5xx/unexpected failure → stored FAILED outcome replayed with the same
   *    status and Idempotent-Replayed: true (never advise a new key after an
   *    ambiguous outcome that may have committed side effects).
   */
  async run<TBody>(
    tenantId: string,
    key: string,
    requestHash: string,
    fn: () => Promise<{ status: number; body: TBody }>,
    meta: IdemMeta = { route: 'unknown' },
  ): Promise<IdemResult<TBody>> {
    const claimed = await this.claim(tenantId, key, requestHash);
    if (!claimed.claimed
      || claimed.attemptNo === undefined) {
      return this.handleExisting<TBody>(tenantId, key, requestHash, claimed.existing ?? null, meta);
    }
    const attemptNo = claimed.attemptNo;

    let result: { status: number; body: TBody };
    try {
      result = await fn();
    } catch (error) {
      if (isReleasableClientError(error)) {
        // Release the claim: nothing durable should remain for a validation
        // refusal so the same key (same or corrected body) can be retried.
        try {
          await this.db.withTenant(tenantId, async (client) => {
            await client.query(
              `DELETE FROM idempotency_keys
                WHERE tenant_id = $1 AND key = $2 AND attempt_no = $3::bigint AND state = 'IN_PROGRESS'`,
              [tenantId, key, String(attemptNo)],
            );
          });
        } catch (cleanupError) {
          log('warn', 'idempotency claim release failed', {
            route: meta.route,
            message: cleanupError instanceof Error ? cleanupError.message : 'unknown',
          });
        }
        throw error;
      }
      const status = statusOfFailure(error);
      const body = failureBody(error, status);
      try {
        await this.db.withTenant(tenantId, async (client) => {
          await client.query(
            `UPDATE idempotency_keys
                SET state = 'FAILED',
                    response_status = $3,
                    response_body = $4::jsonb,
                    failure_kind = $5,
                    completed_at = now(),
                    updated_at = now()
              WHERE tenant_id = $1 AND key = $2
                AND attempt_no = $6::bigint
                AND state = 'IN_PROGRESS'`,
            [tenantId, key, status, JSON.stringify(body), failureKind(error, status), String(attemptNo)],
          );
        });
      } catch (persistError) {
        log('warn', 'idempotency failure state persist failed', {
          route: meta.route,
          message: persistError instanceof Error ? persistError.message : 'unknown',
        });
      }
      throw error;
    }

    const updated = await this.db.withTenant(tenantId, async (client) => {
      const r = await client.query(
        `UPDATE idempotency_keys
            SET state = 'COMPLETED',
                response_status = $3,
                response_body = $4::jsonb,
                failure_kind = NULL,
                completed_at = now(),
                updated_at = now()
          WHERE tenant_id = $1 AND key = $2
            AND attempt_no = $5::bigint
            AND state = 'IN_PROGRESS'`,
        [tenantId, key, result.status, JSON.stringify(result.body ?? null), String(attemptNo)],
      );
      return r.rowCount ?? 0;
    });
    if (updated !== 1) {
      // A newer attempt took the key over while this callback ran. Never
      // overwrite the newer attempt's stored response.
      log('warn', 'superseded idempotent attempt did not overwrite stored outcome', {
        route: meta.route,
      });
      throw idempotencySuperseded();
    }
    return { status: result.status, body: result.body, replayed: false };
  }

  /**
   * Single-transaction mode for DB-only mutations.
   *
   * One withTenant transaction locks/claims the key row FOR UPDATE, runs
   * fn(client) on that SAME client, and stores COMPLETED before committing.
   * Any throw from fn rolls back both the side effects and the claim: there is
   * no leftover IN_PROGRESS row and no partial commit. A concurrent duplicate
   * blocks on the row lock and then replays the committed result.
   */
  async runInTx<TBody>(
    tenantId: string,
    key: string,
    requestHash: string,
    fn: (client: pg.PoolClient) => Promise<{ status: number; body: TBody }>,
    meta: IdemMeta = { route: 'unknown' },
  ): Promise<IdemResult<TBody>> {
    const staleMs = String(resolveIdempotencyStaleMs());
    return this.db.withTenant(tenantId, async (client) => {
      let attemptNo: number | null = null;
      for (let tries = 0; tries < 3 && attemptNo === null; tries += 1) {
        const inserted = await client.query<{ attempt_no: string | number }>(
          `INSERT INTO idempotency_keys
             (tenant_id, key, request_hash, state, attempt_no, request_hash_version, updated_at)
           VALUES ($1, $2, $3, 'IN_PROGRESS', 1, 2, now())
           ON CONFLICT (tenant_id, key) DO NOTHING
           RETURNING attempt_no`,
          [tenantId, key, requestHash],
        );
        if (inserted.rows.length > 0) {
          attemptNo = Number(inserted.rows[0]!.attempt_no);
          break;
        }
        const selected = await client.query<ExistingRowWithStaleness>(
          `SELECT request_hash, state, attempt_no, response_status, response_body, failure_kind,
                  (created_at < now() - ($3 || ' milliseconds')::interval) AS is_stale
             FROM idempotency_keys
            WHERE tenant_id = $1 AND key = $2
            FOR UPDATE`,
          [tenantId, key, staleMs],
        );
        const existing = selected.rows[0];
        if (!existing) continue;

        if (existing.request_hash !== requestHash) throw idempotencyKeyReused();
        if (existing.state === 'COMPLETED') {
          await writeAuditLog(client, {
            tenantId,
            actorId: meta.actorId ?? null,
            action: 'idempotency.replay',
            entity: 'idempotency_key',
            entityId: key,
            after: { route: meta.route, key, replayed: true },
          });
          markIdempotentReplay();
          return {
            status: existing.response_status ?? 200,
            body: existing.response_body as TBody,
            replayed: true,
          };
        }
        if (existing.state === 'FAILED') {
          markIdempotentReplay();
          throw storedFailureException(existing);
        }
        // IN_PROGRESS: a different transaction that commits via runInTx holds
        // the row lock until commit, so an uncommitted claim would have been
        // awaited by INSERT ... ON CONFLICT DO NOTHING above. This row is
        // therefore a leftover from a crashed non-transactional attempt.
        if (existing.is_stale) {
          const taken = await client.query<{ attempt_no: string | number }>(
            `UPDATE idempotency_keys
                SET attempt_no = attempt_no + 1,
                    created_at = now(),
                    updated_at = now(),
                    response_status = NULL,
                    response_body = NULL,
                    failure_kind = NULL,
                    completed_at = NULL
              WHERE tenant_id = $1 AND key = $2 AND attempt_no = $3::bigint
              RETURNING attempt_no`,
            [tenantId, key, String(existing.attempt_no)],
          );
          if (taken.rows.length === 0) continue;
          attemptNo = Number(taken.rows[0]!.attempt_no);
          break;
        }
        throw idempotencyInProgress();
      }
      if (attemptNo === null) throw new Error('idempotency row missing');

      // Any error thrown by fn (including 4xx) rolls back the whole tx: side
      // effects, claim, and state change all disappear together.
      const result = await fn(client);
      const updated = await client.query(
        `UPDATE idempotency_keys
            SET state = 'COMPLETED',
                response_status = $3,
                response_body = $4::jsonb,
                failure_kind = NULL,
                completed_at = now(),
                updated_at = now()
          WHERE tenant_id = $1 AND key = $2
            AND attempt_no = $5::bigint
            AND state = 'IN_PROGRESS'`,
        [tenantId, key, result.status, JSON.stringify(result.body ?? null), String(attemptNo)],
      );
      if ((updated.rowCount ?? 0) !== 1) {
        log('warn', 'superseded idempotent transaction attempt rolled back', {
          route: meta.route,
        });
        throw idempotencySuperseded();
      }
      return { status: result.status, body: result.body, replayed: false };
    });
  }

  private async claim(
    tenantId: string,
    key: string,
    requestHash: string,
  ): Promise<ClaimResult> {
    const staleMs = String(resolveIdempotencyStaleMs());
    return this.db.withTenant(tenantId, async (client) => {
      const taken = await client.query<{ attempt_no: string | number }>(
        `INSERT INTO idempotency_keys
           (tenant_id, key, request_hash, state, attempt_no, request_hash_version, updated_at)
         VALUES ($1, $2, $3, 'IN_PROGRESS', 1, 2, now())
         ON CONFLICT (tenant_id, key) DO UPDATE
            SET request_hash = EXCLUDED.request_hash,
                request_hash_version = 2,
                created_at = now(),
                updated_at = now(),
                attempt_no = idempotency_keys.attempt_no + 1,
                response_status = NULL,
                response_body = NULL,
                failure_kind = NULL,
                completed_at = NULL,
                state = 'IN_PROGRESS'
          WHERE idempotency_keys.state = 'IN_PROGRESS'
            AND idempotency_keys.request_hash = EXCLUDED.request_hash
            AND idempotency_keys.created_at < now() - ($4 || ' milliseconds')::interval
         RETURNING attempt_no`,
        [tenantId, key, requestHash, staleMs],
      );
      if (taken.rows.length > 0) {
        return { claimed: true, attemptNo: Number(taken.rows[0]!.attempt_no) };
      }
      const selected = await client.query<ExistingRow>(
        `SELECT request_hash, state, attempt_no, response_status, response_body, failure_kind
           FROM idempotency_keys
          WHERE tenant_id = $1 AND key = $2`,
        [tenantId, key],
      );
      return { claimed: false, existing: selected.rows[0] ?? null };
    });
  }

  private async handleExisting<TBody>(
    tenantId: string,
    key: string,
    requestHash: string,
    existing: ExistingRow | null,
    meta: IdemMeta,
  ): Promise<IdemResult<TBody>> {
    if (!existing) throw new Error('idempotency row missing');
    if (existing.request_hash !== requestHash) throw idempotencyKeyReused();
    if (existing.state === 'IN_PROGRESS') throw idempotencyInProgress();
    if (existing.state === 'FAILED') {
      markIdempotentReplay();
      throw storedFailureException(existing);
    }
    // COMPLETED: audit the replay and return the original response.
    await this.db.withTenant(tenantId, async (client) => {
      await writeAuditLog(client, {
        tenantId,
        actorId: meta.actorId ?? null,
        action: 'idempotency.replay',
        entity: 'idempotency_key',
        entityId: key,
        after: { route: meta.route, key, replayed: true },
      });
    });
    markIdempotentReplay();
    return {
      status: existing.response_status ?? 200,
      body: existing.response_body as TBody,
      replayed: true,
    };
  }

  /**
   * Delete COMPLETED/FAILED keys older than retentionDays (default env
   * IDEMPOTENCY_KEY_RETENTION_DAYS = 7) in bounded batches of 5000, scoped to
   * the current tenant transaction (RLS + cleanup_idempotency_keys).
   *
   * Returns the total number of rows deleted.
   */
  async purgeExpired(client: pg.PoolClient, retentionDays?: number): Promise<number> {
    const days = resolveIdempotencyRetentionDays(retentionDays);
    let total = 0;
    for (let batch = 0; batch < PURGE_MAX_BATCHES; batch += 1) {
      const { rows } = await client.query<{ deleted: number | string }>(
        `SELECT cleanup_idempotency_keys(make_interval(days => $1), $2) AS deleted`,
        [days, PURGE_BATCH_LIMIT],
      );
      const deleted = Number(rows[0]?.deleted ?? 0);
      total += deleted;
      if (deleted < PURGE_BATCH_LIMIT) break;
    }
    return total;
  }
}
