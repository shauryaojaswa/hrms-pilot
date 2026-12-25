'use client';

import { useEffect } from 'react';
import { reloadForChunkError } from '@/lib/chunk-recovery';

/**
 * The last resort: the root layout itself failed, so this component replaces
 * it and must render its own <html> and <body>. Keep it dependency-free - a
 * global error page that needs the app's providers can fail the same way the
 * app did.
 *
 * THE PALETTE, ONCE. This is the one surface where the token layer cannot be
 * relied on: if the root layout failed, globals.css may never have loaded.
 * The values below are the same ones globals.css declares - not a second
 * palette, a copy of the last-known one - and they are written here ONCE, in
 * a style block, so the markup itself only ever says var(--...).
 *
 * The chunk-load recovery it calls is pure browser JavaScript with no imports
 * of its own, so it is safe to depend on here. It is single-shot: this
 * component does not reload a second time.
 */
const TOKENS = `
:root{
  --background:#f7f8fa;
  --surface:#ffffff;
  --border:#e4e7ec;
  --text:#101828;
  --muted:#667085;
  --accent:#1a63e8;
  --focus-ring:0 0 0 2px var(--surface),0 0 0 4px var(--accent);
}
body{background:var(--background);color:var(--text);margin:0;}
a:focus-visible,button:focus-visible{outline:none;box-shadow:var(--focus-ring);}
`;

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
      <head>
        <style>{TOKENS}</style>
      </head>
      <body
        style={{
          padding: '3rem 1.5rem',
          fontFamily: 'ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif',
          lineHeight: 1.6,
        }}
      >
        <div style={{ maxWidth: '36rem', margin: '0 auto' }}>
          <h1 style={{ fontSize: '1.25rem', margin: '0 0 0.5rem' }}>hrlance could not start this page</h1>
          <p style={{ margin: '0 0 0.75rem', color: 'var(--muted)' }}>
            The application shell failed to render. Your data is intact - reload, or sign in again
            if the problem continues.
          </p>
          {error.digest ? (
            <p style={{ fontVariantNumeric: 'tabular-nums', fontSize: '0.75rem', color: 'var(--muted)' }}>
              Reference for support: {error.digest}
            </p>
          ) : null}
          <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center' }}>
            <button
              type="button"
              onClick={reset}
              style={{
                minHeight: 44,
                borderRadius: 8,
                border: '1px solid transparent',
                background: 'var(--accent)',
                color: 'var(--surface)',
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
                minHeight: 44,
                display: 'inline-flex',
                alignItems: 'center',
                borderRadius: 8,
                border: '1px solid var(--border)',
                background: 'var(--surface)',
                color: 'var(--text)',
                padding: '8px 14px',
                fontSize: 14,
                textDecoration: 'none',
              }}
            >
              Go to the dashboard
            </a>
            <a
              href="/login"
              style={{
                minHeight: 44,
                display: 'inline-flex',
                alignItems: 'center',
                borderRadius: 8,
                border: '1px solid transparent',
                color: 'var(--accent)',
                padding: '8px 14px',
                fontSize: 14,
                textDecoration: 'none',
              }}
            >
              Sign in
            </a>
          </div>
        </div>
      </body>
    </html>
  );
}
