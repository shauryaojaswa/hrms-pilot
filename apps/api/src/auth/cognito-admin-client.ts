/**
 * Minimal Amazon Cognito Identity Provider admin client (AWS JSON 1.1 + SigV4)
 * implemented with pure Node `crypto` and `fetch` — no AWS SDK dependency, so
 * the esbuild API bundle stays self-contained and package.json never changes.
 *
 * Credentials come from the ECS task role endpoint (169.254.170.2) and are
 * cached until a minute before expiry; `x-amz-security-token` is part of the
 * signed headers because ECS task credentials are temporary credentials.
 *
 * Safety rules:
 *   - passwords and secrets are NEVER logged and NEVER placed in error messages;
 *   - the ECS credentials endpoint host is strictly allow-listed (no SSRF via
 *     a misconfigured metadata URI), and redirects are never followed;
 *   - non-2xx responses become `CognitoAdminError(code, safeMessage)` with the
 *     AWS `__type` namespace stripped (e.g. `...#UsernameExistsException` or
 *     `com.amazon...UserNotFoundException` -> bare exception code).
 */
import { createHash, createHmac } from 'node:crypto';

export type CognitoInvoke = (
  action: string,
  payload: Record<string, unknown>,
) => Promise<any>;

export interface CognitoAdminTransport {
  call<T = any>(action: string, payload: Record<string, unknown>): Promise<T>;
}

export interface EcsTaskCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  expiresAtMs: number;
}

export class CognitoAdminError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
    this.name = 'CognitoAdminError';
  }
}

const REFRESH_MARGIN_MS = 60_000;
const SERVICE = 'cognito-idp';
const ALGORITHM = 'AWS4-HMAC-SHA256';

/**
 * Module-level cache of ECS task credentials, keyed by the fetch implementation
 * (isolated per injected test double, shared in production for global fetch)
 * and then by the resolved metadata URL.
 */
let ecsCredentialCaches = new WeakMap<object, Map<string, EcsTaskCredentials>>();
let ecsInflightFetches = new WeakMap<object, Map<string, Promise<EcsTaskCredentials>>>();

export function clearEcsTaskCredentialsCache(): void {
  ecsCredentialCaches = new WeakMap<object, Map<string, EcsTaskCredentials>>();
  ecsInflightFetches = new WeakMap<object, Map<string, Promise<EcsTaskCredentials>>>();
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function hmac(key: string | Buffer, value: string): Buffer {
  return createHmac('sha256', key).update(value, 'utf8').digest();
}

function hmacHex(key: Buffer, value: string): string {
  return createHmac('sha256', key).update(value, 'utf8').digest('hex');
}

function amzDates(now: Date): { dateStamp: string; amzDate: string } {
  const pad = (n: number) => String(n).padStart(2, '0');
  const dateStamp =
    `${String(now.getUTCFullYear()).padStart(4, '0')}` +
    `${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}`;
  const time = `${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
  return { dateStamp, amzDate: `${dateStamp}T${time}Z` };
}

/** Resolve and strictly validate the ECS task credentials URL (SSRF guard). */
function resolveEcsCredentialsUrl(): string {
  const full = (process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI ?? '').trim();
  const relative = (process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI ?? '').trim();

  if (full) {
    let parsed: URL;
    try {
      parsed = new URL(full);
    } catch {
      throw new Error('Invalid AWS_CONTAINER_CREDENTIALS_FULL_URI: not a valid URL');
    }
    const allowedHost =
      parsed.hostname === '169.254.170.2' ||
      parsed.hostname === 'localhost' ||
      parsed.hostname === '127.0.0.1';
    if (!allowedHost || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
      throw new Error(
        'Refusing AWS_CONTAINER_CREDENTIALS_FULL_URI: host must be the ECS task metadata endpoint (169.254.170.2 or localhost)',
      );
    }
    return parsed.toString();
  }

  if (relative) {
    if (!relative.startsWith('/') || relative.startsWith('//')) {
      throw new Error(
        'Refusing AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: must begin with a single "/"',
      );
    }
    const parsed = new URL(`http://169.254.170.2${relative}`);
    if (parsed.hostname !== '169.254.170.2' || parsed.protocol !== 'http:') {
      throw new Error('Refusing ECS credentials URL: host must be 169.254.170.2');
    }
    return parsed.toString();
  }

  throw new Error(
    'ECS task credentials are unavailable: neither AWS_CONTAINER_CREDENTIALS_FULL_URI nor AWS_CONTAINER_CREDENTIALS_RELATIVE_URI is set',
  );
}

