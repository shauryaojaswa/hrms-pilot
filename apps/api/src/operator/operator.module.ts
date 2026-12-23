/**
 * The operator module.
 *
 * Global on purpose: the sign-in flow (AuthModule) and the platform endpoints
 * both need the same doors, and this module depends on nothing but the
 * database - so neither of them has to import the other.
 */
import { Global, Module } from '@nestjs/common';
import { OperatorService } from './operator.service.js';

@Global()
@Module({
  providers: [OperatorService],
  exports: [OperatorService],
})
export class OperatorModule {}
