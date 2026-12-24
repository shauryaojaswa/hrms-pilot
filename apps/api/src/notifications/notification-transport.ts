/**
 * The transport seam for notifications.
 *
 * The service owns persistence, idempotency and status; a transport owns the
 * actual delivery (SES / MSG91 / Gupshup / SMTP in production). The interface
 * is deliberately small and it does not change: a real provider is bound to
 * NOTIFICATION_TRANSPORT and the service does not know or care which one it is.
 *
 * ONE RULE GOVERNS THE SEAM: a transport that cannot deliver REFUSES. It
 * never reports a provider message id for a message it did not send.
 *
 * The logging transport used to break that rule in the worst way possible: it
 * logged the message and returned `{ providerMessageId: 'log-<id>' }`, so the
 * notification was recorded as SENT - a delivery that never happened - and it
 * was the DEFAULT binding in production. A payslip notification, an
 * onboarding mail, a compliance notice: all marked delivered, none delivered.
 *
 * It now REFUSES, with a message that names what is missing. A transport
 * that cannot deliver says so, and the service records the refusal: the
 * notification stays QUEUED (still owed) instead of pretending it was sent.
 *
 * This file has no framework imports on purpose: the worker drains the
 * notification outbox in the same process that runs the payroll job loop, and
 * it must be able to build the same transport the API builds.
 */
import nodemailer from 'nodemailer';
import { log } from '../common/logging.js';
import {
  NotificationConfigurationError,
  NotificationDeliveryError,
} from './notification-errors.js';

export type NotificationChannel = 'EMAIL' | 'WHATSAPP' | 'SMS';

export const NOTIFICATION_CHANNELS: readonly NotificationChannel[] = [
  'EMAIL',
  'WHATSAPP',
  'SMS',
];

export interface NotificationMessage {
  id: string;
  channel: NotificationChannel;
  recipient: string;
  subject: string | null;
  body: string;
  template: string | null;
}

export interface NotificationTransport {
  readonly name: string;
  send(message: NotificationMessage): Promise<{ providerMessageId?: string }>;
}

/** Injection token: the transport is replaceable without touching the service. */
export const NOTIFICATION_TRANSPORT = 'NOTIFICATION_TRANSPORT';

/**
 * The transport that records what WOULD be sent.
 *
 * It is the default binding, and it is deliberately incapable of claiming a
 * delivery: it writes the message to the log and then REFUSES. A refusal is
 * not a failure of the message - the message is still owed - so the service
 * leaves the notification QUEUED with the reason on the row, and the outbox
 * keeps the work until a provider is bound.
 *
 * It is not a mock: it is the honest answer for a deployment that has no
 * provider. "Not configured" is what the product must say, not "sent".
 */
export class LoggingNotificationTransport implements NotificationTransport {
  readonly name = 'logging';

  async send(message: NotificationMessage): Promise<{ providerMessageId?: string }> {
    log('warn', 'notification not sent: no provider is configured', {
      channel: message.channel,
      recipient: message.recipient,
      template: message.template ?? 'freeform',
      notificationId: message.id,
    });
    throw new NotificationConfigurationError(
      'no notification provider is configured: the logging transport records the message and delivers nothing. ' +
        'Bind a provider to NOTIFICATION_TRANSPORT (set NOTIFICATION_PROVIDER to the provider this deployment uses) ' +
        'so the message can actually be sent.',
    );
  }
}

/**
 * The transport for a provider this build does not have.
 *
 * It exists so that a deployment which names a provider it does not compile
 * in is told exactly that, instead of "no provider is configured" or, worse,
 * a delivered message. The refusal names the provider that was asked for.
 */
export class UnavailableNotificationTransport implements NotificationTransport {
  readonly name = 'unavailable';

  constructor(private readonly provider: string) {}

  async send(message: NotificationMessage): Promise<{ providerMessageId?: string }> {
    log('error', 'notification not sent: the configured provider is not available in this build', {
      channel: message.channel,
      recipient: message.recipient,
      provider: this.provider,
      notificationId: message.id,
    });
    throw new NotificationConfigurationError(
      `the notification provider '${this.provider}' is not available in this deployment: no transport is bound for it. ` +
        'Bind a provider to NOTIFICATION_TRANSPORT, or unset NOTIFICATION_PROVIDER.',
    );
  }
}

/** A minimal nodemailer-compatible transporter (the seam tests can stub). */
export interface SmtpMailTransporter {
  sendMail(message: Record<string, unknown>): Promise<{ messageId?: string }>;
}

