import { describe, expect, it, beforeAll } from 'vitest';
import { generateKeyPair, SignJWT } from 'jose';
import type { KeyLike } from 'jose';
import { AuthService, UnauthorizedError } from '../../src/auth/auth.service.js';
import { contextFromClaims } from '../../src/auth/tenant-claims.js';
import { loadCognitoConfig } from '../../src/auth/cognito-verifier.js';
import { loadConfig } from '../../src/config.js';

process.env.AUTH_MODE = 'jwt';
process.env.COGNITO_USER_POOL_ID = 'ap-south-1_testpool';
process.env.COGNITO_CLIENT_ID = 'client123';
process.env.COGNITO_ISSUER = 'https://issuer.example.com';

const TENANT = '550e8400-e29b-41d4-a716-446655440000';
const USER = '123e4567-e89b-12d3-a456-426614174000';

describe('contextFromClaims', () => {
  it('accepts well-formed claims', () => {
    const ctx = contextFromClaims({
      sub: USER,
      'custom:tenant_id': TENANT,
      'custom:roles': ['payroll.run', 'payroll.approve'],
    });
    expect(ctx).toEqual({
      tenantId: TENANT,
      userId: USER,
      roles: ['payroll.run', 'payroll.approve'],
      // The scope: a user may be bound to an employee or to a legal entity.
      employeeId: null,
      entityIds: null,
      // A verified token names a TENANT USER. It never names a self
      // principal: the employee a self-service request acts on is resolved
      // from the membership, inside the tenant, by the self principal guard.
      actorKind: 'TENANT_USER',
      selfEmployeeId: null,
    });
  });

  it('rejects non-uuid tenant', () => {
    expect(contextFromClaims({ sub: USER, 'custom:tenant_id': 'not-uuid', 'custom:roles': [] })).toBeNull();
  });

  it('rejects missing sub', () => {
    expect(contextFromClaims({ 'custom:tenant_id': TENANT })).toBeNull();
  });

  it('parses roles from comma-separated string', () => {
    const ctx = contextFromClaims({ sub: USER, 'custom:tenant_id': TENANT, 'custom:roles': 'payroll.run, payroll.approve' });
    expect(ctx?.roles).toEqual(['payroll.run', 'payroll.approve']);
  });

  it('parses roles from JSON array string', () => {
    const ctx = contextFromClaims({ sub: USER, 'custom:tenant_id': TENANT, 'custom:roles': '["a","b"]' });
    expect(ctx?.roles).toEqual(['a', 'b']);
  });

  it('ignores malformed roles claim', () => {
    const ctx = contextFromClaims({ sub: USER, 'custom:tenant_id': TENANT, 'custom:roles': 42 });
    expect(ctx?.roles).toEqual([]);
  });
});

describe('AuthService.verify', () => {
  let privateKey: KeyLike;
  let publicKey: KeyLike;

  beforeAll(async () => {
    const kp = await generateKeyPair('RS256');
    privateKey = kp.privateKey as KeyLike;
    publicKey = kp.publicKey as KeyLike;
  });

  function makeService() {
    const config = loadCognitoConfig();
    const keySet = (async () => publicKey) as unknown as (p?: unknown, t?: unknown) => Promise<unknown>;
    return new AuthService(config, keySet as never, 'jwt');
  }

  async function signToken(claims: Record<string, unknown>) {
    return new SignJWT(claims as never)
      .setProtectedHeader({ alg: 'RS256' })
      .setIssuer(process.env.COGNITO_ISSUER!)
      .setExpirationTime('1h')
      .sign(privateKey);
  }

  it('rejects missing header', async () => {
    const svc = makeService();
    await expect(svc.verify(undefined)).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it('rejects non-Bearer header', async () => {
    const svc = makeService();
    await expect(svc.verify('Basic abc')).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it('rejects invalid token shape', async () => {
    const svc = makeService();
    await expect(svc.verify('Bearer not.a.jwt')).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it('rejects wrong issuer', async () => {
    const svc = makeService();
    const token = await new SignJWT({
      sub: USER,
      'custom:tenant_id': TENANT,
      'custom:roles': [],
      client_id: 'client123',
    })
      .setProtectedHeader({ alg: 'RS256' })
      .setIssuer('https://evil.example.com')
      .setExpirationTime('1h')
      .sign(privateKey);
    await expect(svc.verify(`Bearer ${token}`)).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it('accepts valid token', async () => {
    const svc = makeService();
    const token = await signToken({
      sub: USER,
      'custom:tenant_id': TENANT,
      'custom:roles': 'payroll.run,payroll.approve',
      client_id: 'client123',
    });
    const ctx = await svc.verify(`Bearer ${token}`);
    expect(ctx).toEqual({
      tenantId: TENANT,
      userId: USER,
      roles: ['payroll.run', 'payroll.approve'],
      // The scope: a user may be bound to an employee or to a legal entity.
      employeeId: null,
      entityIds: null,
      // A verified token names a TENANT USER, and only that.
      actorKind: 'TENANT_USER',
      selfEmployeeId: null,
    });
  });
});

describe('production refuses dev auth', () => {
  it('throws when AUTH_MODE=dev and NODE_ENV=production', () => {
    expect(() =>
      loadConfig({
        NODE_ENV: 'production',
        AUTH_MODE: 'dev',
        DATABASE_URL: 'postgres://x',
        APP_DATABASE_URL: 'postgres://y',
        PORT: '3000',
        PG_POOL_MAX: '10',
        COGNITO_USER_POOL_ID: 'ap-south-1_pool',
        COGNITO_CLIENT_ID: 'client',
        S3_BUCKET: 'bucket',
        AWS_REGION: 'ap-south-1',
        CORS_ORIGINS: 'https://app.example.com',
      } as any),
    ).toThrow();
  });

  it('dev-header path is closed in jwt mode (missing header rejected)', async () => {
    const svc = new (await import('../../src/auth/auth.service.js')).AuthService(
      loadCognitoConfig(),
      undefined,
      'jwt',
    );
    await expect(svc.verify(undefined)).rejects.toBeInstanceOf(
      (await import('../../src/auth/auth.service.js')).UnauthorizedError,
    );
  });
});
