import fs from 'node:fs/promises';
import path from 'node:path';
import nodemailer, { type Transporter } from 'nodemailer';

/**
 * The delivery channels of a payroll release.
 *
 * A channel is anything that can hand a payslip to an employee: a mail
 * server, a file store, or nothing at all. The interface is deliberately
 * small - a channel gets the delivery and reports a provider message id -
 * so that a failure on one employee never stops the rest of the release.
 */
export interface ReleaseDelivery {
  tenantId: string;
  employeeId: string;
  runId: string;
  recipient: string;
  subject: string;
  body: string;
  channel: 'EMAIL' | 'FILE' | 'NOOP' | 'SMTP';
  /** Files to deliver with the message (the payslip PDF). */
  attachments?: ReleaseAttachment[];
}

export interface ReleaseAttachment {
  filename: string;
  content: Buffer;
  contentType?: string;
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
 */
export class FileDeliveryAdapter implements DeliveryAdapter {
  readonly name = 'file';
  private readonly root: string;
  constructor(root?: string) {
    this.root = root ?? process.env.DOCUMENT_STORE_PATH ?? 'D:/code/cache/temp/opencode/hrms-payslips';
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
  /** A transport that does not touch the network (tests). */
  transporter?: Transporter;
}

export function buildAdapter(channel: string, options: AdapterOptions = {}): DeliveryAdapter {
  if (channel === 'SMTP' || channel === 'EMAIL') {
    const host = options.host ?? process.env.SMTP_HOST;
    if (host) {
      const port = Number(options.port ?? process.env.SMTP_PORT ?? 587);
      return new SmtpDeliveryAdapter(host, port, {
        user: options.user ?? process.env.SMTP_USER,
        pass: options.pass ?? process.env.SMTP_PASS,
        from: options.from ?? process.env.MAIL_FROM,
        transporter: options.transporter,
      });
    }
    return new FileDeliveryAdapter(options.documentRoot);
  }
  if (channel === 'FILE') return new FileDeliveryAdapter(options.documentRoot);
  return new NoopDeliveryAdapter();
}
