/**
 * The object store: the durable home of a payslip.
 *
 * The bucket already exists (`aws_s3_bucket.documents`, infra/terraform/s3.tf),
 * the task role may write `payslips/*` (infra/terraform/iam.tf), and
 * `S3_BUCKET` is already in the api and worker environments
 * (infra/terraform/ecs.tf). Nothing wrote to it: the release wrote to a
 * directory on a developer's machine instead, and in the deployed container
 * that directory did not exist.
 *
 * TWO PROPERTIES, both proved by the tests:
 *
 *   1. The object key is BUILT from the tenant: `payslips/<tenant>/<name>`.
 *      A tenant's payslips are addressable only through that tenant's own
 *      prefix.
 *   2. The name cannot escape that prefix. A name that tries - `..`, an
 *      absolute path, a backslash - is refused before a request is made, so
 *      one tenant can never address another tenant's object, whether by
 *      accident or on purpose.
 *
 * The store is tenant-scoped at the INTERFACE, not by convention: every
 * method takes the tenant id and derives the key from it. There is no method
 * that takes a raw key, so there is no way to ask for "some object's bytes"
 * without saying whose.
 */
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import type { S3ClientConfig } from '@aws-sdk/client-s3';
import { DeliveryConfigurationError } from './delivery-errors.js';

/** Every payslip object lives under this prefix. */
export const PAYSLIP_PREFIX = 'payslips/';

/** Every employee-document object lives under this prefix (design §2.2). */
export const DOCUMENTS_PREFIX = 'documents/';

export interface StoredObject {
  /** The full object key, tenant prefix included. */
  readonly key: string;
  readonly etag?: string;
}

export interface StoredObjectContent {
  readonly body: Buffer;
  readonly contentType?: string;
}

/** The narrow slice of object storage the release path uses. */
export interface TenantDocumentStore {
  readonly name: string;
  put(tenantId: string, name: string, body: Buffer, contentType: string): Promise<StoredObject>;
  get(tenantId: string, name: string): Promise<StoredObjectContent>;
}

/**
 * The same store, addressed by PREFIX as well as by tenant.
 *
 * The payslip path is the only thing that used `payslips/`, and the key
 * builder baked that prefix into the class (design §2.2). The employee
 * document vault needs `documents/<tenant>/<employee>/<documentId>/<name>`,
 * and it needs it through THIS store - one S3 client, one set of refusals -
 * rather than through a second client that would have to be audited again.
 *
 * The prefix is validated the same way the tenant and the name are: one safe
 * path segment, and nothing that can climb out of it.
 */
export interface TenantObjectStore {
  readonly name: string;
  putObject(tenantId: string, prefix: string, name: string, body: Buffer, contentType: string): Promise<StoredObject>;
  getObject(tenantId: string, prefix: string, name: string): Promise<StoredObjectContent>;
}

/**
 * A tenant id is a uuid. It becomes a path segment, so it may not contain a
 * separator, a dot or anything else that could change what the key means.
 */
const TENANT_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** The longest an object name may be. */
const MAX_NAME = 512;

/**
 * An object prefix: exactly one safe path segment, ending in '/'.
 *
 * One segment is enough for what this store holds - `payslips/`,
 * `documents/` - and it removes a whole class of question: a prefix can
 * never be absolute, can never climb out with '..', and can never name a
 * second tenant's space.
 */
const PREFIX = /^[A-Za-z0-9_-]+\/$/;

function assertPrefix(prefix: string): string {
  const value = String(prefix ?? '');
  if (!PREFIX.test(value)) {
    throw new Error(`invalid object prefix: '${prefix}'`);
  }
  return value;
}

/**
 * The object key of one tenant's object under one prefix.
 *
 * The tenant id is validated, the prefix is validated, the name is validated,
 * and the result is checked against the tenant's own prefix. The last check
 * cannot fail for a name that passed the second one - it is there so that a
 * change to either validator cannot quietly open a hole.
 */
export function tenantObjectKey(tenantId: string, prefix: string, name: string): string {
  const tenant = String(tenantId ?? '').trim();
  if (!TENANT_ID.test(tenant)) {
    throw new Error(`invalid tenant id for an object key: '${tenantId}'`);
  }
  const safePrefix = assertPrefix(prefix);
  const safeName = assertObjectName(name);
  const key = `${safePrefix}${tenant}/${safeName}`;
  if (!key.startsWith(`${safePrefix}${tenant}/`)) {
    throw new Error(`refusing an object key outside the tenant prefix: '${key}'`);
  }
  return key;
}

/**
 * The object key of one tenant's payslip.
 *
 * A wrapper around the general builder, kept so that the payslip path - and
 * the tests that pin it - do not change.
 */
export function payslipObjectKey(tenantId: string, name: string): string {
  return tenantObjectKey(tenantId, PAYSLIP_PREFIX, name);
}

