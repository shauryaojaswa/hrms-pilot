/**
 * JSON safety for money.
 *
 * The engine works in bigint paise. `JSON.stringify` throws on BigInt, so every
 * response passes through here first: money becomes a decimal STRING of paise
 * (never a float), and Decimal becomes its exact string form.
 */
export type JsonSafe = unknown;

export function toJsonSafe(value: unknown): JsonSafe {
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(toJsonSafe);
  if (value !== null && typeof value === 'object') {
    // Decimal (decimal.js) — duck-typed: toDecimalPlaces exists only on Decimal.
    const maybe = value as { toDecimalPlaces?: unknown; toJSON?: () => unknown };
    if (typeof maybe.toDecimalPlaces === 'function') {
      return typeof maybe.toJSON === 'function' ? maybe.toJSON() : String(value);
    }
    const out: Record<string, JsonSafe> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = toJsonSafe(item);
    }
    return out;
  }
  if (typeof value === 'number' && !Number.isFinite(value)) return String(value);
  return value;
}
