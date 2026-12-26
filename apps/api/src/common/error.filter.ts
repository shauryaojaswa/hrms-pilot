/**
 * One place where an exception becomes an HTTP response.
 *
 * A payroll API must not answer a validation mistake with a 500: the caller
 * cannot tell "you sent the wrong thing" from "the system is broken". This
 * filter maps the error classes used across the API to honest status codes and
 * never leaks internals — SQLSTATE messages name internal constraints, tables
 * and the raw offending value, so clients receive fixed generic text per code
 * and logs contain only safe metadata and stack frame locations.
 */
import { Catch, HttpException, HttpStatus } from '@nestjs/common';
import type { ArgumentsHost, ExceptionFilter } from '@nestjs/common';
import { log } from './logging.js';

interface ErrorLike {
  name?: string;
  message?: string;
  code?: string;
  severity?: string;
  detail?: string;
  hint?: string;
  stack?: string;
}

interface SafeResponse {
  status(code: number): SafeResponse;
  json(body: unknown): SafeResponse;
  setHeader?: (name: string, value: string) => void;
}

interface SqlStateMapping {
  status: number;
  code: string;
  message: string;
  retryAfterSeconds?: number;
}

/**
 * Safe, fixed client text per SQLSTATE. Never interpolate the Postgres error
 * message, detail, hint, constraint or table name, or caller-supplied value.
 */
const SQLSTATE_MAP: Readonly<Record<string, SqlStateMapping>> = {
  '23505': {
    status: HttpStatus.CONFLICT,
    code: 'DB_23505',
    message: 'the request conflicts with a record that already exists',
  },
  '23P01': {
    status: HttpStatus.CONFLICT,
    code: 'DB_23P01',
    message: 'the request conflicts with overlapping dates that already exist',
  },
  '23503': {
    status: HttpStatus.BAD_REQUEST,
    code: 'DB_23503',
    message: 'the request references a record that does not exist',
  },
  '22P02': {
    status: HttpStatus.BAD_REQUEST,
    code: 'DB_22P02',
    message: 'the request contains a value that is not valid for its field',
  },
  '22021': {
    status: HttpStatus.BAD_REQUEST,
    code: 'DB_22021',
    message: 'the request contains a character that is not allowed',
  },
  '22003': {
    status: HttpStatus.BAD_REQUEST,
    code: 'DB_22003',
    message: 'the request contains a number that is out of range',
  },
  '22008': {
    status: HttpStatus.BAD_REQUEST,
    code: 'DB_22008',
    message: 'the request contains a date or time that is out of range',
  },
  '22007': {
    status: HttpStatus.BAD_REQUEST,
    code: 'DB_22007',
    message: 'the request contains a date or time that is not valid',
  },
  '22001': {
    status: HttpStatus.BAD_REQUEST,
    code: 'DB_22001',
    message: 'the request contains a value that is too long',
  },
  '23514': {
    status: HttpStatus.BAD_REQUEST,
    code: 'DB_23514',
    message: 'the request contains a value that is not allowed',
  },
  '23502': {
    status: HttpStatus.BAD_REQUEST,
    code: 'DB_23502',
    message: 'a required field is missing',
  },
  '40001': {
    status: HttpStatus.SERVICE_UNAVAILABLE,
    code: 'DB_CONCURRENT_RETRY',
    message: 'the request conflicted with another update; please retry',
    retryAfterSeconds: 1,
  },
  '40P01': {
    status: HttpStatus.SERVICE_UNAVAILABLE,
    code: 'DB_CONCURRENT_RETRY',
    message: 'the request conflicted with another update; please retry',
    retryAfterSeconds: 1,
  },
  '57014': {
    status: HttpStatus.SERVICE_UNAVAILABLE,
    code: 'DB_TIMEOUT',
    message: 'the request timed out or could not acquire a lock; please retry shortly',
    retryAfterSeconds: 2,
  },
  '55P03': {
    status: HttpStatus.SERVICE_UNAVAILABLE,
    code: 'DB_TIMEOUT',
    message: 'the request timed out or could not acquire a lock; please retry shortly',
    retryAfterSeconds: 2,
  },
};

