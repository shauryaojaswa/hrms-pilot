/**
 * Lossless typed snapshot codec (F-05).
 *
 * Why this exists
 * ---------------
 * Payroll snapshots carry `bigint` paise and `Decimal` rates. The legacy
 * `payroll_inputs_snapshot.payload` JSONB column stores them as plain strings
 * (Decimal.toJSON runs before the replacer, and bigint is stringified by the
 * replacer), so a snapshot read back from jsonb cannot be distinguished from a
 * snapshot whose fields really were strings - replaying it either crashes on
 * `.plus()` or silently computes with the wrong types.
 *
 * Encoding
 * --------
 * Every value is encoded as a positional tag tuple `[tag, payload?]`.
 * Because the encoder wraps EVERY value (including strings and plain objects)
 * in a tuple, no user value can ever be confused with a tag: a user string
 * containing `"__bigint"` is encoded as `["s", "__bigint"]`, a user object
 * shaped like `{"t":"bigint","v":"1"}` is encoded as
 * `["o", [["t", ["s", "bigint"]], ["v", ["s", "1"]]]]`. Object entries are
 * sorted code-unit order and kept as an array of `[key, encodedValue]` pairs
 * so JS own-property ordering (`"2"` before `"10"`) can never affect output,
 * and decoding installs keys with `Object.defineProperty` so `__proto__` is a
 * data property, never a prototype mutation.
 *
 * Tags:
 *   ["z"]            null
 *   ["u"]            undefined
 *   ["b", boolean]
 *   ["m", string]    finite number (canonical String(value); "-0" for -0)
 *   ["i", string]    bigint, decimal digits
 *   ["d", string]    Decimal, decimal.js toString() (exact round-trip)
 *   ["s", string]
 *   ["t", string]    Date, ISO-8601 instant
 *   ["a", [...]]     Array
 *   ["o", [[key, encoded], ...]]  plain object (sorted keys)
 *
 * The decoder never eval()s anything; an unknown tag, wrong arity, wrong
 * payload type, non-finite number/Decimal, malformed ISO date or duplicate
 * object key throws a clear Error.
 */
import { Decimal } from '@hrms/money';

export const SNAPSHOT_ENCODING_VERSION = 2;

type Tag = 'z' | 'u' | 'b' | 'm' | 'i' | 'd' | 's' | 't' | 'a' | 'o';

const MAX_DEPTH = 512;
const INT_PATTERN = /^-?\d+$/;

function codeUnitCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function err(message: string): Error {
  return new Error(`snapshot-codec: ${message}`);
}

function encodeNumber(value: number): [Tag, string] {
  if (!Number.isFinite(value)) {
    throw err(`cannot encode non-finite number ${String(value)}`);
  }
  if (Object.is(value, -0)) return ['m', '-0'];
  return ['m', String(value)];
}

function encodeValue(value: unknown, seen: WeakSet<object>, depth: number): unknown {
  if (depth > MAX_DEPTH) throw err(`value nesting exceeds ${MAX_DEPTH}`);
  if (value === null) return ['z'];
  if (value === undefined) return ['u'];
  const type = typeof value;
  if (type === 'boolean') return ['b', value as boolean];
  if (type === 'number') return encodeNumber(value as number);
  if (type === 'bigint') return ['i', (value as bigint).toString()];
  if (type === 'string') return ['s', value as string];
  if (type === 'function') throw err('cannot encode a function');
  if (type === 'symbol') throw err('cannot encode a symbol');
  if (type !== 'object') throw err(`cannot encode value of type ${type}`);

  const obj = value as object;
  if (seen.has(obj)) throw err('cannot encode a circular reference');
  seen.add(obj);
  try {
    if (Decimal.isDecimal(obj)) {
      const decimal = obj as Decimal;
      if (!decimal.isFinite()) {
        throw err(`cannot encode non-finite Decimal ${decimal.toString()}`);
      }
      return ['d', decimal.toString()];
    }
    if (obj instanceof Date) {
      if (Number.isNaN(obj.getTime())) throw err('cannot encode an invalid Date');
      return ['t', obj.toISOString()];
    }
    if (Array.isArray(obj)) {
      const out: unknown[] = [];
      for (let i = 0; i < obj.length; i++) {
        out.push(encodeValue(obj[i], seen, depth + 1));
      }
      return ['a', out];
    }
    const proto = Object.getPrototypeOf(obj);
    if (proto !== Object.prototype && proto !== null) {
      throw err(`cannot encode unsupported object instance (${Object.prototype.toString.call(obj)})`);
    }
    if (Object.getOwnPropertySymbols(obj).length > 0) {
      throw err('cannot encode symbol-keyed properties');
    }
    const entries = Object.entries(obj as Record<string, unknown>).sort(([a], [b]) =>
      codeUnitCompare(a, b),
    );
    return [
      'o',
      entries.map(([key, item]) => [key, encodeValue(item, seen, depth + 1)]),
    ];
  } finally {
    seen.delete(obj);
  }
}

