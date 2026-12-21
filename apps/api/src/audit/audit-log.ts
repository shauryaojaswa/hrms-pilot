/**
 * Shared, transactional audit-log writer.
 *
 * The audit_log table is hash-chained by a DB trigger (audit_log_chain):
 * the trigger fills prev_hash / entry_hash on INSERT. To keep the chain
 * intact the row must be written through a normal INSERT inside the SAME
 * transaction as the change it describes — never a separate transaction,
 * never an UPDATE/DELETE.
 *
 * This helper takes the caller's already-open pg.PoolClient so the insert
 * commits (or rolls back) with the caller's work.
 */
import type pg from 'pg';

export interface AuditWriteInput {
  tenantId: string;
  actorId: string | null;
  action: string;
  entity: string;
  entityId?: string | null;
  before?: unknown;
  after?: unknown;
}

function bigintReplacer(_key: string, value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString();
  return value;
}

function toJson(value: unknown): string | null {
  if (value === undefined) return null;
  if (value === null) return null;
  return JSON.stringify(value, bigintReplacer);
}

/**
 * Write one row into the hash-chained audit log.
 *
 * The row is written through the caller's ALREADY-OPEN client, so it commits
 * (or rolls back) with the change it describes - which is the whole point of
 * the chain: an audit row that could outlive the change would describe
 * something that never happened.
 *
 * The id of the new row is returned. Most callers do not need it, but a row
 * that must POINT at its audit entry (the onboarding override does, design
 * §3.7) needs the id of the row this call wrote, and the only honest way to
 * get it is from the insert itself.
 */
export async function writeAuditLog(
  client: pg.PoolClient,
  input: AuditWriteInput,
): Promise<string> {
  const result = await client.query<{ id: string }>(
    `INSERT INTO audit_log (tenant_id, actor_id, action, entity, entity_id, before, after)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb)
     RETURNING id`,
    [
      input.tenantId,
      input.actorId,
      input.action,
      input.entity,
      input.entityId ?? null,
      toJson(input.before),
      toJson(input.after),
    ],
  );
  return String(result.rows[0]?.id ?? '');
}
