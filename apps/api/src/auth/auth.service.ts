import {
  type CognitoClaims as CognitoClaimsType,
  type CognitoConfig,
  type JwksResolver,
  type KeySet,
  loadCognitoConfig,
  UnauthorizedError,
  verifyCognitoToken,
} from './cognito-verifier.js';
import { contextFromClaims } from './tenant-claims.js';
import { loadConfig } from '../config.js';
import type { TenantContext } from '../tenancy/tenant-context.js';

export { UnauthorizedError };

export class AuthService {
  private readonly authMode: 'dev' | 'jwt';

  constructor(
    private readonly config: CognitoConfig = loadCognitoConfig(),
    private readonly resolver?: JwksResolver | KeySet,
    authMode?: 'dev' | 'jwt',
  ) {
    this.authMode = authMode ?? loadConfig().authMode;
  }

  async verify(authorizationHeader: string | undefined): Promise<TenantContext | null> {
    if (this.authMode === 'dev') return null;

    const token = extractBearer(authorizationHeader);
    const claims = await verifyCognitoToken(token, this.config, this.resolver ?? missingResolver);

    const ctx = contextFromClaims({
      sub: claims.sub,
      'custom:tenant_id': claims['custom:tenant_id'],
      'custom:roles': claims['custom:roles'],
    });
    if (!ctx) {
      throw new UnauthorizedError('invalid_claims');
    }
    return ctx;
  }

  async verifyTokenRaw(token: string, config?: CognitoConfig): Promise<CognitoClaimsType> {
    const cfg = config ?? this.config;
    const resolver = this.resolver ?? missingResolver;
    return verifyCognitoToken(token, cfg, resolver);
  }
}

function extractBearer(header: string | undefined): string {
  if (typeof header !== 'string' || header.length === 0) {
    throw new UnauthorizedError('missing_header');
  }
  const parts = header.trim().split(/\s+/);
  if (parts.length !== 2 || parts[0] !== 'Bearer' || !parts[1]) {
    throw new UnauthorizedError('invalid_scheme');
  }
  return parts[1];
}

const missingResolver: JwksResolver = {
  getKeySet() {
    throw new UnauthorizedError('no_jwks_resolver');
  },
};
