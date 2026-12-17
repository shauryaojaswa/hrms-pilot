import { Global, Module } from '@nestjs/common';
import { SessionService } from './session.service.js';
import { PostgresSessionStore, SESSION_STORE } from './session.store.js';
import { SessionAuthGuard } from './session.guard.js';

@Global()
@Module({
  providers: [
    PostgresSessionStore,
    // The service depends on the interface, the tests depend on being able
    // to substitute it: one implementation, two tokens.
    { provide: SESSION_STORE, useExisting: PostgresSessionStore },
    {
      provide: SessionService,
      useFactory: (store: PostgresSessionStore) => new SessionService(store),
      inject: [PostgresSessionStore],
    },
    SessionAuthGuard,
  ],
  exports: [SessionService, SessionAuthGuard, SESSION_STORE],
})
export class SessionModule {}
