import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import { loadConfig } from './config.js';

async function bootstrap(): Promise<void> {
  const config = loadConfig();
  const app = await NestFactory.create(AppModule, { logger: ['error', 'warn', 'log'] });
  app.enableShutdownHooks();
  await app.listen(config.port, '0.0.0.0');
  // eslint-disable-next-line no-console
  console.log(
    `hrms-api listening on :${config.port} (auth=${config.authMode}, pool=${config.poolMax})`,
  );
}

void bootstrap();
