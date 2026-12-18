import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { ManagerController } from './manager.controller.js';
import { ManagerService } from './manager.service.js';

@Module({
  imports: [AuthModule],
  controllers: [ManagerController],
  providers: [ManagerService],
  exports: [ManagerService],
})
export class ManagerModule {}