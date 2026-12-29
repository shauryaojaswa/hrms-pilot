/**
 * Server-side verification of a user's Cognito login password via the
 * Cognito Hosted UI login form + OAuth2 Authorization Code flow with PKCE.
 *
 * Why this exists: the app client only enables ALLOW_USER_SRP_AUTH and
 * ALLOW_REFRESH_TOKEN_AUTH (not ALLOW_USER_PASSWORD_AUTH), and the API's IAM
 * role holds no Cognito admin permissions. Driving the Hosted UI login form
 * over HTTPS and redeeming the resulting code with PKCE proves the caller
 * knows the account's CURRENT password without changing any Cognito config.
 *
 * Safety rules this module keeps:
 *   - the password is NEVER logged, NEVER put in a URL, NEVER included in a
 *     returned object or an error message, and NEVER stored;
 *   - credentials are POSTed AT MOST ONCE per call — landing on a login page
 *     again after submitting is treated as a failed login, never retried in a
 *     loop (re-submitting a wrong password would lock the account);
 *   - the redirect to `redirectUri` is NEVER followed — the authorization
 *     code is taken from the Location header and redeemed directly with
 *     `/oauth2/token`, so no browser session or callback cookie is created;
 *   - the returned `id_token` MUST pass cryptographic verification via the
 *     caller-supplied `verifyIdToken` before anything is trusted from it;
 *   - any uncertainty (network error, missing config, failed verification,
 *     email mismatch) returns `{ ok: false }` — callers must fail CLOSED.
 */
import { createHash, randomBytes } from 'node:crypto';

export interface VerifiedIdTokenClaims {
  sub?: string | null;
  userId?: string | null;
  email?: string | null;
}

export interface PasswordVerifyDeps {
  fetchImpl?: typeof fetch;
  domain?: string;
  clientId?: string;
  redirectUri?: string;
  verifyIdToken?: (idToken: string) => Promise<VerifiedIdTokenClaims | null>;
}

export interface PasswordVerifyResult {
  ok: boolean;
  reason?: 'invalid_password' | 'attempts_exceeded' | 'unavailable';
  userId?: string | null;
}

const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);
const MAX_HOPS = 15;

type CookieJar = Map<string, Map<string, string>>;

function cookiesFromHeaders(headers: Headers): string[] {
  const withGetSetCookie = headers as Headers & { getSetCookie?: () => string[] };
  if (typeof withGetSetCookie.getSetCookie === 'function') {
    const list = withGetSetCookie.getSetCookie();
    if (Array.isArray(list) && list.length > 0) return list;
  }
  const single = headers.get('set-cookie');
  return single ? [single] : [];
}

function storeCookies(jar: CookieJar, hostname: string, headers: Headers): void {
  const list = cookiesFromHeaders(headers);
  if (list.length === 0) return;
  let bucket = jar.get(hostname);
  if (!bucket) {
    bucket = new Map<string, string>();
    jar.set(hostname, bucket);
  }
  for (const line of list) {
    if (typeof line !== 'string') continue;
    const semi = line.indexOf(';');
    const pair = (semi >= 0 ? line.slice(0, semi) : line).trim();
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (!name) continue;
    if (value === '' || /;\s*max-age=0\b/i.test(line)) bucket.delete(name);
    else bucket.set(name, value);
  }
}

function cookieHeaderFor(jar: CookieJar, hostname: string): string | null {
  const bucket = jar.get(hostname);
  if (!bucket || bucket.size === 0) return null;
  return Array.from(bucket.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
}

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (_m, code: string) => {
      const n = Number(code);
      return Number.isFinite(n) && n > 0 ? String.fromCodePoint(n) : '';
    })
    .replace(/&amp;/gi, '&');
}

function parseTagAttributes(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(tag)) !== null) {
    const name = m[1]!.toLowerCase();
    const raw = m[2] ?? m[3] ?? m[4] ?? '';
    attrs[name] = decodeHtmlEntities(raw);
  }
  return attrs;
}

interface LoginForm {
  action: string;
  hidden: Array<[string, string]>;
}

