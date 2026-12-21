/**
 * The two ways a notification fails to be delivered.
 *
 * They are separate classes because they are separate problems, and because
 * the one that must never be mistaken for the other is the FIRST one:
 *
 *   - A CONFIGURATION refusal: the DEPLOYMENT cannot deliver. There is no
 *     provider, or no provider for this channel, or the provider's
 *     credentials are not there. Nothing was sent, and nothing will be sent
 *     until an operator fixes the deployment. The message is still OWED: the
 *     notification stays QUEUED, with the reason on the row.
 *   - A DELIVERY failure: a provider was asked and refused THIS message - a
 *     bad address, a rejected template, a provider outage. The message is
 *     dead: the notification is FAILED.
 *
 * The distinction matters because the two get different treatment, and
 * because the person who can fix them is not the same person: a
 * configuration refusal is fixed by an operator, a delivery failure is fixed
 * by whoever owns the recipient's address.
 *
 * Before this existed there was no error at all. The logging transport
 * returned a provider message id for a message it never sent, so the
 * notification was recorded as SENT: a delivery that did not happen, and no
 * error anywhere.
 */

/**
 * The deployment cannot deliver.
 *
 * This is the LOUD refusal: it must never be caught and turned into a
 * success, a fallback, or a quiet skip.
 */
export class NotificationConfigurationError extends Error {
  override readonly name = 'NotificationConfigurationError';

  constructor(message: string) {
    super(message);
  }
}

/**
 * A provider was asked and refused the message.
 *
 * The message is dead: the notification becomes FAILED with this reason.
 */
export class NotificationDeliveryError extends Error {
  override readonly name = 'NotificationDeliveryError';

  constructor(message: string) {
    super(message);
  }
}
