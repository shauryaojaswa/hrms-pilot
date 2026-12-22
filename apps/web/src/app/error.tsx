'use client';

import Link from 'next/link';
import { useEffect } from 'react';
import { reloadForChunkError } from '@/lib/chunk-recovery';
import { Button } from '@/components/ui/Button';

/**
 * The product's own answer to a render failure.
 *
 * Without it Next shows its raw "Application error" screen - no brand, no
 * explanation, no way back. This keeps the failure honest: it says the screen
 * failed, that nothing was submitted, and offers the two useful actions -
 * retry, or get back to a page that works.
 *
 * The one failure it fixes rather than reports: a chunk that could not be
 * loaded, which happens when a deploy is rolling and the browser mixes two
 * builds. That one heals with a reload (once - see lib/chunk-recovery); this
 * component does not add a second reload path.
 */
export default function ErrorPage({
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
    <div className="mx-auto flex min-h-[60vh] max-w-xl flex-col justify-center space-y-3 py-10">
      <h1 className="text-xl font-semibold">Something went wrong on this screen</h1>
      <p className="text-sm text-[var(--muted)]">
        The page failed to render. Nothing on this screen was submitted, so no data was changed by
        the failure.
      </p>
      {error.digest ? (
        <p className="mono text-xs text-[var(--muted)]">Reference for support: {error.digest}</p>
      ) : null}
      <div className="flex flex-wrap gap-2 pt-1">
        <Button className="min-h-[44px]" onClick={reset}>
          Try again
        </Button>
        <Link
          className="inline-flex min-h-[44px] items-center rounded-lg border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm font-medium text-[var(--text)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
          href="/"
        >
          Go to the dashboard
        </Link>
        <Link
          className="inline-flex min-h-[44px] items-center rounded-lg border border-transparent px-4 py-2 text-sm font-medium text-[var(--accent)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
          href="/login"
        >
          Sign in
        </Link>
      </div>
      <p className="text-xs text-[var(--muted)]">
        If this keeps happening, sign in again - or reload the page.
      </p>
    </div>
  );
}
