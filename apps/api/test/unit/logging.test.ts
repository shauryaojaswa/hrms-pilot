import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import {
  log,
  logger,
  fingerprint,
  newRequestId,
  requestIdFromHeaders,
  sanitize,
  requestLoggingMiddleware,
} from '../../src/common/logging.js';

describe('logging', () => {
  let writes: string[];
  let spy: any;

  beforeEach(() => {
    writes = [];
    spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: any) => {
      writes.push(String(chunk));
      return true;
    });
  });

  afterEach(() => {
    spy.mockRestore();
  });

  it('writes one JSON object per line', () => {
    log('info', 'hello', { a: 1 });
    log('warn', 'two', { b: 2 });
    expect(writes.length).toBe(2);
    for (const w of writes) {
      expect(w.endsWith('\n')).toBe(true);
      const parsed = JSON.parse(w.trim());
      expect(typeof parsed).toBe('object');
      expect(parsed).not.toBeNull();
    }
  });

  it('emits the expected JSON shape', () => {
    log('info', 'request completed', { requestId: 'rid-1', method: 'POST', path: '/v1/x', status: 201, durationMs: 42 });
    const obj = JSON.parse(writes[0]!.trim());
    expect(obj.level).toBe('info');
    expect(obj.msg).toBe('request completed');
    expect(obj.requestId).toBe('rid-1');
    expect(obj.method).toBe('POST');
    expect(obj.path).toBe('/v1/x');
    expect(obj.status).toBe(201);
    expect(obj.durationMs).toBe(42);
    expect(typeof obj.ts).toBe('string');
  });

  it('takes request id from header', () => {
    expect(requestIdFromHeaders({ 'x-request-id': 'abc-123' })).toBe('abc-123');
    expect(requestIdFromHeaders({ 'X-Request-Id': 'def-456' })).toBe('def-456');
  });

  it('generates a uuid when no header', () => {
    const id = requestIdFromHeaders({});
    expect(typeof id).toBe('string');
    expect(id.length).toBeGreaterThan(10);
    // uuid v4 shape
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  });

  it('newRequestId returns uuid', () => {
    expect(newRequestId()).toMatch(/^[0-9a-f-]{36}$/i);
  });

  it('fingerprint matches sha256 prefix', () => {
    const { createHash } = require('node:crypto');
    const expected = createHash('sha256').update('secret').digest('hex').slice(0, 8);
    expect(fingerprint('secret')).toBe(expected);
  });

  it('never logs sensitive values', () => {
    log('info', 'test', {
      sessionId: 'SESSION123',
      cookie: 'secret-cookie-value',
      authorization: 'Bearer token',
      jwt: 'jwtval',
      accountNumber: '1234567890',
      otp: '9999',
      body: { foo: 'bar' },
    });
    const raw = writes[0];
    expect(raw).not.toContain('SESSION123');
    expect(raw).not.toContain('secret-cookie-value');
    expect(raw).not.toContain('Bearer token');
    expect(raw).not.toContain('jwtval');
    expect(raw).not.toContain('1234567890');
    expect(raw).not.toContain('9999');
    // body key present but fingerprinted/removed? sanitize fingerprints string values
    expect(raw).not.toContain('"foo":"bar"');
  });

  it('sanitize fingerprints sensitive keys', () => {
    const out = sanitize({ authorization: 'secret', ok: 1 }) as any;
    expect(out.authorization).toBe(`fp:${fingerprint('secret')}`);
    expect(out.ok).toBe(1);
  });

  it('error path logs at error level with message', () => {
    log('error', 'boom', { error: 'something failed' });
    const obj = JSON.parse(writes[0]!.trim());
    expect(obj.level).toBe('error');
    expect(obj.msg).toBe('boom');
    expect(obj.error).toBe('something failed');
  });

  it('logger helper works', () => {
    logger.info('via logger', { x: 5 });
    const obj = JSON.parse(writes[0]!.trim());
    expect(obj.msg).toBe('via logger');
    expect(obj.x).toBe(5);
  });

  it('swallows write errors', () => {
    spy.mockImplementation(() => { throw new Error('write failed'); });
    expect(() => log('info', 'x')).not.toThrow();
  });

  it('requestLoggingMiddleware echoes request id and logs', () => {
    const mw = requestLoggingMiddleware();
    const headers: Record<string, string> = { 'x-request-id': 'rid-header' };
    const req: any = { method: 'GET', path: '/health', url: '/health', headers };
    const res: any = {
      statusCode: 200,
      setHeader: vi.fn(),
      on: (ev: string, cb: () => void) => { if (ev === 'finish') setTimeout(cb, 0); },
    };
    mw(req, res, () => {});
    // trigger finish
    return new Promise<void>((resolve) => {
      setTimeout(() => {
        expect(res.setHeader).toHaveBeenCalledWith('x-request-id', 'rid-header');
        expect(req.requestId).toBe('rid-header');
        const obj = JSON.parse(writes[writes.length - 1]!.trim());
        expect(obj.requestId).toBe('rid-header');
        expect(obj.method).toBe('GET');
        expect(obj.path).toBe('/health');
        expect(obj.status).toBe(200);
        resolve();
      }, 10);
    });
  });
});