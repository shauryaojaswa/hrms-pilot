/**
 * THE INJECTION POINT (design §4.5).
 *
 * `IDENTITY_VERIFIER` is the token every caller resolves. What sits behind it
 * today is `NoopVerifier`, and nothing else.
 *
 * THE REGISTRY IS EMPTY, ON PURPOSE
 *
 * A licensed provider arrives as `apps/api/src/verification/providers/<name>.ts`
 * implementing `IdentityVerifier`, is registered in the map below, and reads
 * its credentials from the environment or Secrets Manager. Nothing in the
 * documents module, the UI or the schema changes when it does.
 *
 * Until then:
 *
 *   * `IDENTITY_VERIFIER_PROVIDER` unset  -> the noop, which verifies nothing;
 *   * `IDENTITY_VERIFIER_PROVIDER` set to a name that is NOT registered ->
 *     the process REFUSES TO START.
 *
 * The second case is the important one. A deployment that names a provider
 * this build does not have must fail loudly, because the alternative - fall
 * back to the noop - would let a deployment believe it verifies identities
 * when it verifies nothing at all. A configuration error must not become a
 * silent downgrade.
 *
 * The noop creates no job, opens no connection and schedules nothing: there
 * is nothing to poll.
 */
import { Module } from '@nestjs/common';
import { NoopVerifier } from './noop-verifier.js';
import type { IdentityVerifier } from './identity-verifier.js';

/** The injection token. */
export const IDENTITY_VERIFIER = 'IDENTITY_VERIFIER';

/** The name of the provider a deployment asked for. */
export const IDENTITY_VERIFIER_PROVIDER_ENV = 'IDENTITY_VERIFIER_PROVIDER';

export type IdentityVerifierFactory = () => IdentityVerifier;

/**
 * The registered providers.
 *
 * EMPTY. There is no provider in this repository: no API is linked, no
 * credential exists, and no contract with anyone has been made. The map is
 * here so that adding one is a single line and nothing else moves.
 */
const PROVIDERS: Record<string, IdentityVerifierFactory> = {};

/** Register a licensed provider adapter under its name. */
export function registerIdentityVerifier(name: string, factory: IdentityVerifierFactory): void {
  const key = String(name ?? '').trim();
  if (!key) throw new Error('an identity verifier must be registered under a name');
  PROVIDERS[key] = factory;
}

/** The names that are registered - empty today. */
export function registeredIdentityVerifiers(): string[] {
  return Object.keys(PROVIDERS).sort();
}

/**
 * The verifier this build will use.
 *
 * Fail-closed: a deployment that names a provider this build does not have
 * gets an error, not a noop.
 */
export function identityVerifierFactory(): IdentityVerifier {
  const requested = String(process.env[IDENTITY_VERIFIER_PROVIDER_ENV] ?? '').trim();
  if (!requested) return new NoopVerifier();
  const factory = PROVIDERS[requested];
  if (!factory) {
    throw new Error(
      `${IDENTITY_VERIFIER_PROVIDER_ENV} names '${requested}', which is not a registered identity verifier ` +
        `in this build (registered: ${registeredIdentityVerifiers().join(', ') || 'none'}). ` +
        'Refusing to start: a deployment that believes it verifies identities must not fall back to an adapter that verifies nothing.',
    );
  }
  return factory();
}

@Module({
  providers: [{ provide: IDENTITY_VERIFIER, useFactory: identityVerifierFactory }],
  exports: [IDENTITY_VERIFIER],
})
export class VerificationModule {}
