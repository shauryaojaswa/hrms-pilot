import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';

describe('loadConfig production fail-closed', () => {
  it('refuses dev auth in production', () => {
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

  it('refuses missing required production var', () => {
    expect(() =>
      loadConfig({
        NODE_ENV: 'production',
        AUTH_MODE: 'jwt',
        DATABASE_URL: 'postgres://x',
        // APP_DATABASE_URL missing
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

  it('accepts fully configured production', () => {
    const cfg = loadConfig({
      NODE_ENV: 'production',
      AUTH_MODE: 'jwt',
      DATABASE_URL: 'postgres://x',
      APP_DATABASE_URL: 'postgres://y',
      PORT: '3000',
      PG_POOL_MAX: '10',
      COGNITO_USER_POOL_ID: 'ap-south-1_pool',
      COGNITO_CLIENT_ID: 'client',
      S3_BUCKET: 'bucket',
      AWS_REGION: 'ap-south-1',
      CORS_ORIGINS: 'https://app.example.com',
    } as any);
    expect(cfg.authMode).toBe('jwt');
  });

  it('dev header path closed when AUTH_MODE=jwt', () => {
    const cfg = loadConfig({ AUTH_MODE: 'jwt' } as any);
    expect(cfg.authMode).toBe('jwt');
  });
});