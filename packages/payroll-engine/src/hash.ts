/**
 * Deterministic hashing for reproducibility.
 *
 * inputHash  = fingerprint of everything that went IN (snapshot + policy +
 *              rule-packs + engine version). Same hash ⇒ same output, always.
 * outputHash = fingerprint of the money that came OUT, used to prove a
 *              re-run produced an identical result after a crash.
 */
import { createHash } from 'node:crypto';
import { Decimal } from '@hrms/money';

function normalize(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') return { __bigint: value.toString() };
  if (value instanceof Decimal) return { __decimal: value.toString() };
  if (Array.isArray(value)) return value.map(normalize);
  if (value instanceof Date) return { __date: value.toISOString() };
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const out: Record<string, unknown> = {};
    for (const [key, v] of entries) out[key] = normalize(v);
    return out;
  }
  if (typeof value === 'number' && !Number.isSafeInteger(value)) {
    // A float anywhere in a payroll input is a defect — surface it loudly.
    return { __unsafeNumber: String(value) };
  }
  return value;
}

/** Stable JSON: keys sorted, bigint/Decimal/Date encoded explicitly. */
export function canonicalize(value: unknown): string {
  return JSON.stringify(normalize(value));
}

export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function hashObject(value: unknown): string {
  return sha256(canonicalize(value));
}
