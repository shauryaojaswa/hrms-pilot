#!/usr/bin/env node
/**
 * A local stand-in for the Cognito hosted UI and token endpoint.
 *
 * WHY THIS EXISTS
 *
 * The deployed product signs in through Cognito: the browser goes to the
 * hosted UI, comes back with an authorisation code, and the API exchanges it
 * for an id_token and creates a server-side session. That path had never been
 * exercised - locally everything ran in dev mode, where the tenant and the
 * user are HTTP headers. So the production authentication path was untested
 * code: an outage in production would have been the first time it ran.
 *
 * This is that path, locally. It speaks the parts of the protocol the API
 * uses:
 *
 *   GET  /oauth2/authorize   the hosted UI: a form, then a 302 to the
 *                            redirect_uri with a code and the state
 *   POST /oauth2/token       exchanges the code for an id_token (RS256)
 *   GET  /.well-known/jwks.json   the public key, so the API can verify it
 *   GET  /health
 *
 * It checks the PKCE challenge (S256) exactly as the real provider does, and
 * it mints the token the API expects: `iss` = the issuer, `aud` = the client
 * id, `sub` = the user, and `custom:tenant_id` / `custom:roles` - the claims
 * the tenant context is built from. The API verifies the signature, the
 * issuer, the audience and the expiry with `jose`, so a token this issues
 * goes through the SAME verification as a Cognito token.
 *
 * It is a STAND-IN, not a simulator of Cognito: it has no user directory, no
 * password policy, no MFA and no federation. It is here to make the
 * production path runnable and testable, and it must never be deployed.
 *
 * Usage: node tools/oidc-stand-in.mjs [--port 8443] [--issuer http://host.docker.internal:8443]
 * Env: OIDC_STANDIN_PORT, OIDC_STANDIN_ISSUER, OIDC_STANDIN_CLIENT_ID,
 *      OIDC_STANDIN_TENANT, OIDC_STANDIN_USER, OIDC_STANDIN_ROLES
 */
import { createHash, createSign, generateKeyPairSync, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';

const args = process.argv.slice(2);
const argValue = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};

const PORT = Number(argValue('port', process.env.OIDC_STANDIN_PORT ?? 8443));
const ISSUER = argValue('issuer', process.env.OIDC_STANDIN_ISSUER ?? `http://host.docker.internal:${PORT}`);
const CLIENT_ID = argValue('client-id', process.env.OIDC_STANDIN_CLIENT_ID ?? 'local-hrms-web');
const DEFAULT_TENANT = argValue('tenant', process.env.OIDC_STANDIN_TENANT ?? '');
const DEFAULT_USER = argValue('user', process.env.OIDC_STANDIN_USER ?? '');
const DEFAULT_ROLES = argValue(
  'roles',
  process.env.OIDC_STANDIN_ROLES ?? 'hr.view,hr.write,payroll.view,payroll.run,payroll.approve',
);

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = publicKey.export({ format: 'jwk' });
const KID = 'local-standin-key-1';

const b64url = (buf) => Buffer.from(buf).toString('base64url');

/** The authorisation codes in flight, with their PKCE challenge. */
const codes = new Map();

function base64urlSha256(value) {
  return b64url(createHash('sha256').update(value).digest());
}

/** A JWT, signed the way Cognito signs one: RS256, with a kid. */
function signJwt(claims) {
  const header = { alg: 'RS256', kid: KID, typ: 'JWT' };
  const encodedHeader = b64url(JSON.stringify(header));
  const encodedPayload = b64url(JSON.stringify(claims));
  const signature = createSign('RSA-SHA256')
    .update(`${encodedHeader}.${encodedPayload}`)
    .sign(privateKey);
  return `${encodedHeader}.${encodedPayload}.${b64url(signature)}`;
}

