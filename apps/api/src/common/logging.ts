/**
 * Machine-readable logging: one JSON object per line on stdout.
 *
 * Built on node built-ins only so it can run in the API and the worker without
 * pulling in any runtime dependency. Logging must never take the process down:
 * every write is wrapped and errors are swallowed.
 */
import { createHash, randomUUID } from 'node:crypto';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogFields {
  [key: string]: unknown;
}

const SENSITIVE_KEY = /session|cookie|authorization|jwt|account|otp|password|token|secret|body/i;

/** Short, non-reversible fingerprint, identical to session.service fingerprint(). */
export function fingerprint(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 8);
}

export function newRequestId(): string {
  return randomUUID();
}

function headerValue(headers: unknown, name: string): string | undefined {
  if (!headers || typeof headers !== 'object') return undefined;
  const h = headers as Record<string, unknown>;
  // Express/Node lower-case header names; be tolerant of mixed case.
  let direct = h[name] ?? h[name.toLowerCase()];
  if (direct === undefined) {
    const target = name.toLowerCase();
    for (const key of Object.keys(h)) {
      if (key.toLowerCase() === target) {
        direct = h[key];
        break;
      }
    }
  }
  if (Array.isArray(direct)) return direct.length ? String(direct[0]) : undefined;
  if (typeof direct === 'string') return direct;
  // Fetch Headers-like
  if (typeof (h as { get?: (n: string) => string | null }).get === 'function') {
    const v = (h as { get: (n: string) => string | null }).get(name);
    return v === null ? undefined : v ?? undefined;
  }
  return undefined;
}

export function requestIdFromHeaders(headers: unknown): string {
  const v = headerValue(headers, 'x-request-id');
  if (typeof v === 'string' && v.trim().length > 0) return v.trim();
  return newRequestId();
}

export function sanitize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitize);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY.test(k)) {
        out[k] = typeof v === 'string' ? `fp:${fingerprint(v)}` : '[redacted]';
      } else {
        out[k] = sanitize(v);
      }
    }
    return out;
  }
  return value;
}

export function log(level: LogLevel, msg: string, fields?: LogFields): void {
  const entry: Record<string, unknown> = {
    ts: new Date().toISOString(),
    level,
    msg,
  };
  if (fields) {
    const safe = sanitize(fields) as Record<string, unknown>;
    for (const [k, v] of Object.entries(safe)) {
      if (v !== undefined) entry[k] = v;
    }
  }
  try {
    process.stdout.write(JSON.stringify(entry) + '\n');
  } catch {
    // swallow: logging must never take the process down
  }
}

export const logger = {
  debug: (msg: string, fields?: LogFields) => log('debug', msg, fields),
  info: (msg: string, fields?: LogFields) => log('info', msg, fields),
  warn: (msg: string, fields?: LogFields) => log('warn', msg, fields),
  error: (msg: string, fields?: LogFields) => log('error', msg, fields),
};

export function requestLoggingMiddleware(): (req: any, res: any, next: any) => void {
  return (req: any, res: any, next: any) => {
    const requestId = requestIdFromHeaders(req?.headers);
    if (req) req.requestId = requestId;
    try {
      res.setHeader('x-request-id', requestId);
    } catch {
      // headers may already be sent; swallow
    }
    const startedAt = Date.now();
    const onFinish = () => {
      try {
        const ctx = req?.hrms;
        const status = typeof res?.statusCode === 'number' ? res.statusCode : 0;
        const level: LogLevel =
          status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info';
        const message =
          (typeof req?.logMessage === 'string' && req.logMessage.length > 0
            ? req.logMessage
            : status >= 400
              ? 'request failed'
              : 'request completed');
        const fields: LogFields = {
          requestId,
          method: req?.method,
          path: (req?.route && req.route.path) || req?.path || String(req?.url ?? '').split('?')[0],
          status,
          durationMs: Date.now() - startedAt,
        };
        if (ctx && typeof ctx === 'object') {
          if (typeof ctx.tenantId === 'string') fields.tenantId = ctx.tenantId;
          if (typeof ctx.userId === 'string') fields.actorId = ctx.userId;
        }
        log(level, message, fields);
      } catch {
        // swallow
      }
    };
    try {
      res.on('finish', onFinish);
    } catch {
      // swallow
    }
    try {
      next();
    } catch (err) {
      try {
        log('error', err instanceof Error ? err.message : String(err));
      } catch {
        // swallow
      }
      throw err;
    }
  };
}
