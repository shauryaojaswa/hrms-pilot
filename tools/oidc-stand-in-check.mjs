#!/usr/bin/env node
/**
 * The proof that the local identity stand-in is a real identity provider.
 *
 * It starts the stand-in, runs the whole flow the browser runs - the hosted
 * UI, the authorisation code, the PKCE exchange, the id_token - and then
 * verifies the token with the API's OWN verifier (jose, the same issuer
 * check, the same audience check, the same signature check). If the API's
 * verifier accepts the token, the production authentication path can be run
 * locally and tested.
 *
 * It also checks the refusals, because a stand-in that mints a token nobody
 * can reject is not a provider:
 *
 *   1. the happy path verifies and carries the tenant, the user and the roles
 *   2. a token for another client is REFUSED (invalid_audience)
 *   3. a token signed by another key is REFUSED (invalid_signature)
 *   4. an expired token is REFUSED (token_expired)
 *   5. a token with no PKCE challenge is REFUSED by the token endpoint
 *
 * Usage: npx tsx tools/oidc-stand-in-check.mjs
 * Exit code 1 when a check fails.
 */
import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  loadCognitoConfig,
  RemoteJwksResolver,
  verifyCognitoToken,
  UnauthorizedError,
} from '../apps/api/src/auth/cognito-verifier.js';

const REPO = fileURLToPath(new URL('..', import.meta.url));

const PORT = 8453;
const ISSUER = `http://localhost:${PORT}`;
const CLIENT_ID = 'check-client';
const TENANT = '222baa86-61b7-48ad-8c85-64c4a8d9c904';
const USER = '11111111-1111-4111-8111-111111111111';
const ROLES = 'hr.view,payroll.view,payroll.run';

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` - ${detail}` : ''}`);
}

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const challengeFor = (verifier) => b64url(createHash('sha256').update(verifier).digest());

/** The hosted UI's POST, then the redirect it answers with. */
async function authorize({ verifier, tenant, user, roles }) {
  const codeChallenge = challengeFor(verifier);
  const redirectUri = 'http://localhost:3000/v1/auth/callback';
  const form = new URLSearchParams({
    redirect_uri: redirectUri,
    state: 'check-state',
    client_id: CLIENT_ID,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
    tenant,
    user,
    roles,
  });
  const res = await fetch(`${ISSUER}/oauth2/authorize`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
    redirect: 'manual',
  });
  const location = res.headers.get('location') ?? '';
  const code = new URL(location).searchParams.get('code') ?? '';
  return { code, redirectUri, state: new URL(location).searchParams.get('state') ?? '' };
}

async function exchange(code, verifier, redirectUri, extra = {}) {
  const res = await fetch(`${ISSUER}/oauth2/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: CLIENT_ID,
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
      ...extra,
    }).toString(),
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}

const child = spawn(process.execPath, ['tools/oidc-stand-in.mjs', '--port', String(PORT), '--issuer', ISSUER], {
  cwd: REPO,
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
});
child.stdout.on('data', () => {});
child.stderr.on('data', (d) => console.error(String(d)));

try {
  // Wait for the stand-in.
  let up = false;
  for (let i = 0; i < 50; i++) {
    try {
      const res = await fetch(`${ISSUER}/health`);
      if (res.ok) { up = true; break; }
    } catch { /* not yet */ }
    await sleep(100);
  }
  if (!up) throw new Error('the stand-in did not start');

  const config = loadCognitoConfig({
    COGNITO_ISSUER: ISSUER,
    COGNITO_JWKS_URL: `${ISSUER}/.well-known/jwks.json`,
    COGNITO_CLIENT_ID: CLIENT_ID,
    COGNITO_USER_POOL_ID: 'local',
  });
  const resolver = new RemoteJwksResolver(new URL(`${ISSUER}/.well-known/jwks.json`));

  // 1. the happy path
  const verifier = b64url(randomUUID());
  const { code, redirectUri } = await authorize({
    verifier,
    tenant: TENANT,
    user: USER,
    roles: ROLES,
  });
  check('the hosted UI returns a code', code.length > 0);
  const exchanged = await exchange(code, verifier, redirectUri);
  check('the code exchanges for a token', exchanged.status === 200 && !!exchanged.json.id_token,
    `status ${exchanged.status}`);
  const idToken = exchanged.json.id_token ?? '';
  const claims = await verifyCognitoToken(idToken, config, resolver);
  check('the API verifier accepts the token', !!claims);
  check('the tenant comes from the token', claims['custom:tenant_id'] === TENANT, claims['custom:tenant_id']);
  check('the user comes from the token', claims.sub === USER, claims.sub);
  check('the roles come from the token', String(claims['custom:roles']) === ROLES, String(claims['custom:roles']));

  // 2. a token for another client is refused
  const otherClient = loadCognitoConfig({
    COGNITO_ISSUER: ISSUER,
    COGNITO_JWKS_URL: `${ISSUER}/.well-known/jwks.json`,
    COGNITO_CLIENT_ID: 'a-different-client',
    COGNITO_USER_POOL_ID: 'local',
  });
  let refusedAudience = '';
  try {
    await verifyCognitoToken(idToken, otherClient, resolver);
  } catch (error) {
    refusedAudience = error instanceof UnauthorizedError ? error.code : String(error);
  }
  check('a token for another client is refused', refusedAudience === 'invalid_audience', refusedAudience);

  // 3. a token signed by another key is refused
  const { generateKeyPairSync } = await import('node:crypto');
  const { privateKey: otherKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const parts = idToken.split('.');
  const forged = `${parts[0]}.${parts[1]}.${b64url(
    sign('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), otherKey),
  )}`;
  let refusedSignature = '';
  try {
    await verifyCognitoToken(forged, config, resolver);
  } catch (error) {
    refusedSignature = error instanceof UnauthorizedError ? error.code : String(error);
  }
  check('a token signed by another key is refused', refusedSignature === 'invalid_signature', refusedSignature);

  // 4. an expired token is refused
  const expiredVerifier = b64url(randomUUID());
  const expiredAuth = await authorize({
    verifier: expiredVerifier,
    tenant: TENANT,
    user: USER,
    roles: ROLES,
  });
  const expiredToken = await exchange(expiredAuth.code, expiredVerifier, expiredAuth.redirectUri, {
    expires_in: '-60',
  });
  let refusedExpired = '';
  try {
    await verifyCognitoToken(expiredToken.json.id_token ?? '', config, resolver);
  } catch (error) {
    refusedExpired = error instanceof UnauthorizedError ? error.code : String(error);
  }
  check('an expired token is refused', refusedExpired === 'token_expired', refusedExpired);

  // 5. a code without a PKCE challenge is refused by the token endpoint
  const noPkce = await authorize({ verifier: 'x', tenant: TENANT, user: USER, roles: ROLES });
  const wrongVerifier = await exchange(noPkce.code, 'not-the-verifier', noPkce.redirectUri);
  check('a token request with the wrong PKCE verifier is refused', wrongVerifier.status === 400,
    `status ${wrongVerifier.status}`);
} finally {
  child.kill();
}

const failed = results.filter((r) => !r.ok);
console.log('');
if (failed.length > 0) {
  console.log(`${failed.length} check(s) failed:`);
  for (const f of failed) console.log(`  - ${f.name}${f.detail ? ` (${f.detail})` : ''}`);
  process.exit(1);
}
console.log(`all ${results.length} checks passed`);
