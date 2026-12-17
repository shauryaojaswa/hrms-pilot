/**
 * Runtime configuration. Every value has a safe local default; production
 * overrides come from the environment (ECS task definition → Secrets Manager).
 */
export interface AppConfig {
  port: number;
  /** Owner/migration role — used ONLY for platform operations (provisioning, seeding). */
  ownerDatabaseUrl: string;
  /** Runtime role — NOBYPASSRLS, subject to row-level security on every table. */
  appDatabaseUrl: string;
  /**
   * 'dev'  → tenant id and user id come from x-tenant-id / x-user-id headers.
   * 'jwt'  → tenant id and user id come from a verified Cognito JWT.
   */
  authMode: 'dev' | 'jwt';
  poolMax: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const owner =
    env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
  const app =
    env.APP_DATABASE_URL ?? 'postgres://hrms_app:hrms_app_dev_only@localhost:55432/hrms';
  return {
    port: Number(env.PORT ?? 3000),
    ownerDatabaseUrl: owner,
    appDatabaseUrl: app,
    authMode: env.AUTH_MODE === 'jwt' ? 'jwt' : 'dev',
    poolMax: Number(env.PG_POOL_MAX ?? 10),
  };
}
