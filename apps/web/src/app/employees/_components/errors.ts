import { ApiError } from '@/lib/api';

/**
 * Turns anything thrown by the API client into a message a payroll manager
 * can act on. A bare 5xx never leaks through as "request failed (500)".
 */
export function errorMessage(error: unknown, fallback = 'Something went wrong.'): string {
  if (error instanceof ApiError) {
    if (error.status >= 500) {
      const generic = !error.message || error.message === `request failed (${error.status})`;
      return generic
        ? 'The server could not complete the request. Nothing was saved — try again.'
        : error.message;
    }
    return error.message;
  }
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}
