/**
 * Where the logo's bytes live.
 *
 * ONE store, ONE client, ONE set of refusals: the tenant-scoped object store
 * this product already has (`apps/api/src/release/s3-document-store.ts`). Its
 * key is built from the tenant - `payslips/<tenant>/<name>` - and it refuses
 * any name that could climb out of the tenant's own prefix, before a request
 * is made. The logo rides on that store, unchanged, under the name
 * `branding/<file>`:
 *
 *     payslips/<tenant>/branding/logo.png
 *
 * WHY THE PAYSLIP PREFIX, AND NOT A NEW `branding/` ONE
 *
 * The key builder in the shared store hardcodes its prefix, and the module
 * that owns it is another lane's - so a new prefix would mean a second store
 * (and a second S3 client) to be built and audited again, which is exactly
 * what this feature must not do. It would also mean an IAM grant for the new
 * prefix on the API task role and a terraform apply before the deployed API
 * could write a logo at all: the deployed role may write `payslips/*` today
 * and nothing else.
 *
 * So the logo goes where the deployed role may already write, inside the
 * tenant's own space, and the key it produces is recorded in the tenant's
 * settings row. When the store grows a prefix-aware API (the document vault
 * is generalising it for exactly this reason), moving the logo to
 * `branding/<tenant>/<file>` is one line here plus one IAM statement.
 */
import { ServiceUnavailableException } from '@nestjs/common';
import {
  S3DocumentStore,
  type StoredObject,
  type StoredObjectContent,
  type TenantDocumentStore,
} from '../release/s3-document-store.js';

/** The DI token of the store the branding writes through. */
export const BRANDING_STORE = 'BRANDING_STORE';

/** The name the logo carries inside the tenant's own prefix. */
export const BRANDING_NAME_PREFIX = 'branding/';

/**
 * A store that is not configured.
 *
 * It REFUSES when it is used. It never becomes another store and it never
 * reports a success it did not have: a logo written nowhere is not a logo.
 */
export class UnconfiguredBrandingStore implements TenantDocumentStore {
  readonly name = 'none';

  async put(): Promise<StoredObject> {
    throw new ServiceUnavailableException(
      'the object store is not configured: set S3_BUCKET. A logo written nowhere is not a logo.',
    );
  }

  async get(): Promise<StoredObjectContent> {
    throw new ServiceUnavailableException(
      'the object store is not configured: set S3_BUCKET.',
    );
  }
}

/**
 * The test seam.
 *
 * The integration test puts a store in place that keeps the bytes in memory,
 * so the key layout and the refusals can be proved without a bucket. It is
 * the same seam the release channel has (`buildAdapter` takes a store).
 */
let override: TenantDocumentStore | null = null;

export function setBrandingStore(store: TenantDocumentStore | null): void {
  override = store;
}

/** The store the branding writes through. */
export function resolveBrandingStore(): TenantDocumentStore {
  if (override) return override;
  const bucket = String(process.env.S3_BUCKET ?? process.env.S3_BUCKET_NAME ?? '').trim();
  if (!bucket) return new UnconfiguredBrandingStore();
  return new S3DocumentStore({
    bucket,
    region: process.env.AWS_REGION,
    kmsKeyId: process.env.S3_KMS_KEY_ID,
  });
}
