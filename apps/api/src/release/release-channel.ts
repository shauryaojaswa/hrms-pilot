import fs from 'node:fs/promises';
import path from 'node:path';
import nodemailer, { type Transporter } from 'nodemailer';
import { DeliveryConfigurationError, UnknownDeliveryChannelError } from './delivery-errors.js';
import { S3DocumentStore, type TenantDocumentStore } from './s3-document-store.js';

/**
 * The delivery channels of a payroll release.
 *
 * A channel is anything that can hand a payslip to an employee: a mail
 * server, a file store, a bucket, or nothing at all. The interface is
 * deliberately small - a channel gets the delivery and reports a provider
 * message id - so that a failure on one employee never stops the rest of the
 * release.
 *
 * ONE RULE GOVERNS ALL OF THEM: a channel that cannot deliver REFUSES. It
 * never becomes another channel and it never reports a success it did not
 * have. The release path used to break that rule in the worst way possible:
 * an EMAIL release with no mail server became a FILE release, the FILE
 * release wrote to a Windows directory that does not exist in a Linux
 * container, on an ephemeral disk, and the release said every payslip was
 * SENT. The employee got nothing. Nobody was told.
 */
export interface ReleaseDelivery {
  tenantId: string;
  employeeId: string;
  runId: string;
  recipient: string;
  subject: string;
  body: string;
  channel: DeliveryChannel;
  /** Files to deliver with the message (the payslip PDF). */
  attachments?: ReleaseAttachment[];
}

export interface ReleaseAttachment {
  filename: string;
  content: Buffer;
  contentType?: string;
}

/** Every channel a release may be delivered on. */
export const DELIVERY_CHANNELS = ['EMAIL', 'SMTP', 'FILE', 'S3', 'NOOP'] as const;

export type DeliveryChannel = (typeof DELIVERY_CHANNELS)[number];

/**
 * The channel name, in the one spelling the product uses.
 *
 * A request that says `email` means EMAIL, not "some channel that is not
 * EMAIL" - an unrecognised spelling used to fall through to the no-op
 * channel, which is another way of delivering nothing and calling it
 * delivered.
 */
export function normalizeChannel(channel: unknown): string {
  return String(channel ?? '').trim().toUpperCase();
}

export interface DeliveryAdapter {
  readonly name: string;
  send(d: ReleaseDelivery): Promise<{ providerMessageId?: string }>;
}

export class NoopDeliveryAdapter implements DeliveryAdapter {
  readonly name = 'noop';
  async send(): Promise<{ providerMessageId?: string }> {
    return { providerMessageId: `noop-${Date.now()}` };
  }
}

/**
 * The file channel: the payslip is written to disk, HTML and PDF.
 *
 * The file name carries the tenant, the run and the employee, so one file
 * belongs to exactly one payslip of one tenant.
 *
 * There is NO DEFAULT STORE. The old default was a directory on a
 * developer's Windows machine, and a deployed Linux container inherited it:
 * the write went to a path that does not exist in the image, on an
 * ephemeral disk, and the release recorded it as delivered. A store that is
 * not configured is a configuration error, and it is refused here - before a
 * byte is written and before anyone is told the payslip was delivered.
 */
export class FileDeliveryAdapter implements DeliveryAdapter {
  readonly name = 'file';
  private readonly root: string;
  constructor(root?: string) {
    const resolved = String(root ?? process.env.DOCUMENT_STORE_PATH ?? '').trim();
    if (!resolved) {
      throw new DeliveryConfigurationError(
        'the FILE channel has no document store: set DOCUMENT_STORE_PATH (or pass a root). ' +
          'There is no default store - a payslip written nowhere is not a delivery.',
      );
    }
    this.root = resolved;
  }
  async send(d: ReleaseDelivery): Promise<{ providerMessageId?: string }> {
    await fs.mkdir(this.root, { recursive: true });
    const file = path.join(this.root, `${d.tenantId}-${d.runId}-${d.employeeId}.html`);
    await fs.writeFile(file, d.body, 'utf8');
    for (const attachment of d.attachments ?? []) {
      const target = path.join(this.root, `${d.tenantId}-${d.runId}-${d.employeeId}-${attachment.filename}`);
      await fs.writeFile(target, attachment.content);
    }
    return { providerMessageId: `file-${d.employeeId}` };
  }
}

/**
 * The bucket channel: the payslip is written to the object store.
 *
 * This is the destination the deployed stack already has: the bucket
 * (infra/terraform/s3.tf), the `payslips/*` grant on the task role
 * (infra/terraform/iam.tf) and `S3_BUCKET` in the task environment
 * (infra/terraform/ecs.tf). The objects are keyed `payslips/<tenant>/...`,
 * so one tenant's payslips are not addressable through another tenant's
 * prefix.
 */
export class S3DeliveryAdapter implements DeliveryAdapter {
  readonly name = 's3';
  private readonly store: TenantDocumentStore;
  constructor(store: TenantDocumentStore) {
    this.store = store;
  }
  async send(d: ReleaseDelivery): Promise<{ providerMessageId?: string }> {
    const base = `${d.tenantId}-${d.runId}-${d.employeeId}`;
    const document = await this.store.put(
      d.tenantId,
      `${base}.html`,
      Buffer.from(d.body, 'utf8'),
      'text/html; charset=utf-8',
    );
    for (const attachment of d.attachments ?? []) {
      await this.store.put(
        d.tenantId,
        `${base}-${attachment.filename}`,
        attachment.content,
        attachment.contentType ?? 'application/octet-stream',
      );
    }
    return { providerMessageId: `s3:${document.key}` };
  }
}

