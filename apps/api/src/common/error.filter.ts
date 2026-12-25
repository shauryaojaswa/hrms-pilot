/**
 * One place where an exception becomes an HTTP response.
 *
 * A payroll API must not answer a validation mistake with a 500: the caller
 * cannot tell "you sent the wrong thing" from "the system is broken". This
 * filter maps the error classes used across the API to honest status codes and
 * never leaks internals.
 */
import { Catch, HttpException, HttpStatus } from '@nestjs/common';
import type { ArgumentsHost, ExceptionFilter } from '@nestjs/common';
import type { Response } from 'express';
import { log } from './logging.js';

interface ErrorLike {
  name?: string;
  message?: string;
  code?: string;
}

@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<Response>();
    const request = host.switchToHttp().getRequest() as any;

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const body = exception.getResponse();
      if (request) request.logMessage = typeof body === 'string' ? body : (body as { message?: string })?.message ?? exception.message;
      response
        .status(status)
        .json(
          typeof body === 'string'
            ? { statusCode: status, error: body }
            : { statusCode: status, ...body },
        );
      return;
    }

    const error = (exception ?? {}) as ErrorLike & { code?: string };
    const status = statusFor(error);
    const message =
      status === HttpStatus.INTERNAL_SERVER_ERROR
        ? 'internal error'
        : error.code === '23505'
          ? // A unique violation is a CONFLICT and stays one - the caller must
            // be able to tell "this conflicts with something that exists" from
            // "the server is broken". But the database's own text names an
            // internal constraint, and that is an implementation detail the
            // client has no use for. The full error is still logged.
            'the request conflicts with a record that already exists'
          : error.message ?? 'request could not be processed';
    const body = {
      statusCode: status,
      error: message,
      code: codeFor(error, status),
    };
    if (request) request.logMessage = message;
    if (status === HttpStatus.INTERNAL_SERVER_ERROR) {
      log('error', exception instanceof Error ? (exception.stack ?? exception.message) : String(exception));
    }
    response.status(status).json(body);
  }
}

function statusFor(error: ErrorLike & { code?: string }): number {
  switch (error.name) {
    case 'ValidationError':
    case 'PayrollInputError':
      return HttpStatus.BAD_REQUEST;
    case 'UnauthorizedError':
      return HttpStatus.UNAUTHORIZED;
    case 'PayloadTooLargeError':
      // The file the caller sent is too big. That is the caller's problem to
      // fix, not a broken server.
      return HttpStatus.PAYLOAD_TOO_LARGE;
    case 'RulePackError':
      // The law is not encoded for this case: a deliberate, loud refusal.
      return HttpStatus.UNPROCESSABLE_ENTITY;
    case 'PayrollError':
      return HttpStatus.UNPROCESSABLE_ENTITY;
    case 'NotFoundError':
      return HttpStatus.NOT_FOUND;
    default:
      break;
  }
  // Postgres error codes, in the language of the database.
  switch (error.code) {
    case '23505': // unique_violation
      return HttpStatus.CONFLICT;
    case '23503': // foreign_key_violation
    case '22P02': // invalid_text_representation (a malformed uuid or date)
    case '22021': // character_not_in_repertoire (e.g. NUL byte in a text value)
    case '22003': // numeric_value_out_of_range
    case '22008': // datetime_field_overflow (e.g. month 13 or month 00 cast to date)
    case '22007': // invalid_datetime_format
    case '22001': // string_data_right_truncation (caller value exceeds column length)
    case '23514': // check_violation
      return HttpStatus.BAD_REQUEST;
    default:
      return HttpStatus.INTERNAL_SERVER_ERROR;
  }
}

function codeFor(error: ErrorLike & { code?: string }, status: number): string {
  if (error.code && /^[0-9A-Z]{5}$/.test(error.code)) return `DB_${error.code}`;
  if (status === HttpStatus.INTERNAL_SERVER_ERROR) return 'INTERNAL';
  return error.name ?? 'ERROR';
}
