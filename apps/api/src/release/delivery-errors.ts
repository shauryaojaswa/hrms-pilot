/**
 * The two ways a delivery channel can refuse.
 *
 * They are separate classes because they are separate problems:
 *
 *   - A channel that CANNOT DELIVER is a deployment problem. The mail server
 *     is not configured, the document store is not configured, the bucket is
 *     not configured. The operator has to fix it, and the release must not
 *     go on pretending that a payslip was delivered.
 *   - An unknown channel is a CALLER problem. The request asked for a
 *     channel that does not exist, which is a bad request, not a broken
 *     deployment.
 *
 * The distinction matters because they get different answers (503 and 400)
 * and because the person who can fix them is not the same person.
 *
 * Before this existed there was no error at all: the mail channel quietly
 * became the file channel, the file channel quietly became a directory on a
 * developer's machine, and the release said the payslip was delivered. An
 * employee never received a payslip and nobody was told.
 */

/**
 * The channel cannot deliver, because the thing it needs is not configured.
 *
 * This is the loud refusal: it must never be caught and turned into a
 * success, a fallback, or a quiet skip.
 */
export class DeliveryConfigurationError extends Error {
  override readonly name = 'DeliveryConfigurationError';

  constructor(message: string) {
    super(message);
  }
}

/** The request asked for a channel that does not exist. */
export class UnknownDeliveryChannelError extends Error {
  override readonly name = 'UnknownDeliveryChannelError';
  readonly channel: string;

  constructor(channel: string, known: readonly string[]) {
    super(`unknown delivery channel '${channel}'; the channels are: ${known.join(', ')}`);
    this.channel = channel;
  }
}
