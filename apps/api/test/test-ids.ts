/**
 * Deterministic, per-file user ids for the test suite.
 *
 * WHY THIS EXISTS
 *
 * `users.id` is globally unique - it is the primary key of a table that is
 * NOT tenant-scoped. Every test file used the same handful of fixed ids
 * ('11111111-1111-4111-8111-111111111111' and friends) and inserted them with
 * `ON CONFLICT (id) DO NOTHING`. Two test files running at the same time
 * therefore interfered in three ways, all of them invisible until a suite ran
 * with a file in flight:
 *
 *   1. The second file's user insert was silently ignored, so the row still
 *      pointed at the FIRST file's tenant. A membership row for the second
 *      file's tenant then pointed at a user that belonged to another tenant,
 *      and the scope resolution found nothing.
 *   2. When the first file purged its tenant, the user row went with it - and
 *      the second file's audit rows, which name the actor id, were left
 *      pointing at a user that no longer existed.
 *   3. The suite's result depended on which file happened to run first.
 *
 * Deriving the id from the TENANT id makes every file's users its own: two
 * files have different tenants, so they have different users, and the whole
 * class of interference disappears.
 */

/**
 * A user id derived from the tenant and a slot number.
 *
 * The result is a valid uuid whose last twelve hex digits are the slot, so
 * two slots in the same file are different users and two files are different
 * users.
 */
export function testUserId(tenantId: string, slot = 1): string {
  const hex = tenantId.replace(/-/g, '').toLowerCase();
  const tail = (hex + slot.toString(16).padStart(12, '0')).slice(-32);
  return [
    tail.slice(0, 8),
    tail.slice(8, 12),
    `4${tail.slice(13, 16)}`,
    `8${tail.slice(17, 20)}`,
    tail.slice(20, 32),
  ].join('-');
}
