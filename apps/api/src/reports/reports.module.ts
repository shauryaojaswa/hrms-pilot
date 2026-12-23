/**
 * The reports module.
 *
 * DatabaseService and IdempotencyService are global, so the module only has
 * to declare its own controller and service.
 */
import { Module } from '@nestjs/common';
import { ReportsController } from './reports.controller.js';
import { ReportsService } from './reports.service.js';

@Module({
  controllers: [ReportsController],
  providers: [ReportsService],
})
export class ReportsModule {}
