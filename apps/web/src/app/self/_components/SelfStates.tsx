import { Card } from '@/components/ui/Card';
import { Skeleton } from '@/components/ui/Skeleton';
import { ActionLink } from './ActionLink';

/**
 * The two states every self page shares: still loading, and the account that
 * is not linked to an employee record.
 *
 * AN ACCOUNT WITH NO EMPLOYEE IS NOT AN ERROR
 *
 * A person who signed themselves up has an account and no employee record
 * until they redeem an invite. The page says so in words, points at the way
 * to fix it, and never shows somebody else's record. Every self page shows
 * the same card, because it is the same situation.
 */
export function SelfLoading() {
  return (
    <div className="space-y-4" aria-busy="true">
      <Skeleton className="h-8 w-52" />
      <div className="card space-y-3 p-5">
        <Skeleton className="h-3 w-1/3" />
        <Skeleton className="h-6 w-2/3" />
        <Skeleton className="h-3 w-1/2" />
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="card space-y-3 p-5">
          <Skeleton className="h-3 w-1/3" />
          <Skeleton className="h-3 w-1/2" />
        </div>
        <div className="card space-y-3 p-5">
          <Skeleton className="h-3 w-1/3" />
          <Skeleton className="h-3 w-1/2" />
        </div>
      </div>
    </div>
  );
}

export function NotLinkedCard() {
  return (
    <Card title="Your account is not linked to an employee record yet">
      <p className="text-sm">
        You are signed in, but this account is not attached to an employee record, so there is
        nothing to show here yet - and nothing anybody else can see either.
      </p>
      <p className="mt-2 text-sm text-[var(--muted)]">
        Ask your employer for an invite code. It is a single-use code that expires; enter it on the
        sign-in page and your account will be linked to your employee record.
      </p>
      <div className="mt-3">
        <ActionLink href="/login" variant="secondary">
          Go to the sign-in page
        </ActionLink>
      </div>
    </Card>
  );
}
