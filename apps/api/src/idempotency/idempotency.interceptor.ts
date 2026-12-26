/**
 * Idempotent-Replayed response header support.
 *
 * Controllers return only the response body, so replay knowledge is carried
 * through AsyncLocalStorage from IdempotencyService to the global interceptor,
 * which sets `Idempotent-Replayed: true` on the HTTP response without every
 * controller having to inject Express's Response.
 *
 * Register in app.module.ts providers:
 *   { provide: APP_INTERCEPTOR, useClass: IdempotencyReplayInterceptor }
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { Injectable, type CallHandler, type ExecutionContext, type NestInterceptor } from '@nestjs/common';
import { Observable, type Subscription } from 'rxjs';

interface ReplayState {
  replayed: boolean;
}

const replayStorage = new AsyncLocalStorage<ReplayState>();

/** Mark the current request as an idempotent replay (no-op outside interceptor). */
export function markIdempotentReplay(): void {
  const state = replayStorage.getStore();
  if (state) state.replayed = true;
}

export function isIdempotentReplayMarked(): boolean {
  return replayStorage.getStore()?.replayed === true;
}

@Injectable()
export class IdempotencyReplayInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const response = context.switchToHttp().getResponse<{
      setHeader?: (name: string, value: string) => void;
    }>();
    const state: ReplayState = { replayed: false };
    const applyHeader = (): void => {
      if (!state.replayed) return;
      try {
        response?.setHeader?.('Idempotent-Replayed', 'true');
      } catch {
        // headers may already be sent; replay happened regardless
      }
    };
    return new Observable<unknown>((subscriber) => {
      let inner: Subscription | undefined;
      replayStorage.run(state, () => {
        inner = next.handle().subscribe({
          next: (value) => {
            applyHeader();
            subscriber.next(value);
          },
          error: (error: unknown) => {
            applyHeader();
            subscriber.error(error);
          },
          complete: () => subscriber.complete(),
        });
      });
      return () => inner?.unsubscribe();
    });
  }
}
