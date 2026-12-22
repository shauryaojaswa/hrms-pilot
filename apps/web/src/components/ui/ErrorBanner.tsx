'use client';
import { Button } from './Button';

export interface ErrorBannerProps {
  message: string;
  onRetry?: () => void;
}

/**
 * Something went wrong, and here is what.
 *
 * The tone values live in globals.css - this banner carried its own two hexes
 * like every other tone-bearing component once did. The retry is a normal
 * sized button: on an employee surface a 44px target is the floor, and a
 * "sm" retry was the smallest thing on the page.
 */
export function ErrorBanner({ message, onRetry }: ErrorBannerProps) {
  return (
    <div
      role="alert"
      className="flex items-center justify-between gap-3 rounded-lg border border-[var(--danger-border)] bg-[var(--danger-bg)] px-4 py-3 text-sm text-[var(--danger-text)]"
    >
      <span>{message}</span>
      {onRetry && (
        <Button variant="secondary" onClick={onRetry}>
          Retry
        </Button>
      )}
    </div>
  );
}
