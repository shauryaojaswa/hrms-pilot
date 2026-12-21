/**
 * THE OBJECT STORE FOR THE LETTERS (design §2.2).
 *
 * The bytes of an offer letter live in the documents bucket, under
 *
 *   letters/<tenant>/<employee>/<letterId>.pdf
 *
 * and never in the database. The row holds the key, the digest, the content
 * type and the size; the bucket holds the bytes.
 *
 * IT IS THE EXISTING TENANT-SCOPED STORE
 *
 * `apps/api/src/release/s3-document-store.ts` already is a tenant-scoped
 * object store: every method takes the tenant id and derives the key from
 * it, so there is no way to ask for "some object's bytes" without saying
 * whose. The letters use it through its prefix-aware methods - the same
 * class, the same S3 client, the same refusals - rather than through a
 * second client that would have to be audited a second time.
 */
import { Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { S3DocumentStore, type TenantObjectStore } from '../release/s3-document-store.js';

/** Every offer letter object lives under this prefix. */
export const LETTERS_PREFIX = 'letters/';

/** The token the letters module resolves its store through. */
export const LETTER_OBJECT_STORE = 'LETTER_OBJECT_STORE';

/** The options the store is built from. */
export const LETTER_STORE_OPTIONS = 'LETTER_STORE_OPTIONS';

export interface LetterStoreOptions {
  bucket: string;
  region?: string;
  kmsKeyId?: string;
  endpoint?: string;
  forcePathStyle?: boolean;
}

export interface StoredLetterObject {
  /** The full object key, tenant prefix included. */
  readonly key: string;
  /** The SHA-256 of the bytes. */
  readonly sha256: string;
  readonly sizeBytes: number;
}

export interface LetterObjectStore {
  put(
    tenantId: string,
    employeeId: string,
    letterId: string,
    body: Buffer,
    contentType: string,
  ): Promise<StoredLetterObject>;
  get(tenantId: string, key: string): Promise<{ body: Buffer; contentType?: string }>;
}

/**
 * The object name of one letter: `<employee>/<letterId>.pdf`.
 *
 * The tenant is NOT in the name - the store adds it - so the name cannot
 * name another tenant's space even by accident.
 */
export function letterObjectName(employeeId: string, letterId: string): string {
  return `${employeeId}/${letterId}.pdf`;
}

/**
 * The object name of a stored key, read back.
 *
 * The key in the database is the FULL key (`letters/<tenant>/...`). To read
 * it back through the tenant-scoped store, the tenant's own prefix is
 * stripped - and a key that is not in this tenant's prefix is REFUSED, so a
 * row that names another tenant's object cannot be read through this tenant.
 */
export function letterNameFromKey(tenantId: string, key: string): string {
  const prefix = `${LETTERS_PREFIX}${tenantId}/`;
  const value = String(key ?? '');
  if (!value.startsWith(prefix)) {
    throw new ServiceUnavailableException('the letter does not belong to this tenant');
  }
  const name = value.slice(prefix.length);
  if (name.length === 0) throw new ServiceUnavailableException('the letter has no stored object');
  return name;
}

/**
 * The S3-backed letter store.
 *
 * The S3 client is built on FIRST USE, not at startup: a deployment that
 * cannot reach a bucket must fail on the upload that needs it, with a clear
 * message, rather than refusing to start and taking the whole API with it.
 */
@Injectable()
export class S3LetterObjectStore implements LetterObjectStore {
  private store: TenantObjectStore | null = null;

  constructor(
    @Inject(LETTER_STORE_OPTIONS) private readonly options: LetterStoreOptions,
  ) {}

  private client(): TenantObjectStore {
    if (this.store) return this.store;
    const bucket = String(this.options?.bucket ?? '').trim();
    if (!bucket) {
      throw new ServiceUnavailableException(
        'the letter store is not configured: set S3_BUCKET. A letter written nowhere is not a letter.',
      );
    }
    const region = this.options.region ?? process.env.AWS_REGION ?? '';
    if (!region.trim()) {
      throw new ServiceUnavailableException(
        'the letter store is not configured: set AWS_REGION. The S3 client cannot reach a bucket without one.',
      );
    }
    this.store = new S3DocumentStore({
      bucket,
      region: region.trim(),
      kmsKeyId: this.options.kmsKeyId,
      endpoint: this.options.endpoint,
      forcePathStyle: this.options.forcePathStyle,
    });
    return this.store;
  }

  async put(
    tenantId: string,
    employeeId: string,
    letterId: string,
    body: Buffer,
    contentType: string,
  ): Promise<StoredLetterObject> {
    const name = letterObjectName(employeeId, letterId);
    const stored = await this.client().putObject(tenantId, LETTERS_PREFIX, name, body, contentType);
    return {
      key: stored.key,
      sha256: createHash('sha256').update(body).digest('hex'),
      sizeBytes: body.byteLength,
    };
  }

  async get(tenantId: string, key: string): Promise<{ body: Buffer; contentType?: string }> {
    const name = letterNameFromKey(tenantId, key);
    return this.client().getObject(tenantId, LETTERS_PREFIX, name);
  }
}
