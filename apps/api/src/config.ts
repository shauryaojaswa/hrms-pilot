/**
 * Runtime configuration. Production overrides come from the environment
 * (ECS task definition + Secrets Manager). There is NO safe default for
 * production: a deployed container must be explicitly configured.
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
  /**
   * The most employees one in-process statutory export may carry.
   *
   * The export loads a run's statements, its money lines WITH their traces,
   * and the frozen input snapshot into memory and builds the file there. The
   * cost per employee is therefore a constant, and the file itself is a
   * second copy. Above this the export is refused with a clear message
   * instead of taking the API task down - and the way out is the worker,
   * which streams the file to disk (ADR-011).
   */
  maxExportEmployees: number;
}

function isProduction(env: NodeJS.ProcessEnv): boolean {
  return env.NODE_ENV === 'production' || env.DEPLOYMENT === 'production';
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const prod = isProduction(env);

  const owner = env.DATABASE_URL;
  const app = env.APP_DATABASE_URL;
  const portRaw = env.PORT;
  const poolRaw = env.PG_POOL_MAX;
  const authRaw = env.AUTH_MODE;

  if (prod) {
    const missing: string[] = [];
    if (!owner) missing.push('DATABASE_URL');
    if (!app) missing.push('APP_DATABASE_URL');
    if (portRaw === undefined || portRaw === '') missing.push('PORT');
    if (poolRaw === undefined || poolRaw === '') missing.push('PG_POOL_MAX');
    if (authRaw === undefined || authRaw === '') missing.push('AUTH_MODE');
    if (authRaw !== undefined && authRaw !== '' && authRaw !== 'jwt') missing.push('AUTH_MODE (must be jwt)');
    if (!env.COGNITO_USER_POOL_ID) missing.push('COGNITO_USER_POOL_ID');
    if (!env.COGNITO_CLIENT_ID) missing.push('COGNITO_CLIENT_ID');
    // The hosted UI needs its domain, the callback needs the API's public
    // URL, the web app needs to know where to send the browser back to, and
    // the session cookie needs a secret to sign with. None of them has a
    // safe default in production.
    if (!env.COGNITO_DOMAIN) missing.push('COGNITO_DOMAIN');
    if (!env.API_PUBLIC_URL) missing.push('API_PUBLIC_URL');
    if (!env.WEB_APP_URL) missing.push('WEB_APP_URL');
    if (!env.SESSION_SECRET) missing.push('SESSION_SECRET');
    // The key that encrypts the statutory identifiers at rest: without it the
    // API must not start, because the alternative is plain text.
    if (!env.HRMS_IDENTIFIER_ENCRYPTION_KEY) missing.push('HRMS_IDENTIFIER_ENCRYPTION_KEY');
    if (!env.COOKIE_DOMAIN) missing.push('COOKIE_DOMAIN');
    if (!env.S3_BUCKET) missing.push('S3_BUCKET (or equivalent S3 bucket var)');
    if (!env.AWS_REGION) missing.push('AWS_REGION');
    if (!env.CORS_ORIGINS) missing.push('CORS_ORIGINS');
    if (missing.length > 0) {
      throw new Error(`Missing required production configuration: ${missing.join(', ')}`);
    }
  }

  let authMode: 'dev' | 'jwt';
  if (authRaw === 'jwt') authMode = 'jwt';
  else if (authRaw === 'dev') authMode = 'dev';
  else if (authRaw === undefined || authRaw === '') {
    if (prod) throw new Error('AUTH_MODE is required in production');
    authMode = 'dev';
  } else {
    throw new Error(`AUTH_MODE must be 'dev' or 'jwt', got '${authRaw}'`);
  }

  if (prod && authMode !== 'jwt') {
    throw new Error('Dev auth (AUTH_MODE=dev) is not allowed when NODE_ENV=production');
  }

  // S3 bucket env name: code reads S3_BUCKET; allow S3_BUCKET_NAME alias.
  const s3Bucket = env.S3_BUCKET ?? env.S3_BUCKET_NAME;
  if (prod && !s3Bucket) {
    // already caught above, but keep guard
    throw new Error('Missing required production configuration: S3 bucket');
  }

  return {
    port: Number(portRaw ?? 3000),
    ownerDatabaseUrl: owner ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms',
    appDatabaseUrl: app ?? 'postgres://hrms_app:hrms_app_dev_only@localhost:55432/hrms',
    authMode,
    poolMax: Number(poolRaw ?? 50),
    maxExportEmployees: Number(env.HRMS_MAX_EXPORT_EMPLOYEES ?? 2000),
  };
}