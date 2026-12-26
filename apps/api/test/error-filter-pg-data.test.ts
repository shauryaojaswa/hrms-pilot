/**
 * Pure unit tests for HttpExceptionFilter SQLSTATE mapping (no DB, no network).
 */
import { describe, expect, it } from 'vitest';
import { HttpExceptionFilter } from '../src/common/error.filter.js';

function runFilter(err: unknown): { status: number; body: any } {
  const out = { status: 0, body: null as any };
  const res = {
    status(code: number) { out.status = code; return this; },
    json(b: any) { out.body = b; return this; },
  };
  const host: any = {
    switchToHttp: () => ({
      getResponse: () => res,
      getRequest: () => ({ logMessage: '' }),
    }),
  };
  new HttpExceptionFilter().catch(err, host);
  return out;
}

describe('HttpExceptionFilter Postgres data-exception mapping', () => {
  it('maps 22021 (character_not_in_repertoire / NUL byte) and 22003 (numeric out of range) to 400 with DB_ machine codes', () => {
    const nul = runFilter(Object.assign(new Error('invalid byte sequence for encoding "UTF8": 0x00'), { code: '22021' }));
    expect(nul.status).toBe(400);
    expect(nul.body.code).toBe('DB_22021');
    expect(nul.body.error).not.toBe('internal error');
    expect(nul.body.error).not.toMatch(/at Object\.|node:internal/);

    const range = runFilter(Object.assign(new Error('integer out of range'), { code: '22003' }));
    expect(range.status).toBe(400);
    expect(range.body.code).toBe('DB_22003');

    const dtOverflow = runFilter(Object.assign(new Error('date/time field value out of range: "0000-00-01"'), { code: '22008' }));
    expect(dtOverflow.status).toBe(400);
    expect(dtOverflow.body.code).toBe('DB_22008');
    expect(runFilter(Object.assign(new Error('invalid datetime format'), { code: '22007' })).status).toBe(400);
    expect(runFilter(Object.assign(new Error('value too long for type character varying(20)'), { code: '22001' })).status).toBe(400);
  });

  it('keeps existing 22P02/23503/23514 -> 400 and 23505 -> 409', () => {
    for (const code of ['22P02', '23503', '23514', '23502']) expect(runFilter({ code, message: 'bad input' }).status).toBe(400);
    expect(runFilter({ code: '23505', message: 'dup' }).status).toBe(409);
    expect(runFilter({ code: '23P01', message: 'overlap' }).status).toBe(409);
  });

  it('never downgrades real server/schema failures (42P01 undefined table, 42703 undefined column, connection errors) to 400 and never leaks message on 500', () => {
    for (const code of ['42P01', '42703', '53300', '08001']) {
      const r = runFilter({ code, message: 'SECRET INTERNAL SQL DETAIL relation foo does not exist' });
      expect(r.status, code).toBe(500);
      expect(r.body.error).toBe('internal error');
      expect(JSON.stringify(r.body)).not.toContain('SECRET INTERNAL');
    }
    const plain = runFilter(new Error('boom secret stack'));
    expect(plain.status).toBe(500);
    expect(plain.body).toEqual({ statusCode: 500, error: 'internal error', code: 'INTERNAL' });
  });

  it('maps transaction timeout/lock timeout/serialization failures to 503 retryable instead of 500', () => {
    for (const code of ['57014', '55P03']) {
      const r = runFilter(Object.assign(new Error('canceling statement due to statement timeout'), { code }));
      expect(r.status).toBe(503);
      expect(r.body.code).toBe('DB_TIMEOUT');
    }
    for (const code of ['40001', '40P01']) {
      const r = runFilter(Object.assign(new Error('deadlock detected'), { code }));
      expect(r.status).toBe(503);
      expect(r.body.code).toBe('DB_CONCURRENT_RETRY');
    }
  });
});