function html(body) {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Sign in - local identity stand-in</title>
    <style>
      body { font-family: system-ui, sans-serif; background: #f6f7f9; margin: 0; padding: 2rem; }
      main { max-width: 26rem; margin: 0 auto; background: #fff; border: 1px solid #d7dbe0; border-radius: 8px; padding: 1.5rem; }
      h1 { font-size: 1.1rem; margin: 0 0 1rem; }
      label { display: block; font-size: .8rem; margin: .75rem 0 .25rem; }
      input { width: 100%; box-sizing: border-box; padding: .5rem; border: 1px solid #b9c0c8; border-radius: 4px; }
      button { margin-top: 1rem; padding: .55rem 1rem; border: 0; border-radius: 4px; background: #1c5fd4; color: #fff; font-size: .95rem; cursor: pointer; }
      p.note { font-size: .78rem; color: #5b6470; margin-top: 1rem; }
    </style>
  </head>
  <body>
    <main>${body}</main>
  </body>
</html>`;
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
    });
    req.on('end', () => resolve(data));
  });
}

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  const path = url.pathname;

  if (path === '/health') return json(res, 200, { status: 'ok', issuer: ISSUER });

  if (path === '/.well-known/jwks.json') {
    return json(res, 200, { keys: [{ ...jwk, kid: KID, use: 'sig', alg: 'RS256' }] });
  }

  if (path === '/.well-known/openid-configuration') {
    return json(res, 200, {
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/oauth2/authorize`,
      token_endpoint: `${ISSUER}/oauth2/token`,
      jwks_uri: `${ISSUER}/.well-known/jwks.json`,
      response_types_supported: ['code'],
      code_challenge_methods_supported: ['S256'],
      id_token_signing_alg_values_supported: ['RS256'],
    });
  }

  // The hosted UI. GET shows the form; POST signs the user in.
  if (path === '/oauth2/authorize' && req.method === 'GET') {
    const params = url.searchParams;
    const body = html(`
      <h1>Local identity stand-in</h1>
      <form method="post" action="/oauth2/authorize">
        <input type="hidden" name="redirect_uri" value="${params.get('redirect_uri') ?? ''}" />
        <input type="hidden" name="state" value="${params.get('state') ?? ''}" />
        <input type="hidden" name="client_id" value="${params.get('client_id') ?? ''}" />
        <input type="hidden" name="code_challenge" value="${params.get('code_challenge') ?? ''}" />
        <input type="hidden" name="code_challenge_method" value="${params.get('code_challenge_method') ?? ''}" />
        <label for="tenant">Tenant UUID</label>
        <input id="tenant" name="tenant" value="${DEFAULT_TENANT}" />
        <label for="user">User UUID</label>
        <input id="user" name="user" value="${DEFAULT_USER}" />
        <label for="roles">Roles (comma separated)</label>
        <input id="roles" name="roles" value="${DEFAULT_ROLES}" />
        <button type="submit">Sign in</button>
        <p class="note">This is a local stand-in for the Cognito hosted UI. It exists so the production sign-in path can be run and tested; it has no user directory and no password.</p>
      </form>
    `);
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(body);
  }

  if (path === '/oauth2/authorize' && req.method === 'POST') {
    const form = new URLSearchParams(await readBody(req));
    const redirectUri = form.get('redirect_uri') ?? '';
    const state = form.get('state') ?? '';
    const code = randomUUID();
    codes.set(code, {
      tenantId: form.get('tenant') ?? '',
      userId: form.get('user') ?? '',
      roles: form.get('roles') ?? '',
      codeChallenge: form.get('code_challenge') ?? '',
      clientId: form.get('client_id') ?? '',
      redirectUri,
      expiresAt: Date.now() + 5 * 60 * 1000,
    });
    const target = new URL(redirectUri);
    target.searchParams.set('code', code);
    target.searchParams.set('state', state);
    res.writeHead(302, { location: target.toString() });
    return res.end();
  }

  if (path === '/oauth2/token' && req.method === 'POST') {
    const form = new URLSearchParams(await readBody(req));
    const code = form.get('code') ?? '';
    const verifier = form.get('code_verifier') ?? '';
    const clientId = form.get('client_id') ?? '';
    const entry = codes.get(code);
    if (!entry) return json(res, 400, { error: 'invalid_grant', error_description: 'unknown code' });
    codes.delete(code);
    if (entry.expiresAt < Date.now()) {
      return json(res, 400, { error: 'invalid_grant', error_description: 'expired code' });
    }
    if (entry.clientId !== clientId) {
      return json(res, 400, { error: 'invalid_grant', error_description: 'client mismatch' });
    }
    // The PKCE check, exactly as the provider does it.
    const expected = base64urlSha256(verifier);
    const a = Buffer.from(expected);
    const b = Buffer.from(entry.codeChallenge);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      return json(res, 400, { error: 'invalid_grant', error_description: 'PKCE verification failed' });
    }
    const now = Math.floor(Date.now() / 1000);
    // `expires_in` is honoured so the refusal of an EXPIRED token can be
    // proved against the real verifier. A stand-in that can only mint valid
    // tokens cannot show that the check works.
    const expiresIn = Number(form.get('expires_in') ?? 3600);
    const claims = {
      iss: ISSUER,
      aud: clientId,
      sub: entry.userId,
      token_use: 'id',
      iat: now,
      exp: now + expiresIn,
      'custom:tenant_id': entry.tenantId,
      'custom:roles': entry.roles,
    };
    const idToken = signJwt(claims);
    return json(res, 200, {
      id_token: idToken,
      access_token: idToken,
      token_type: 'Bearer',
      expires_in: expiresIn,
    });
  }

  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('not found');
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[oidc-stand-in] listening on ${PORT}; issuer ${ISSUER}`);
  console.log(`[oidc-stand-in] client ${CLIENT_ID}`);
  if (!DEFAULT_TENANT) {
    console.log('[oidc-stand-in] no default tenant: type one on the sign-in form');
  }
});
