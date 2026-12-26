/**
 * Canonical V2 encoder — an injective, length-prefixed serialization of the
 * values that make up a request fingerprint or hashed payroll input.
 *
 * The legacy canonicalizer (`JSON.stringify` with sorted keys, also copied in
 * the API idempotency service) has structural collisions: `undefined` in an
 * array joins to an empty string (`[undefined]` = `[]`), `NaN`/`Infinity`
 * serialize as `null`, `Date` serializes as `{}`, and distinct types such as
 * `"100"` / `100n` / `Decimal("100")` lose their type. V2 tags every type and
 * frames every variable-length substring with its UTF-8 byte length, so no
 * two distinct values can encode to the same string.
 *
 * This is the shared implementation used by the API idempotency key hasher.
 * It mirrors the engine's `canonicalizeV2` framing byte for byte (engine
 * `hash.ts` defaults to strict integers; this helper defaults to the lenient
 * setting for JSON request bodies).
 */
import { Decimal } from '@hrms/money';

const utf8ByteLength = (value: string): number => Buffer.byteLength(value, 'utf8');

/** Length-prefix a substring by its UTF-8 byte length so concatenation is unambiguous. */
const frame = (value: string): string => `${utf8ByteLength(value)}:${value}`;

/** Compare strings by UTF-16 code unit (locale-independent, deterministic). */
const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function isDecimalLike(value: unknown): value is Decimal {
  if (value instanceof Decimal) return true;
  const d = Decimal as unknown as { isDecimal?: (v: unknown) => boolean };
  return typeof d.isDecimal === 'function' && d.isDecimal(value);
}

function encodeValue(
  value: unknown,
  strictIntegers: boolean,
  stack: Set<object>,
): string {
  if (value === null) return 'n;';
  if (value === undefined) return 'u;';
  if (typeof value === 'boolean') return value ? 'b1;' : 'b0;';
  if (typeof value === 'bigint') return `i:${value.toString()};`;
  if (isDecimalLike(value)) return `d:${value.toString()};`;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError('non-finite number in canonical V2');
    }
    if (strictIntegers && !Number.isSafeInteger(value)) {
      throw new TypeError('unsafe integer/float in canonical V2');
    }
    return `e:${Object.is(value, -0) ? '0' : String(value)};`;
  }
  if (typeof value === 'string') return `s${utf8ByteLength(value)}:${value}`;
  if (typeof value !== 'object') {
    throw new TypeError(`unsupported value in canonical V2: ${typeof value}`);
  }

  const object = value as object;
  if (stack.has(object)) throw new TypeError('cyclic value');
  stack.add(object);
  try {
    if (value instanceof Date) {
      const iso = value.toISOString();
      return `t${utf8ByteLength(iso)}:${iso}`;
    }
    if (Array.isArray(value)) {
      const parts = value.map((item) => frame(encodeValue(item, strictIntegers, stack)));
      return `A${value.length}:${parts.join('')}`;
    }
    const record = value as Record<string, unknown>;
    // Plain objects omit keys whose value is undefined (same as JSON.stringify).
    // Array elements that are undefined still encode as `u;` so [undefined],
    // [] and [null] remain distinct.
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort(compareCodeUnits);
    const parts = keys.map(
      (key) => frame(key) + frame(encodeValue(record[key], strictIntegers, stack)),
    );
    return `O${keys.length}:${parts.join('')}`;
  } finally {
    stack.delete(object);
  }
}

export function canonicalEncodeV2(
  value: unknown,
  options?: { strictIntegers?: boolean },
): string {
  return encodeValue(value, options?.strictIntegers ?? false, new Set<object>());
}