async function readResponseBody(res: Response): Promise<Record<string, any> | null> {
  try {
    if (typeof (res as any).text === 'function') {
      const text = await (res as any).text();
      if (typeof text === 'string' && text.length > 0) return JSON.parse(text) as Record<string, any>;
      return null;
    }
    if (typeof (res as any).json === 'function') {
      return (await (res as any).json()) as Record<string, any>;
    }
  } catch {
    return null;
  }
  return null;
}

export async function getEcsTaskCredentials(
  deps?: { fetchImpl?: typeof fetch },
): Promise<EcsTaskCredentials> {
  const fetchImpl = deps?.fetchImpl ?? fetch;
  const url = resolveEcsCredentialsUrl();

  let byUrl = ecsCredentialCaches.get(fetchImpl);
  if (!byUrl) {
    byUrl = new Map<string, EcsTaskCredentials>();
    ecsCredentialCaches.set(fetchImpl, byUrl);
  }
  const cached = byUrl.get(url);
  if (cached && cached.expiresAtMs - REFRESH_MARGIN_MS > Date.now()) {
    return cached;
  }

  let inflightByUrl = ecsInflightFetches.get(fetchImpl);
  if (!inflightByUrl) {
    inflightByUrl = new Map<string, Promise<EcsTaskCredentials>>();
    ecsInflightFetches.set(fetchImpl, inflightByUrl);
  }
  const pending = inflightByUrl.get(url);
  if (pending) return pending;

  const request = (async (): Promise<EcsTaskCredentials> => {
    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      throw new Error('Could not reach the ECS task credentials endpoint');
    }
    const ok = typeof res.ok === 'boolean' ? res.ok : (res.status >= 200 && res.status < 300);
    if (!ok) {
      throw new Error(`ECS task credentials endpoint returned HTTP ${res.status}`);
    }
    const data = await readResponseBody(res);
    const accessKeyId = typeof data?.AccessKeyId === 'string' ? data.AccessKeyId : '';
    const secretAccessKey = typeof data?.SecretAccessKey === 'string' ? data.SecretAccessKey : '';
    const expiresAtMs = typeof data?.Expiration === 'string' ? Date.parse(data.Expiration) : NaN;
    if (!accessKeyId || !secretAccessKey || !Number.isFinite(expiresAtMs)) {
      throw new Error('ECS task credentials response was incomplete or malformed');
    }
    const creds: EcsTaskCredentials = {
      accessKeyId,
      secretAccessKey,
      expiresAtMs,
      ...(typeof data?.Token === 'string' && data.Token.length > 0 ? { sessionToken: data.Token } : {}),
    };
    byUrl!.set(url, creds);
    return creds;
  })().finally(() => {
    inflightByUrl!.delete(url);
  });

  inflightByUrl.set(url, request);
  return request;
}

export interface CognitoAdminClientOptions {
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  credentials?: {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
  };
  now?: () => Date;
}

