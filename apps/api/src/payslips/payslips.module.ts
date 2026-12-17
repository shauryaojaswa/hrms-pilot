import { Module } from '@nestjs/common';
import { PayslipService } from './payslip.service.js';
import { PayslipsController } from './payslips.controller.js';

@Module({
  controllers: [PayslipsController],
  providers: [PayslipService],
})
export class PayslipsModule {}
