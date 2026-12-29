import { afterEach, describe, expect, it, vi } from 'vitest';
import { verifyCognitoPassword } from '../../src/auth/cognito-password-verify.js';

const DOMAIN = 'https://hrms-test.auth.ap-south-1.amazoncognito.com';
const CLIENT_ID = 'testclientid1234567890abcdef';
const REDIRECT_URI = 'https://app.example.test/v1/auth/callback';
const EMAIL = 'owner@example.test';
const TEST_PASSWORD = ['Test', 'Pass', '123'].join('');

interface RecordedCall {
  url: string;
  method: string;
  cookie: string | null;
  body: string | undefined;
}

function jsonResponse(status: number, body: unknown): Response {
  return {
    status,
    headers: new Headers({ 'content-type': 'application/json' }),
    text: async () => JSON.stringify(body),
    json: async () => body,
  } as unknown as Response;
}

function redirectResponse(location: string, cookies: string[] = []): Response {
  const headers = new Headers({ location });
  for (const c of cookies) headers.append('set-cookie', c);
  return { status: 302, headers, text: async () => '', json: async () => ({}) } as unknown as Response;
}

function htmlResponse(html: string): Response {
  return {
    status: 200,
    headers: new Headers({ 'content-type': 'text/html' }),
    text: async () => html,
    json: async () => ({}),
  } as unknown as Response;
}

const LOGIN_FORM_HTML = `<!doctype html><html><body>
<form method="post" action="/login?client_id=${CLIENT_ID}&amp;redirect=1">
  <input type="hidden" name="csrf" value="tok123">
  <input type="text" name="username" placeholder="Email">
  <input name="password" type="password">
  <input type="submit" name="signInSubmitButton" value="Sign in">
</form></body></html>`;

afterEach(() => {
  vi.restoreAllMocks();
});

