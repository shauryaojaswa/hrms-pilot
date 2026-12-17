import 'reflect-metadata';
import express from 'express';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import { loadConfig } from './config.js';
import { log, requestLoggingMiddleware } from './common/logging.js';

async function bootstrap(): Promise<void> {
  const config = loadConfig();
  const app = await NestFactory.create(AppModule, { logger: ['error', 'warn', 'log'] });
  // Request logging: one JSON line per completed request, with request id echoed.
  app.use(requestLoggingMiddleware());
  // Bulk import accepts a raw CSV file as the body; everything else is JSON.
  app.use(express.text({ type: ['text/csv', 'text/plain'], limit: '20mb' }));
  // The web app runs on its own origin, so the browser needs CORS — with the
  // origins named explicitly, never a wildcard: this API serves payroll data.
  const allowed = (process.env['CORS_ORIGINS'] ?? 'http://localhost:3001')
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);
  app.enableCors({
    origin: allowed,
    credentials: true,
    allowedHeaders: ['content-type', 'authorization', 'x-tenant-id', 'x-user-id', 'x-roles', 'x-request-id'],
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