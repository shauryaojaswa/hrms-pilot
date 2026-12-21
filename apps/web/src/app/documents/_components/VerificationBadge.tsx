'use client';

import { Badge } from '@/components/ui/Badge';
import {
  verificationBadgeView,
  type VerificationBadgeInput,
} from './verification-badge';

/**
 * The verification badge (design §4.4, lock 3).
 *
 * The component renders what `verificationBadgeView` decides and nothing
 * else: the positive mark hangs on a named provider and a timestamp, so a
 * row that claims a verification nobody performed cannot be styled as
 * verified.
 */
export function VerificationBadge(props: VerificationBadgeInput) {
  const view = verificationBadgeView(props);
  return <Badge tone={view.tone}>{view.label}</Badge>;
}

export default VerificationBadge;
