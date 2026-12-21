import { Module } from '@nestjs/common';
import { PayslipService } from './payslip.service.js';
import { PayslipPasswordController } from './payslip-password.controller.js';
import { PayslipsController } from './payslips.controller.js';

@Module({
  controllers: [PayslipsController, PayslipPasswordController],
  providers: [PayslipService],
})
export class PayslipsModule {}
