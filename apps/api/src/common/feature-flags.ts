/**
 * Tenant feature flags.
 *
 * Some outputs are ready for use and some are not: a statutory file whose
 * layout has never been validated against the portal must not be able to
 * move money, and a bank file must not be sent until the bank has confirmed
 * the format. The flags are per tenant and OFF by default - a tenant turns
 * one on when the format has been validated, and the product says so.
 */
import type pg from 'pg';

export const FEATURE = {
  /** The bank has confirmed the file layout: the file may be sent. */
  bankPayment: 'bank_payment',
  /** The portal has confirmed the file layout: the filing may be made. */
  statutoryFiling: 'statutory_filing',
} as const;

/**
 * Is the feature switched on for this tenant?
 *
 * A missing flag is OFF. A flag that is not a boolean is OFF as well: a
 * half-written flag must not switch money on.
 */
export async function tenantHasFeature(
  client: pg.PoolClient,
  tenantId: string,
  feature: string,
): Promise<boolean> {
  const { rows } = await client.query<{ feature_flags: Record<string, unknown> }>(
    `SELECT feature_flags FROM tenants WHERE id = $1`,
    [tenantId],
  );
  const flags = rows[0]?.feature_flags ?? {};
  return flags[feature] === true;
}