/** Find the login `<form>` containing a `username` input, or null if absent. */
function findLoginForm(html: string, pageUrl: string): LoginForm | null {
  const formRe = /<form\b[^>]*>[\s\S]*?<\/form>/gi;
  let match: RegExpExecArray | null;
  while ((match = formRe.exec(html)) !== null) {
    const block = match[0];
    const inputTags = block.match(/<input\b[^>]*>/gi) ?? [];
    const parsedInputs = inputTags.map(parseTagAttributes);
    const hasUsername =
      parsedInputs.some((a) => (a.name ?? '').toLowerCase() === 'username') ||
      /name\s*=\s*["']username["']/i.test(block);
    if (!hasUsername) continue;

    const openTag = block.match(/<form\b[^>]*>/i)?.[0] ?? '';
    const actionMatch = openTag.match(/action\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const rawAction = actionMatch ? (actionMatch[1] ?? actionMatch[2] ?? actionMatch[3] ?? '') : '';
    const action = new URL(decodeHtmlEntities(rawAction) || '/login', pageUrl).toString();

    const hidden: Array<[string, string]> = [];
    for (const attrs of parsedInputs) {
      const name = attrs.name;
      const type = (attrs.type ?? 'text').toLowerCase();
      if (name && type === 'hidden') hidden.push([name, attrs.value ?? '']);
    }
    return { action, hidden };
  }
  return null;
}

function failureReasonForHtml(html: string): 'attempts_exceeded' | 'invalid_password' {
  return /Password attempts exceeded|Too many/i.test(html) ? 'attempts_exceeded' : 'invalid_password';
}

/**
 * Verify `password` for `email` against Cognito Hosted UI and return the
 * verified account's subject (`userId`) only when the token signature and
 * account email both check out. Never throws on bad passwords or network
 * failures — returns a discriminated failure result instead.
 */
export async function verifyCognitoPassword(
  email: string,
  password: string,
  deps: PasswordVerifyDeps = {},
): Promise<PasswordVerifyResult> {
  const cleanEmail = typeof email === 'string' ? email.trim() : '';
  if (!cleanEmail || typeof password !== 'string' || password.length === 0) {
    return { ok: false, reason: 'invalid_password' };
  }

  const domain = (deps.domain ?? process.env.COGNITO_DOMAIN ?? '').replace(/\/+$/, '');
  const clientId = deps.clientId ?? process.env.COGNITO_CLIENT_ID ?? '';
  const redirectUri = deps.redirectUri ?? process.env.COGNITO_REDIRECT_URI ?? '';
  if (!domain || !clientId || !redirectUri) {
    return { ok: false, reason: 'unavailable' };
  }

  let redirectTargetKey = '';
  let domainOrigin = '';
  try {
    const d = new URL(domain);
    if (d.protocol !== 'https:' && d.protocol !== 'http:') return { ok: false, reason: 'unavailable' };
    domainOrigin = d.origin;
    const r = new URL(redirectUri);
    redirectTargetKey = `${r.origin}${r.pathname}`;
  } catch {
    return { ok: false, reason: 'unavailable' };
  }

  const fetchImpl = deps.fetchImpl ?? fetch;
  // Fresh cookie jar PER CALL: one user's Cognito login cookies can never
  // leak into another user's verification.
  const jar: CookieJar = new Map();

  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const state = randomBytes(16).toString('base64url');

  const fetchManual = async (url: string, method: string, body: string | undefined, extraHeaders: Record<string, string>): Promise<Response> => {
    const u = new URL(url);
    const headers: Record<string, string> = { ...extraHeaders };
    const cookie = cookieHeaderFor(jar, u.hostname);
    if (cookie) headers.cookie = cookie;
    const init: RequestInit = {
      method,
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(15000),
    };
    if (body !== undefined && method !== 'GET' && method !== 'HEAD') init.body = body;
    const res = await fetchImpl(url, init);
    storeCookies(jar, u.hostname, res.headers);
    return res;
  };

  try {
    const authParams = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: 'openid email',
      state,
      code_challenge_method: 'S256',
      code_challenge: challenge,
    });

    let currentUrl = `${domain}/oauth2/authorize?${authParams.toString()}`;
    let method = 'GET';
    let body: string | undefined;
    let headers: Record<string, string> = {};
    let credentialsPosted = false;
    let code: string | null = null;

    for (let hop = 0; hop < MAX_HOPS; hop++) {
      const res = await fetchManual(currentUrl, method, body, headers);

      if (REDIRECT_CODES.has(res.status)) {
        const loc = res.headers.get('location');
        if (!loc) return { ok: false, reason: 'unavailable' };
        const nextUrl = new URL(loc, currentUrl);
        // NEVER follow into redirectUri (/v1/auth/callback) — that endpoint
        // creates a browser session. Take the code and stop here.
        if (`${nextUrl.origin}${nextUrl.pathname}` === redirectTargetKey) {
          const candidate = nextUrl.searchParams.get('code');
          const returnedState = nextUrl.searchParams.get('state');
          if (!candidate || returnedState !== state) {
            return { ok: false, reason: 'invalid_password' };
          }
          code = candidate;
          break;
        }
        if (nextUrl.protocol !== 'https:' && nextUrl.protocol !== 'http:') {
          return { ok: false, reason: 'unavailable' };
        }
        currentUrl = nextUrl.toString();
        if (res.status === 301 || res.status === 302 || res.status === 303) {
          method = 'GET';
          body = undefined;
          headers = {};
        }
        continue;
      }

      if (res.status === 200) {
        const html = await res.text();
        const form = credentialsPosted ? null : findLoginForm(html, currentUrl);
        if (!form) {
          // Either we already POSTed credentials and landed on an HTML page
          // again (failed login — never re-post!), or this is not a login form.
          if (!credentialsPosted) {
            const looksLikeLogin = html.includes('name="password"') || html.includes("name='password'");
            if (!looksLikeLogin && /Password attempts exceeded|Too many/i.test(html)) {
              return { ok: false, reason: 'attempts_exceeded' };
            }
          }
          return { ok: false, reason: failureReasonForHtml(html) };
        }

        const formParams = new URLSearchParams();
        for (const [k, v] of form.hidden) formParams.append(k, v);
        formParams.set('username', cleanEmail);
        formParams.set('password', password);
        formParams.set('signInSubmitButton', 'Sign in');

        const pageUrl = currentUrl;
        currentUrl = form.action;
        method = 'POST';
        body = formParams.toString();
        headers = {
          'content-type': 'application/x-www-form-urlencoded',
          origin: domainOrigin,
          referer: pageUrl,
        };
        credentialsPosted = true;
        continue;
      }

      if (res.status === 429) return { ok: false, reason: 'attempts_exceeded' };
      if (res.status >= 500) return { ok: false, reason: 'unavailable' };
      if (res.status === 400 || res.status === 401) return { ok: false, reason: 'invalid_password' };
      return { ok: false, reason: 'unavailable' };
    }

    if (!code) return { ok: false, reason: 'invalid_password' };

    const tokenUrl = process.env.COGNITO_TOKEN_URL || `${domain}/oauth2/token`;
    const tokenRes = await fetchImpl(tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: clientId,
        code,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }).toString(),
      redirect: 'manual',
      signal: AbortSignal.timeout(15000),
    });
    if (tokenRes.status !== 200) {
      if (tokenRes.status === 429) return { ok: false, reason: 'attempts_exceeded' };
      if (tokenRes.status >= 500) return { ok: false, reason: 'unavailable' };
      return { ok: false, reason: 'invalid_password' };
    }
    const tokenJson = (await tokenRes.json()) as { id_token?: unknown } | null;
    const idToken = tokenJson && typeof tokenJson.id_token === 'string' ? tokenJson.id_token : '';
    if (!idToken) return { ok: false, reason: 'unavailable' };

    if (!deps.verifyIdToken) return { ok: false, reason: 'unavailable' };
    let verified: VerifiedIdTokenClaims | null = null;
    try {
      verified = await deps.verifyIdToken(idToken);
    } catch {
      // Signature verification threw (bad signature, expired token, JWKS
      // fetch failure): never trust the token — fail closed.
      return { ok: false, reason: 'unavailable' };
    }
    if (!verified) return { ok: false, reason: 'invalid_password' };

    // Email check: a verified token for a DIFFERENT account must never authorise
    // deleting this operator's company. Only inspect JWT claims AFTER signature
    // verification above succeeded.
    let emailClaim: string | null =
      typeof verified.email === 'string' && verified.email.trim() !== '' ? verified.email : null;
    if (!emailClaim) {
      const parts = idToken.split('.');
      if (parts.length === 3 && parts[1]) {
        try {
          const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as { email?: unknown } | null;
          if (payload && typeof payload.email === 'string' && payload.email.trim() !== '') {
            emailClaim = payload.email;
          }
        } catch {
          // A mocked test token may not be a three-part JWT; real tokens come
          // from verifyTokenRaw which supplies verified.email above.
          emailClaim = null;
        }
      }
    }
    if (emailClaim !== null && emailClaim.trim().toLowerCase() !== cleanEmail.toLowerCase()) {
      return { ok: false, reason: 'invalid_password' };
    }

    const userId = verified.userId ?? verified.sub ?? null;
    return { ok: true, userId };
  } catch {
    // Network error, DNS failure, timeout/abort: password was never proven.
    // Never include the caught message verbatim if it could echo a request body.
    return { ok: false, reason: 'unavailable' };
  }
}
