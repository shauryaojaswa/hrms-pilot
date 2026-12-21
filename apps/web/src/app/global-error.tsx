'use client';

import { useEffect } from 'react';
import { reloadForChunkError } from '@/lib/chunk-recovery';

/**
 * The last resort: the root layout itself failed, so this component replaces
 * it and must render its own <html> and <body>. Keep it dependency-free - a
 * global error page that needs the app's providers can fail the same way the
 * app did.
 *
 * The chunk-load recovery it calls is pure browser JavaScript with no imports
 * of its own, so it is safe to depend on here.
 */
export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    reloadForChunkError(error);
  }, [error]);

  return (
    <html lang="en">
      <body
        style={{
          margin: 0,
          padding: '3rem 1.5rem',
          fontFamily: 'ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif',
          background: '#f7f8fa',
          color: '#101828',
          lineHeight: 1.6,
        }}
      >
        <div style={{ maxWidth: '36rem', margin: '0 auto' }}>
          <h1 style={{ fontSize: '1.25rem', margin: '0 0 0.5rem' }}>HRMS could not start this page</h1>
          <p style={{ margin: '0 0 0.75rem', color: '#667085' }}>
            The application shell failed to render. Your data is intact - reload, or sign in again
            if the problem continues.
          </p>
          {error.digest ? (
            <p style={{ fontVariantNumeric: 'tabular-nums', fontSize: '0.75rem', color: '#667085' }}>
              Reference: {error.digest}
            </p>
          ) : null}
          <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
            <button
              type="button"
              onClick={reset}
              style={{
                borderRadius: 8,
                border: '1px solid transparent',
                background: '#1a63e8',
                color: '#fff',
                padding: '8px 14px',
                fontSize: 14,
                cursor: 'pointer',
              }}
            >
              Try again
            </button>
            <a
              href="/"
              style={{
                borderRadius: 8,
                border: '1px solid #e4e7ec',
                background: '#fff',
                color: '#101828',
                padding: '8px 14px',
                fontSize: 14,
                textDecoration: 'none',
              }}
            >
              Back to the dashboard
            </a>
          </div>
        </div>
      </body>
    </html>
  );
}