/** Encode any supported value into a deterministic, lossless JSON text. */
export function encodeTypedSnapshot(value: unknown): string {
  return JSON.stringify(encodeValue(value, new WeakSet<object>(), 0));
}

function isRecordArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

function decodeValue(node: unknown, depth: number): unknown {
  if (depth > MAX_DEPTH) throw err(`value nesting exceeds ${MAX_DEPTH}`);
  if (!Array.isArray(node)) throw err('encoded node must be an array tuple');
  const tag = node[0];
  if (typeof tag !== 'string') throw err('encoded node is missing its tag');
  switch (tag as Tag) {
    case 'z':
      if (node.length !== 1) throw err('null tag takes no payload');
      return null;
    case 'u':
      if (node.length !== 1) throw err('undefined tag takes no payload');
      return undefined;
    case 'b': {
      if (node.length !== 2 || typeof node[1] !== 'boolean') {
        throw err('bool tag needs one boolean payload');
      }
      return node[1];
    }
    case 'm': {
      if (node.length !== 2 || typeof node[1] !== 'string') {
        throw err('number tag needs one string payload');
      }
      const text = node[1];
      if (text === '-0') return -0;
      if (text.trim() !== text || text.length === 0) throw err(`malformed number "${text}"`);
      const parsed = Number(text);
      if (!Number.isFinite(parsed)) throw err(`non-finite number "${text}"`);
      // Reject non-canonical spellings ("01", "1.0", "1e2") so hash/serialisation
      // stays canonical and tampering is visible.
      if (String(parsed) !== text) throw err(`non-canonical number "${text}"`);
      return parsed;
    }
    case 'i': {
      if (node.length !== 2 || typeof node[1] !== 'string' || !INT_PATTERN.test(node[1])) {
        throw err('bigint tag needs one integer string payload');
      }
      return BigInt(node[1]);
    }
    case 'd': {
      if (node.length !== 2 || typeof node[1] !== 'string' || node[1].length === 0) {
        throw err('decimal tag needs one string payload');
      }
      let decimal: Decimal;
      try {
        decimal = new Decimal(node[1]);
      } catch {
        throw err(`malformed Decimal "${node[1]}"`);
      }
      if (!decimal.isFinite()) throw err(`non-finite Decimal "${node[1]}"`);
      if (decimal.toString() !== node[1]) {
        throw err(`non-canonical Decimal "${node[1]}"`);
      }
      return decimal;
    }
    case 's': {
      if (node.length !== 2 || typeof node[1] !== 'string') {
        throw err('string tag needs one string payload');
      }
      return node[1];
    }
    case 't': {
      if (node.length !== 2 || typeof node[1] !== 'string') {
        throw err('date tag needs one string payload');
      }
      const date = new Date(node[1]);
      if (Number.isNaN(date.getTime()) || date.toISOString() !== node[1]) {
        throw err(`malformed ISO date "${node[1]}"`);
      }
      return date;
    }
    case 'a': {
      if (node.length !== 2 || !isRecordArray(node[1])) {
        throw err('array tag needs one array payload');
      }
      return node[1].map((item) => decodeValue(item, depth + 1));
    }
    case 'o': {
      if (node.length !== 2 || !isRecordArray(node[1])) {
        throw err('object tag needs one entries-array payload');
      }
      const out: Record<string, unknown> = {};
      const seenKeys = new Set<string>();
      for (const entry of node[1]) {
        if (
          !Array.isArray(entry) ||
          entry.length !== 2 ||
          typeof entry[0] !== 'string'
        ) {
          throw err('object entries must be [string-key, encoded-value] pairs');
        }
        const key = entry[0];
        if (seenKeys.has(key)) throw err(`duplicate object key "${key}"`);
        seenKeys.add(key);
        const decoded = decodeValue(entry[1], depth + 1);
        // defineProperty (not assignment) so "__proto__" is stored as an own
        // data property instead of changing the object's prototype.
        Object.defineProperty(out, key, {
          value: decoded,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return out;
    }
    default:
      throw err(`unknown tag "${String(tag)}"`);
  }
}

/** Decode text produced by `encodeTypedSnapshot`. Never eval()s. */
export function decodeTypedSnapshot<T = unknown>(text: string): T {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw err('input is not valid JSON');
  }
  return decodeValue(parsed, 0) as T;
}
