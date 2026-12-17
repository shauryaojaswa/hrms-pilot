import { Global, Module } from '@nestjs/common';
import { loadConfig } from '../config.js';
import { loadCognitoConfig, RemoteJwksResolver } from './cognito-verifier.js';
import { AuthService } from './auth.service.js';
import { AuthController } from './auth.controller.js';
import { SessionModule } from '../session/session.module.js';

export const COGNITO_CONFIG = Symbol('COGNITO_CONFIG');

/**
 * Global: TenantGuard is used by every module, and it verifies the caller's
 * identity. Making AuthService global means a module cannot accidentally be
 * reachable without the verifier being wired in.
 */
@Global()
@Module({
  imports: [SessionModule],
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