const SQLSTATE_RE = /^[0-9A-Z]{5}$/;

/**
 * Fields preserved from an HttpException body. Nest exceptions are created by
 * our controllers, but spreading an arbitrary object would let an accidental
 * driver/library `HttpException` carry `constraint`, `detail`, `table`,
 * `routine` or stack fields straight to the client.
 */
const SAFE_HTTP_BODY_KEYS = new Set([
  'error',
  'message',
  'code',
  'issues',
  'retryAfter',
  'retryAfterSeconds',
  'field',
  'row',
  'reason',
  'details',
  'refusals',
  'considered',
  'sent',
  'failed',
  'refused',
  'validation',
  'findings',
  'blockers',
  'warnings',
  'plan',
  'statutoryWageDueDate',
  'bucket',
  'count',
  'limit',
]);

const PG_BODY_MARKER_KEYS = ['detail', 'hint', 'schema', 'table', 'constraint', 'routine', 'severity'];

function safeHttpBody(status: number, body: unknown): Record<string, unknown> {
  if (typeof body === 'string') return { statusCode: status, error: body };
  if (body !== null && typeof body === 'object' && !Array.isArray(body)) {
    const record = body as Record<string, unknown>;
    // A Postgres driver error accidentally wrapped in an HttpException: never
    // pass its message or fields through. A controlled domain body that
    // carries our own `code` is still allow-list projected below (so extra
    // driver fields such as `constraint`/`detail` are dropped, never leaked).
    if (PG_BODY_MARKER_KEYS.some((key) => key in record) && typeof record.code !== 'string') {
      return status >= 500
        ? { statusCode: status, error: 'internal error', code: 'INTERNAL' }
        : { statusCode: status, error: 'request could not be processed' };
    }
    const out: Record<string, unknown> = { statusCode: status };
    for (const key of SAFE_HTTP_BODY_KEYS) {
      if (key in record && record[key] !== undefined) out[key] = record[key];
    }
    return out;
  }
  return { statusCode: status, error: 'request could not be processed' };
}

/** Only whitespace-prefixed `at ...` stack frames; never the message line. */
function stackFrames(stack: unknown): string[] {
  if (typeof stack !== 'string') return [];
  return stack
    .split(/\r?\n/)
    .filter((line) => /^\s+at\s/.test(line))
    .slice(0, 40);
}

function mappingFor(error: ErrorLike & { code?: string }): SqlStateMapping | null {
  return typeof error.code === 'string' && SQLSTATE_RE.test(error.code)
    ? SQLSTATE_MAP[error.code] ?? null
    : null;
}

function isSqlState(error: ErrorLike & { code?: string }): boolean {
  return typeof error.code === 'string' && SQLSTATE_RE.test(error.code);
}

