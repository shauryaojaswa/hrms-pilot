'use client';

import Link from 'next/link';

/**
 * The product's own answer to a render failure.
 *
 * Without it Next shows its raw "Application error" screen - no brand, no
 * explanation, no way back. This keeps the failure honest: it says the screen
 * failed, that nothing was submitted, and offers the two useful actions.
 */
export default function ErrorPage({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <div className="mx-auto max-w-xl space-y-3 py-10">
      <h1 className="text-xl font-semibold">Something went wrong on this screen</h1>
      <p className="text-sm text-[var(--muted)]">
        The page failed to render. Nothing on this screen was submitted, so no data was changed by
        the failure.
      </p>
      {error.digest ? (
        <p className="mono text-xs text-[var(--muted)]">Reference: {error.digest}</p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn btn-primary" onClick={reset}>
          Try again
        </button>
        <Link className="btn btn-secondary" href="/">
          Back to the dashboard
        </Link>
      </div>
    </div>
  );
}
