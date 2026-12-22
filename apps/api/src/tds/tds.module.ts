import { Module } from '@nestjs/common';
import { NotificationsModule } from '../notifications/notifications.module.js';
import { SelfModule } from '../self/self.module.js';
import { Form16Service } from './form16.service.js';
import { SelfTdsController } from './self-tds.controller.js';
import { TdsDeclarationsController } from './tds-declaration.controller.js';
import { TdsDeclarationsService } from './tds-declaration.service.js';
import { TdsForm16Controller } from './tds-form16.controller.js';
import { TdsWindowController } from './tds-window.controller.js';
import { TdsWindowService } from './tds-window.service.js';

/**
 * The TDS module: the employee's declaration, the employer's window and the
 * tax certificate.
 *
 * The self controller lives here rather than under `src/self` because the
 * DECLARATION is a TDS record: it is the same table, the same validation and
 * the same service as the employer's route, and a second copy of the rules
 * would be a second answer to the same question. The self surface's rules
 * still hold - no employee id in any route, the employee is the session.
 */
@Module({
  // The self principal guard lives in the self module and is exported by it:
  // the self surface has ONE guard, and this module's self routes use it.
  imports: [SelfModule, NotificationsModule],
  controllers: [
    TdsDeclarationsController,
    TdsWindowController,
    TdsForm16Controller,
    SelfTdsController,
  ],
  providers: [TdsDeclarationsService, TdsWindowService, Form16Service],
  exports: [TdsDeclarationsService, TdsWindowService, Form16Service],
})
export class TdsModule {}
