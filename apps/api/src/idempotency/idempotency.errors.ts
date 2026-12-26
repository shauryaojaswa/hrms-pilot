import { HttpException } from '@nestjs/common';

/**
 * HttpException with explicit safe response headers (e.g. Retry-After).
 * HttpExceptionFilter copies the allow-listed headers to the HTTP response.
 */
export class IdempotencyHttpException extends HttpException {
  readonly headers: Record<string, string>;

  constructor(status: number, body: Record<string, unknown>, headers: Record<string, string> = {}) {
    super(body, status);
    this.headers = headers;
  }
}

export function idempotencyKeyReused(): IdempotencyHttpException {
  return new IdempotencyHttpException(
    409,
    {
      statusCode: 409,
      error: 'idempotency key reused with a different request: send a new Idempotency-Key',
      message: 'idempotency key reused with a different request: send a new Idempotency-Key',
      code: 'IDEMPOTENCY_KEY_REUSED',
    },
  );
}

export function idempotencyInProgress(): IdempotencyHttpException {
  const message = 'request already in progress';
  return new IdempotencyHttpException(
    409,
    {
      statusCode: 409,
      error: message,
      message,
      code: 'IDEMPOTENCY_IN_PROGRESS',
      retryAfter: 2,
    },
    { 'Retry-After': '2' },
  );
}

export function idempotencySuperseded(): IdempotencyHttpException {
  const message = 'the idempotency key was taken over by another request; retry with the same key';
  return new IdempotencyHttpException(
    409,
    {
      statusCode: 409,
      error: message,
      message,
      code: 'IDEMPOTENCY_KEY_SUPERSEDED',
      retryAfter: 2,
    },
    { 'Retry-After': '2' },
  );
}

export function idempotencyLegacyFailed(): IdempotencyHttpException {
  const message =
    'the previous attempt with this key failed: send a new Idempotency-Key to retry';
  return new IdempotencyHttpException(
    409,
    {
      statusCode: 409,
      error: message,
      message,
      code: 'IDEMPOTENCY_KEY_FAILED',
    },
  );
}
