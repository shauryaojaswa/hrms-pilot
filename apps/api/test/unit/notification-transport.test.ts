/**
 * The transport seam, when there is no provider.
 *
 * The defect this file is about: `LoggingNotificationTransport` logged the
 * message and returned `{ providerMessageId: 'log-<id>' }` - a REPORTED
 * DELIVERY for a message that was never sent - and it was the default binding
 * in production (`notifications.module.ts`). A payslip notification, an
 * onboarding mail, a compliance notice: all marked delivered, none
 * delivered.
 *
 * What is proved here:
 *
 *   - a transport that cannot deliver REFUSES, and refuses LOUDLY: the
 *     refusal names what is missing;
 *   - a refusal can never be read as a delivery: no transport returns a
 *     provider message id for a message it did not send;
 *   - a configuration refusal is a different thing from a delivery failure,
 *     and the two are different classes, so a caller can tell them apart.
 */
import { describe, expect, it } from 'vitest';
import {
  buildNotificationTransport,
  LoggingNotificationTransport,
  UnavailableNotificationTransport,
  type NotificationMessage,
} from '../../src/notifications/notification-transport.js';
import {
  NotificationConfigurationError,
  NotificationDeliveryError,
} from '../../src/notifications/notification-errors.js';

const MESSAGE: NotificationMessage = {
  id: 'n-1',
  channel: 'EMAIL',
  recipient: 'asha@example.com',
  subject: 'Payslip for April',
  body: 'Your payslip is ready.',
  template: 'payslip.published',
};

describe('a transport that cannot deliver', () => {
  it('the logging transport refuses instead of reporting a delivery', async () => {
    const transport = new LoggingNotificationTransport();
    await expect(transport.send(MESSAGE)).rejects.toBeInstanceOf(NotificationConfigurationError);
  });

  it('the refusal names what is missing', async () => {
    const transport = new LoggingNotificationTransport();
    const error = (await transport.send(MESSAGE).catch((e: unknown) => e)) as Error;
    expect(error).toBeInstanceOf(NotificationConfigurationError);
    expect(error.message).toMatch(/no notification provider is configured/i);
    expect(error.message).toMatch(/NOTIFICATION_PROVIDER/);
  });

  it('a provider this build does not have is named in the refusal', async () => {
    const transport = new UnavailableNotificationTransport('ses');
    const error = (await transport.send(MESSAGE).catch((e: unknown) => e)) as Error;
    expect(error).toBeInstanceOf(NotificationConfigurationError);
    expect(error.message).toMatch(/ses/);
  });

  it('no transport returns a provider message id for a message it did not send', async () => {
    const transports = [
      new LoggingNotificationTransport(),
      new UnavailableNotificationTransport('ses'),
      buildNotificationTransport({ provider: '' }),
      buildNotificationTransport({ provider: 'gupshup' }),
    ];
    for (const transport of transports) {
      const result = await transport.send(MESSAGE).then(
        (value) => value,
        () => null,
      );
      // The only way out is a refusal. A resolved value would be a claimed
      // delivery.
      expect(result).toBeNull();
    }
  });

  it('the deployment default is the transport that refuses', async () => {
    const transport = buildNotificationTransport({ provider: '' });
    expect(transport.name).toBe('logging');
    await expect(transport.send(MESSAGE)).rejects.toBeInstanceOf(NotificationConfigurationError);
  });

  it('a configuration refusal is distinguishable from a delivery failure', () => {
    const configuration = new NotificationConfigurationError('no provider');
    const delivery = new NotificationDeliveryError('the address is invalid');
    expect(configuration).not.toBeInstanceOf(NotificationDeliveryError);
    expect(delivery).not.toBeInstanceOf(NotificationConfigurationError);
    expect(configuration.name).toBe('NotificationConfigurationError');
    expect(delivery.name).toBe('NotificationDeliveryError');
  });
});
