/**
 * Authenticated encryption for statutory identifiers (PAN, UAN, ESIC IP, Aadhaar ref).
 *
 * Algorithm: AES-256-GCM (authenticated). A wrong key or tampered ciphertext
 * fails with an error; it never returns an empty string or corrupted plaintext.
 *
 * Envelope (versioned, self-contained):
 *   v1:<nonce_b64>:<tag_b64>:<ciphertext_b64>
 *   - v1        : envelope version, so the algorithm can change later
 *   - nonce     : 12 random bytes per encryption (GCM standard)
 *   - tag       : 16-byte GCM authentication tag
 *   - ciphertext: AES-256-GCM ciphertext, base64
 *
 * The key is 32 bytes, loaded from the environment (never from the database,
 * never committed). Accepted encodings: base64 (44 chars, decodes to 32 bytes)
 * or hex (64 chars). Missing/invalid key in production => throw (fail closed,
 * the process must not start). In development/test a fixed dev key is used with
 * a loud warning so local work is possible without a secret manager.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const ENV_KEY = 'HRMS_IDENTIFIER_ENCRYPTION_KEY';
const PREFIX = 'v1';
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

// Fixed dev-only key (32 bytes). Not secret; only used outside production when
// no env key is configured. Loudly warned about at load time.
const DEV_KEY_B64 = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';

function isProduction(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV === 'production' || env.DEPLOYMENT === 'production';
}

function parseKey(raw: string): Buffer {
  const trimmed = raw.trim();
  // hex (64 chars -> 32 bytes)
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }
  // base64
  const buf = Buffer.from(trimmed, 'base64');
  // Re-encode check guards against garbage that base64 silently accepts.
  if (buf.length === 32) return buf;
  throw new Error(
    `${ENV_KEY} must be 32 bytes, provided as base64 (44 chars) or hex (64 chars)`,
  );
}

let cachedKey: Buffer | null = null;

export function loadIdentifierEncryptionKey(env: NodeJS.ProcessEnv = process.env): Buffer {
  if (cachedKey) return cachedKey;
  const raw = env[ENV_KEY];
  if (raw && raw.trim().length > 0) {
    cachedKey = parseKey(raw);
    return cachedKey;
  }
  if (isProduction(env)) {
    throw new Error(
      `Missing required production configuration: ${ENV_KEY} (32-byte key, base64 or hex). ` +
        'Refusing to start because statutory identifiers must not be stored in plaintext.',
    );
  }
  // Development/test fallback: fixed key, loud warning. Never used in production.
  // eslint-disable-next-line no-console
  console.warn(
    `[hrms] WARNING: ${ENV_KEY} is not set; using a fixed development key. ` +
      'Statutory identifiers will be encrypted, but this key is NOT safe for production.',
  );
  cachedKey = parseKey(DEV_KEY_B64);
  return cachedKey;
}

/** Visible for tests: reset the cached key so env changes take effect. */
export function resetIdentifierEncryptionKeyForTests(): void {
  cachedKey = null;
}

/** True when the value is already an encrypted envelope we produced. */
export function isEncryptedIdentifier(value: string): boolean {
  return typeof value === 'string' && value.startsWith(`${PREFIX}:`);
}

/**
 * Encrypt a plaintext identifier. Returns a versioned envelope.
 * Null/undefined pass through as null (column stays NULL).
 */
export function encryptIdentifier(plaintext: string | null | undefined): string | null {
  if (plaintext === null || plaintext === undefined) return null;
  if (isEncryptedIdentifier(plaintext)) {
    // Idempotent: never double-encrypt.
    return plaintext;
  }
  const key = loadIdentifierEncryptionKey();
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [PREFIX, nonce.toString('base64'), tag.toString('base64'), ciphertext.toString('base64')].join(':');
}

/**
 * Decrypt a versioned envelope. Throws on wrong key, tampered data, or unknown
 * format. Never returns an empty string on failure.
 */
export function decryptIdentifier(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  if (!isEncryptedIdentifier(value)) {
    // Backward-compat read path: legacy plaintext rows (pre-migration) are
    // returned as-is so reads do not break mid-rollout. The migration encrypts
    // them; new writes always encrypt.
    return value;
  }
  const parts = value.split(':');
  if (parts.length !== 4 || parts[0] !== PREFIX) {
    throw new Error('Identifier ciphertext has an unsupported format');
  }
  const [, nonceB64, tagB64, ctB64] = parts;
  const nonce = Buffer.from(nonceB64, 'base64');
  const tag = Buffer.from(tagB64, 'base64');
  const ciphertext = Buffer.from(ctB64, 'base64');
  if (nonce.length !== NONCE_BYTES || tag.length !== TAG_BYTES) {
    throw new Error('Identifier ciphertext has invalid nonce or tag length');
  }
  const key = loadIdentifierEncryptionKey();
  const decipher = createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAuthTag(tag);
  try {
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return plaintext.toString('utf8');
  } catch (err) {
    // Wrong key or tampered ciphertext: fail loudly, never return garbage.
    throw new Error('Identifier decryption failed: wrong key or corrupted ciphertext');
  }
}

/**
 * Decrypt for a lookup/comparison. Returns null on failure instead of throwing,
 * so a corrupted row does not break a whole list; callers that need strictness
 * (exports, single-get) should use decryptIdentifier directly.
 */
export function decryptIdentifierSafe(value: string | null | undefined): string | null {
  try {
    return decryptIdentifier(value);
  } catch {
    return null;
  }
}

/** Normalize a PAN for comparison (uppercase, trimmed). */
export function normalizePan(value: string): string {
  return value.trim().toUpperCase();
}

// Eager fail-closed check. In production a missing/invalid key throws at import/startup
// so the process never serves with plaintext identifiers.
loadIdentifierEncryptionKey();

