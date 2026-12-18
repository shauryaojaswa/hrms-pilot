import { Global, Module } from '@nestjs/common';
import { RateLimitService } from './rate-limit.service.js';

/**
 * Global, because the tenant guard - which resolves the identity every
 * request depends on - needs the limiter, and the guard is used by every
 * module. A global module still has to be imported once, here.
 */
@Global()
@Module({
  providers: [RateLimitService],
  exports: [RateLimitService],
})
export class RateLimitModule {}
