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
import { log } from '../common/logging.js';
import { NotificationConfigurationError } from './notification-errors.js';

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

export interface NotificationTransportOptions {
  /** The provider to use. Defaults to NOTIFICATION_PROVIDER from the environment. */
  provider?: string;
}

/**
 * The transport this deployment uses.
 *
 * There is NO provider compiled in but the logging one, and the logging one
 * refuses - so a deployment without a provider says "not configured", out
 * loud, on every message, instead of reporting deliveries that never
 * happened.
 *
 * Adding a provider is a two-line change: implement NotificationTransport and
 * add a case here. The service, the outbox and the worker do not change.
 */
export function buildNotificationTransport(
  options: NotificationTransportOptions = {},
): NotificationTransport {
  const provider = String(options.provider ?? process.env.NOTIFICATION_PROVIDER ?? '')
    .trim()
    .toLowerCase();
  if (provider === '' || provider === 'log' || provider === 'logging') {
    return new LoggingNotificationTransport();
  }
  return new UnavailableNotificationTransport(provider);
}
