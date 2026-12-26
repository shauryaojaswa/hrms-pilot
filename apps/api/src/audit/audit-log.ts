/**
 * Shared, transactional audit-log writer.
 *
 * The audit_log table is hash-chained by a DB trigger (audit_log_chain):
 * the trigger fills prev_hash / entry_hash on INSERT. To keep the chain
 * intact the row must be written through a normal INSERT inside the SAME
 * transaction as the change it describes — never a separate transaction,
 * never an UPDATE/DELETE.
 *
 * New rows are written with hash_version = 2 (the trigger's domain-separated,
 * timezone-independent preimage) and with before/after payloads passed through
 * sanitizeAuditPayload, a defence-in-depth PII guard: sensitive keys are
 * replaced with "[REDACTED]", oversized strings/arrays/depth are bounded so an
 * accidental employee/bank/token object can never be frozen into the
 * append-only trail.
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

export const AUDIT_MAX_DEPTH = 20;
export const AUDIT_MAX_ARRAY_ENTRIES = 500;
export const AUDIT_MAX_STRING_LENGTH = 32 * 1024;
export const AUDIT_TRUNCATED_MARKER = '…[truncated]';
export const AUDIT_REDACTED = '[REDACTED]';

const SENSITIVE_KEYS = new Set([
  'pan',
  'aadhaar',
  'aadhaarnumber',
  'accountnumber',
  'accountno',
  'bankaccountnumber',
  'bankaccount',
  'password',
  'passwordhash',
  'pin',
  'upipin',
  'otp',
  'token',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'secret',
  'clientsecret',
  'encryptionkey',
  'privatekey',
  'cvv',
]);

function normalizedKey(key: string): string {
  return key.toLowerCase().replace(/_/g, '');
}

function isSensitiveKey(key: string): boolean {
  const normalized = normalizedKey(key);
  return (
    SENSITIVE_KEYS.has(normalized) ||
    normalized.includes('password') ||
    normalized.includes('secret') ||
    normalized.includes('token')
  );
}

function capString(value: string): string {
  if (value.length <= AUDIT_MAX_STRING_LENGTH) return value;
  let cut = value.slice(0, AUDIT_MAX_STRING_LENGTH);
  // Do not leave a dangling high surrogate at the cut boundary.
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return cut + AUDIT_TRUNCATED_MARKER;
}

/**
 * Pure recursive sanitizer for audit before/after payloads:
 *  - sensitive key names (normalized lowercase without underscores) are
 *    replaced with "[REDACTED]" (and any key containing password/secret/token);
 *  - strings are capped at 32 KiB code units without splitting a surrogate pair;
 *  - arrays are capped at 500 entries;
 *  - nesting deeper than 20 levels becomes {"_truncated":"depth"};
 *  - cycles become {"_truncated":"cycle"} instead of throwing.
 */
export function sanitizeAuditPayload(value: unknown): unknown {
  return walk(value, 0, new WeakSet<object>());
}

function walk(value: unknown, depth: number, stack: WeakSet<object>): unknown {
  if (depth > AUDIT_MAX_DEPTH) return { _truncated: 'depth' };
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return capString(value);
  if (typeof value !== 'object') return value;
  if (value instanceof Date) return value;
  if (stack.has(value)) return { _truncated: 'cycle' };
  stack.add(value);
  try {
    if (Array.isArray(value)) {
      const out: unknown[] = [];
      const limit = Math.min(value.length, AUDIT_MAX_ARRAY_ENTRIES);
      for (let i = 0; i < limit; i += 1) {
        out.push(walk(value[i], depth + 1, stack));
      }
      return out;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      // Non-plain objects (Decimal, Buffer, etc.) keep their own JSON shape.
      return value;
    }
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (isSensitiveKey(key)) {
        out[key] = AUDIT_REDACTED;
      } else {
        out[key] = walk(item, depth + 1, stack);
      }
    }
    return out;
  } finally {
    stack.delete(value);
  }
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
    `INSERT INTO audit_log
       (tenant_id, actor_id, action, entity, entity_id, before, after, hash_version)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, 2)
     RETURNING id`,
    [
      input.tenantId,
      input.actorId,
      input.action,
      input.entity,
      input.entityId ?? null,
      toJson(sanitizeAuditPayload(input.before)),
      toJson(sanitizeAuditPayload(input.after)),
    ],
  );
  return String(result.rows[0]?.id ?? '');
}