/**
 * An object name, checked.
 *
 * The name is a path segment sequence inside the tenant's prefix, so it may
 * not be absolute, may not contain a backslash, may not contain an empty
 * segment and may not contain `..` - the last one is the whole point: it is
 * what would let a name climb out of the tenant's prefix.
 */
export function assertObjectName(name: string): string {
  const value = String(name ?? '');
  if (value.length === 0) throw new Error('an object name is required');
  if (value.length > MAX_NAME) throw new Error(`an object name is limited to ${MAX_NAME} characters`);
  if (value.includes('\\')) throw new Error(`an object name may not contain a backslash: '${value}'`);
  if (value.startsWith('/')) throw new Error(`an object name may not be absolute: '${value}'`);
  if (/[\u0000-\u001f]/.test(value)) throw new Error('an object name may not contain control characters');
  for (const segment of value.split('/')) {
    if (segment.length === 0) throw new Error(`an object name may not contain an empty segment: '${value}'`);
    if (segment === '.' || segment === '..') {
      throw new Error(`an object name may not contain a relative segment: '${value}'`);
    }
  }
  return value;
}

export interface S3DocumentStoreOptions {
  /** The bucket. There is no default: a store without a bucket stores nothing. */
  bucket: string;
  /** The region. The AWS SDK needs one; the deployed task has AWS_REGION. */
  region?: string;
  /** A custom endpoint (a local S3-compatible server). */
  endpoint?: string;
  /** Path-style addressing (a local S3-compatible server). */
  forcePathStyle?: boolean;
  /** The KMS key the objects are encrypted with. */
  kmsKeyId?: string;
  /** Explicit credentials (a local S3-compatible server). */
  credentials?: S3ClientConfig['credentials'];
  /** An injected client (tests). */
  client?: S3Client;
}

/**
 * The S3 implementation of the tenant-scoped store.
 *
 * Every object is written with `aws:kms` server-side encryption because the
 * bucket policy DENIES any upload that does not carry it (infra/terraform/s3.tf).
 * The key id is the customer-managed key when it is known; without it S3
 * falls back to the bucket's own default key.
 */
export class S3DocumentStore implements TenantDocumentStore, TenantObjectStore {
  readonly name = 's3';
  private readonly bucket: string;
  private readonly client: S3Client;
  private readonly kmsKeyId?: string;

  constructor(options: S3DocumentStoreOptions) {
    const bucket = String(options.bucket ?? '').trim();
    if (!bucket) {
      throw new DeliveryConfigurationError(
        'the S3 store has no bucket: set S3_BUCKET. A payslip written nowhere is not a delivery.',
      );
    }
    const region = options.region ?? process.env.AWS_REGION;
    if (!region || !region.trim()) {
      throw new DeliveryConfigurationError(
        'the S3 store has no region: set AWS_REGION. The S3 client cannot reach a bucket without one.',
      );
    }
    this.bucket = bucket;
    this.kmsKeyId = options.kmsKeyId;
    this.client =
      options.client ??
      new S3Client({
        region: region.trim(),
        endpoint: options.endpoint,
        forcePathStyle: options.forcePathStyle,
        credentials: options.credentials,
      });
  }

  async put(tenantId: string, name: string, body: Buffer, contentType: string): Promise<StoredObject> {
    const key = payslipObjectKey(tenantId, name);
    const result = await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
        // The bucket policy denies an upload without it.
        ServerSideEncryption: 'aws:kms',
        SSEKMSKeyId: this.kmsKeyId,
      }),
    );
    return { key, etag: result.ETag };
  }

  async get(tenantId: string, name: string): Promise<StoredObjectContent> {
    const key = payslipObjectKey(tenantId, name);
    const result = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    const bytes = await result.Body?.transformToByteArray();
    return { body: Buffer.from(bytes ?? []), contentType: result.ContentType };
  }

  /**
   * The same store, addressed by prefix.
   *
   * The encryption is the same: `aws:kms` server-side encryption on every
   * write, because the bucket policy DENIES an upload that does not carry it
   * (infra/terraform/s3.tf). There is one client and one set of refusals; a
   * second store would have to be audited again.
   */
  async putObject(
    tenantId: string,
    prefix: string,
    name: string,
    body: Buffer,
    contentType: string,
  ): Promise<StoredObject> {
    const key = tenantObjectKey(tenantId, prefix, name);
    const result = await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
        // The bucket policy denies an upload without it.
        ServerSideEncryption: 'aws:kms',
        SSEKMSKeyId: this.kmsKeyId,
      }),
    );
    return { key, etag: result.ETag };
  }

  async getObject(tenantId: string, prefix: string, name: string): Promise<StoredObjectContent> {
    const key = tenantObjectKey(tenantId, prefix, name);
    const result = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    const bytes = await result.Body?.transformToByteArray();
    return { body: Buffer.from(bytes ?? []), contentType: result.ContentType };
  }
}
