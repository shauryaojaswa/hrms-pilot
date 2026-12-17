/**
 * Input validation.
 *
 * The API trusts its OWN code, never the request body. Every value that reaches
 * SQL is checked here first: a bad UUID would otherwise become a 500 from
 * Postgres, and an unvalidated date would silently become NaN.
 */
export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ValidationError';
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

export function isDateString(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function requireUuidArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new ValidationError(`${field} must be a non-empty array`);
  }
  if (value.length > 5000) {
    throw new ValidationError(`${field} is limited to 5000 entries per request`);
  }
  for (const entry of value) {
    if (!isUuid(entry)) {
      throw new ValidationError(`${field} must contain only uuid values`);
    }
  }
  return value as string[];
}

export function requireDate(value: unknown, field: string): string {
  if (!isDateString(value)) {
    throw new ValidationError(`${field} must be a YYYY-MM-DD date`);
  }
  return value;
}

export function requireObject(value: unknown, field: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ValidationError(`${field} must be an object`);
  }
  return value as Record<string, unknown>;
}