@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<SafeResponse>();
    const request = host.switchToHttp().getRequest() as any;

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const raw = exception.getResponse();
      const body = safeHttpBody(status, raw);
      const message =
        typeof raw === 'string'
          ? raw
          : typeof (body as { message?: unknown }).message === 'string'
            ? (body as { message: string }).message
            : typeof (body as { error?: unknown }).error === 'string'
              ? (body as { error: string }).error
              : exception.message;
      if (request) request.logMessage = message;
      // Exceptions that carry retry/replay headers (e.g. idempotency 409/503).
      const headers = (exception as unknown as { headers?: unknown }).headers;
      if (headers && typeof headers === 'object' && !Array.isArray(headers)) {
        for (const [name, value] of Object.entries(headers as Record<string, unknown>)) {
          if (
            typeof value === 'string' &&
            ['retry-after', 'idempotent-replayed'].includes(name.toLowerCase())
          ) {
            try {
              response.setHeader?.(name, value);
            } catch {
              // headers may already be sent; never break the response
            }
          }
        }
      }
      response.status(status).json(body);
      return;
    }

    const error = (exception ?? {}) as ErrorLike & { code?: string };
    const status = statusFor(error);
    const mapping = mappingFor(error);
    const message =
      status === HttpStatus.INTERNAL_SERVER_ERROR
        ? 'internal error'
        : mapping !== null
          ? mapping.message
          : error.message ?? 'request could not be processed';
    const code = mapping !== null ? mapping.code : codeFor(error, status);
    const body: Record<string, unknown> =
      error.name === 'StatutoryExportValidationError' && status === HttpStatus.BAD_REQUEST
        ? {
            statusCode: status,
            code:
              typeof error.code === 'string' && !isSqlState(error)
                ? error.code
                : 'STATUTORY_EXPORT_VALIDATION_FAILED',
            message: maskTwelveDigitRuns(message),
            error: maskTwelveDigitRuns(message),
            issues: sanitizeExportIssues((error as unknown as { issues?: unknown }).issues),
            warnings: sanitizeExportIssues((error as unknown as { warnings?: unknown }).warnings),
          }
        : { statusCode: status, error: message, code };
    if (request) request.logMessage = message;

    if (mapping?.retryAfterSeconds !== undefined) {
      try {
        response.setHeader?.('Retry-After', String(mapping.retryAfterSeconds));
      } catch {
        // headers may already be sent; never break the error response
      }
    }

    if (isSqlState(error)) {
      // Safe structured log only: no raw SQL message/detail/hint (they embed
      // caller-supplied values such as PAN/Aadhaar/token strings).
      log(status >= 500 ? 'error' : 'warn', 'database request error', {
        sqlstate: error.code,
        severity: typeof error.severity === 'string' ? error.severity : undefined,
        code,
        name: typeof error.name === 'string' ? error.name : 'Error',
        frames: stackFrames(error.stack),
      });
    } else if (status === HttpStatus.INTERNAL_SERVER_ERROR) {
      log('error', 'unhandled request error', {
        name: typeof error.name === 'string' ? error.name : typeof exception,
        frames: stackFrames(error.stack),
      });
    }

    response.status(status).json(body);
  }
}

function maskTwelveDigitRuns(text: string): string {
  return text.replace(/\d{12}/g, (d) => '******' + d.slice(-4));
}

function sanitizeExportIssues(raw: unknown): Array<{ employeeCode: string; code: string; message: string }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ employeeCode: string; code: string; message: string }> = [];
  for (const item of raw.slice(0, 200)) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.code !== 'string') continue;
    out.push({
      employeeCode: typeof rec.employeeCode === 'string' ? maskTwelveDigitRuns(rec.employeeCode) : '',
      code: rec.code.slice(0, 80),
      message: typeof rec.message === 'string' ? maskTwelveDigitRuns(rec.message).slice(0, 300) : '',
    });
  }
  return out;
}

function statusFor(error: ErrorLike & { code?: string }): number {
  switch (error.name) {
    case 'ValidationError':
    case 'PayrollInputError':
    case 'StatutoryExportValidationError':
      return HttpStatus.BAD_REQUEST;
    case 'UnauthorizedError':
      return HttpStatus.UNAUTHORIZED;
    case 'PayloadTooLargeError':
      // The file the caller sent is too big. That is the caller's problem to
      // fix, not a broken server.
      return HttpStatus.PAYLOAD_TOO_LARGE;
    case 'RulePackError':
      // The law is not encoded for this case: a deliberate, loud refusal.
      return HttpStatus.UNPROCESSABLE_ENTITY;
    case 'PayrollError':
      return HttpStatus.UNPROCESSABLE_ENTITY;
    case 'NotFoundError':
      return HttpStatus.NOT_FOUND;
    default:
      break;
  }
  // Postgres data/constraint exceptions. Everything unmapped stays a 500.
  const mapping = mappingFor(error);
  if (mapping !== null) return mapping.status;
  return HttpStatus.INTERNAL_SERVER_ERROR;
}

function codeFor(error: ErrorLike & { code?: string }, status: number): string {
  if (isSqlState(error) && error.code) return `DB_${error.code}`;
  if (status === HttpStatus.INTERNAL_SERVER_ERROR) return 'INTERNAL';
  return error.name ?? 'ERROR';
}
