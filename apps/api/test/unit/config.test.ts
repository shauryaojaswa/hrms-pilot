import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';

/** A production environment with every required variable present. */
const COMPLETE = {
  NODE_ENV: 'production',
  AUTH_MODE: 'jwt',
  DATABASE_URL: 'postgres://x',
  APP_DATABASE_URL: 'postgres://y',
  PORT: '3000',
  PG_POOL_MAX: '10',
  COGNITO_USER_POOL_ID: 'ap-south-1_pool',
  COGNITO_CLIENT_ID: 'client',
  COGNITO_DOMAIN: 'https://hrms.auth.ap-south-1.amazoncognito.com',
  API_PUBLIC_URL: 'https://api.hrms.example.com',
  WEB_APP_URL: 'https://hrms.example.com',
  SESSION_SECRET: 'a-secret-from-secrets-manager',
  HRMS_IDENTIFIER_ENCRYPTION_KEY: 'b'.repeat(64),
  COOKIE_DOMAIN: '.hrms.example.com',
  S3_BUCKET: 'bucket',
  AWS_REGION: 'ap-south-1',
  CORS_ORIGINS: 'https://app.example.com',
} as any;

describe('loadConfig production fail-closed', () => {
  it('refuses dev auth in production', () => {
    expect(() => loadConfig({ ...COMPLETE, AUTH_MODE: 'dev' })).toThrow();
  });

  it('refuses missing required production var', () => {
    // APP_DATABASE_URL missing
    const { APP_DATABASE_URL, ...without } = COMPLETE;
    expect(() => loadConfig(without)).toThrow();
  });

  it('refuses to start without a session secret', () => {
    // A published fallback secret would let anyone forge a session cookie.
    const { SESSION_SECRET, ...without } = COMPLETE;
    expect(() => loadConfig(without)).toThrow(/SESSION_SECRET/);
  });

  it('refuses to start without the hosted UI domain', () => {
    const { COGNITO_DOMAIN, ...without } = COMPLETE;
    expect(() => loadConfig(without)).toThrow(/COGNITO_DOMAIN/);
  });

  it('refuses to start without the identifier encryption key', () => {
    // Without it the statutory identifiers would have to be stored in plain
    // text, so the process must not start.
    const { HRMS_IDENTIFIER_ENCRYPTION_KEY, ...without } = COMPLETE;
    void HRMS_IDENTIFIER_ENCRYPTION_KEY;
    expect(() => loadConfig(without)).toThrow(/HRMS_IDENTIFIER_ENCRYPTION_KEY/);
  });

  it('refuses to start without the cookie domain', () => {
    // The web app and the API live on sibling hosts: without a shared parent
    // domain the web app never sees the session cookie.
    const { COOKIE_DOMAIN, ...without } = COMPLETE;
    expect(() => loadConfig(without)).toThrow(/COOKIE_DOMAIN/);
  });

  it('accepts fully configured production', () => {
    const cfg = loadConfig(COMPLETE);
    expect(cfg.authMode).toBe('jwt');
  });

  it('dev header path closed when AUTH_MODE=jwt', () => {
    const cfg = loadConfig({ AUTH_MODE: 'jwt' } as any);
    expect(cfg.authMode).toBe('jwt');
  });
});
