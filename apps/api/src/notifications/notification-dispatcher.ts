/**
 * The notification dispatcher.
 *
 * A producer says WHAT happened; this decides whether the person has to be
 * told, on which channel, and when - and then it queues the message through
 * the EXISTING outbox (`notifications`), which the worker already drains.
 *
 * There is no second queue here. The dispatcher writes the same table the
 * payroll release and the import already write, so there is one place where
 * a message is owed and one place where it is delivered.
 *
 * FOUR PROPERTIES, AND THEY ARE THE POINT
 *
 *   1. A CATEGORY THAT IS OFF IS NOT SENT. A person who turned "leave
 *      decided" off does not get a leave decision, however important it is.
 *   2. THE MESSAGE IS QUEUED EXACTLY ONCE. The dedup key is derived from
 *      the category, the thing that happened and the event - never from the
 *      clock - so a retried producer, a second caller and a replayed request
 *      all land on the same row. `notifications` enforces it with a partial
 *      unique index, not with application logic.
 *   3. THE RECIPIENT'S CHANNEL IS HONOURED, AND THE FALLBACK IS SAID OUT
 *      LOUD. A person who chose SMS and has no phone on file gets the
 *      message by email, and the outcome says which channel was used.
 *   4. A REFUSAL IS NEVER A SILENCE. When a message is not queued, the
 *      outcome says why: "the recipient turned this category off", "no
 *      address on file". The caller can log it; nobody has to guess.
 */
import { Inject, Injectable } from '@nestjs/common';
import { DatabaseService } from '../db/database.service.js';
import { NotificationService } from './notification.service.js';
import {
  NOTIFICATION_CHANNEL_LABELS,
  NotificationPreferencesService,
  type NotificationPreference,
  type NotificationTiming,
} from './notification-preferences.js';
import type { NotificationChannel } from './notification-transport.js';
import {
  NOTIFICATION_TEMPLATES,
  categoryLabel,
  type NotificationCategory,
  type NotificationPayload,
} from './notification-templates.js';

/** What a producer asks for. */
export interface DispatchRequest {
  tenantId: string;
  category: NotificationCategory;
  /** The user who reads the message. */
  recipientUserId: string;
  /**
   * The thing that happened - the request id, the run id, the payslip id.
   *
   * It is part of the dedup key, so it must identify the EVENT and not the
   * person: two people hearing about the same run are two messages.
   */
  subjectId: string;
  /**
   * Distinguishes two events about the same subject - "APPROVED" and
   * "REJECTED" are two events about one request.
   */
  event?: string | null;
  payload: NotificationPayload;
}

/** The same, addressed to an EMPLOYEE (the user bound to that employee). */
export interface DispatchToEmployeeRequest extends Omit<DispatchRequest, 'recipientUserId'> {
  employeeId: string;
}

export interface DispatchOutcome {
  /** True when a row was queued (or already existed). */
  queued: boolean;
  /** Why the message was not queued. Null when it was. */
  reason: string | null;
  /** The outbox row, when there is one. */
  notificationId: string | null;
  /** True when the row already existed: the message was queued ONCE. */
  deduplicated: boolean;
  /** The channel actually used, which may be a fallback. */
  channel: NotificationChannel | null;
  /** The timing actually used. */
  when: NotificationTiming | null;
}

const IST_OFFSET_MINUTES = 330;

/**
 * The next daily slot: 09:00 IST.
 *
 * A message on the DAILY timing is not sent before its slot, and not sent
 * after it either - the outbox picks it up when it is due.
 */
export function nextDailySlot(from: Date = new Date()): Date {
  const ist = new Date(from.getTime() + IST_OFFSET_MINUTES * 60_000);
  const todayAtNine = Date.UTC(
    ist.getUTCFullYear(),
    ist.getUTCMonth(),
    ist.getUTCDate(),
    9,
    0,
    0,
    0,
  );
  const slot = todayAtNine > ist.getTime() ? todayAtNine : todayAtNine + 24 * 60 * 60 * 1000;
  return new Date(slot - IST_OFFSET_MINUTES * 60_000);
}

