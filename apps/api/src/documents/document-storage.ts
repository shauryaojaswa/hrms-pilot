/**
 * THE DOCUMENT OBJECT STORE (design §2.2).
 *
 * The bytes of an employee document live in the documents bucket, under
 *
 *   documents/<tenant>/<employee>/<documentId>/<safeName>
 *
 * and never in the database. The row holds the key, the digest, the content
 * type and the size; the bucket holds the bytes.
 *
 * THE STORE IS THE EXISTING ONE
 *
 * `apps/api/src/release/s3-document-store.ts` already is a tenant-scoped
 * object store: every method takes the tenant id and derives the key from
 * it, so there is no way to ask for "some object's bytes" without saying whose
 * (design §2.2). It is used here through its prefix-aware methods - the same
 * class, the same S3 client, the same refusals - rather than through a second
 * client that would have to be audited a second time.
 *
 * WHAT THE BUCKET POLICY DOES
 *
 * Every write carries `aws:kms` server-side encryption, because the bucket
 * policy DENIES an upload that does not (infra/terraform/s3.tf). There is no
 * lifecycle rule on `documents/`: a prefix that expires is an evidence that
 * disappears (design §2.2).
 *
 * THE FILE NAME
 *
 * The name a user chose is not trusted: it is stripped of directories and of
 * everything outside a safe alphabet, and it is the last segment of the key.
 * The key builder refuses '..' and an absolute path anyway - this is the
 * first of the two refusals, not the only one.
 */
import { BadRequestException, Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { S3DocumentStore, type TenantObjectStore } from '../release/s3-document-store.js';

/** Every employee document object lives under this prefix. */
export const DOCUMENTS_PREFIX = 'documents/';

/** The longest a stored file name may be. */
const MAX_FILE_NAME = 120;

/** The token the documents module resolves its store through. */
export const DOCUMENT_OBJECT_STORE = 'DOCUMENT_OBJECT_STORE';

/** The options the store is built from. */
export const DOCUMENT_STORE_OPTIONS = 'DOCUMENT_STORE_OPTIONS';

export interface DocumentStoreOptions {
  bucket: string;
  region?: string;
  kmsKeyId?: string;
  endpoint?: string;
  forcePathStyle?: boolean;
}

export interface StoredDocumentObject {
  /** The full object key, tenant prefix included. */
  readonly key: string;
  /** The SHA-256 of the bytes, computed while they were in hand. */
  readonly sha256: string;
  readonly sizeBytes: number;
}

export interface DocumentObjectStore {
  put(
    tenantId: string,
    employeeId: string,
    documentId: string,
    fileName: string,
    body: Buffer,
    contentType: string,
  ): Promise<StoredDocumentObject>;
  get(tenantId: string, key: string): Promise<{ body: Buffer; contentType?: string }>;
}

/**
 * A safe file name.
 *
 * Directories are stripped, everything outside the alphabet is replaced, and
 * the result is never empty and never a relative segment.
 */
export function safeFileName(name: string): string {
  const base = String(name ?? '').trim().split(/[\\/]/).pop() ?? '';
  const cleaned = base
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^[.]+/, '')
    .slice(0, MAX_FILE_NAME);
  if (!cleaned || cleaned === '_') {
    throw new BadRequestException('the file name is missing');
  }
  return cleaned;
}

/**
 * The object name of one document: `<employee>/<document>/<safeName>`.
 *
 * The tenant is NOT in the name - the store adds it - so the name cannot
 * name another tenant's space even by accident.
 */
export function documentObjectName(employeeId: string, documentId: string, fileName: string): string {
  return `${employeeId}/${documentId}/${safeFileName(fileName)}`;
}

/**
 * The object name of a stored key, read back.
 *
 * The key in the database is the FULL key (`documents/<tenant>/...`). To read
 * it back through the tenant-scoped store, the tenant's own prefix is
 * stripped - and a key that is not in this tenant's prefix is REFUSED, so a
 * row that names another tenant's object cannot be read through this tenant.
 */
export function documentNameFromKey(tenantId: string, key: string): string {
  const prefix = `${DOCUMENTS_PREFIX}${tenantId}/`;
  const value = String(key ?? '');
  if (!value.startsWith(prefix)) {
    throw new BadRequestException('the document does not belong to this tenant');
  }
  const name = value.slice(prefix.length);
  if (name.length === 0) throw new BadRequestException('the document has no stored object');
  return name;
}

/**
 * The S3-backed document store.
 *
 * The S3 client is built on FIRST USE, not at startup: a deployment that
 * cannot reach a bucket must fail on the upload that needs it, with a clear
 * message, rather than refusing to start and taking the whole API with it.
 * (In production `S3_BUCKET` is a required configuration anyway - see
 * `loadConfig`.)
 */
@Injectable()
export class S3DocumentObjectStore implements DocumentObjectStore {
  private store: TenantObjectStore | null = null;

  constructor(
    @Inject(DOCUMENT_STORE_OPTIONS) private readonly options: DocumentStoreOptions,
  ) {}

  private client(): TenantObjectStore {
    if (this.store) return this.store;
    const bucket = String(this.options?.bucket ?? '').trim();
    if (!bucket) {
      throw new ServiceUnavailableException(
        'the document store is not configured: set S3_BUCKET. A document written nowhere is not a document.',
      );
    }
    const region = this.options.region ?? process.env.AWS_REGION ?? '';
    if (!region.trim()) {
      throw new ServiceUnavailableException(
        'the document store is not configured: set AWS_REGION. The S3 client cannot reach a bucket without one.',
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
    documentId: string,
    fileName: string,
    body: Buffer,
    contentType: string,
  ): Promise<StoredDocumentObject> {
    const name = documentObjectName(employeeId, documentId, fileName);
    const stored = await this.client().putObject(tenantId, DOCUMENTS_PREFIX, name, body, contentType);
    return {
      key: stored.key,
      sha256: createHash('sha256').update(body).digest('hex'),
      sizeBytes: body.byteLength,
    };
  }

  async get(tenantId: string, key: string): Promise<{ body: Buffer; contentType?: string }> {
    const name = documentNameFromKey(tenantId, key);
    return this.client().getObject(tenantId, DOCUMENTS_PREFIX, name);
  }
}