export function createCognitoAdminClient(
  options?: CognitoAdminClientOptions,
): CognitoInvoke {
  const fetchImpl = options?.fetchImpl ?? fetch;
  const now = options?.now ?? (() => new Date());

  // Cache credentials per client closure too, and share an in-flight fetch so
  // parallel Cognito calls never stampede the ECS metadata endpoint.
  let closureCreds: EcsTaskCredentials | null = null;
  let inflight: Promise<EcsTaskCredentials> | null = null;

  const resolveCredentials = async (): Promise<EcsTaskCredentials> => {
    if (options?.credentials) {
      if (!options.credentials.accessKeyId || !options.credentials.secretAccessKey) {
        throw new Error('Static Cognito credentials require accessKeyId and secretAccessKey');
      }
      return {
        accessKeyId: options.credentials.accessKeyId,
        secretAccessKey: options.credentials.secretAccessKey,
        ...(options.credentials.sessionToken
          ? { sessionToken: options.credentials.sessionToken }
          : {}),
        expiresAtMs: Number.POSITIVE_INFINITY,
      };
    }
    if (closureCreds && closureCreds.expiresAtMs - REFRESH_MARGIN_MS > Date.now()) {
      return closureCreds;
    }
    if (!inflight) {
      inflight = getEcsTaskCredentials({ fetchImpl })
        .then((creds) => {
          closureCreds = creds;
          return creds;
        })
        .finally(() => {
          inflight = null;
        });
    }
    return inflight;
  };

  return async function invoke(action: string, payload: Record<string, unknown>): Promise<any> {
    if (typeof action !== 'string' || !/^[A-Za-z0-9]+$/.test(action)) {
      throw new Error('Cognito action must be a plain alphanumeric action name');
    }
    const creds = await resolveCredentials();
    const region = process.env.AWS_REGION || 'ap-south-1';
    const base = options?.baseUrl ?? `https://cognito-idp.${region}.amazonaws.com/`;
    const url = new URL(base);
    const canonicalUri = url.pathname && url.pathname.length > 0 ? url.pathname : '/';

    const body = JSON.stringify(payload ?? {});
    const payloadHash = sha256Hex(body);
    const { dateStamp, amzDate } = amzDates(now());

    const signedMap: Record<string, string> = {
      'content-type': 'application/x-amz-json-1.1',
      host: url.host,
      'x-amz-date': amzDate,
      'x-amz-target': `AWSCognitoIdentityProviderService.${action}`,
    };
    if (creds.sessionToken) signedMap['x-amz-security-token'] = creds.sessionToken;

    const sortedKeys = Object.keys(signedMap).sort();
    const canonicalHeaders = sortedKeys.map((key) => `${key}:${signedMap[key]!.trim()}\n`).join('');
    const signedHeaders = sortedKeys.join(';');

    const canonicalRequest = [
      'POST',
      canonicalUri,
      '',
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join('\n');

    const scope = `${dateStamp}/${region}/${SERVICE}/aws4_request`;
    const stringToSign = [
      ALGORITHM,
      amzDate,
      scope,
      sha256Hex(canonicalRequest),
    ].join('\n');

    const kDate = hmac(`AWS4${creds.secretAccessKey}`, dateStamp);
    const kRegion = hmac(kDate, region);
    const kService = hmac(kRegion, SERVICE);
    const kSigning = hmac(kService, 'aws4_request');
    const signature = hmacHex(kSigning, stringToSign);

    const authorization =
      `${ALGORITHM} Credential=${creds.accessKeyId}/${scope}, ` +
      `SignedHeaders=${signedHeaders}, Signature=${signature}`;

    const headers: Record<string, string> = {
      ...signedMap,
      authorization,
    };

    let res: Response;
    try {
      res = await fetchImpl(url.toString(), {
        method: 'POST',
        headers,
        body,
        redirect: 'error',
      });
    } catch {
      throw new CognitoAdminError('NetworkError', `Could not reach Amazon Cognito for ${action}`);
    }

    const data = await readResponseBody(res);
    const ok = typeof res.ok === 'boolean' ? res.ok : (res.status >= 200 && res.status < 300);
    if (ok) return data ?? {};

    const rawType =
      (typeof data?.__type === 'string' && data.__type) ||
      (typeof res.headers?.get === 'function' ? res.headers.get('x-amzn-ErrorType') : '') ||
      '';
    const afterHash = rawType.includes('#') ? rawType.slice(rawType.lastIndexOf('#') + 1) : rawType;
    const code = afterHash.includes('.')
      ? afterHash.slice(afterHash.lastIndexOf('.') + 1)
      : afterHash;

    const rawMessage =
      (typeof data?.message === 'string' && data.message) ||
      (typeof data?.Message === 'string' && data.Message) ||
      `Cognito ${action} failed with HTTP ${res.status}`;

    let safeMessage = rawMessage;
    const password = typeof payload?.Password === 'string' ? payload.Password : '';
    if (password.length > 0) safeMessage = safeMessage.split(password).join('[REDACTED]');
    safeMessage = safeMessage.slice(0, 300);

    throw new CognitoAdminError(code || 'CognitoServiceError', safeMessage);
  };
}
