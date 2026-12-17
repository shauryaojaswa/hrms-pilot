import { Global, Module } from '@nestjs/common';
import { SessionService } from './session.service.js';
import { SessionAuthGuard } from './session.guard.js';

@Global()
@Module({
  providers: [SessionService, SessionAuthGuard],
  exports: [SessionService, SessionAuthGuard],
})
export class SessionModule {}
