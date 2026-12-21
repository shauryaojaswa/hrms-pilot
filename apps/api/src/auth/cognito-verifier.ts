/**
 * Verifies Amazon Cognito JWTs against the Cognito JWKS.
 *
 * The tenant id is NEVER taken from a header or body — it comes only from the
 * verified token's `custom:tenant_id` claim (see `tenant-claims.ts`).
 */
import { createHash } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import type {
  FlattenedJWSInput,
  JWSHeaderParameters,
  JWTVerifyResult,
  KeyLike,
} from 'jose';
import { loadConfig } from '../config.js';

export interface CognitoConfig {
  userPoolId: string;
  clientId: string;
  issuer: string;
  jwksUrl: string;
}

export type KeySet = (
  protectedHeader?: JWSHeaderParameters,
  token?: FlattenedJWSInput,
) => Promise<KeyLike>;

export interface JwksResolver {
  getKeySet(): KeySet | Promise<KeySet>;
}

export class UnauthorizedError extends Error {
  readonly code: string;
  constructor(code: string, message?: string) {
    super(message ?? code);
    this.name = 'UnauthorizedError';
    this.code = code;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

export function loadCognitoConfig(env: NodeJS.ProcessEnv = process.env): CognitoConfig {
  const userPoolId = env.COGNITO_USER_POOL_ID ?? '';
  const region = userPoolId.includes('_') ? userPoolId.split('_')[0]! : (env.AWS_REGION ?? 'ap-south-1');
  const issuer =
    env.COGNITO_ISSUER && env.COGNITO_ISSUER.length > 0
      ? env.COGNITO_ISSUER
      : `https://cognito-idp.${region}.amazonaws.com/${userPoolId}`;
  const jwksUrl =
    env.COGNITO_JWKS_URL && env.COGNITO_JWKS_URL.length > 0
      ? env.COGNITO_JWKS_URL
      : `${issuer}/.well-known/jwks.json`;
  return {
    userPoolId,
    clientId: env.COGNITO_CLIENT_ID ?? '',
    issuer,
    jwksUrl,
  };
}

export function tokenFingerprint(token: string): string {
  // First 8 hex chars of SHA-256 of the token — never the token itself.
  return createHash('sha256').update(token).digest('hex').slice(0, 8);
}

/**
 * Explicit cache + single-flight guard on top of jose's createRemoteJWKSet.
 * jose already caches & refreshes internally; this layer keeps a handle stable
 * across a cold start and coalesces concurrent fetches.
 */
export class RemoteJwksResolver implements JwksResolver {
  private cached: { keySet: KeySet; expiresAt: number } | null = null;
  private inFlight: Promise<KeySet> | null = null;
  private readonly ttlMs: number;

  constructor(
    private readonly url: URL,
    ttlMs: number = 5 * 60 * 1000,
  ) {
    this.ttlMs = ttlMs;
  }

  getKeySet(): Promise<KeySet> {
    const now = Date.now();
    if (this.cached && this.cached.expiresAt > now) {
      return Promise.resolve(this.cached.keySet);
    }
    if (this.inFlight) return this.inFlight;
    const promise = (async (): Promise<KeySet> => {
      const keySet = createRemoteJWKSet(this.url) as unknown as KeySet;
      this.cached = { keySet, expiresAt: Date.now() + this.ttlMs };
      return keySet;
    })();
    this.inFlight = promise.finally(() => {
      this.inFlight = null;
    }) as Promise<KeySet>;
    return promise;
  }
}

export interface CognitoClaims {
  sub?: string;
  iss?: string;
  aud?: string | string[];
  client_id?: string;
  exp?: number;
  iat?: number;
  /**
   * The email address of the account, when the pool carries one.
   *
   * It is used for ONE thing: proving that the account redeeming an invite
   * is the account the invite was addressed to. It is never a tenant, never
   * an employee and never a role.
   */
  email?: string;
  email_verified?: boolean;
  'custom:tenant_id'?: string;
  'custom:roles'?: unknown;
}

export async function verifyCognitoToken(
  token: string,
  config: CognitoConfig,
  resolver: JwksResolver | KeySet,
): Promise<CognitoClaims> {
  if (typeof token !== 'string' || token.length === 0) {
    throw new UnauthorizedError('missing_token');
  }
  // Resolve the key set (support a raw function or a resolver object).
  let keySet: KeySet;
  if (typeof resolver === 'function') {
    keySet = resolver as KeySet;
  } else {
    keySet = await (resolver as JwksResolver).getKeySet();
  }

  const fp = tokenFingerprint(token);
  let result: JWTVerifyResult;
  try {
    result = await jwtVerify(token, keySet, {
      issuer: config.issuer,
      algorithms: ['RS256'],
    });
  } catch (err) {
    const reason = mapJoseError(err);
    logRejection(reason, fp);
    throw new UnauthorizedError(reason);
  }

  const claims = result.payload as CognitoClaims;

  // Audience: Cognito access tokens carry `client_id`, ID tokens carry `aud`.
  const aud = claims.aud;
  const audList = Array.isArray(aud) ? aud : aud ? [aud] : [];
  const clientIdOk =
    claims.client_id === config.clientId || audList.includes(config.clientId);
  if (!clientIdOk) {
    logRejection('invalid_audience', fp);
    throw new UnauthorizedError('invalid_audience');
  }

  return claims;
}

function mapJoseError(err: unknown): string {
  if (err && typeof err === 'object') {
    const code = (err as { code?: string }).code;
    const name = (err as { name?: string }).name;
    if (code === 'ERR_JWT_EXPIRED' || name === 'JWTExpired') return 'token_expired';
    if (name === 'JWTClaimValidationFailed') {
      const claim = (err as { claim?: string }).claim;
      if (claim === 'iss') return 'invalid_issuer';
      if (claim === 'aud') return 'invalid_audience';
      return 'invalid_claims';
    }
    if (name === 'JWSSignatureVerificationFailed') return 'invalid_signature';
    if (name === 'JWKSNoMatchingKey') return 'unknown_kid';
    if (name === 'JOSEInvalidFormat' || name === 'JWSInvalid') return 'malformed_token';
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (/expired/i.test(msg)) return 'token_expired';
  if (/issuer/i.test(msg)) return 'invalid_issuer';
  if (/audience/i.test(msg)) return 'invalid_audience';
  return 'invalid_token';
}

function logRejection(reason: string, fingerprint: string): void {
  // Never log the token. Only reason + fingerprint.
  // eslint-disable-next-line no-console
  console.warn(`[auth] token rejected: reason=${reason} fp=${fingerprint}`);
}

// Re-export for convenience.
export { loadConfig };
