/**
 * The bucket channel: the durable destination the deployed stack already has.
 *
 * The bucket exists (infra/terraform/s3.tf), the api task role may write
 * `payslips/*` (infra/terraform/iam.tf) and `S3_BUCKET` is already in the
 * task environment (infra/terraform/ecs.tf). Nothing wrote to it, because
 * the release only knew four channels and the mail one had no mail server
 * behind it - so the mail channel became the file channel, and the file
 * channel wrote to a Windows directory inside a Linux container, on an
 * ephemeral disk, and the release said every payslip was delivered.
 *
 * These tests prove the properties, not the happy path:
 *
 *   - the objects are written under `payslips/<tenant>/...`;
 *   - one tenant cannot read another tenant's payslip, by any route;
 *   - every object is written with the KMS encryption the bucket policy
 *     demands;
 *   - a write that fails is a failure, never a reported success.
 *
 * The S3 client is faked. What is proved here is the KEY LAYOUT and the
 * REFUSALS - the part this product owns. The wire itself is the AWS SDK's
 * job, and the SDK is not re-tested here.
 */
import { describe, expect, it } from 'vitest';
import { GetObjectCommand, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { S3DeliveryAdapter, type ReleaseDelivery } from '../../src/release/release-channel.js';
import { DeliveryConfigurationError } from '../../src/release/delivery-errors.js';
import {
  S3DocumentStore,
  assertObjectName,
  payslipObjectKey,
} from '../../src/release/s3-document-store.js';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '99999999-9999-4999-8999-999999999999';
const EMPLOYEE = '22222222-2222-4222-8222-222222222222';
const RUN = '33333333-3333-4333-8333-333333333333';

const PDF_BYTES = Buffer.from('%PDF-1.7\nfake payslip bytes\n%%EOF\n', 'latin1');

/** The S3 client, faked: a map of keys to bytes, and a record of every call. */
class FakeS3 {
  readonly objects = new Map<string, { body: Buffer; contentType?: string }>();
  readonly puts: Record<string, unknown>[] = [];
  readonly gets: string[] = [];
  /** When set, every write fails with this error. */
  failWith: Error | null = null;

  async send(command: any): Promise<any> {
    if (command instanceof PutObjectCommand) {
      this.puts.push(command.input as unknown as Record<string, unknown>);
      if (this.failWith) throw this.failWith;
      const body = Buffer.from(command.input.Body as Buffer);
      this.objects.set(command.input.Key as string, {
        body,
        contentType: command.input.ContentType as string | undefined,
      });
      return { ETag: '"fake-etag"' };
    }
    if (command instanceof GetObjectCommand) {
      const key = command.input.Key as string;
      this.gets.push(key);
      const found = this.objects.get(key);
      if (!found) {
        const error = new Error(`NoSuchKey: ${key}`);
        error.name = 'NoSuchKey';
        throw error;
      }
      return {
        Body: { transformToByteArray: async () => found.body },
        ContentType: found.contentType,
      };
    }
    throw new Error(`unexpected command: ${command?.constructor?.name}`);
  }
}

function storeFor(fake: FakeS3): S3DocumentStore {
  return new S3DocumentStore({
    bucket: 'hrms-documents',
    region: 'ap-south-1',
    client: fake as unknown as S3Client,
  });
}

function delivery(overrides: Partial<ReleaseDelivery> = {}): ReleaseDelivery {
  return {
    tenantId: TENANT_A,
    employeeId: EMPLOYEE,
    runId: RUN,
    recipient: 'asha@example.com',
    subject: 'Payslip',
    body: '<html><body>₹16,400.00</body></html>',
    channel: 'S3',
    attachments: [
      { filename: 'payslip-E001-2026-11.pdf', content: PDF_BYTES, contentType: 'application/pdf' },
    ],
    ...overrides,
  };
}

describe('the bucket channel', () => {
  it('writes the payslip and its PDF under payslips/<tenant>/', async () => {
    const fake = new FakeS3();
    const adapter = new S3DeliveryAdapter(storeFor(fake));

    const result = await adapter.send(delivery());

    expect(result.providerMessageId).toBeTruthy();
    const keys = [...fake.objects.keys()];
    expect(keys).toEqual([
      `payslips/${TENANT_A}/${TENANT_A}-${RUN}-${EMPLOYEE}.html`,
      `payslips/${TENANT_A}/${TENANT_A}-${RUN}-${EMPLOYEE}-payslip-E001-2026-11.pdf`,
    ]);
    // The PDF that was handed in is the PDF that is stored.
    const pdf = fake.objects.get(`payslips/${TENANT_A}/${TENANT_A}-${RUN}-${EMPLOYEE}-payslip-E001-2026-11.pdf`);
    expect(pdf?.body.equals(PDF_BYTES)).toBe(true);
  });

  it('encrypts every object with the KMS the bucket policy demands', async () => {
    const fake = new FakeS3();
    await new S3DeliveryAdapter(storeFor(fake)).send(delivery());

    // The bucket policy DENIES a PutObject that does not carry
    // `x-amz-server-side-encryption: aws:kms` (infra/terraform/s3.tf), so an
    // upload without it is refused by AWS - and the delivery would fail.
    expect(fake.puts.length).toBeGreaterThan(0);
    for (const put of fake.puts) {
      expect(put.ServerSideEncryption).toBe('aws:kms');
    }
  });

  it('reports a failed write as a failure, never as a delivery', async () => {
    const fake = new FakeS3();
    fake.failWith = new Error('AccessDenied: not allowed to write payslips/*');
    const adapter = new S3DeliveryAdapter(storeFor(fake));

    await expect(adapter.send(delivery())).rejects.toThrow(/AccessDenied/);
  });

  it('cannot read another tenant payslip', async () => {
    const fake = new FakeS3();
    const store = storeFor(fake);
    const adapter = new S3DeliveryAdapter(store);

    // Both tenants' payslips are in the bucket.
    await adapter.send(delivery({ tenantId: TENANT_A, body: '<p>tenant A payslip</p>' }));
    await adapter.send(delivery({ tenantId: TENANT_B, body: '<p>tenant B payslip</p>' }));
    const bKey = [...fake.objects.keys()].find((key) => key.includes(TENANT_B))!;
    expect(bKey.startsWith(`payslips/${TENANT_B}/`)).toBe(true);
    const bName = bKey.slice(`payslips/${TENANT_B}/`.length);

    // ROUTE 1: tenant A asks for it by name. The key that is asked for is
    // inside A's OWN prefix, and there is nothing there.
    await expect(store.get(TENANT_A, bName)).rejects.toThrow(/NoSuchKey/);
    expect(fake.gets.at(-1)).toBe(`payslips/${TENANT_A}/${bName}`);

    // ROUTE 2: tenant A asks for it with a name that tries to climb out of
    // its own prefix. It is refused before a request is made.
    await expect(store.get(TENANT_A, `../${TENANT_B}/${bName}`)).rejects.toThrow(/relative segment/);
    expect(fake.gets.length).toBe(1);

    // ROUTE 3: tenant A can read its own payslip - and the bytes it gets are
    // A's own, never B's.
    const aRead = await store.get(TENANT_A, `${TENANT_A}-${RUN}-${EMPLOYEE}.html`);
    expect(aRead.body.toString('utf8')).toContain('tenant A payslip');
    expect(aRead.body.toString('utf8')).not.toContain('tenant B payslip');
  });

  it('builds a key that cannot leave the tenant prefix', () => {
    expect(payslipObjectKey(TENANT_A, 'x.pdf')).toBe(`payslips/${TENANT_A}/x.pdf`);
    // A name that tries to climb out is refused.
    expect(() => payslipObjectKey(TENANT_A, `../${TENANT_B}/x.pdf`)).toThrow(/relative segment/);
    expect(() => payslipObjectKey(TENANT_A, '/etc/passwd')).toThrow(/absolute/);
    expect(() => payslipObjectKey(TENANT_A, 'a\\b')).toThrow(/backslash/);
    expect(() => payslipObjectKey(TENANT_A, 'a//b')).toThrow(/empty segment/);
    expect(() => payslipObjectKey(TENANT_A, '')).toThrow(/required/);
    // A tenant id that is not a tenant id cannot become a path segment.
    expect(() => payslipObjectKey(`${TENANT_A}/../${TENANT_B}`, 'x.pdf')).toThrow(/invalid tenant id/);
    expect(() => payslipObjectKey('..', 'x.pdf')).toThrow(/invalid tenant id/);
    // And the name checker says the same thing on its own.
    expect(() => assertObjectName('../x')).toThrow(/relative segment/);
  });

  it('refuses to be built without a bucket or a region', () => {
    expect(() => new S3DocumentStore({ bucket: '', region: 'ap-south-1' })).toThrow(DeliveryConfigurationError);
    expect(() => new S3DocumentStore({ bucket: 'b', region: '' })).toThrow(DeliveryConfigurationError);
  });
});
