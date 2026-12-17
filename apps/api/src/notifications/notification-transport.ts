/**
 * The transport seam for notifications.
 *
 * The service owns persistence, idempotency and status; a transport owns the
 * actual delivery (SES / MSG91 / Gupshup in production). v1 ships a logging
 * transport so the pipeline is exercisable end-to-end without a provider
 * account, and a real one is plugged in by binding NOTIFICATION_TRANSPORT.
 */
import { Injectable, Logger } from '@nestjs/common';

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

/** v1 transport: records what would be sent and reports success. */
@Injectable()
export class LoggingNotificationTransport implements NotificationTransport {
  readonly name = 'logging';
  private readonly logger = new Logger(LoggingNotificationTransport.name);

  async send(message: NotificationMessage): Promise<{ providerMessageId?: string }> {
    this.logger.log(
      `[${message.channel}] → ${message.recipient} (template=${message.template ?? 'freeform'}, id=${message.id})`,
    );
    return { providerMessageId: `log-${message.id}` };
  }
}