/** The SMTP connection configuration handed to nodemailer.createTransport. */
export interface SmtpCreateTransportConfig {
  host: string;
  port: number;
  secure: boolean;
  requireTLS: boolean;
  connectionTimeout: number;
  socketTimeout: number;
  auth?: { user: string; pass: string };
}

export interface NotificationTransportOptions {
  /** The provider to use. Defaults to NOTIFICATION_PROVIDER from the environment. */
  provider?: string;
  /** Environment source for provider settings. Defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /** A pre-built transporter (test seam: no network is touched when provided). */
  transporter?: SmtpMailTransporter;
  /** Builds a transporter from resolved config (test seam for config assertions). */
  createTransporter?: (config: SmtpCreateTransportConfig) => SmtpMailTransporter;
}

interface ResolvedSmtpConfig {
  connection: SmtpCreateTransportConfig;
  from: string;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * The SMTP / Amazon SES SMTP transport, built on Nodemailer.
 *
 * TLS posture mirrors the release mail channel (`release-channel.ts`): 465 is
 * implicit TLS, 587 requires STARTTLS, and certificate validation is never
 * disabled. Bodies are plain text, so nothing in a message body is interpreted
 * as markup.
 *
 * ONE RULE, TWO REFUSALS:
 *   - The DEPLOYMENT is not configured (no SMTP_HOST for 'smtp', no sender
 *     address, an invalid SMTP_PORT, or a user without a password) ->
 *     NotificationConfigurationError. Nothing was attempted; the outbox keeps
 *     the notification QUEUED because it is still owed.
 *   - A provider was asked and refused THIS message -> NotificationDeliveryError.
 *     Its message names only a provider error code / SMTP response code - NEVER
 *     the raw server reply (SMTP servers can echo commands and bodies).
 *
 * Construction NEVER throws: this class is built inside Nest DI factories and
 * worker bootstrap. Configuration is checked inside `send()`.
 */
export class SmtpNotificationTransport implements NotificationTransport {
  readonly name = 'smtp';

  private transporterInstance: SmtpMailTransporter | null = null;

  constructor(private readonly options: NotificationTransportOptions = {}) {}

  private resolveConfig(): ResolvedSmtpConfig {
    const env = this.options.env ?? process.env;
    const provider =
      String(this.options.provider ?? env.NOTIFICATION_PROVIDER ?? 'smtp')
        .trim()
        .toLowerCase() || 'smtp';

    const explicitHost = String(env.SMTP_HOST ?? '').trim();
    let host = explicitHost;
    if (host === '' && provider === 'ses') {
      const region =
        String(env.SES_REGION ?? '').trim() ||
        String(env.AWS_REGION ?? '').trim() ||
        'ap-south-1';
      host = `email-smtp.${region}.amazonaws.com`;
    }
    if (host === '') {
      throw new NotificationConfigurationError(
        `SMTP mail delivery is not configured: SMTP_HOST is not set (NOTIFICATION_PROVIDER=${provider}). ` +
          'Set SMTP_HOST to the mail server hostname for NOTIFICATION_PROVIDER=smtp, ' +
          'or set NOTIFICATION_PROVIDER=ses to use the regional SES SMTP endpoint.',
      );
    }

    const rawPort = env.SMTP_PORT === undefined ? '' : String(env.SMTP_PORT).trim();
    let port = 587;
    if (rawPort !== '') {
      if (!/^\d+$/.test(rawPort)) {
        throw new NotificationConfigurationError(
          `SMTP_PORT must be a whole number between 1 and 65535 (NOTIFICATION_PROVIDER=${provider}); ` +
            'the configured SMTP_PORT value is invalid.',
        );
      }
      port = Number(rawPort);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new NotificationConfigurationError(
          `SMTP_PORT must be a whole number between 1 and 65535 (NOTIFICATION_PROVIDER=${provider}); ` +
            'the configured SMTP_PORT value is out of range.',
        );
      }
    }

    const secureOverride = String(env.SMTP_SECURE ?? '').trim().toLowerCase();
    let secure = port === 465;
    let requireTLS = port === 587;
    if (secureOverride === 'true') {
      secure = true;
      requireTLS = false;
    } else if (secureOverride === 'false') {
      secure = false;
      requireTLS = false;
    }

    const user = String(env.SMTP_USER ?? '').trim();
    const pass = env.SMTP_PASS === undefined ? '' : String(env.SMTP_PASS);
    if (user !== '' && pass.length === 0) {
      throw new NotificationConfigurationError(
        'SMTP_USER is set but SMTP_PASS is missing: refusing to send SMTP authentication with an empty password ' +
          `(NOTIFICATION_PROVIDER=${provider}). Set SMTP_PASS or unset SMTP_USER.`,
      );
    }

