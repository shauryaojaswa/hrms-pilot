import { Module } from '@nestjs/common';
import { SelfController } from './self.controller.js';
import { SelfPrincipalGuard } from './self-principal.guard.js';
import { SelfService } from './self.service.js';

@Module({
  controllers: [SelfController],
  providers: [SelfService, SelfPrincipalGuard],
  exports: [SelfService, SelfPrincipalGuard],
})
export class SelfModule {}
