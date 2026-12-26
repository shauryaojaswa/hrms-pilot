/**
 * Deterministic hashing for reproducibility.
 *
 * inputHash  = fingerprint of everything that went IN (snapshot + policy +
 *              rule-packs + engine version). Same hash ⇒ same input, always.
 * outputHash = fingerprint of the computed result, used to prove a re-run
 *              produced an identical result after a crash.
 *
 * V1 (`canonicalize` / `hashObject`) is kept byte-for-byte unchanged so every
 * historical run's stored hashes verify under its recorded engine version.
 * V2 (`canonicalizeV2` / `hashObjectV2`, used by new runs via `hashVersion: 2`)
 * is length-prefixed and domain-tagged so no two distinct typed values can
 * ever produce the same canonical byte string. Money is always bigint paise
 * (`i:` tag); finite non-money numbers (e.g. 2.5 leave days) encode via an
 * exact `e:` tag and never collide with strings/objects. NaN/Infinity throw.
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
    // Legacy V1 behaviour (kept only for V1 hashes of already-stored runs).
    return { __unsafeNumber: String(value) };
  }
  return value;
}

/** Stable JSON (V1): keys sorted, bigint/Decimal/Date encoded explicitly. Never modify. */
export function canonicalize(value: unknown): string {
  return JSON.stringify(normalize(value));
}

export const canonicalizeV1 = canonicalize;

export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function hashObject(value: unknown): string {
  return sha256(canonicalize(value));
}

export const hashObjectV1 = hashObject;

// ───────────────────────── Canonical V2 (injective framing) ─────────────────────────

const utf8Len = (s: string): number => Buffer.byteLength(s, 'utf8');
const frame = (s: string): string => `${utf8Len(s)}:${s}`;

function isDecimalLike(v: unknown): v is Decimal {
  if (v instanceof Decimal) return true;
  const d = Decimal as unknown as { isDecimal?: (x: unknown) => boolean };
  return typeof d.isDecimal === 'function' && d.isDecimal(v);
}

function encodeV2(value: unknown, strictIntegers: boolean, stack: Set<object>): string {
  if (value === null) return 'n;';
  if (value === undefined) return 'u;';
  if (typeof value === 'boolean') return value ? 'b1;' : 'b0;';
  if (typeof value === 'bigint') return `i:${value.toString()};`;
  if (isDecimalLike(value)) return `d:${value.toString()};`;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError('canonicalV2 refuses non-finite numbers (NaN/Infinity) in payroll data');
    }
    if (strictIntegers && !Number.isSafeInteger(value)) {
      throw new TypeError(`canonicalV2 refuses non-safe-integer number ${String(value)} — money must be bigint paise`);
    }
    return `e:${Object.is(value, -0) ? '0' : String(value)};`;
  }
  if (typeof value === 'string') return `s${utf8Len(value)}:${value}`;
  if (typeof value !== 'object') {
    throw new TypeError(`canonicalV2 refuses unsupported type ${typeof value}`);
  }
  const obj = value as object;
  if (stack.has(obj)) throw new TypeError('canonicalV2 refuses cyclic references');
  stack.add(obj);
  try {
    if (value instanceof Date) {
      const iso = value.toISOString();
      return `t${utf8Len(iso)}:${iso}`;
    }
    if (Array.isArray(value)) {
      const parts = value.map((item) => frame(encodeV2(item, strictIntegers, stack)));
      return `A${value.length}:${parts.join('')}`;
    }
    const record = value as Record<string, unknown>;
    // Omit undefined object properties (JSON semantics — explicit `x: undefined`
    // equals omitted `x`), while ARRAY elements that are undefined still encode
    // `u;` so `[undefined]` ≠ `[]` and `[undefined]` ≠ `[null]`.
    const keys = Object.keys(record)
      .filter((k) => record[k] !== undefined)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const parts = keys.map(
      (k) => frame(k) + frame(encodeV2(record[k], strictIntegers, stack)),
    );
    return `O${keys.length}:${parts.join('')}`;
  } finally {
    stack.delete(obj);
  }
}

/**
 * Injective canonical encoding (V2): type tags + UTF-8 byte-length framing.
 * Identical framing to `canonicalEncodeV2` in `@hrms/payroll-runner`
 * (`canonical-v2.ts`, default `strictIntegers: false` there): undefined object
 * properties omitted, array undefined tagged `u;`.
 */
export function canonicalizeV2(value: unknown, options?: { strictIntegers?: boolean }): string {
  return encodeV2(value, options?.strictIntegers ?? false, new Set());
}

export function hashObjectV2(value: unknown, options?: { strictIntegers?: boolean }): string {
  return sha256(canonicalizeV2(value, options));
}
