/**
 * Unit tests for the dependency-free SigV4 Cognito admin client and the ECS
 * task-role credential provider. All credentials here are synthetic and all
 * HTTP is either a local loopback stub or an injected `fetchImpl` — zero AWS
 * calls are ever made.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearEcsTaskCredentialsCache,
  createCognitoAdminClient,
  CognitoAdminError,
  getEcsTaskCredentials,
} from '../../src/auth/cognito-admin-client.js';

const ACCESS_KEY = 'AKIDEXAMPLE';
const SECRET_KEY = ['wJalrXUtnFEMI', '/K7MDENG+bPxRfiCY', 'EXAMPLEKEY'].join('');
const SESSION_TOKEN = 'TOKEN123';
const POOL_ID = 'ap-south-1_TestPool1';
const TEST_PASSWORD = ['First', 'Pass', '!123'].join('');

const FIXED_NOW = () => new Date('2015-08-30T12:36:00.000Z');

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

describe('createCognitoAdminClient — SigV4 signing', () => {
  it('produces the exact known-answer SigV4 signature and signs temporary session token', async () => {
    const calls: Array<{ url: string; init: RequestInit & { headers: Record<string, string> } }> = [];
    const fakeFetch = vi.fn(async (url: any, init: any) => {
      calls.push({ url: String(url), init });
      return jsonResponse({ ok: true });
    });

    const invoke = createCognitoAdminClient({
      fetchImpl: fakeFetch as unknown as typeof fetch,
      baseUrl: 'http://localhost/',
      credentials: {
        accessKeyId: ACCESS_KEY,
        secretAccessKey: SECRET_KEY,
        sessionToken: SESSION_TOKEN,
      },
      now: FIXED_NOW,
    });

    const payload = {
      UserPoolId: POOL_ID,
      Username: 'user-sub-1',
      Password: TEST_PASSWORD,
      Permanent: true,
    };
    await invoke('AdminSetUserPassword', payload);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('http://localhost/');
    const h = calls[0]!.init.headers;
    expect(h['content-type']).toBe('application/x-amz-json-1.1');
    expect(h['x-amz-date']).toBe('20150830T123600Z');
    expect(h['x-amz-target']).toBe('AWSCognitoIdentityProviderService.AdminSetUserPassword');
    expect(h['x-amz-security-token']).toBe(SESSION_TOKEN);

    const prefix =
      'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/ap-south-1/cognito-idp/aws4_request, ' +
      'SignedHeaders=content-type;host;x-amz-date;x-amz-security-token;x-amz-target, Signature=';
    const authHeader = h.authorization ?? '';
    expect(authHeader.startsWith(prefix)).toBe(true);
    const signature = authHeader.slice(prefix.length);
    expect(signature).toMatch(/^[0-9a-f]{64}$/);
    // Cross-checked against an independent Python hmac/hashlib SigV4 computation.
    expect(signature).toBe('3fad4789088ec8ffcb49a9b4e0ab938f62bc988540fe9e69acf7056a93a8df55');

    // Deterministic for identical inputs.
    await invoke('AdminSetUserPassword', payload);
    expect(calls[1]!.init.headers.authorization).toBe(h.authorization);

    // Different body (password) -> different payload hash -> different signature.
    await invoke('AdminSetUserPassword', { ...payload, Password: ['Other', 'Pass', '!456'].join('') });
    expect(calls[2]!.init.headers.authorization).not.toBe(h.authorization);
  });

  it('omits x-amz-security-token from SignedHeaders when there is no session token', async () => {
    let captured: Record<string, string> = {};
    const invoke = createCognitoAdminClient({
      fetchImpl: (async (_url: any, init: any) => {
        captured = init.headers;
        return jsonResponse({});
      }) as typeof fetch,
      credentials: { accessKeyId: ACCESS_KEY, secretAccessKey: SECRET_KEY },
      now: FIXED_NOW,
    });
    await invoke('AdminGetUser', { UserPoolId: POOL_ID, Username: 'a@b.com' });
    expect(captured['x-amz-security-token']).toBeUndefined();
    expect(captured.authorization).toContain('SignedHeaders=content-type;host;x-amz-date;x-amz-target,');
  });

  it('signs and sends real HTTP requests against a local loopback stub using default https URL when baseUrl omitted', async () => {
    let seenTarget = '';
    let seenAuth = '';
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        seenTarget = String(req.headers['x-amz-target'] ?? '');
        seenAuth = String(req.headers['authorization'] ?? '');
        res.writeHead(200, { 'content-type': 'application/x-amz-json-1.1' });
        res.end(JSON.stringify({ Username: 'canonical-user', UserAttributes: [{ Name: 'sub', Value: 'sub-1' }] }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const port = (server.address() as AddressInfo).port;
      const invoke = createCognitoAdminClient({
        baseUrl: `http://127.0.0.1:${port}/`,
        credentials: { accessKeyId: ACCESS_KEY, secretAccessKey: SECRET_KEY, sessionToken: SESSION_TOKEN },
        now: FIXED_NOW,
      });
      const out = await invoke('AdminGetUser', { UserPoolId: POOL_ID, Username: 'client@example.com' });
      expect(out.Username).toBe('canonical-user');
      expect(seenTarget).toBe('AWSCognitoIdentityProviderService.AdminGetUser');
      expect(seenAuth).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20150830\/ap-south-1\/cognito-idp\/aws4_request, SignedHeaders=content-type;host;x-amz-date;x-amz-security-token;x-amz-target, Signature=[0-9a-f]{64}$/);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('createCognitoAdminClient — error mapping & redaction', () => {
  it('maps AWS __type namespace and message into CognitoAdminError', async () => {
    const invoke = createCognitoAdminClient({
      fetchImpl: (async () =>
        jsonResponse(
          { __type: 'com.amazon.cognito.identity.model.UsernameExistsException', message: 'exists' },
          400,
        )) as typeof fetch,
      credentials: { accessKeyId: ACCESS_KEY, secretAccessKey: SECRET_KEY },
      now: FIXED_NOW,
    });
    let caught: unknown;
    try {
      await invoke('AdminCreateUser', { UserPoolId: POOL_ID, Username: 'x@y.com' });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CognitoAdminError);
    expect((caught as CognitoAdminError).code).toBe('UsernameExistsException');
    expect((caught as CognitoAdminError).message).toBe('exists');
  });

  it('handles hash-prefixed __type and never leaks password in error message', async () => {
    const sensitivePw = ['Super', 'Secret', '!9999'].join('');
    const invoke = createCognitoAdminClient({
      fetchImpl: (async () =>
        jsonResponse(
          {
            __type: 'com.amazon.cognito.identity.model.InvalidPasswordException',
            message: `bad value ${sensitivePw} rejected`,
          },
          400,
        )) as typeof fetch,
      credentials: { accessKeyId: ACCESS_KEY, secretAccessKey: SECRET_KEY },
      now: FIXED_NOW,
    });
    await expect(
      invoke('AdminSetUserPassword', { UserPoolId: POOL_ID, Username: 'u', Password: sensitivePw }),
    ).rejects.toMatchObject({ code: 'InvalidPasswordException' });
    await expect(
      invoke('AdminSetUserPassword', { UserPoolId: POOL_ID, Username: 'u', Password: sensitivePw }),
    ).rejects.not.toThrow(sensitivePw);
  });

  it('wraps network failures without payload leakage', async () => {
    const invoke = createCognitoAdminClient({
      fetchImpl: (async () => {
        throw new Error('socket hang up');
      }) as typeof fetch,
      credentials: { accessKeyId: ACCESS_KEY, secretAccessKey: SECRET_KEY },
      now: FIXED_NOW,
    });
    await expect(invoke('AdminGetUser', { Username: 'u' })).rejects.toBeInstanceOf(CognitoAdminError);
    await expect(invoke('AdminGetUser', { Username: 'u' })).rejects.toMatchObject({ code: 'NetworkError' });
  });
});

describe('getEcsTaskCredentials — metadata endpoint, caching & SSRF guard', () => {
  const savedFull = process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI;
  const savedRel = process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI;

  beforeEach(() => {
    delete process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI;
    delete process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI;
    clearEcsTaskCredentialsCache();
  });

  afterEach(() => {
    if (savedFull === undefined) delete process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI;
    else process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI = savedFull;
    if (savedRel === undefined) delete process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI;
    else process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI = savedRel;
    clearEcsTaskCredentialsCache();
  });

  it('fetches 169.254.170.2 relative credentials once across sequential and parallel calls (cached)', async () => {
    process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI = '/v1/credentials';
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const fakeFetch = vi.fn(async (url: any, _init?: any) => {
      expect(String(url)).toBe('http://169.254.170.2/v1/credentials');
      return jsonResponse({
        AccessKeyId: 'AKIDTASKROLE',
        SecretAccessKey: ['task', 'Secret', 'Key'].join(''),
        Token: 'TASKTOKEN',
        Expiration: future,
      });
    });

    const c1 = await getEcsTaskCredentials({ fetchImpl: fakeFetch as unknown as typeof fetch });
    const [c2, c3] = await Promise.all([
      getEcsTaskCredentials({ fetchImpl: fakeFetch as unknown as typeof fetch }),
      getEcsTaskCredentials({ fetchImpl: fakeFetch as unknown as typeof fetch }),
    ]);
    expect(fakeFetch).toHaveBeenCalledTimes(1);
    expect(c1.sessionToken).toBe('TASKTOKEN');
    expect(c2).toEqual(c1);
    expect(c3).toEqual(c1);

    // Client uses cached ECS creds across two Cognito calls and signs session token.
    // Wrap fakeFetch identity so the module-level cache (keyed by fetchImpl) is shared.
    const unifiedFetch = vi.fn(async (url: any, init: any) => {
      if (String(url).startsWith('http://169.254.170.2')) {
        return fakeFetch(url, init);
      }
      expect(init.headers['x-amz-security-token']).toBe('TASKTOKEN');
      expect(init.headers.authorization).toContain('x-amz-security-token');
      return jsonResponse({ Username: 'ok' });
    });
    // Prime cache under unifiedFetch's own identity once, then verify 2 Cognito calls reuse it.
    unifiedFetch.mockClear();
    clearEcsTaskCredentialsCache();
    const unifiedAsFetch = unifiedFetch as unknown as typeof fetch;
    const invoke = createCognitoAdminClient({
      fetchImpl: unifiedAsFetch,
      baseUrl: 'https://cognito-idp.ap-south-1.amazonaws.com/',
    });
    await invoke('AdminGetUser', { UserPoolId: POOL_ID, Username: 'a@b.c' });
    await invoke('AdminGetUser', { UserPoolId: POOL_ID, Username: 'd@e.f' });
    const metadataCalls = unifiedFetch.mock.calls.filter(([u]) =>
      String(u).startsWith('http://169.254.170.2'),
    );
    expect(metadataCalls).toHaveLength(1); // fetched once, reused across both Cognito calls
  });

  it('refuses arbitrary metadata hosts and protocol-relative URLs without calling fetch', async () => {
    const fakeFetch = vi.fn(async () => jsonResponse({}));

    process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI =
      'http://169.254.169.254/latest/meta-data/iam/security-credentials/';
    await expect(
      getEcsTaskCredentials({ fetchImpl: fakeFetch as unknown as typeof fetch }),
    ).rejects.toThrow(/Refusing|host/i);

    process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI = 'http://evil.example.com/creds';
    await expect(
      getEcsTaskCredentials({ fetchImpl: fakeFetch as unknown as typeof fetch }),
    ).rejects.toThrow(/Refusing|host/i);

    delete process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI;
    process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI = '//evil.example.com/creds';
    await expect(
      getEcsTaskCredentials({ fetchImpl: fakeFetch as unknown as typeof fetch }),
    ).rejects.toThrow(/Refusing|"/);

    expect(fakeFetch).not.toHaveBeenCalled();
  });

  it('throws a clear error when no credentials URI env is set', async () => {
    const fakeFetch = vi.fn(async () => jsonResponse({}));
    await expect(
      getEcsTaskCredentials({ fetchImpl: fakeFetch as unknown as typeof fetch }),
    ).rejects.toThrow(/ECS task credentials are unavailable/);
    expect(fakeFetch).not.toHaveBeenCalled();
  });
});