@Injectable()
export class NotificationDispatcher {
  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(NotificationService) private readonly notifications: NotificationService,
    @Inject(NotificationPreferencesService)
    private readonly preferences: NotificationPreferencesService,
  ) {}

  /**
   * Queue one message for one user.
   *
   * The caller's answer says exactly what happened, so nothing is ever
   * reported as sent that was not queued.
   */
  async dispatch(request: DispatchRequest): Promise<DispatchOutcome> {
    const recipient = await this.readRecipient(request.tenantId, request.recipientUserId);
    if (!recipient) {
      return {
        queued: false,
        reason: 'the recipient is not a user of this tenant',
        notificationId: null,
        deduplicated: false,
        channel: null,
        when: null,
      };
    }

    const preferences = await this.preferences.read(request.tenantId, request.recipientUserId);
    const preference = preferences.find((p) => p.category === request.category);
    if (preference && preference.enabled === false) {
      return {
        queued: false,
        reason: `the recipient turned "${categoryLabel(request.category)}" off`,
        notificationId: null,
        deduplicated: false,
        channel: null,
        when: null,
      };
    }

    const channel = this.chooseChannel(preference, recipient);
    if (channel === null) {
      return {
        queued: false,
        reason: 'the recipient has no email address and no phone number on file',
        notificationId: null,
        deduplicated: false,
        channel: null,
        when: null,
      };
    }

    const template = NOTIFICATION_TEMPLATES[request.category];
    const rendered = template.render(request.payload);
    const when: NotificationTiming = preference?.when ?? 'IMMEDIATELY';
    const notBefore = when === 'DAILY' ? nextDailySlot() : null;

    const queued = await this.notifications.queue(request.tenantId, {
      channel,
      recipient: channel === 'EMAIL' ? recipient.email! : recipient.phone!,
      subject: rendered.subject,
      body: rendered.body,
      template: request.category,
      idempotencyKey: this.dedupKey(request),
      notBefore,
    });

    return {
      queued: true,
      reason: null,
      notificationId: queued.id,
      deduplicated: queued.deduplicated,
      channel,
      when,
    };
  }

  /**
   * Queue one message for the user bound to an employee.
   *
   * An employee with no user account has nobody to tell: the outcome says
   * so rather than inventing a recipient.
   */
  async dispatchToEmployee(request: DispatchToEmployeeRequest): Promise<DispatchOutcome> {
    const recipient = await this.readEmployeeUser(request.tenantId, request.employeeId);
    if (!recipient) {
      return {
        queued: false,
        reason: 'no user account is bound to this employee, so there is nobody to tell',
        notificationId: null,
        deduplicated: false,
        channel: null,
        when: null,
      };
    }
    return this.dispatch({ ...request, recipientUserId: recipient });
  }

  /**
   * The dedup key.
   *
   * It is derived from the EVENT and the RECIPIENT, never from the clock: the
   * same event, the same key, the same row - however many times it is
   * produced. The recipient is part of the key because one event can be
   * addressed to several people (every approver of a payroll run, every
   * employee when a declaration window opens): those are separate messages,
   * and the same person must still hear about the event at most once.
   */
  private dedupKey(request: DispatchRequest): string {
    const event = request.event ? `:${request.event}` : '';
    return `notif:${request.category}:${request.subjectId}${event}:${request.recipientUserId}`;
  }

  /** The channel actually used: the choice, or the honest fallback. */
  private chooseChannel(
    preference: NotificationPreference | undefined,
    recipient: { email: string | null; phone: string | null },
  ): NotificationChannel | null {
    const wanted = preference?.channel ?? 'EMAIL';
    if (wanted === 'EMAIL' && recipient.email) return 'EMAIL';
    if (wanted !== 'EMAIL' && recipient.phone) return wanted;
    // The channel the person chose cannot carry the message. Fall back, and
    // say so in the outcome rather than dropping the message.
    if (recipient.email) return 'EMAIL';
    if (recipient.phone) return 'SMS';
    return null;
  }

  /** The user's contact details, or null when there is no such user. */
  private async readRecipient(
    tenantId: string,
    userId: string,
  ): Promise<{ email: string | null; phone: string | null } | null> {
    return this.db.withTenant(tenantId, async (client) => {
      const row = await client.query<{ email: string | null; phone: string | null }>(
        `SELECT email, phone FROM users WHERE tenant_id = $1 AND id = $2`,
        [tenantId, userId],
      );
      const found = row.rows[0];
      if (!found) return null;
      return {
        email: found.email && found.email.trim().length > 0 ? found.email : null,
        phone: found.phone && found.phone.trim().length > 0 ? found.phone : null,
      };
    });
  }

  /** The user bound to an employee, or null when nobody is. */
  private async readEmployeeUser(tenantId: string, employeeId: string): Promise<string | null> {
    return this.db.withTenant(tenantId, async (client) => {
      const row = await client.query<{ user_id: string }>(
        `SELECT user_id FROM memberships WHERE tenant_id = $1 AND employee_id = $2 LIMIT 1`,
        [tenantId, employeeId],
      );
      return row.rows[0]?.user_id ?? null;
    });
  }
}

/** The channel's words, for a message that says where it went. */
export function channelLabel(channel: NotificationChannel): string {
  return NOTIFICATION_CHANNEL_LABELS[channel] ?? channel;
}
