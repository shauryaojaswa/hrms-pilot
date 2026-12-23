import { Global, Module } from '@nestjs/common';
import { loadConfig } from '../config.js';
import { loadCognitoConfig, RemoteJwksResolver } from './cognito-verifier.js';
import { AuthService } from './auth.service.js';
import { AuthController } from './auth.controller.js';
import { SessionModule } from '../session/session.module.js';
import { InvitesModule } from '../invites/invites.module.js';
import { OperatorModule } from '../operator/operator.module.js';

export const COGNITO_CONFIG = Symbol('COGNITO_CONFIG');

/**
 * Global: TenantGuard is used by every module, and it verifies the caller's
 * identity. Making AuthService global means a module cannot accidentally be
 * reachable without the verifier being wired in.
 *
 * The invites module is imported here because the CALLBACK completes an
 * invite redemption: it is the one place where an identity that has no
 * tenant claim becomes a session with a tenant, and the invite is what
 * carries it.
 */
@Global()
@Module({
  // OperatorModule is imported explicitly even though it is @Global(): a
  // global module only exists in an injector once the ROOT module graph has
  // imported it. Custom test/host modules that import AuthModule (e.g.
  // manager or notification suites) must get OperatorService with AuthModule,
  // never depend on AppModule's import order to boot.
  imports: [SessionModule, InvitesModule, OperatorModule],
  controllers: [AuthController],
  providers: [
    {
      provide: COGNITO_CONFIG,
      useFactory: () => loadCognitoConfig(),
    },
    {
      provide: AuthService,
      useFactory: (config: ReturnType<typeof loadCognitoConfig>) => {
        const resolver = new RemoteJwksResolver(new URL(config.jwksUrl));
        return new AuthService(config, resolver, loadConfig().authMode);
      },
      inject: [COGNITO_CONFIG],
    },
  ],
  exports: [AuthService, COGNITO_CONFIG],
})
export class AuthModule {}