export interface SmtpOptions {
  /** The SMTP user. Without it the server is used without AUTH. */
  user?: string;
  /** The SMTP password. */
  pass?: string;
  /** The envelope sender. */
  from?: string;
  /**
   * A transport that does not touch the network.
   *
   * The test seam: Nodemailer's own `jsonTransport` builds the whole MIME
   * message and returns it as a string, so the delivery can be proved without
   * a mail server and without sending a mail.
   */
  transporter?: Transporter;
}

/**
 * The mail channel.
 *
 * Nodemailer speaks SMTP properly: TLS (STARTTLS on the submission port,
 * implicit TLS on 465), AUTH, MIME and attachments. The hand-written socket
 * adapter that stood here before could do none of that: it wrote raw SMTP
 * verbs onto a plain socket, sent no TLS, no AUTH and no attachment, and
 * treated any 2xx/3xx answer as a delivery - so a message the server had
 * actually refused was recorded as sent.
 */
export class SmtpDeliveryAdapter implements DeliveryAdapter {
  readonly name = 'smtp';
  private readonly host: string;
  private readonly port: number;
  private readonly options: SmtpOptions;
  private transporter: Transporter | null = null;

  constructor(host: string, port: number, options: SmtpOptions = {}) {
    this.host = host;
    this.port = port;
    this.options = options;
  }

  /** The transporter, created once per adapter. */
  private transport(): Transporter {
    if (this.transporter) return this.transporter;
    if (this.options.transporter) {
      this.transporter = this.options.transporter;
      return this.transporter;
    }
    this.transporter = nodemailer.createTransport({
      host: this.host,
      port: this.port,
      // 465 is implicit TLS; every other port negotiates it with STARTTLS.
      secure: this.port === 465,
      auth: this.options.user
        ? { user: this.options.user, pass: this.options.pass ?? '' }
        : undefined,
      // Nodemailer requires TLS for the submission ports; a server that
      // refuses it is a failure, not a fallback to plaintext.
      requireTLS: this.port === 587,
    });
    return this.transporter;
  }

  async send(d: ReleaseDelivery): Promise<{ providerMessageId?: string }> {
    const info = await this.transport().sendMail({
      from: this.options.from ?? process.env.MAIL_FROM ?? 'noreply@hrms',
      to: d.recipient,
      subject: d.subject,
      html: d.body,
      attachments: (d.attachments ?? []).map((attachment) => ({
        filename: attachment.filename,
        content: attachment.content,
        contentType: attachment.contentType ?? 'application/octet-stream',
      })),
    });
    return { providerMessageId: info.messageId };
  }
}

/** The options `buildAdapter` reads; every one may come from the environment. */
export interface AdapterOptions {
  host?: string;
  port?: number;
  user?: string;
  pass?: string;
  from?: string;
  /** Where the file channel writes. */
  documentRoot?: string;
  /** The bucket the S3 channel writes to. */
  bucket?: string;
  /** The region of the bucket. */
  region?: string;
  /** The KMS key the objects are encrypted with. */
  kmsKeyId?: string;
  /** An already-built store (tests). */
  store?: TenantDocumentStore;
  /** A transport that does not touch the network (tests). */
  transporter?: Transporter;
}

/**
 * The adapter for a channel.
 *
 * It REFUSES when the channel cannot deliver. There is no fallback and no
 * default: a misconfigured deployment must fail the release, not quietly
 * deliver the payslip somewhere nobody will read it.
 *
 *   - EMAIL / SMTP without `SMTP_HOST`  -> refused. There is no mail server.
 *   - FILE without a document store      -> refused. There is nowhere to write.
 *   - S3 without a bucket                -> refused. There is nowhere to write.
 *   - a channel that does not exist      -> refused. It is not a channel.
 *
 * The refusals are `DeliveryConfigurationError` (the deployment is not
 * configured) and `UnknownDeliveryChannelError` (the request asked for
 * something that does not exist). The release service turns the first into a
 * 503 and the second into a 400, so the operator and the caller are told
 * different things.
 */
export function buildAdapter(channel: string, options: AdapterOptions = {}): DeliveryAdapter {
  const name = normalizeChannel(channel);
  if (name === 'SMTP' || name === 'EMAIL') {
    const host = String(options.host ?? process.env.SMTP_HOST ?? '').trim();
    if (!host) {
      throw new DeliveryConfigurationError(
        `the ${name} channel has no mail server: SMTP_HOST is not set. ` +
          'A release is never downgraded to another channel - configure SMTP_HOST ' +
          '(with SMTP_PORT, SMTP_USER and SMTP_PASS as needed), or release on the S3 channel.',
      );
    }
    const port = Number(options.port ?? process.env.SMTP_PORT ?? 587);
    return new SmtpDeliveryAdapter(host, port, {
      user: options.user ?? process.env.SMTP_USER,
      pass: options.pass ?? process.env.SMTP_PASS,
      from: options.from ?? process.env.MAIL_FROM,
      transporter: options.transporter,
    });
  }
  if (name === 'FILE') return new FileDeliveryAdapter(options.documentRoot);
  if (name === 'S3') {
    const bucket = String(options.bucket ?? process.env.S3_BUCKET ?? process.env.S3_BUCKET_NAME ?? '').trim();
    if (!bucket) {
      throw new DeliveryConfigurationError(
        'the S3 channel has no bucket: S3_BUCKET is not set. ' +
          'A release is never downgraded to another channel - point S3_BUCKET at the documents bucket.',
      );
    }
    const store =
      options.store ??
      new S3DocumentStore({
        bucket,
        region: options.region,
        kmsKeyId: options.kmsKeyId,
      });
    return new S3DeliveryAdapter(store);
  }
  if (name === 'NOOP') return new NoopDeliveryAdapter();
  throw new UnknownDeliveryChannelError(String(channel), DELIVERY_CHANNELS);
}
