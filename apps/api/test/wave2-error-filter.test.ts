/**
 * Wave 2 — HttpExceptionFilter SQLSTATE mapping, safe messages, safe logs and
 * HttpException pass-through/header handling (no DB).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConflictException, HttpException } from '@nestjs/common';
import { HttpExceptionFilter } from '../src/common/error.filter.js';

interface FilterRun {
  status: number;
  body: any;
  headers: Record<string, string>;
}

function runFilter(err: unknown): FilterRun {
  const out: FilterRun = { status: 0, body: null, headers: {} };
  const res = {
    status(code: number) {
      out.status = code;
      return this;
    },
    json(b: any) {
      out.body = b;
      return this;
    },
    setHeader(name: string, value: string) {
      out.headers[name.toLowerCase()] = value;
      return this;
    },
  };
  const host: any = {
    switchToHttp: () => ({
      getResponse: () => res,
      getRequest: () => ({ logMessage: '', path: '/v1/test', method: 'POST' }),
    }),
  };
  new HttpExceptionFilter().catch(err, host);
  return out;
}

function captureLogs<T>(fn: () => T): { result: T; logs: string } {
  const chunks: string[] = [];
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: any) => {
    chunks.push(String(chunk));
    return true;
  }) as any);
  try {
    const result = fn();
    return { result, logs: chunks.join('') };
  } finally {
    spy.mockRestore();
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('wave2 HttpExceptionFilter SQLSTATE mapping', () => {
  it('maps client data exceptions to 400 with safe generic messages and DB_ codes', () => {
    const cases: Array<[string, string]> = [
      ['23503', 'DB_23503'],
      ['22P02', 'DB_22P02'],
      ['22021', 'DB_22021'],
      ['22003', 'DB_22003'],
      ['22008', 'DB_22008'],
      ['22007', 'DB_22007'],
      ['22001', 'DB_22001'],
      ['23514', 'DB_23514'],
      ['23502', 'DB_23502'],
    ];
    for (const [sqlstate, code] of cases) {
      const { result, logs } = captureLogs(() =>
        runFilter(
          Object.assign(
            new Error(
              'insert or update on table "employees" violates check constraint "salary_non_negative_chk" PAN-SECRET-INPUT-1234',
            ),
            { code: sqlstate, severity: 'ERROR', detail: 'Key (pan)=(ABCDE1234F)', hint: 'AADHAAR-CANARY-9999' },
          ),
        ),
      );
      expect(result.status, sqlstate).toBe(400);
      expect(result.body.code, sqlstate).toBe(code);
      expect(result.body.statusCode).toBe(400);
      expect(typeof result.body.error).toBe('string');
      const serialized = JSON.stringify(result.body);
      expect(serialized).not.toMatch(/constraint/i);
      expect(serialized).not.toMatch(/employees/);
      expect(serialized).not.toContain('PAN-SECRET-INPUT-1234');
      expect(serialized).not.toContain('AADHAAR-CANARY-9999');
      expect(serialized).not.toContain('ABCDE1234F');
      expect(serialized).not.toMatch(/salary_non_negative/);
      expect(logs).not.toContain('PAN-SECRET-INPUT-1234');
      expect(logs).not.toContain('AADHAAR-CANARY-9999');
      expect(logs).not.toContain('ABCDE1234F');
      expect(logs).not.toContain('salary_non_negative_chk');
      expect(logs).toContain(sqlstate);
      expect(logs).toContain(code);
    }
  });

  it('maps unique/exclusion violations to 409 and never leaks constraint names', () => {
    const unique = captureLogs(() =>
      runFilter(
        Object.assign(new Error('duplicate key value violates unique constraint "users_email_uq"'), {
          code: '23505',
          severity: 'ERROR',
        }),
      ),
    );
    expect(unique.result.status).toBe(409);
    expect(unique.result.body.code).toBe('DB_23505');
    expect(unique.result.body.error).toBe('the request conflicts with a record that already exists');
    expect(JSON.stringify(unique.result.body)).not.toMatch(/constraint|users_email_uq/i);
    expect(unique.logs).not.toContain('users_email_uq');

    const overlap = captureLogs(() =>
      runFilter(
        Object.assign(new Error('conflicting key value violates exclusion constraint "salary_versions_no_overlap"'), {
          code: '23P01',
          severity: 'ERROR',
          detail: 'Key (employee_id)=(secret) conflicts',
        }),
      ),
    );
    expect(overlap.result.status).toBe(409);
    expect(overlap.result.body.code).toBe('DB_23P01');
    expect(overlap.result.body.error).toBe(
      'the request conflicts with overlapping dates that already exist',
    );
    expect(JSON.stringify(overlap.result.body)).not.toMatch(/constraint|salary_versions_no_overlap/i);
    expect(overlap.logs).not.toContain('salary_versions_no_overlap');
  });

  it('maps serialization/deadlock failures to 503 DB_CONCURRENT_RETRY with Retry-After: 1', () => {
    for (const sqlstate of ['40001', '40P01']) {
      const r = runFilter(
        Object.assign(new Error('deadlock detected DETAIL secret-value'), {
          code: sqlstate,
          severity: 'ERROR',
        }),
      );
      expect(r.status).toBe(503);
      expect(r.body.code).toBe('DB_CONCURRENT_RETRY');
      expect(r.body.error).toBe('the request conflicted with another update; please retry');
      expect(r.headers['retry-after']).toBe('1');
    }
  });

  it('maps statement_timeout/lock_timeout to 503 DB_TIMEOUT with Retry-After: 2', () => {
    for (const sqlstate of ['57014', '55P03']) {
      const { result, logs } = captureLogs(() =>
        runFilter(
          Object.assign(new Error('canceling statement due to statement timeout PAN-SECRET-INPUT-1234'), {
            code: sqlstate,
            severity: 'ERROR',
          }),
        ),
      );
      expect(result.status).toBe(503);
      expect(result.body.code).toBe('DB_TIMEOUT');
      expect(result.body.error).toBe(
        'the request timed out or could not acquire a lock; please retry shortly',
      );
      expect(result.headers['retry-after']).toBe('2');
      expect(JSON.stringify(result.body)).not.toContain('PAN-SECRET-INPUT-1234');
      expect(logs).not.toContain('PAN-SECRET-INPUT-1234');
    }
  });

  it('keeps unmapped/schema errors as 500 internal error and safe logs, including non-SQL errors', () => {
    for (const code of ['42P01', '42703', '53300', '08001']) {
      const { result, logs } = captureLogs(() =>
        runFilter(
          Object.assign(new Error('relation "payroll_secret_table" does not exist PAN-SECRET-INPUT-1234'), {
            code,
            severity: 'ERROR',
            detail: 'secret detail',
          }),
        ),
      );
      expect(result.status).toBe(500);
      expect(result.body.error).toBe('internal error');
      expect(JSON.stringify(result.body)).not.toContain('PAN-SECRET-INPUT-1234');
      expect(logs).not.toContain('PAN-SECRET-INPUT-1234');
      expect(logs).not.toContain('payroll_secret_table');
      expect(logs).not.toContain('secret detail');
    }
    const plain = captureLogs(() =>
      runFilter(new Error('boom PAN-SECRET-INPUT-1234\n    at shouldNotBreak()')),
    );
    expect(plain.result.status).toBe(500);
    expect(plain.result.body).toEqual({ statusCode: 500, error: 'internal error', code: 'INTERNAL' });
    expect(plain.logs).not.toContain('PAN-SECRET-INPUT-1234');
    expect(plain.logs).toContain('unhandled request error');
  });

  it('passes through controlled HttpException bodies and domain codes via an allow-list', () => {
    const bad = runFilter(
      new ConflictException({
        statusCode: 409,
        error: 'idempotency key reused with a different request',
        code: 'IDEMPOTENCY_KEY_REUSED',
        retryAfter: 2,
        constraint: 'must_not_leak_constraint',
        detail: 'secret detail',
      }),
    );
    expect(bad.status).toBe(409);
    expect(bad.body.statusCode).toBe(409);
    expect(bad.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(bad.body.error).toBe('idempotency key reused with a different request');
    expect(bad.body).not.toHaveProperty('constraint');
    expect(bad.body).not.toHaveProperty('detail');
    expect(JSON.stringify(bad.body)).not.toMatch(/constraint|secret detail/i);

    const wrappedPg = runFilter(
      new HttpException(
        { statusCode: 400, message: 'raw pg', constraint: 'secret_chk', detail: 'PAN-SECRET-INPUT-1234' },
        500,
      ),
    );
    expect(wrappedPg.status).toBe(500);
    expect(wrappedPg.body).toEqual({ statusCode: 500, error: 'internal error', code: 'INTERNAL' });
    expect(JSON.stringify(wrappedPg.body)).not.toContain('PAN-SECRET-INPUT-1234');
  });

  it('copies only allow-listed headers from HttpException-like exceptions', () => {
    const ex = new HttpException(
      { statusCode: 503, error: 'busy', code: 'DOMAIN_BUSY', retryAfter: 2 },
      503,
    ) as HttpException & { headers?: Record<string, string> };
    ex.headers = { 'Retry-After': '2', 'Idempotent-Replayed': 'true', 'X-Internal-Secret': 'leak' };
    const r = runFilter(ex);
    expect(r.status).toBe(503);
    expect(r.body.code).toBe('DOMAIN_BUSY');
    expect(r.headers['retry-after']).toBe('2');
    expect(r.headers['idempotent-replayed']).toBe('true');
    expect(r.headers['x-internal-secret']).toBeUndefined();
  });
});
