import { Global, Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { IdempotencyService } from './idempotency.service.js';
import { IdempotencyReplayInterceptor } from './idempotency.interceptor.js';

@Global()
@Module({
  providers: [
    IdempotencyService,
    // Global interceptor: sets Idempotent-Replayed: true on replay responses
    // without editing every controller. Registered here so any module that
    // imports IdempotencyModule (AppModule) gets it automatically.
    { provide: APP_INTERCEPTOR, useClass: IdempotencyReplayInterceptor },
  ],
  exports: [IdempotencyService],
})
export class IdempotencyModule {}