    const from =
      [env.NOTIFICATION_EMAIL_FROM, env.SMTP_FROM, env.MAIL_FROM]
        .map((value) => (value === undefined || value === null ? '' : String(value).trim()))
        .find((value) => value.length > 0) ?? '';
    if (from === '') {
      throw new NotificationConfigurationError(
        'no sender address is configured for SMTP: set NOTIFICATION_EMAIL_FROM or SMTP_FROM ' +
          `(a verified From address is required when NOTIFICATION_PROVIDER=${provider}).`,
      );
    }

    const connection: SmtpCreateTransportConfig = {
      host,
      port,
      secure,
      requireTLS,
      connectionTimeout: 10_000,
      socketTimeout: 20_000,
      ...(user !== '' ? { auth: { user, pass } } : {}),
    };
    return { connection, from };
  }

  private transporter(config: SmtpCreateTransportConfig): SmtpMailTransporter {
    if (this.options.transporter) return this.options.transporter;
    if (this.transporterInstance) return this.transporterInstance;
    if (this.options.createTransporter) {
      this.transporterInstance = this.options.createTransporter(config);
    } else {
      const real = nodemailer.createTransport(config);
      this.transporterInstance = {
        sendMail: (message) =>
          real.sendMail(message as Parameters<typeof real.sendMail>[0]),
      };
    }
    return this.transporterInstance;
  }

  async send(message: NotificationMessage): Promise<{ providerMessageId?: string }> {
    if (typeof message.recipient !== 'string' || !EMAIL_PATTERN.test(message.recipient.trim())) {
      throw new NotificationDeliveryError(
        'SMTP delivery failed: the recipient address is missing or is not a valid email address.',
      );
    }
    if (message.channel !== 'EMAIL') {
      throw new NotificationDeliveryError(
        `SMTP transport delivers EMAIL messages only, not ${message.channel} messages.`,
      );
    }

    const config = this.resolveConfig();
    let info: { messageId?: string };
    try {
      info = await this.transporter(config.connection).sendMail({
        from: config.from,
        to: message.recipient,
        subject: message.subject ?? '(no subject)',
        text: message.body,
      });
    } catch (error) {
      // Never include the raw error message or server response: SMTP servers
      // routinely echo back rejected commands and message content.
      const detail = error as { code?: unknown; responseCode?: unknown } | null;
      let codeLabel = '';
      if (typeof detail?.responseCode === 'number' && Number.isFinite(detail.responseCode)) {
        codeLabel = `code ${Math.trunc(detail.responseCode)}`;
      } else if (typeof detail?.code === 'number' && Number.isFinite(detail.code)) {
        codeLabel = `code ${Math.trunc(detail.code)}`;
      } else if (typeof detail?.code === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(detail.code)) {
        codeLabel = `code ${detail.code}`;
      }
      throw new NotificationDeliveryError(
        `SMTP delivery failed${codeLabel ? ` (${codeLabel})` : ''}: ` +
          'the mail server refused or could not deliver this message.',
      );
    }

    const id = info && typeof info.messageId === 'string' ? info.messageId : '';
    return id.trim().length > 0 ? { providerMessageId: id } : {};
  }
}

/**
 * The transport this deployment uses.
 *
 * Without a configured provider the default is the logging transport, which
 * refuses - so a deployment without a provider says "not configured", out
 * loud, on every message, instead of reporting deliveries that never
 * happened. `smtp` and `ses` (Amazon SES SMTP) build the real Nodemailer SMTP
 * transport; it never throws here, and refuses inside `send()` with
 * NotificationConfigurationError if SMTP settings are missing.
 *
 * Adding a provider is a two-line change: implement NotificationTransport and
 * add a case here. The service, the outbox and the worker do not change.
 */
export function buildNotificationTransport(
  options: NotificationTransportOptions = {},
): NotificationTransport {
  const env = options.env ?? process.env;
  const provider = String(options.provider ?? env.NOTIFICATION_PROVIDER ?? '')
    .trim()
    .toLowerCase();
  if (provider === '' || provider === 'log' || provider === 'logging') {
    return new LoggingNotificationTransport();
  }
  if (provider === 'smtp' || provider === 'ses') {
    return new SmtpNotificationTransport({ ...options, provider, env });
  }
  return new UnavailableNotificationTransport(provider);
}
