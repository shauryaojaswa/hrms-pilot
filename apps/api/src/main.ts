import 'reflect-metadata';
import express from 'express';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import { loadConfig } from './config.js';
import { log, requestLoggingMiddleware } from './common/logging.js';
import { trustOneProxyHop } from './common/proxy.js';
import { rateLimitMiddleware } from './ratelimit/rate-limit.middleware.js';
import { RateLimitService } from './ratelimit/rate-limit.service.js';

async function bootstrap(): Promise<void> {
  const config = loadConfig();
  // The body parsers are ours: Nest's default JSON limit is 100 kB, and a
  // 200-employee import is ~600 kB. A file that is too big must be a 413,
  // not a 500 that looks like a broken server.
  const app = await NestFactory.create(AppModule, {
    logger: ['error', 'warn', 'log'],
    bodyParser: false,
  });
  // The client address, not the load balancer's: see common/proxy.ts.
  trustOneProxyHop(app);
  // Request logging: one JSON line per completed request, with request id echoed.
  app.use(requestLoggingMiddleware());
  // Rate limiting runs before any body parser: a flood of huge CSV bodies must
  // be rejected as 429s, not parsed into memory first. This pass covers the
  // sign-in paths, which have no verified identity to key on; every other
  // route is limited in the tenant guard, after the identity is verified.
  app.use(rateLimitMiddleware(app.get(RateLimitService)));
  // Never advertise the framework on API responses (web disables poweredByHeader too).
  (app.getHttpAdapter().getInstance() as { disable: (key: string) => void }).disable('x-powered-by');
  // A payroll response must never be cached by the browser: a cached answer
  // (a "304 Not Modified" with no body) leaves the page empty, and the
  // journeys - and the people - see nothing. HSTS and nosniff mirror the web
  // app's baseline headers on API responses too.
  app.use((_req: unknown, res: { setHeader: (k: string, v: string) => void }, next: () => void) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    next();
  });
  app.use(express.json({ limit: '2mb' }));
  // Bulk import accepts a raw CSV file as the body; everything else is JSON.
  app.use(express.text({ type: ['text/csv', 'text/plain'], limit: '20mb' }));
  // A real workbook arrives as bytes, not as text.
  app.use(
    express.raw({
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      limit: '20mb',
    }),
  );
  // The web app runs on its own origin, so the browser needs CORS — with the
  // origins named explicitly, never a wildcard: this API serves payroll data.
  const allowed = (process.env['CORS_ORIGINS'] ?? 'http://localhost:3001')
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);
  app.enableCors({
    origin: allowed,
    credentials: true,
    // `idempotency-key` is here because the API ACCEPTS it and a browser
    // cannot send it otherwise. A custom request header makes the call
    // preflighted, and a header missing from this list fails the preflight -
    // so the browser reports "Failed to fetch" and the request never leaves
    // the machine. Every retryable mutation has advertised an Idempotency-Key
    // that no browser client could actually use.
    allowedHeaders: [
      'content-type',
      'authorization',
      'x-tenant-id',
      'x-user-id',
      'x-roles',
      'x-operator-sub',
      'x-request-id',
      'idempotency-key',
    ],
    // Without this, a browser on another origin cannot read these response
    // headers (CORS only exposes a fixed safelist), so file downloads lost
    // their real filenames and sha256 headers to the web client.
    exposedHeaders: [
      'content-disposition',
      'x-hrms-sha256',
      'x-hrms-run-locked',
      'x-hrms-verification',
      'x-hrms-verification-note',
      'idempotent-replayed',
    ],
  });
  app.enableShutdownHooks();
  await app.listen(config.port, '0.0.0.0');
  log('info', 'hrms-api listening', {
    port: config.port,
    auth: config.authMode,
    pool: config.poolMax,
  });
}

void bootstrap();