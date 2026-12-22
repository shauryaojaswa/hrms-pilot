/**
 * Per-person notification preferences.
 *
 * A person decides, for EACH category, whether they want to hear about it,
 * on which channel, and WHEN. The product's default is "yes, by email, as
 * soon as it happens" - and a person who turns a category off must NOT be
 * told about it, however urgent the event is.
 *
 * WHERE THE PREFERENCES LIVE
 *
 * They live in the person's membership row, in the `scopes` jsonb, under the
 * `notifications` key:
 *
 *     scopes = { "notifications": { "LEAVE_DECIDED": { "enabled": false,
 *                                                      "channel": "EMAIL",
 *                                                      "when": "IMMEDIATELY" } } }
 *
 * The membership row is the ONE place that says "this user belongs to this
 * tenant", so a preference is tenant-scoped and user-scoped by construction -
 * the same row carries the roles and the bindings. The `scopes` column is a
 * free-form bag that no other code writes into, and the access-scope reader
 * (`tenancy/scope.ts`) only looks at `entityIds` / `entityId` / `entities` /
 * `employeeId` inside it, so a preference key cannot widen anybody's reach.
 *
 * A dedicated `notification_preferences` table is the right home for this
 * once the preferences grow (per-category defaults, quiet hours, a digest
 * table); until then the membership row carries it without a migration.
 */
import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { DatabaseService } from '../db/database.service.js';
import { NOTIFICATION_CHANNELS, type NotificationChannel } from './notification-transport.js';
import {
  NOTIFICATION_CATEGORIES,
  NOTIFICATION_TEMPLATES,
  type NotificationCategory,
} from './notification-templates.js';

/**
 * WHEN a message may go out.
 *
 *   IMMEDIATELY - as soon as the event happens.
 *   DAILY       - in the next daily slot (09:00 IST), not before.
 *
 * There is no third option on purpose: a timer that fires at 3am is not a
 * preference, it is a bug with a schedule.
 */
export const NOTIFICATION_TIMINGS = ['IMMEDIATELY', 'DAILY'] as const;
export type NotificationTiming = (typeof NOTIFICATION_TIMINGS)[number];

/** The human words for a timing, for a screen. */
export const NOTIFICATION_TIMING_LABELS: Record<NotificationTiming, string> = {
  IMMEDIATELY: 'As soon as it happens',
  DAILY: 'Once a day (9:00 am IST)',
};

/** The human words for a channel, for a screen. */
export const NOTIFICATION_CHANNEL_LABELS: Record<NotificationChannel, string> = {
  EMAIL: 'Email',
  WHATSAPP: 'WhatsApp',
  SMS: 'SMS',
};

export interface NotificationPreference {
  category: NotificationCategory;
  /** False means "do not tell me about this". */
  enabled: boolean;
  channel: NotificationChannel;
  when: NotificationTiming;
}

/** The preference as a screen reads it: the values plus their words. */
export interface NotificationPreferenceView extends NotificationPreference {
  label: string;
  description: string;
  channelLabel: string;
  whenLabel: string;
}

export interface NotificationPreferenceChange {
  category: NotificationCategory;
  enabled?: boolean;
  channel?: NotificationChannel;
  when?: NotificationTiming;
}

const DEFAULT_PREFERENCE: Omit<NotificationPreference, 'category'> = {
  enabled: true,
  channel: 'EMAIL',
  when: 'IMMEDIATELY',
};

/** The key the preferences live under inside `memberships.scopes`. */
const SCOPE_KEY = 'notifications';

function isCategory(value: unknown): value is NotificationCategory {
  return typeof value === 'string' && (NOTIFICATION_CATEGORIES as readonly string[]).includes(value);
}

@Injectable()
export class NotificationPreferencesService {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  /**
   * The preferences of one person.
   *
   * A person with no membership row has no preferences - the defaults. That
   * is honest: there is nowhere to store them, and inventing a row for a user
   * who has no binding would give a user a membership they were not given.
   */
  async read(tenantId: string, userId: string): Promise<NotificationPreference[]> {
    return this.db.withTenant(tenantId, async (client) => {
      const row = await client.query<{ scopes: unknown }>(
        `SELECT scopes FROM memberships WHERE tenant_id = $1 AND user_id = $2`,
        [tenantId, userId],
      );
      const stored = readStored(row.rows[0]?.scopes);
      return NOTIFICATION_CATEGORIES.map((category) => ({
        category,
        ...DEFAULT_PREFERENCE,
        ...(stored[category] ?? {}),
      }));
    });
  }

