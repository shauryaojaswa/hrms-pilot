import Link from 'next/link';
import type { ReactNode } from 'react';

/**
 * A link that looks like a button.
 *
 * The kit's `Button` renders a `<button>`, and a `<button>` inside an `<a>`
 * is two interactive elements nested in each other - a link that a keyboard
 * user has to press twice. When the action is a NAVIGATION the control is a
 * link, styled like the button, and every target on an employee surface is
 * at least 44px tall because this is the shell a person uses on a phone.
 */
export function ActionLink({
  href,
  children,
  variant = 'primary',
  className,
}: {
  href: string;
  children: ReactNode;
  variant?: 'primary' | 'secondary';
  className?: string;
}) {
  const tone =
    variant === 'primary'
      ? 'border-transparent bg-[var(--accent)] text-white hover:opacity-90'
      : 'border-[var(--border)] bg-[var(--surface)] text-[var(--text)] hover:bg-[var(--background)]';
  return (
    <Link
      href={href}
      className={`inline-flex min-h-[44px] items-center justify-center gap-2 rounded-lg border px-4 py-2 text-sm font-medium focus-visible:outline-2 focus-visible:outline-[var(--accent)] ${tone} ${className ?? ''}`.trim()}
    >
      {children}
    </Link>
  );
}

export default ActionLink;