describe('verifyCognitoPassword', () => {
  it('verifies via Hosted UI + PKCE, keeps cookies, never follows callback, never leaks password', async () => {
    const calls: RecordedCall[] = [];
    let authorizeState = '';

    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      const method = String(init?.method ?? 'GET').toUpperCase();
      const body = typeof init?.body === 'string' ? init.body : undefined;
      calls.push({ url, method, cookie: headers.get('cookie'), body });
      const u = new URL(url);

      if (u.pathname === '/oauth2/authorize') {
        authorizeState = u.searchParams.get('state') ?? '';
        expect(authorizeState).toBeTruthy();
        expect(u.searchParams.get('code_challenge_method')).toBe('S256');
        expect(u.searchParams.get('code_challenge')).toBeTruthy();
        return redirectResponse(`${DOMAIN}/login?client_id=${CLIENT_ID}`, [
          'session=abc; Path=/; HttpOnly',
          'other=xyz; Expires=Wed, 21 Oct 2030 07:28:00 GMT; Path=/; HttpOnly',
        ]);
      }
      if (u.pathname === '/login' && method === 'GET') {
        expect(headers.get('cookie') ?? '').toContain('session=abc');
        return htmlResponse(LOGIN_FORM_HTML);
      }
      if (u.pathname === '/login' && method === 'POST') {
        expect(headers.get('cookie') ?? '').toContain('session=abc');
        expect(headers.get('cookie') ?? '').toContain('other=xyz');
        expect(body).toBeTruthy();
        const params = new URLSearchParams(body);
        expect(params.get('username')).toBe(EMAIL);
        expect(params.get('password')).toBe(TEST_PASSWORD);
        expect(params.get('csrf')).toBe('tok123');
        expect(params.get('signInSubmitButton')).toBe('Sign in');
        return redirectResponse(`${REDIRECT_URI}?code=authcode123&state=${encodeURIComponent(authorizeState)}`);
      }
      if (u.pathname === '/oauth2/token' && method === 'POST') {
        expect(body).toContain('code=authcode123');
        expect(body).toContain('code_verifier=');
        expect(body).toContain('grant_type=authorization_code');
        return jsonResponse(200, { id_token: 'h.p.s' });
      }
      throw new Error(`unexpected fetch to ${u.pathname}`);
    });

    const verifyIdToken = vi.fn(async (token: string) => {
      expect(token).toBe('h.p.s');
      return { userId: 'sub-1' };
    });

    const logSpy = vi.spyOn(console, 'log');
    const warnSpy = vi.spyOn(console, 'warn');
    const errorSpy = vi.spyOn(console, 'error');

    const result = await verifyCognitoPassword(EMAIL, TEST_PASSWORD, {
      domain: `${DOMAIN}/`,
      clientId: CLIENT_ID,
      redirectUri: REDIRECT_URI,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      verifyIdToken,
    });

    expect(result).toEqual({ ok: true, userId: 'sub-1' });
    expect(verifyIdToken).toHaveBeenCalledTimes(1);
    expect(verifyIdToken).toHaveBeenCalledWith('h.p.s');

    // Never follow into redirectUri (/v1/auth/callback) and never leak password in a URL.
    for (const call of calls) {
      expect(new URL(call.url).pathname).not.toBe(new URL(REDIRECT_URI).pathname);
      expect(call.url).not.toContain(encodeURIComponent(TEST_PASSWORD));
      expect(call.url).not.toContain(TEST_PASSWORD);
    }

    for (const spy of [logSpy, warnSpy, errorSpy]) {
      for (const args of spy.mock.calls) {
        const rendered = args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
        expect(rendered).not.toContain(TEST_PASSWORD);
      }
    }
  });

  it('returns invalid_password on wrong password and never calls verifyIdToken', async () => {
    const paths: string[] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const u = new URL(String(input));
      paths.push(`${init?.method ?? 'GET'} ${u.pathname}`);
      if (u.pathname === '/oauth2/authorize') return redirectResponse(`${DOMAIN}/login?client_id=${CLIENT_ID}`);
      if (u.pathname === '/login' && init?.method === 'POST') {
        return htmlResponse('<form><input name="username"><input name="password"> Incorrect username or password</form>');
      }
      if (u.pathname === '/login') return htmlResponse(LOGIN_FORM_HTML);
      throw new Error('token endpoint must not be called');
    });
    const verifyIdToken = vi.fn(async () => ({ userId: 'sub-1' }));

    const result = await verifyCognitoPassword(EMAIL, TEST_PASSWORD, {
      domain: DOMAIN,
      clientId: CLIENT_ID,
      redirectUri: REDIRECT_URI,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      verifyIdToken,
    });

    expect(result).toEqual({ ok: false, reason: 'invalid_password' });
    expect(verifyIdToken).not.toHaveBeenCalled();
    expect(paths.filter((p) => p === 'POST /login')).toHaveLength(1);
    expect(paths.some((p) => p.includes('/oauth2/token'))).toBe(false);
  });

  it('returns invalid_password on bare password-only error form', async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const u = new URL(String(input));
      if (u.pathname === '/oauth2/authorize') return redirectResponse(`${DOMAIN}/login?client_id=${CLIENT_ID}`);
      if (u.pathname === '/login' && init?.method === 'POST') {
        return htmlResponse('<form><input name="password">Incorrect username or password</form>');
      }
      return htmlResponse(LOGIN_FORM_HTML);
    });
    const verifyIdToken = vi.fn(async () => ({ userId: 'sub-1' }));
    const result = await verifyCognitoPassword(EMAIL, TEST_PASSWORD, {
      domain: DOMAIN,
      clientId: CLIENT_ID,
      redirectUri: REDIRECT_URI,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      verifyIdToken,
    });
    expect(result).toEqual({ ok: false, reason: 'invalid_password' });
    expect(verifyIdToken).not.toHaveBeenCalled();
  });

  it('refuses state mismatch on callback and never exchanges the code', async () => {
    let tokenCalled = false;
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const u = new URL(String(input));
      if (u.pathname === '/oauth2/authorize') return redirectResponse(`${DOMAIN}/login?client_id=${CLIENT_ID}`);
      if (u.pathname === '/login' && init?.method === 'POST') {
        return redirectResponse(`${REDIRECT_URI}?code=authcode123&state=not-the-state-we-sent`);
      }
      if (u.pathname === '/login') return htmlResponse(LOGIN_FORM_HTML);
      tokenCalled = true;
      return jsonResponse(200, { id_token: 'h.p.s' });
    });
    const verifyIdToken = vi.fn(async () => ({ userId: 'sub-1' }));

    const result = await verifyCognitoPassword(EMAIL, TEST_PASSWORD, {
      domain: DOMAIN,
      clientId: CLIENT_ID,
      redirectUri: REDIRECT_URI,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      verifyIdToken,
    });

    expect(result).toEqual({ ok: false, reason: 'invalid_password' });
    expect(tokenCalled).toBe(false);
    expect(verifyIdToken).not.toHaveBeenCalled();
  });

  it('returns unavailable without calling fetch when config is missing', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(200, {}));
    const result = await verifyCognitoPassword(EMAIL, TEST_PASSWORD, {
      domain: '',
      clientId: '',
      redirectUri: '',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      verifyIdToken: async () => ({ userId: 'sub-1' }),
    });
    expect(result).toEqual({ ok: false, reason: 'unavailable' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('returns invalid_password when verifyIdToken rejects the token', async () => {
    let state = '';
    const trackedFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const u = new URL(String(input));
      if (u.pathname === '/oauth2/authorize') {
        state = u.searchParams.get('state') ?? '';
        return redirectResponse(`${DOMAIN}/login?client_id=${CLIENT_ID}`);
      }
      if (u.pathname === '/login' && init?.method === 'POST') {
        return redirectResponse(`${REDIRECT_URI}?code=authcode123&state=${encodeURIComponent(state)}`);
      }
      if (u.pathname === '/login') return htmlResponse(LOGIN_FORM_HTML);
      if (u.pathname === '/oauth2/token') return jsonResponse(200, { id_token: 'h.p.s' });
      throw new Error(`unexpected fetch ${u.pathname}`);
    });
    const verifyIdToken = vi.fn(async () => null);

    const result = await verifyCognitoPassword(EMAIL, TEST_PASSWORD, {
      domain: DOMAIN,
      clientId: CLIENT_ID,
      redirectUri: REDIRECT_URI,
      fetchImpl: trackedFetch as unknown as typeof fetch,
      verifyIdToken,
    });

    expect(result).toEqual({ ok: false, reason: 'invalid_password' });
    expect(verifyIdToken).toHaveBeenCalledTimes(1);
  });

  it('returns attempts_exceeded when Cognito reports too many attempts', async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const u = new URL(String(input));
      if (u.pathname === '/oauth2/authorize') {
        return redirectResponse(`${DOMAIN}/login?client_id=${CLIENT_ID}`);
      }
      if (u.pathname === '/login' && init?.method === 'POST') {
        return htmlResponse('<div>Password attempts exceeded</div><input name="password">');
      }
      return htmlResponse(LOGIN_FORM_HTML);
    });
    const result = await verifyCognitoPassword(EMAIL, TEST_PASSWORD, {
      domain: DOMAIN,
      clientId: CLIENT_ID,
      redirectUri: REDIRECT_URI,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      verifyIdToken: async () => ({ userId: 'sub-1' }),
    });
    expect(result).toEqual({ ok: false, reason: 'attempts_exceeded' });
  });

  it('refuses a valid token belonging to a different email address', async () => {
    let state = '';
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const u = new URL(String(input));
      if (u.pathname === '/oauth2/authorize') {
        state = u.searchParams.get('state') ?? '';
        return redirectResponse(`${DOMAIN}/login?client_id=${CLIENT_ID}`);
      }
      if (u.pathname === '/login' && init?.method === 'POST') {
        return redirectResponse(`${REDIRECT_URI}?code=authcode123&state=${encodeURIComponent(state)}`);
      }
      if (u.pathname === '/login') return htmlResponse(LOGIN_FORM_HTML);
      return jsonResponse(200, { id_token: 'h.p.s' });
    });

    const wrongEmail = await verifyCognitoPassword(EMAIL, TEST_PASSWORD, {
      domain: DOMAIN,
      clientId: CLIENT_ID,
      redirectUri: REDIRECT_URI,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      verifyIdToken: async () => ({ userId: 'sub-other', email: 'someone.else@example.test' }),
    });
    expect(wrongEmail).toEqual({ ok: false, reason: 'invalid_password' });

    const matchingEmail = await verifyCognitoPassword(EMAIL.toUpperCase(), TEST_PASSWORD, {
      domain: DOMAIN,
      clientId: CLIENT_ID,
      redirectUri: REDIRECT_URI,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      verifyIdToken: async () => ({ userId: 'sub-1', email: EMAIL }),
    });
    expect(matchingEmail).toEqual({ ok: true, userId: 'sub-1' });
  });

  it('fails closed with unavailable on network errors', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('network down');
    });
    const result = await verifyCognitoPassword(EMAIL, TEST_PASSWORD, {
      domain: DOMAIN,
      clientId: CLIENT_ID,
      redirectUri: REDIRECT_URI,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      verifyIdToken: async () => ({ userId: 'sub-1' }),
    });
    expect(result).toEqual({ ok: false, reason: 'unavailable' });
  });
});