  /**
   * Change the preferences of one person.
   *
   * The whole set is written in ONE transaction and in ONE statement, so a
   * reader never sees half of a change. The row is locked for the write, so
   * two simultaneous changes do not lose one of them.
   */
  async write(
    tenantId: string,
    userId: string,
    changes: NotificationPreferenceChange[],
  ): Promise<NotificationPreference[]> {
    for (const change of changes) {
      if (!isCategory(change.category)) {
        throw new BadRequestException(
          `unknown notification category "${String(change.category)}"`,
        );
      }
      if (change.channel !== undefined && !NOTIFICATION_CHANNELS.includes(change.channel)) {
        throw new BadRequestException(
          `channel must be one of: ${NOTIFICATION_CHANNELS.join(', ')}`,
        );
      }
      if (change.when !== undefined && !NOTIFICATION_TIMINGS.includes(change.when)) {
        throw new BadRequestException(
          `when must be one of: ${NOTIFICATION_TIMINGS.join(', ')}`,
        );
      }
    }

    return this.db.withTenant(tenantId, async (client) => {
      const existing = await client.query<{ scopes: unknown }>(
        `SELECT scopes FROM memberships WHERE tenant_id = $1 AND user_id = $2 FOR UPDATE`,
        [tenantId, userId],
      );
      const row = existing.rows[0];
      if (!row) {
        throw new BadRequestException(
          'this account has no membership in this tenant, so it has no notification preferences to change',
        );
      }
      const scopes = (row.scopes && typeof row.scopes === 'object' ? row.scopes : {}) as Record<string, unknown>;
      const stored = readStored(row.scopes);
      const merged: Record<string, unknown> = { ...stored };
      for (const change of changes) {
        const current = merged[change.category] ?? {};
        merged[change.category] = {
          ...current,
          ...(change.enabled === undefined ? {} : { enabled: change.enabled }),
          ...(change.channel === undefined ? {} : { channel: change.channel }),
          ...(change.when === undefined ? {} : { when: change.when }),
        };
      }
      await client.query(
        `UPDATE memberships SET scopes = $3::jsonb WHERE tenant_id = $1 AND user_id = $2`,
        [tenantId, userId, JSON.stringify({ ...scopes, [SCOPE_KEY]: merged })],
      );
      return NOTIFICATION_CATEGORIES.map((category) => ({
        category,
        ...DEFAULT_PREFERENCE,
        ...(merged[category] ?? {}),
      }));
    });
  }

  /** The preferences as a screen reads them: the values and their words. */
  toView(preferences: NotificationPreference[]): NotificationPreferenceView[] {
    return preferences.map((preference) => {
      const template = NOTIFICATION_TEMPLATES[preference.category];
      return {
        ...preference,
        label: template?.label ?? preference.category,
        description: template?.description ?? '',
        channelLabel: NOTIFICATION_CHANNEL_LABELS[preference.channel] ?? preference.channel,
        whenLabel: NOTIFICATION_TIMING_LABELS[preference.when] ?? preference.when,
      };
    });
  }
}

/**
 * The stored preferences, read out of the free-form scopes bag.
 *
 * A stored value that is not understood is IGNORED, not obeyed: a hand-edited
 * row with `channel: "CARRIER_PIGEON"` must not become a channel the outbox
 * cannot send on.
 */
function readStored(scopes: unknown): Record<string, Partial<NotificationPreference>> {
  const out: Record<string, Partial<NotificationPreference>> = {};
  if (!scopes || typeof scopes !== 'object') return out;
  const bag = (scopes as Record<string, unknown>)[SCOPE_KEY];
  if (!bag || typeof bag !== 'object') return out;
  for (const [category, value] of Object.entries(bag as Record<string, unknown>)) {
    if (!isCategory(category) || !value || typeof value !== 'object') continue;
    const entry = value as Record<string, unknown>;
    const partial: Partial<NotificationPreference> = {};
    if (typeof entry.enabled === 'boolean') partial.enabled = entry.enabled;
    if (typeof entry.channel === 'string' && NOTIFICATION_CHANNELS.includes(entry.channel as NotificationChannel)) {
      partial.channel = entry.channel as NotificationChannel;
    }
    if (typeof entry.when === 'string' && NOTIFICATION_TIMINGS.includes(entry.when as NotificationTiming)) {
      partial.when = entry.when as NotificationTiming;
    }
    out[category] = partial;
  }
  return out;
}
