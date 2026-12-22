/**
 * A tenant removed while the reminder sweep is running is NOT a sweep error.
 *
 * The sweep is cross-tenant: it lists tenants with work waiting, then opens a
 * tenant transaction per tenant and asks the dispatcher to queue messages
 * (each dispatch uses its own tenant transactions). If the tenant is deleted
 * between those steps - as another test file's cleanup does, and as an
 * administrative purge can in production - the outbox insert fails the tenant
 * foreign key. That failure says "there is no tenant left to remind", not "the
 * reminder was not delivered". Every other failure must still be counted and
 * reported through onError.
 */
import { describe, expect, it } from 'vitest';
import type { NotificationDispatcher } from '../../src/notifications/notification-dispatcher.js';
import {
  sweepNotificationReminders,
  type SweepDb,
} from '../../src/notifications/notification-producers.js';

function fakeDb(tenantExists: () => boolean): SweepDb {
  return {
    pool: {
      query: async () => ({ rows: [{ sweep_tenant_id: 'tenant-1' }] }),
    },
    withTenant: async <T>(
      _tenantId: string,
      fn: (client: {
        query: (sql: string) => Promise<{ rows: unknown[]; rowCount: number }>;
      }) => Promise<T>,
    ): Promise<T> =>
      fn({
        query: async (sql: string) => {
          if (sql.includes('SELECT 1 FROM tenants')) {
            return { rows: tenantExists() ? [{ '?column?': 1 }] : [], rowCount: 0 };
          }
          if (sql.includes('FROM tenant_settings')) {
            return { rows: [], rowCount: 0 };
          }
          if (sql.includes('FROM memberships')) {
            return {
              rows: [
                {
                  user_id: 'user-1',
                  employee_id: 'employee-1',
                  full_name: 'Anita Desai',
                  date_of_joining: '2024-04-01',
                  document_type: 'PAN',
                  label: 'PAN',
                },
              ],
              rowCount: 1,
            };
          }
          return { rows: [], rowCount: 0 };
        },
      }),
  } as unknown as SweepDb;
}

const FK_ERROR = Object.assign(
  new Error('insert or update on table "notifications" violates foreign key constraint'),
  { code: '23503' },
);

describe('reminder sweep and a tenant that vanishes mid-sweep', () => {
  it('skips the deleted tenant without counting an error', async () => {
    let reported = 0;
    const dispatcher = {
      dispatch: async () => {
        throw FK_ERROR;
      },
    } as unknown as NotificationDispatcher;

    const result = await sweepNotificationReminders(dispatcher, fakeDb(() => false), {
      onError: () => {
        reported += 1;
      },
    });

    expect(result).toEqual({
      tenants: 1,
      closingMessages: 0,
      documentMessages: 0,
      vanishedTenants: 1,
      errors: 0,
    });
    expect(reported).toBe(0);
  });

  it('still counts an error when the tenant exists', async () => {
    const seen: string[] = [];
    const dispatcher = {
      dispatch: async () => {
        throw FK_ERROR;
      },
    } as unknown as NotificationDispatcher;

    const result = await sweepNotificationReminders(dispatcher, fakeDb(() => true), {
      onError: (tenantId) => {
        seen.push(tenantId);
      },
    });

    expect(result).toEqual({
      tenants: 1,
      closingMessages: 0,
      documentMessages: 0,
      vanishedTenants: 0,
      errors: 1,
    });
    expect(seen).toEqual(['tenant-1']);
  });

  it('queues the missing-document reminder normally', async () => {
    const dispatcher = {
      dispatch: async () => ({
        queued: true,
        reason: null,
        notificationId: 'n-1',
        deduplicated: false,
        channel: 'EMAIL',
        when: 'IMMEDIATELY',
      }),
    } as unknown as NotificationDispatcher;

    const result = await sweepNotificationReminders(dispatcher, fakeDb(() => true));

    expect(result).toEqual({
      tenants: 1,
      closingMessages: 0,
      documentMessages: 1,
      vanishedTenants: 0,
      errors: 0,
    });
  });
});
