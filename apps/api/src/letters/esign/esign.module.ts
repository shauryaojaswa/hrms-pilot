/**
 * THE INJECTION POINT FOR THE eSign SEAM (design §5(e)).
 *
 * The same shape as the verification seam, and the same fail-closed rule:
 *
 *   * `ESIGN_PROVIDER` unset          -> the noop, which signs nothing;
 *   * `ESIGN_PROVIDER` set to a name that is NOT registered -> the process
 *     REFUSES TO START.
 *
 * The second case is the important one. A deployment that names a provider
 * this build does not have must fail loudly, because the alternative - fall
 * back to the noop - would let a deployment believe it produces signed
 * letters when it produces tamper-evident records and nothing else.
 *
 * The registry is EMPTY, on purpose: no provider is licensed, no API is
 * linked and no contract has been made with anyone. Adding one is a single
 * line in the map below, and nothing else moves.
 */
import { Module } from '@nestjs/common';
import { NoopEsign, type EsignProvider } from './esign-provider.js';

/** The injection token. */
export const ESIGN_PROVIDER = 'ESIGN_PROVIDER';

/** The name of the provider a deployment asked for. */
export const ESIGN_PROVIDER_ENV = 'ESIGN_PROVIDER';

export type EsignProviderFactory = () => EsignProvider;

/**
 * The registered providers.
 *
 * EMPTY. The map is here so that adding a licensed provider is a single
 * line and nothing else moves.
 */
const PROVIDERS: Record<string, EsignProviderFactory> = {};

/** Register a licensed provider adapter under its name. */
export function registerEsignProvider(name: string, factory: EsignProviderFactory): void {
  const key = String(name ?? '').trim();
  if (!key) throw new Error('an eSign provider must be registered under a name');
  PROVIDERS[key] = factory;
}

/** The names that are registered - empty today. */
export function registeredEsignProviders(): string[] {
  return Object.keys(PROVIDERS).sort();
}

/** The provider this build will use. Fail-closed. */
export function esignProviderFactory(): EsignProvider {
  const requested = String(process.env[ESIGN_PROVIDER_ENV] ?? '').trim();
  if (!requested) return new NoopEsign();
  const factory = PROVIDERS[requested];
  if (!factory) {
    throw new Error(
      `${ESIGN_PROVIDER_ENV} names '${requested}', which is not a registered eSign provider ` +
        `in this build (registered: ${registeredEsignProviders().join(', ') || 'none'}). ` +
        'Refusing to start: a deployment that believes it produces signed letters must not fall back ' +
        'to an adapter that signs nothing.',
    );
  }
  return factory();
}

@Module({
  providers: [{ provide: ESIGN_PROVIDER, useFactory: esignProviderFactory }],
  exports: [ESIGN_PROVIDER],
})
export class EsignModule {}
