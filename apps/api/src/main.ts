import 'reflect-metadata';
import express from 'express';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import { loadConfig } from './config.js';

async function bootstrap(): Promise<void> {
  const config = loadConfig();
  const app = await NestFactory.create(AppModule, { logger: ['error', 'warn', 'log'] });
  // Bulk import accepts a raw CSV file as the body; everything else is JSON.
  app.use(express.text({ type: ['text/csv', 'text/plain'], limit: '20mb' }));
  app.enableShutdownHooks();
  await app.listen(config.port, '0.0.0.0');
  // eslint-disable-next-line no-console
  console.log(
    `hrms-api listening on :${config.port} (auth=${config.authMode}, pool=${config.poolMax})`,
  );
}

void bootstrap();
